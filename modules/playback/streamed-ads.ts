/**
 * Which ad plays inside the video, by what its stream declares.
 *
 * The server can join ads to the video in one stream. That stream names every video it carries with
 * its exact length, and the native filter notes them as they go by (`streamVideos`, read by
 * engine/content-filter/src/stream_videos.rs). This module only matches them with the ad on screen;
 * the jump and its checks are in stitched-ad-skipper.ts. See docs/adr/0008.
 *
 * Reading every stream costs a copy of the media, so it is asked for only after an ad played inside
 * a video and the player did not declare it, and kept for 30 days
 * from the last one.
 */

import { isRecord } from '../../core/validation/media-input.js';
import { type JoinedBreak, MAX_AD_SEC } from './stitched-ad-skipper.js';

/** Response option the packaged `!vf-stream-videos` rule is gated on. */
export const READ_STREAM_OPTION = 'ads.read-stream';
export const READ_STREAM_MS = 30 * 86_400_000;

export interface StreamedVideo {
  readonly id: string;
  /** Seconds. */
  readonly length: number;
}

/** How far the ads may add up from what the timeline has beyond the video: both ends are rounded. */
const TOTAL_MARGIN_SEC = 2;

/** The videos seen in the last `maxAgeMs`, in the order the stream brought them. */
export function readStreamedVideos(countersJson: string | undefined, maxAgeMs: number): StreamedVideo[] {
  let counters: unknown;
  try {
    counters = JSON.parse(countersJson || '{}');
  } catch {
    return [];
  }
  const list = isRecord(counters) ? counters['streamVideos'] : undefined;
  if (typeof list !== 'string') return [];
  return [...list.matchAll(/(?:^|,)([\w-]{1,64}):(\d{1,8}):(\d{1,15})(?=,|$)/g)]
    .filter((match) => Number(match[3]) <= maxAgeMs)
    .map((match) => ({ id: match[1] as string, length: Number(match[2]) / 1000 }));
}

/**
 * Seconds the ad on screen lasts, or undefined when the stream does not settle it.
 *
 * - The player names the video on screen, and it is not the requested one: that is the ad.
 * - It does not, but the other videos of the stream add up to exactly what the timeline has beyond
 *   the video: those are its ads, all of them. One alone is the ad on screen. Several play in stream
 *   order in a break that opens the timeline; in a later break it is not known which one is on.
 */
export function streamedAdLength(
  videos: readonly StreamedVideo[],
  title: string,
  playing: string | null,
  { extra, passed, atStart }: JoinedBreak,
): number | undefined {
  const ads = videos.filter(({ id, length }) => id !== title && length <= MAX_AD_SEC);
  if (playing !== null && playing !== title) {
    const lengths = ads.filter(({ id }) => id === playing).map(({ length }) => length);
    const shortest = Math.min(...lengths);
    return shortest <= extra + TOTAL_MARGIN_SEC ? shortest : undefined;
  }
  const total = ads.reduce((sum, { length }) => sum + length, 0);
  if (Math.abs(total - extra) > TOTAL_MARGIN_SEC || (ads.length > 1 && !atStart)) return undefined;
  return ads[passed]?.length;
}
