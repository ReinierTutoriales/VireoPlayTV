import { describe, expect, it } from 'vitest';
import {
  type JoinedBreak, StitchedAdSkipper, findAdStateElement, readAdClock, readStitchedAd, type StitchedAdProgress,
} from '../../modules/playback/stitched-ad-skipper.js';

import { findStreamedAd } from '../../modules/playback/streamed-ads.js';

class FakeRoot {
  public readonly classes = new Set<string>();
  public readonly classList = { contains: (name: string): boolean => this.classes.has(name) };
}

class FakeMedia {
  public muted = false;
  private rate = 1.5;
  public constructor(private readonly maxRate = 16) {}
  public get playbackRate(): number {
    return this.rate;
  }
  public set playbackRate(value: number) {
    if (value > this.maxRate) throw new Error('NotSupportedError');
    this.rate = value;
  }
}

function harness(options: { enabled?: boolean; maxRate?: number } = {}) {
  let enabled = options.enabled ?? true;
  const holds: boolean[] = [];
  let fire: (() => void) | null = null;
  let observing = 0;
  const skipper = new StitchedAdSkipper({
    isEnabled: () => enabled,
    holdSpeed: (held) => holds.push(held),
    createObserver: (callback) => {
      fire = callback;
      return { observe: () => { observing += 1; }, disconnect: () => { observing -= 1; } };
    },
  });
  const root = new FakeRoot();
  const media = new FakeMedia(options.maxRate);
  return {
    skipper, root, media, holds,
    showAd: (on: boolean) => { if (on) root.classes.add('ad-showing'); else root.classes.delete('ad-showing'); fire?.(); },
    setEnabled: (value: boolean) => { enabled = value; skipper.sync(); },
    observing: () => observing,
  };
}

