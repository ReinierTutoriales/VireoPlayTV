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
  /** It came before this title was opened, so it can belong to the one before. */
  readonly early: boolean;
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

/**
 * What the streams brought since the title was opened, `openMs` ago, and in the `leadMs` before it,
 * because a stream can start first. In their order.
 */
export function readStreamedMedia(countersJson: string | undefined, openMs: number, leadMs: number): StreamedMedia {
  let counters: unknown;
  try {
    counters = JSON.parse(countersJson || '{}');
  } catch {
    return { videos: [], breaks: [] };
  }
  const list = isRecord(counters) ? counters['streamVideos'] : undefined;
  const videos: StreamedVideo[] = [];
  const breaks: MarkedBreak[] = [];
  if (typeof list !== 'string') return { videos, breaks };
  for (const [, mark, name, ms, age] of list.matchAll(/(?:^|,)(?:\+(\d{1,8})|([\w-]{1,64})):(\d{1,8}):(\d{1,15})(?=,|$)/g)) {
    if (Number(age) > openMs + leadMs) continue;
    const length = Number(ms) / 1000;
    if (mark !== undefined) breaks.push({ start: Number(mark) / 1000, length, early: Number(age) > openMs });
    else if (name !== undefined) videos.push({ id: name, length });
  }
  return { videos, breaks };
}

/**
 * The ad on screen, or undefined when the stream does not settle it.
 *
 * - The server marked a break around this moment: all its ads, from where it starts. It holds too for
 *   a break entered by a seek and for one of several. A mark away from where the break was seen to
 *   begin is on another timeline or from another title, and is not used. One that came before the
 *   title was opened needs that check. Of two around this moment, the one that ends first counts.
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
  const [marked] = breaks.filter(({ start, length, early }) =>
    time >= start && time < start + length && length <= Math.min(MAX_AD_SEC, extra + TOTAL_MARGIN_SEC) &&
    (seen === null || passed > 0 ? !early : Math.abs(start - seen) <= MARK_MARGIN_SEC))
    .sort((a, b) => a.start + a.length - b.start - b.length);
  if (marked) return { start: marked.start, length: marked.length };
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
