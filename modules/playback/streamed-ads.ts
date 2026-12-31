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
  /** Told on the clock of the media, by its segments or ad by ad; not only by a break mark. */
  readonly exact?: boolean;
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
  readonly anonymous?: boolean;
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

// Native marks use whole milliseconds. In seconds, 1.1 + 5.2 can overlap a start at 6.3.
function markEnd(start: number, length: number): number {
  return Math.round((start + length) * 1000) / 1000;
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
  const entries = [...list.matchAll(/(?:^|,)(?:([+=])(\d{1,8})|([\w-]{1,64})):(\d{1,8}):(\d{1,15}):([\da-f]{1,8})(?=,|$)/g)]
    .map(([, kind, mark, id, ms, age, stream]) => ({ kind, mark, id, length: Number(ms) / 1000, age: Number(age), stream }));
  let own: typeof entries[number] | undefined;
  for (const entry of entries) {
    if (entry.id === title.id && entry.age <= title.openMs + STREAM_LEAD_MS && (!own || entry.age < own.age)) own = entry;
  }
  if (!own) return { videos, breaks };
  for (const { kind, mark, id, length, age, stream } of entries) {
    // A length of 0 is a video of which only media was seen.
    if (stream !== own.stream || length === 0) continue;
    // Without a stream key even a fresh mark might belong to the preload.
    if (stream === '0' && (id === undefined || age > title.openMs || (id !== title.id && title.recent.includes(id)))) continue;
    if (mark !== undefined) breaks.push({ start: Number(mark) / 1000, length, ...(kind === '=' ? { exact: true } : {}) });
    else if (id !== undefined) videos.push({ id, length });
  }
  // STOP can shorten the break after a placement was announced. Bound that placement
  // even if the counters list it first. A placement starting at the end is a new ad.
  for (const [index, ad] of breaks.entries()) {
    if (!ad.exact) continue;
    const announced = markEnd(ad.start, ad.length);
    let end = announced;
    for (const cue of breaks) {
      if (cue.exact) continue;
      const stop = markEnd(cue.start, cue.length);
      if (ad.start < stop && cue.start < end) end = Math.min(end, stop);
    }
    if (end < announced) breaks[index] = { ...ad, length: Math.round((end - ad.start) * 1000) / 1000 };
  }
  // A segment range is bound to both the header's title and the playback key.
  // A cue can be shortened by STOP. Never extend it with a segment that overlaps it.
  if (own.stream !== '0' && list.includes('!')) {
    for (const [, id, ms, duration, age, stream] of list.matchAll(/(?:^|,)!([\w-]{1,64}):(\d{1,8}):(\d{1,8}):(\d{1,15}):([\da-f]{1,8})(?=,|$)/g)) {
      if (id !== title.id || stream !== own.stream || Number(age) > title.openMs + STREAM_LEAD_MS) continue;
      const start = Number(ms) / 1000;
      const length = Number(duration) / 1000;
      if (length > 0 && !breaks.some((cue) => !cue.exact && start < markEnd(cue.start, cue.length) && cue.start < markEnd(start, length))) {
        breaks.push({ start, length, exact: true });
      }
    }
  }
  return own.stream === '0' ? { videos, breaks, anonymous: true } : { videos, breaks };
}

/**
 * The ad on screen, or undefined when the stream does not settle it.
 *
 * - The server marked a break around this moment: all its ads, from where it starts. It holds too for
 *   a break entered by a seek and for one of several. A mark away from where the break was seen to
 *   begin is on another timeline, and is not used, unless a mark of this break was already right or
 *   it was told on the clock of the media itself: part of the break can have played, and
 *   an ad is told only as far as it arrived. Of two around this moment, the one that ends first
 *   counts.
 * - The player names the video on screen, and it is not the requested one: that is the ad.
 * - It does not, but the other videos of the stream add up to exactly what the timeline has beyond
 *   the video: those are its ads, all of them. One alone is the ad on screen. Several play in stream
 *   order in a break that opens the timeline; in a later break it is not known which one is on.
 */
export function findStreamedAd(
  { videos, breaks, anonymous }: StreamedMedia,
  title: string,
  playing: string | null,
  { extra, passed, atStart, start: seen, time, marked: onTimeline }: JoinedBreak,
): StreamedAd | undefined {
  let marked: MarkedBreak | undefined;
  for (const mark of breaks) {
    const { start, length, exact } = mark;
    if (time >= start && time < start + length && length <= Math.min(MAX_AD_SEC, extra + TOTAL_MARGIN_SEC) &&
        (exact || onTimeline || seen === null || Math.abs(start - seen) <= MARK_MARGIN_SEC) &&
        (!marked || start + length < marked.start + marked.length)) marked = mark;
  }
  if (marked) return marked;
  if (playing !== null && playing !== title) {
    let shortest = Infinity;
    for (const ad of videos) if (ad.id === playing && ad.length <= MAX_AD_SEC) shortest = Math.min(shortest, ad.length);
    return shortest < Infinity && shortest <= extra + TOTAL_MARGIN_SEC ? { length: shortest, id: playing, named: true } : undefined;
  }
  if (anonymous) return undefined;
  let total = 0;
  let count = 0;
  let next: StreamedVideo | undefined;
  for (const ad of videos) {
    if (ad.id === title || !(ad.length <= MAX_AD_SEC)) continue;
    if (count === passed) next = ad;
    count += 1;
    if (count > 1 && !atStart) return undefined;
    total += ad.length;
  }
  if (Math.abs(total - extra) > TOTAL_MARGIN_SEC) return undefined;
  return next && { length: next.length, id: next.id };
}