describe('StitchedAdSkipper', () => {
  it('releases an applied ad rate when protection arrives late and leaves later player changes alone', () => {
    const h = harness();
    const media = Object.assign(h.media, { mediaKeys: null as MediaKeys | null });
    h.skipper.attach(media, h.root as unknown as Element);
    h.showAd(true);
    expect(media.playbackRate).toBe(4);
    media.mediaKeys = {} as MediaKeys;
    h.skipper.sync();
    expect(media.playbackRate).toBe(1.5);
    media.playbackRate = 1;
    h.showAd(false);
    expect(media.playbackRate).toBe(1);
    expect(media.muted).toBe(false);
  });

  it('recognizes a TV-only ancestor without selecting a different player', () => {
    const root = new FakeRoot();
    const video = { closest: (selector: string) =>
      selector === '#ytlr-player__player-container-player' ? root : null };
    expect(findAdStateElement(video as unknown as Element)).toBe(root);
  });

  it('restores the original state after the player resets a running ad', () => {
    const h = harness();
    h.skipper.attach(h.media, h.root as unknown as Element);
    h.showAd(true);
    h.media.muted = false;
    h.media.playbackRate = 1;
    h.skipper.attach(h.media, h.root as unknown as Element);
    expect(h.media.muted).toBe(true);
    expect(h.media.playbackRate).toBe(4);
    expect(h.observing()).toBe(1);
    h.showAd(false);
    expect(h.media.muted).toBe(false);
    expect(h.media.playbackRate).toBe(1.5);
    expect(h.holds).toEqual([true, false]);
  });

  it('mutes and fast-forwards only while the player shows an ad, then restores the user state', () => {
    const h = harness();
    h.skipper.attach(h.media, h.root as unknown as Element);
    expect(h.observing()).toBe(1);
    expect(h.media.playbackRate).toBe(1.5);

    h.showAd(true);
    expect(h.skipper.isActive()).toBe(true);
    expect(h.media.muted).toBe(true);
    expect(h.media.playbackRate).toBe(4);
    expect(h.holds).toEqual([true]);

    h.showAd(false);
    expect(h.skipper.isActive()).toBe(false);
    expect(h.media.muted).toBe(false);
    expect(h.media.playbackRate).toBe(1.5);
    expect(h.holds).toEqual([true, false]);
  });

  it('never requests more than the engine plays, even where the element accepts more', () => {
    const h = harness({ maxRate: 16 });
    h.skipper.attach(h.media, h.root as unknown as Element);
    h.showAd(true);
    expect(h.media.playbackRate).toBe(4);
  });

  it('falls back to the fastest rate the media element accepts', () => {
    const h = harness({ maxRate: 2 });
    h.skipper.attach(h.media, h.root as unknown as Element);
    h.showAd(true);
    expect(h.media.playbackRate).toBe(2);
  });

  it('keeps a user mute and holds no observer while FluxShield is off', () => {
    const h = harness({ enabled: false });
    h.media.muted = true;
    h.root.classes.add('ad-showing');
    h.skipper.attach(h.media, h.root as unknown as Element);
    expect(h.observing()).toBe(0);
    expect(h.skipper.isActive()).toBe(false);

    h.setEnabled(true);
    expect(h.observing()).toBe(1);
    expect(h.skipper.isActive()).toBe(true);
    h.setEnabled(false);
    expect(h.observing()).toBe(0);
    expect(h.media.muted).toBe(true);
    expect(h.media.playbackRate).toBe(1.5);
  });

  it('restores state and disconnects when the session ends mid-ad', () => {
    const h = harness();
    h.skipper.attach(h.media, h.root as unknown as Element);
    h.showAd(true);
    h.skipper.detach();
    expect(h.observing()).toBe(0);
    expect(h.media.muted).toBe(false);
    expect(h.media.playbackRate).toBe(1.5);
    expect(h.holds).toEqual([true, false]);
  });

  it('does nothing outside a player root', () => {
    const h = harness();
    h.skipper.attach(h.media, null);
    expect(h.observing()).toBe(0);
    expect(findAdStateElement(null)).toBeNull();
  });

  it('counts each ad break on screen once, with acceleration off and without touching playback', () => {
    let counting = true;
    let observers = 0;
    let reported = 0;
    const skipper = new StitchedAdSkipper({
      isEnabled: () => false,
      isCounting: () => counting,
      onAdBreak: () => { reported += 1; },
      holdSpeed: () => { throw new Error('the rate must stay with the player'); },
      createObserver: () => { observers += 1; return null; },
    });
    const root = new FakeRoot();
    const video = Object.assign(new FakeMedia(), { closest: () => root }) as unknown as HTMLVideoElement;
    const tick = (ad: boolean): void => {
      if (ad) root.classes.add('ad-showing'); else root.classes.delete('ad-showing');
      skipper.onTimeUpdate();
    };
    skipper.syncVideo(video);
    for (const ad of [false, true, true, false, true]) tick(ad);
    expect(skipper.adBreaksShown).toBe(2);
    // The same break goes on after the session is bound again.
    skipper.detach();
    skipper.syncVideo(video);
    tick(true);
    expect(skipper.adBreaksShown).toBe(2);
    tick(false);
    counting = false;
    tick(true);
    expect(skipper.adBreaksShown).toBe(2);
    expect([video.muted, video.playbackRate, observers]).toEqual([false, 1.5, 0]);
    expect(reported).toBe(2);
  });
});

