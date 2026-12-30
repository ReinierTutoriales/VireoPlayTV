/**
 * Which ad plays inside the video, by what its stream declares.
 *
 * The server can join ads to the video in one stream. That stream names every video it carries with
 * its exact length, and it can mark each ad break with its place and length. The native filter notes
 * both as they go by (`streamVideos`, read by engine/content-filter/src/stream_videos.rs). This
 * module only matches them with the ad on screen; the jump and its checks are in
 * stitched-ad-skipper.ts. See docs/adr/0008.
 *
 * Reading every stream costs a copy of the media, so it is asked for only when a video is announced
 * with joined ads, or after one played and the player did not declare it. The second is kept for 30
 * days from the last one.
 */

import { isRecord } from '../../core/validation/media-input.js';
import { type JoinedBreak, MAX_AD_SEC, type StreamedAd } from './stitched-ad-skipper.js';

/** Response option the packaged `!vf-stream-videos` rule is gated on. */
export const READ_STREAM_OPTION = 'ads.read-stream';
export const READ_STREAM_MS = 30 * 86_400_000;

export interface StreamedVideo {
  readonly id: string;
  /** Seconds. */
  readonly length: number;
}

/** An ad break the server marked on the timeline, with all its ads. In seconds. */
export interface MarkedBreak {
  readonly start: number;
  readonly length: number;
}

/** The title on screen, to tell its stream from those of the titles before and after it. */
export interface OpenTitle {
  readonly id: string;
  /** Milliseconds since it was opened. */
  readonly openMs: number;
  /** Videos the viewer opened lately: none is an ad. */
  readonly recent: readonly string[];
}

export interface StreamedMedia {
  readonly videos: readonly StreamedVideo[];
  readonly breaks: readonly MarkedBreak[];
}

/** How far the ads may add up from what the timeline has beyond the video: both ends are rounded. */
const TOTAL_MARGIN_SEC = 2;
/** How far the mark may be from where the break was seen to begin; that moment is up to two steps early. */
const MARK_MARGIN_SEC = 2.5;

/** Whether the player's response announces ads that the server joins to this video. */
export function announcesJoinedAds(response: Readonly<Record<string, unknown>>): boolean {
  const player = response['playerConfig'];
  const joined = isRecord(player) ? player['daiConfig'] : undefined;
  return isRecord(joined) && joined['enableServerStitchedDai'] === true && joined['daiType'] !== 'DAI_TYPE_SS_DISABLED';
}

/** A stream can start this long before its title is on screen. */
const STREAM_LEAD_MS = 5000;

/**
 * What the stream of this title carried, in its order. Streams of two titles can overlap, and a
 * mark does not name its video, so only the stream that brought this title counts, whatever its
 * age. When its address does not tell it apart, what came since the title was opened is used,
 * without the videos the viewer opened. Nothing is, until the title itself was seen in a stream.
 */
export function readStreamedMedia(countersJson: string | undefined, title: OpenTitle): StreamedMedia {
  const videos: StreamedVideo[] = [];
  const breaks: MarkedBreak[] = [];
  let counters: unknown;
  try {
    counters = JSON.parse(countersJson || '{}');
  } catch {
    return { videos, breaks };
  }
  const list = isRecord(counters) ? counters['streamVideos'] : undefined;
  if (typeof list !== 'string') return { videos, breaks };
  const entries = [...list.matchAll(/(?:^|,)(?:\+(\d{1,8})|([\w-]{1,64})):(\d{1,8}):(\d{1,15}):([\da-f]{1,8})(?=,|$)/g)]
    .map(([, mark, id, ms, age, stream]) => ({ mark, id, length: Number(ms) / 1000, age: Number(age), stream }));
  const [own] = entries.filter(({ id, age }) => id === title.id && age <= title.openMs + STREAM_LEAD_MS)
    .sort((a, b) => a.age - b.age);
  if (!own) return { videos, breaks };
  for (const { mark, id, length, age, stream } of entries) {
    // A length of 0 is a video of which only media was seen.
    if (stream !== own.stream || length === 0) continue;
    if (stream === '0' && id !== title.id && (age > title.openMs || (id !== undefined && title.recent.includes(id)))) continue;
    if (mark !== undefined) breaks.push({ start: Number(mark) / 1000, length });
    else if (id !== undefined) videos.push({ id, length });
  }
  return { videos, breaks };
}

/**
 * The ad on screen, or undefined when the stream does not settle it.
 *
 * - The server marked a break around this moment: all its ads, from where it starts. It holds too for
 *   a break entered by a seek and for one of several. A mark away from where the break was seen to
 *   begin is on another timeline, and is not used. Of two around this moment, the one that ends first
 *   counts.
 * - The player names the video on screen, and it is not the requested one: that is the ad.
 * - It does not, but the other videos of the stream add up to exactly what the timeline has beyond
 *   the video: those are its ads, all of them. One alone is the ad on screen. Several play in stream
 *   order in a break that opens the timeline; in a later break it is not known which one is on.
 */
export function findStreamedAd(
  { videos, breaks }: StreamedMedia,
  title: string,
  playing: string | null,
  { extra, passed, atStart, start: seen, time }: JoinedBreak,
): StreamedAd | undefined {
  const [marked] = breaks.filter(({ start, length }) =>
    time >= start && time < start + length && length <= Math.min(MAX_AD_SEC, extra + TOTAL_MARGIN_SEC) &&
    (seen === null || passed > 0 || Math.abs(start - seen) <= MARK_MARGIN_SEC))
    .sort((a, b) => a.start + a.length - b.start - b.length);
  if (marked) return marked;
  const ads = videos.filter(({ id, length }) => id !== title && length <= MAX_AD_SEC);
  if (playing !== null && playing !== title) {
    const lengths = ads.filter(({ id }) => id === playing).map(({ length }) => length);
    const shortest = Math.min(...lengths);
    return shortest <= extra + TOTAL_MARGIN_SEC ? { length: shortest } : undefined;
  }
  const total = ads.reduce((sum, { length }) => sum + length, 0);
  if (Math.abs(total - extra) > TOTAL_MARGIN_SEC || (ads.length > 1 && !atStart)) return undefined;
  const next = ads[passed];
  return next && { length: next.length };
}
