import { describe, expect, it } from 'vitest';
import { StitchedAdSkipper } from '../../modules/playback/stitched-ad-skipper.js';
import { findStreamedAd, readStreamedMedia } from '../../modules/playback/streamed-ads.js';

const VIDEO = 600;
type Way = 'cue' | 'placed' | 'segments';

/** Numbers in [0, 1) that repeat for a seed. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/**
 * Plays a video with ads joined at random places, as a TV would: uneven time updates, a mark that
 * comes and goes late, jumps that land on an earlier frame, and segments that keep arriving.
 */
function play(seed: number, way: Way, untold = 0) {
  const next = random(seed);
  const ads: { start: number; end: number; first: number; last: number; told: boolean }[] = [];
  let added = 0;
  for (const place of [next() < 0.5 ? 0 : 20 + next() * 40, 150 + next() * 100, 400 + next() * 100]) {
    const first = place + added;
    const lengths = Array.from({ length: 1 + Math.floor(next() * 3) }, () => Math.round(6000 + next() * 24_000) / 1000);
    const last = first + lengths.reduce((sum, length) => sum + length, 0);
    for (const length of lengths) {
      ads.push({ start: place + added, end: place + added + length, first, last, told: next() >= untold });
      added += length;
    }
  }
  const duration = VIDEO + added;
  const classes = new Set<string>();
  const video = {
    duration, currentTime: 0, seeking: false, mediaKeys: null,
    closest: () => ({ classList: { contains: (name: string) => classes.has(name) } }),
  };
  const ms = (seconds: number) => Math.round(seconds * 1000);
  // What the native filter tells with the stream downloaded up to `until`.
  const told = (until: number): string => {
    const marks = ads.flatMap(({ start, end, first, last, told: known }) => {
      if (!known) return [];
      if (way === 'cue') return start === first && start <= until ? [`+${ms(start)}:${ms(last - start)}:0:1`] : [];
      if (way === 'placed') return start <= until ? [`=${ms(start)}:${ms(end - start)}:0:1`] : [];
      const seen = Math.min(end, until);
      return seen > start ? [`!title:${Math.ceil(start * 1000)}:${Math.floor(seen * 1000) - Math.ceil(start * 1000)}:0:1`] : [];
    });
    return JSON.stringify({ streamVideos: ['title:600000:0:1', ...marks].join(',') });
  };
  const skipper = new StitchedAdSkipper({
    isEnabled: () => false, isCounting: () => true, contentLength: () => VIDEO, holdSpeed: () => undefined,
    streamedAd: (_, at) => {
      const downloaded = Math.ceil((video.currentTime + 6) / 5) * 5;
      return findStreamedAd(readStreamedMedia(told(downloaded), { id: 'title', openMs: 1e6, recent: [] }), 'title', null, at);
    },
  });
  skipper.syncVideo(video as unknown as HTMLVideoElement);
  let watched = 0;
  /** Of ads the server told of. */
  let missed = 0;
  let lost = 0;
  let marked = false;
  while (video.currentTime < duration - 1) {
    const time = video.currentTime;
    const ad = ads.find(({ start, end }) => time >= start && time < end);
    const inside = ad !== undefined;
    // The mark follows the picture by one update at times.
    if (inside === marked || next() < 0.7) marked = inside;
    if (marked) classes.add('ad-showing'); else classes.delete('ad-showing');
    skipper.onTimeUpdate();
    if (video.currentTime !== time) {
      const target = video.currentTime;
      const passed = ads.reduce((sum, { start, end }) => sum + Math.max(0, Math.min(end, target) - Math.max(start, time)), 0);
      lost += target - time - passed;
      // The same target always lands on the same earlier frame.
      const early = random(ms(target));
      if (early() < 0.4) video.currentTime = Math.max(time + 0.1, target - early() * 4);
    } else {
      const step = 0.15 + next() * 0.2;
      if (inside) watched += step;
      if (ad?.told) missed += step;
      video.currentTime += step;
    }
  }
  return { ads: ads.length, watched, missed, lost, stats: skipper.jumpStats };
}

describe('ads joined to the video, over many random timelines', () => {
  it.each(['cue', 'placed', 'segments'] as const)('told by %s: none of the video is lost and little of each ad plays', (way) => {
    const failures: unknown[] = [];
    for (let seed = 1; seed <= 300; seed += 1) {
      const result = play(seed, way);
      if (result.lost > 0.05 || result.watched > result.ads * 4) failures.push({ seed, ...result });
    }
    expect(failures.slice(0, 5), `${failures.length} of 300`).toEqual([]);
  });

  it.each(['placed', 'segments'] as const)('told by %s with some ads left out: the others are still passed over', (way) => {
    const failures: unknown[] = [];
    for (let seed = 1; seed <= 300; seed += 1) {
      const result = play(seed, way, 0.3);
      if (result.lost > 0.05 || result.missed > result.ads * 4) failures.push({ seed, ...result });
    }
    expect(failures.slice(0, 5), `${failures.length} of 300`).toEqual([]);
  });
});