describe('ads with a source of their own', () => {
  function player(source: Partial<HTMLVideoElement>, length: number | undefined = 600) {
    const root = new FakeRoot();
    let managed = false;
    const video = {
      duration: 30, currentTime: 0.2, seeking: false, mediaKeys: null, ...source, closest: () => root,
    } as unknown as HTMLVideoElement;
    const skipper = new StitchedAdSkipper({
      isEnabled: () => false,
      isCounting: () => true,
      contentLength: () => length,
      playerManaged: () => managed,
      holdSpeed: () => undefined,
    });
    skipper.syncVideo(video);
    root.classes.add('ad-showing');
    return { root, video, skipper, protect: () => { managed = true; } };
  }

  it('keeps a finite live window already playing when the mark precedes the separate ad', () => {
    const h = player({ duration: 60, currentTime: 10 }, Infinity);
    h.root.classes.delete('ad-showing');
    h.skipper.onTimeUpdate();
    h.root.classes.add('ad-showing');
    h.skipper.onTimeUpdate();
    expect(h.video.currentTime).toBe(10);
    Object.assign(h.video, { duration: 15, currentTime: 0 });
    h.skipper.onTimeUpdate();
    expect(h.video.currentTime).toBe(15);
  });

  it('distinguishes a shrinking live window from a replacement ad of equal length', () => {
    const h = player({ duration: 60, currentTime: 10, currentSrc: 'blob:live' }, Infinity);
    h.root.classes.delete('ad-showing');
    h.skipper.onTimeUpdate();
    h.root.classes.add('ad-showing');
    Object.assign(h.video, { duration: 55 });
    h.skipper.onTimeUpdate();
    expect(h.video.currentTime).toBe(10);
    Object.assign(h.video, { duration: 60, currentTime: 0, currentSrc: 'blob:ad' });
    h.skipper.onTimeUpdate();
    expect(h.video.currentTime).toBe(60);
    expect(h.skipper.endsAd(h.video)).toBe(true);
  });

  it('leaves a short live window seen only under the mark, and passes over the ad before it', () => {
    const run = (positions: [number, number][]) => {
      const h = player({}, Infinity);
      for (const [currentTime, duration] of positions) {
        Object.assign(h.video, { currentTime, duration });
        h.skipper.onTimeUpdate();
        if (h.video.currentTime !== currentTime) return h.video.currentTime;
      }
      return null;
    };
    // At its latest moment, growing from its start, and an ad.
    expect(run([[50, 60], [51, 60], [52, 60]])).toBeNull();
    expect(run([[0, 40], [0.5, 41], [1.2, 42], [2.1, 43], [3, 44]])).toBeNull();
    expect(run([[0.1, 15], [0.6, 15], [1.2, 15]])).toBe(15);
  });

  it('ends each ad of a break and leaves the video alone afterwards', () => {
    const h = player({});
    h.skipper.onTimeUpdate();
    expect(h.video.currentTime).toBe(30);
    expect(h.skipper.deferContentActions()).toBe(true);
    h.skipper.onTimeUpdate();
    Object.assign(h.video, { duration: 15, currentTime: 0 });
    h.skipper.onTimeUpdate();
    expect(h.video.currentTime).toBe(15);
    expect(h.skipper.adBreaksShown).toBe(1);
    expect(h.skipper.adsPassed).toBe(1);
    h.skipper.onTimeUpdate();
    expect(h.skipper.adsPassed).toBe(2);
    h.root.classes.delete('ad-showing');
    Object.assign(h.video, { duration: 600, currentTime: 4 });
    h.skipper.onTimeUpdate();
    expect(h.video.currentTime).toBe(4);
    expect(h.skipper.deferContentActions()).toBe(false);
  });

  it('records a refused assignment and a return after landing separately', () => {
    const h = player({});
    let time = 0;
    Object.defineProperty(h.video, 'currentTime', {
      get: () => time,
      set: (value: number) => {
        if (!time) throw new Error('seek refused');
        time = value;
      },
    });
    h.skipper.onTimeUpdate();
    time = 1;
    h.skipper.onTimeUpdate();
    h.skipper.onTimeUpdate();
    time = 2;
    h.protect();
    h.skipper.onTimeUpdate();
    expect(h.skipper.jumpStats).toEqual({ attempts: 2, confirmed: 1, unconfirmed: 1, returns: 1 });
    expect(h.skipper.adsPassed).toBe(0);
  });

  it('never jumps where the source can be the video', () => {
    const cases: [Partial<HTMLVideoElement>, number | undefined][] = [
      [{ duration: 600 }, 600], [{ duration: 100 }, 101], [{ duration: 130 }, 100],
      [{ duration: 30 }, undefined], [{ duration: NaN }, 600], [{ duration: Infinity }, 600], [{ duration: 400 }, 3000],
      [{ mediaKeys: {} as MediaKeys }, 600], [{ seeking: true }, 600],
    ];
    for (const [source, length] of cases) {
      const h = player(source, length);
      if (length === undefined) h.protect();
      h.skipper.onTimeUpdate();
      expect(h.video.currentTime).toBe(0.2);
    }
  });

  it('knows the ad by the other class of the player too', () => {
    const h = player({});
    h.root.classes.delete('ad-showing');
    h.root.classes.add('ad-interrupting');
    h.skipper.onTimeUpdate();
    expect([h.video.currentTime, h.skipper.adBreaksShown, h.skipper.adBreaksInsideVideo]).toEqual([30, 1, 0]);
  });

  it('gives up on a player that returns to its ad', () => {
    const h = player({});
    let jumps = 0;
    for (let i = 0; i < 20; i += 1) {
      h.video.currentTime = 1;
      h.skipper.onTimeUpdate();
      if (h.video.currentTime === 30) jumps += 1;
    }
    expect(jumps).toBe(6);
    expect(h.skipper.adsPassed).toBe(0);
  });
});

describe('ads joined to the video', () => {
  /** A 600-second video with two 15-second ads joined at 100 on the element's timeline. */
  function joined(options: { length?: number; duration?: number; lag?: number; protectedMedia?: boolean } = {}) {
    const root = new FakeRoot();
    const ads = [{ start: 100, length: 15 }, { start: 115, length: 15 }];
    const adAt = (time: number) => ads.find((ad) => time >= ad.start && time < ad.start + ad.length);
    const video = {
      duration: options.duration ?? 630, currentTime: 100, seeking: false,
      mediaKeys: options.protectedMedia ? {} : null, closest: () => root,
    };
    const jumps: [number, number][] = [];
    let report: StitchedAdProgress | undefined;
    let stale = 0;
    let reads = 0;
    const inside: number[] = [];
    const skipper = new StitchedAdSkipper({
      isEnabled: () => false,
      isCounting: () => true,
      contentLength: () => 'length' in options ? options.length : 600,
      stitchedAd: () => { reads += 1; return report; },
      onInsideBreak: (_, length) => { inside.push(length); },
      holdSpeed: () => undefined,
    });
    skipper.syncVideo(video as unknown as HTMLVideoElement);
    const play = (seconds: number): void => {
      for (let i = 0; i < seconds * 4; i += 1) {
        const ad = adAt(video.currentTime);
        if (stale > 0) stale -= 1;
        else report = ad && { position: video.currentTime - ad.start, length: ad.length };
        // The class goes away with the report.
        if (report) root.classes.add('ad-showing'); else root.classes.delete('ad-showing');
        const before = video.currentTime;
        skipper.onTimeUpdate();
        if (video.currentTime !== before) {
          jumps.push([before, video.currentTime]);
          stale = options.lag ?? 0;
        }
        video.currentTime += 0.25;
      }
    };
    return { video, jumps, play, skipper, inside, reads: () => reads };
  }

  it('passes over each ad after a second and lands where the video goes on', () => {
    const h = joined();
    h.play(10);
    expect(h.jumps).toEqual([[101, 115], [116.25, 130]]);
  });

  it('loses no video when the player report stays behind after a jump', () => {
    const h = joined({ lag: 12 });
    h.play(20);
    expect(h.jumps.length).toBeGreaterThan(0);
    expect(Math.max(...h.jumps.map(([, to]) => to))).toBeLessThanOrEqual(130);
  });

  it('lets the ad play when the video length is unknown, the ad is outside the timeline, or it is protected', () => {
    for (const options of [{ length: undefined }, { duration: 600 }, { duration: Infinity }, { length: 18 },
      { protectedMedia: true }] as Parameters<typeof joined>[0][]) {
      const h = joined(options);
      h.play(10);
      expect(h.jumps).toEqual([]);
    }
  });

  it('counts a break inside the video only once it has played there', () => {
    const inside = joined({ duration: 600 });
    inside.play(0.75);
    expect(inside.skipper.adBreaksInsideVideo).toBe(0);
    inside.play(10);
    expect(inside.skipper.adBreaksInsideVideo).toBe(1);
    expect(inside.inside).toEqual([600]);
    // A protected video is counted and never jumped.
    const locked = joined({ protectedMedia: true });
    locked.play(10);
    expect([locked.skipper.adBreaksInsideVideo, locked.jumps.length]).toEqual([1, 0]);
  });

  it('asks the player nothing while no ad shows', () => {
    const h = joined();
    h.video.currentTime = 200;
    h.play(5);
    expect(h.reads()).toBe(0);
  });

  it('reads a joined ad only from a complete player report', () => {
    const progress = { current: 3, duration: 15, loaded: 15 };
    expect(readStitchedAd({ debug_info: 'SSAP, AD, 1 of 2' }, progress)).toEqual({ position: 3, length: 15 });
    for (const [stats, value] of [
      [{ debug_info: 'SSAP, CONTENT' }, progress], [{}, progress], [undefined, progress],
      [{ debug_info: 'SSAP, AD' }, undefined], [{ debug_info: 'SSAP, AD' }, { current: 20, duration: 15 }],
      [{ debug_info: 'SSAP, AD' }, { current: NaN, duration: 15 }], [{ debug_info: 'SSAP, AD' }, { current: 0, duration: 0 }],
    ]) expect(readStitchedAd(stats, value)).toBeUndefined();
  });
});

describe('ads that only the stream declares', () => {
  /** A 600 s video with `ads` joined at `at`; the player only marks them. */
  function session(at: number, ads: number[], options: { from?: number; late?: number; protectedMedia?: boolean; marked?: boolean; keepsMark?: number; marks?: { start: number; length: number; exact: boolean }[]; sameId?: boolean; named?: boolean; rate?: number } = {}) {
    const total = ads.reduce((sum, ad) => sum + ad, 0);
    const root = new FakeRoot();
    const video = {
      duration: 600 + total, currentTime: options.from ?? Math.max(0, at - 5), seeking: false,
      mediaKeys: options.protectedMedia ? {} : null, closest: () => root, playbackRate: options.rate ?? 1,
    };
    const jumps: [number, number][] = [];
    const asked: JoinedBreak[] = [];
    const skipper = new StitchedAdSkipper({
      isEnabled: () => false,
      isCounting: () => true,
      contentLength: () => 600,
      streamedAd: (_, info) => { asked.push(info); 
        if (options.marks) return findStreamedAd({ videos: [], breaks: options.marks }, 'title', null, info);
        if (options.marked) return info.time >= at && info.time < at + total ? { start: at, length: total } : ads[0] ? { length: ads[0] } : undefined;
        const length = ads[options.keepsMark ? 0 : info.passed];
        return length === undefined ? undefined : { length, ...(options.sameId || options.named ? { id: 'A', named: Boolean(options.named) } : {}) };
      },
      holdSpeed: () => undefined,
    });
    skipper.syncVideo(video as unknown as HTMLVideoElement);
    const play = (seconds: number): void => {
      for (let i = 0; i < seconds * 4; i += 1) {
        const marked = video.currentTime >= at + (options.late ?? 0) && video.currentTime < at + total + (options.keepsMark ?? 0);
        if (marked) root.classes.add('ad-showing'); else root.classes.delete('ad-showing');
        const before = video.currentTime;
        skipper.onTimeUpdate();
        if (video.currentTime !== before) jumps.push([before, video.currentTime]);
        video.currentTime += 0.25 * video.playbackRate;
      }
    };
    return { video, jumps, asked, play, skipper, end: at + total };
  }

  it.each([true, false])('retries an ignored seek before consuming the id (video clock: %s)', (clock) => {
    const root = new FakeRoot();
    root.classes.add('ad-showing');
    const video = { duration: 615, currentTime: 0, closest: () => root };
    const skipper = new StitchedAdSkipper({
      isEnabled: () => false, isCounting: () => true, contentLength: () => 600,
      stitchedAd: () => clock ? { position: video.currentTime, length: video.duration } : undefined,
      streamedAd: () => ({ id: 'A', named: true, length: 15 }),
      holdSpeed: () => undefined,
    });
    skipper.syncVideo(video as unknown as HTMLVideoElement);
    const tick = (time: number) => {
      video.currentTime = time;
      skipper.onTimeUpdate();
      return video.currentTime;
    };
    expect([tick(0), tick(1)]).toEqual([0, 15]);
    expect([tick(1.25), tick(2.25)]).toEqual([1.25, 15]);
    tick(15);
    expect(skipper.jumpStats).toEqual({ attempts: 2, confirmed: 1, unconfirmed: 1, returns: 0 });
  });

  it('requires a fresh identity after landing even with another 15 seconds elsewhere', () => {
    const root = new FakeRoot();
    root.classes.add('ad-showing');
    const video = { duration: 630, currentTime: 0, closest: () => root };
    let playing = 'A';
    const media = { videos: ['A', 'B'].map((id) => ({ id, length: 15 })), breaks: [] };
    const skipper = new StitchedAdSkipper({
      isEnabled: () => false, isCounting: () => true, contentLength: () => 600,
      streamedAd: (_, at) => findStreamedAd(media, 'title', playing, at),
      holdSpeed: () => undefined,
    });
    skipper.syncVideo(video as unknown as HTMLVideoElement);
    const tick = (time: number) => {
      video.currentTime = time;
      skipper.onTimeUpdate();
      return video.currentTime;
    };
    expect([tick(0), tick(1), tick(15), tick(16)]).toEqual([0, 15, 15, 16]);
    playing = 'title';
    expect([tick(17), tick(18)]).toEqual([17, 18]);
    playing = 'B';
    expect([tick(19), tick(20)]).toEqual([19, 30]);
    tick(30);
    expect(skipper.adsPassed).toBe(2);
  });

  it('passes over an ad in the middle and never lands past its end', () => {
    for (const late of [0, 0.25]) {
      const h = session(100, [15], { late });
      h.play(20);
      expect(h.jumps).toHaveLength(1);
      expect(h.jumps[0]?.[1]).toBeLessThanOrEqual(h.end);
      expect(h.jumps[0]?.[1]).toBeGreaterThanOrEqual(h.end - 0.5);
      expect(h.asked[0]).toMatchObject({ extra: 15, passed: 0, atStart: false, start: 99.5 + late });
      expect(h.skipper.adsPassed).toBe(1);
    }
  });

  it('passes over each ad of a break that opens the video', () => {
    const h = session(0, [15, 6]);
    h.play(12);
    expect(h.jumps.map(([, to]) => to)).toEqual([15, 21]);
  });

  it('passes over a whole break the server marked, entered by a seek, and lands at its end', () => {
    const h = session(100, [15, 20], { from: 90, marked: true });
    h.play(1);
    h.video.currentTime = 105;
    h.play(20);
    expect(h.jumps).toEqual([[106, 135]]);
  });

  it('passes over the next ad when the first position after the jump is an earlier frame', () => {
    const h = session(0, [15, 6]);
    while (h.jumps.length === 0) h.play(0.25);
    h.video.currentTime = 13.5;
    h.play(12);
    expect(h.jumps.map(([, to]) => to)).toEqual([15, 21]);
    expect(h.skipper.jumpStats).toEqual({ attempts: 2, confirmed: 2, unconfirmed: 0, returns: 0 });
  });

  it('counts an ad with its own source as passed when the player changes the source at once', () => {
    const root = new FakeRoot();
    root.classes.add('ad-showing');
    const video = { duration: 30, currentTime: 2, seeking: false, mediaKeys: null, closest: () => root };
    const skipper = new StitchedAdSkipper({ isEnabled: () => false, isCounting: () => true, contentLength: () => 600, holdSpeed: () => undefined });
    skipper.syncVideo(video as unknown as HTMLVideoElement);
    skipper.onTimeUpdate();
    expect(video.currentTime).toBe(30);
    root.classes.delete('ad-showing');
    Object.assign(video, { duration: 600, currentTime: 0.2 });
    skipper.onTimeUpdate();
    expect(skipper.adsPassed).toBe(1);
  });

  it('passes over the next ad when the jump lands well before its target', () => {
    const h = session(0, [15, 6]);
    h.play(2);
    expect(h.jumps[0]?.[1]).toBe(15);
    h.video.currentTime = 13;
    h.play(12);
    expect(h.jumps.map(([, to]) => to)).toEqual([15, 21]);
  });

  it('asks once for the end of a marked ad when the player lands before it, and passes the next one', () => {
    const h = session(0, [15, 6], { marks: [{ start: 0, length: 15, exact: true }, { start: 15, length: 6, exact: true }] });
    while (h.jumps.length === 0) h.play(0.25);
    h.video.currentTime = 11;
    h.play(20);
    expect(h.jumps.map(([, to]) => to)).toEqual([15, 21]);
    expect(h.skipper.adsPassed).toBe(2);
  });

  it('passes over each of two clips of the same ad', () => {
    const h = session(0, [15, 15], { sameId: true });
    h.play(12);
    expect(h.jumps.map(([, to]) => to)).toEqual([15, 30]);
  });

  it('passes over an ad the player names after a seek inside it, never past its end', () => {
    const h = session(100, [60], { from: 90, named: true });
    h.play(10.5);
    h.video.currentTime = 130;
    h.play(20);
    expect(h.jumps).toHaveLength(1);
    expect(h.jumps[0]?.[1]).toBeGreaterThan(159);
    expect(h.jumps[0]?.[1]).toBeLessThanOrEqual(h.end);
  });

  it('knows where a break begins at four times the speed', () => {
    const h = session(100, [15, 20], { from: 90, marked: true, rate: 4 });
    h.play(10);
    expect(h.jumps).toHaveLength(1);
    expect(h.jumps[0]?.[1]).toBe(135);
    expect(h.skipper.jumpStats).toEqual({ attempts: 1, confirmed: 1, unconfirmed: 0, returns: 0 });
  });

  it('jumps nothing of the video when the player keeps its mark after the ads', () => {
    for (const marked of [true, false]) {
      const h = session(100, [15], { marked, keepsMark: 10 });
      h.play(20);
      expect(h.jumps).toHaveLength(1);
      expect(h.jumps[0]?.[1]).toBeLessThanOrEqual(h.end);
    }
  });

  it('leaves an ad entered by a seek that nothing places on the timeline', () => {
    const h = session(100, [15], { from: 90 });
    h.play(1);
    h.video.currentTime = 105;
    h.play(20);
    expect(h.jumps).toEqual([]);
    expect(h.asked.every(({ start }) => start === null)).toBe(true);
  });

  it('passes over a marked break entered by a seek from an earlier one', () => {
    const root = new FakeRoot();
    root.classes.add('ad-showing');
    const video = { duration: 634, currentTime: 0, closest: () => root };
    const media = { videos: [], breaks: [{ start: 0, length: 19 }, { start: 29, length: 15 }] };
    const skipper = new StitchedAdSkipper({
      isEnabled: () => false, isCounting: () => true, contentLength: () => 600,
      streamedAd: (_, at) => findStreamedAd(media, 'title', null, at),
      holdSpeed: () => undefined,
    });
    skipper.syncVideo(video as unknown as HTMLVideoElement);
    const positions = [0, 0.5, 31, 31.5, 32].map((time) => {
      video.currentTime = time;
      skipper.onTimeUpdate();
      return video.currentTime;
    });
    expect(positions).toEqual([0, 0.5, 31, 31.5, 44]);
  });

  it('finds the start again when the viewer goes back before the ad', () => {
    const h = session(100, [15], { from: 90 });
    h.play(1);
    h.video.currentTime = 105;
    h.play(3);
    h.video.currentTime = 98;
    h.play(10);
    expect(h.jumps).toHaveLength(1);
    expect(h.jumps[0]?.[1]).toBeLessThanOrEqual(h.end);
  });

  it('asks for nothing on a video with no ad in its timeline, and jumps nothing protected', () => {
    const plain = session(100, []);
    plain.video.closest = () => ({ classList: { contains: (name: string) => name === 'ad-showing' } }) as never;
    plain.skipper.syncVideo(plain.video as unknown as HTMLVideoElement);
    plain.play(10);
    expect(plain.asked).toEqual([]);
    const drm = session(100, [15], { protectedMedia: true });
    drm.play(30);
    expect(drm.jumps).toEqual([]);
  });

  it('reads the clock of the ad only while the player says one plays', () => {
    expect(readAdClock(1, 3, 15)).toEqual({ position: 3, length: 15 });
    for (const [state, current, duration] of [[2, 3, 15], [undefined, 3, 15], [1, 16, 15], [1, 0, 0], [1, NaN, 15], [1, '3', 15]]) {
      expect(readAdClock(state, current, duration)).toBeUndefined();
    }
  });
});
