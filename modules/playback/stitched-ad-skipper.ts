/**
 * FluxShield, for the ads that still reach the player.
 *
 * 1. Always, with FluxShield on: an ad that plays from its own source is taken to its end, so the
 *    player goes on with the video. See `endAd` for what tells it from the video itself.
 * 2. Always too: an ad joined to the video's own timeline is passed over when the player declares it
 *    and gives its position and length, or when the stream itself does: it marks the break, or it
 *    gives the ad's length and the break was seen from its start. See `passStitchedAd`; without either the ad plays.
 * 3. "Speed up remaining ads", off by default: plays the ad muted at the engine's top speed. It
 *    covers what the two jumps leave.
 *
 * Native blocking stays enabled. Ads stitched into the stream cannot be
 * pruned from a response. The TV player marks its root element with `ad-showing` or `ad-interrupting` while an ad plays.
 * Only while one of them is present, this module mutes the video and plays it at the fastest rate the
 * engine actually plays unless playback is protected. It then restores the user's mute state and lets FluxSpeed reapply its
 * rate. It observes one attribute of one element, and only while `isEnabled` holds (FluxShield and
 * the option both on). It never touches content outside an ad.
 *
 * Separately, and with the option on or off, it counts the ad breaks the player showed, from the
 * time updates the session already receives.
 */

import { isRecord } from '../../core/validation/media-input.js';

/**
 * Rates tried in order; the first one the media element keeps is used. Cobalt's Blink accepts up
 * to 16, but its Starboard player clamps every rate to 4 (`PlayerWorker::SetPlaybackRate`,
 * `kMaximumPlaybackRate`, starboard/shared/starboard/player/player_worker.h at 5b112bd). A
 * higher request would play at 4 while the page reads a rate the video never runs at.
 */
const AD_RATES = [4, 2] as const;

export interface StitchedAdMedia {
  muted: boolean;
  playbackRate: number;
  readonly mediaKeys?: MediaKeys | null;
}

export interface StitchedAdSkipperDeps {
  /** FluxShield and "Speed up remaining ads" both on; the skipper acts only while it returns true. */
  readonly isEnabled: () => boolean;
  /** FluxShield on: ad breaks that reach the screen are counted. */
  readonly isCounting?: () => boolean;
  /** Runs once per counted break, when it reaches the screen. */
  readonly onAdBreak?: () => void;
  /** Runs once per break, when its ad has played a second inside the video's own source. */
  readonly onInsideBreak?: (video: HTMLVideoElement, contentLength: number) => void;
  /** Protected titles keep the player rate even during an ad. */
  readonly playerManaged?: () => boolean;
  /** Seconds the requested video lasts, from its own metadata; undefined while unknown. */
  readonly contentLength?: () => number | undefined;
  /** The joined ad the player declares now; read only while an ad shows. */
  readonly stitchedAd?: (video: HTMLVideoElement, contentLength: number) => StitchedAdProgress | undefined;
  /** The joined ad on screen, as the stream declares it; read only without `stitchedAd`. */
  readonly streamedAd?: (video: HTMLVideoElement, at: JoinedBreak) => StreamedAd | undefined;
  /** Asks FluxSpeed to stop managing the rate (true) or to reapply it (false). */
  readonly holdSpeed: (held: boolean) => void;
  readonly createObserver?: (callback: () => void) => Pick<MutationObserver, 'observe' | 'disconnect'> | null;
}

/** Where the player is inside an ad joined to the video, in seconds. */
export interface StitchedAdProgress {
  readonly position: number;
  readonly length: number;
  /** The server marked it as a whole break, with every ad in it. */
  readonly marked?: boolean;
  readonly id?: string;
  readonly named?: boolean;
}

/** What the skipper knows about a break inside the video's own source. */
export interface JoinedBreak {
  /** Seconds the timeline has beyond the video: every ad joined to it. */
  readonly extra: number;
  /** Joined ads already passed in this break. */
  readonly passed: number;
  /** The break opened the timeline. */
  readonly atStart: boolean;
  /** Where the break was seen to begin on the timeline, never later than it does; null when it was not. */
  readonly start: number | null;
  /** The moment on screen, on the same timeline. */
  readonly time: number;
  /** The last ad passed in this break was where the server marked it. */
  readonly marked?: boolean;
}

/** What a stream declares about the ad on screen, in seconds. */
export interface StreamedAd {
  readonly id?: string;
  readonly named?: boolean;
  readonly length: number;
  /** Where the server marked the whole break; without it, `length` is one ad that began where it was seen. */
  readonly start?: number;
}

const STITCHED_AD_MARK = 'SSAP, AD';

/** Reads the joined ad from the player's own report, or undefined when it declares none. */
export function readStitchedAd(stats: unknown, progress: unknown): StitchedAdProgress | undefined {
  if (!isRecord(stats) || !isRecord(progress)) return undefined;
  const mark = stats['debug_info'];
  if (typeof mark !== 'string' || !mark.startsWith(STITCHED_AD_MARK)) return undefined;
  const { current, duration } = progress;
  if (typeof current !== 'number' || typeof duration !== 'number' ||
      !(current >= 0 && duration > 0 && current <= duration)) return undefined;
  return { position: current, length: duration };
}

/**
 * Reads the ad from the player's own clock for ads, which some players keep apart from the video's.
 * A player that ignores the kind of clock answers with the video's own length, too long for an ad.
 */
export function readAdClock(state: unknown, current: unknown, duration: unknown): StitchedAdProgress | undefined {
  return state === 1 && typeof current === 'number' && typeof duration === 'number' &&
    current >= 0 && duration > 0 && current <= duration ? { position: current, length: duration } : undefined;
}

/** The longest source taken for an ad. */
export const MAX_AD_SEC = 180;
/** How much shorter than the video a source must be to be an ad; lengths are rounded to seconds. */
const AD_LENGTH_MARGIN_SEC = 5;
/** Jumps in one break that take it no further. A player that refuses them keeps its ad instead of a loop. */
const MAX_AD_JUMPS = 6;
/** Jumps to one place. The frames the decoder can start from do not change from one to the next. */
const MAX_SAME_JUMPS = 2;
/** Playback that must confirm where a joined ad starts, and how far its two readings may differ. */
const STITCHED_CONFIRM_SEC = 1;
const STITCHED_DRIFT_SEC = 0.5;
/** Shortest addition to the timeline taken for a joined ad; lengths are rounded to seconds. */
export const MIN_JOINED_SEC = 3;
/** How far before its target a jump can land, on an earlier frame the decoder can start from. */
const MAX_SHORT_LANDING_SEC = 5;
/** Longest step between two time updates that still shows where a break began, at normal speed. */
const MAX_STEP_SEC = 1;

/** The same step at the speed of `video`: at 4x a quarter of a second of playback moves it a whole one. */
function longestStep(video: HTMLVideoElement): number {
  return MAX_STEP_SEC * Math.max(1, video.playbackRate || 1);
}

export const TV_PLAYER_ELEMENT_ID = 'ytlr-player__player-container-player';

/** The player root that carries the `ad-showing` class, or null outside the player. */
export function findAdStateElement(video: Element | null | undefined): Element | null {
  return video?.closest?.('.html5-video-player') ?? video?.closest?.('#' + TV_PLAYER_ELEMENT_ID) ?? null;
}

/** The player marks its root with either class while an ad is on screen. */
export function showsAd(root: Element | null | undefined): boolean {
  const classes = root?.classList;
  return (classes?.contains('ad-showing') || classes?.contains('ad-interrupting')) ?? false;
}

/** Some players answer an ad clock query with the main timeline. Keep other sources available. */
export function usableAd(ad: StitchedAdProgress | undefined, duration: number, contentLength: number): StitchedAdProgress | undefined {
  return ad && ad.length > 0 && ad.length <= MAX_AD_SEC && ad.length < contentLength - AD_LENGTH_MARGIN_SEC &&
    duration >= contentLength + ad.length - AD_LENGTH_MARGIN_SEC ? ad : undefined;
}

export class StitchedAdSkipper {
  private media: StitchedAdMedia | null = null;
  private root: Element | null = null;
  private observer: Pick<MutationObserver, 'observe' | 'disconnect'> | null = null;
  private awaitingContentTime = false;
  private countedRoot: Element | null = null;
  private countedVideo: HTMLVideoElement | null = null;
  private jumps = 0;
  /** The furthest place a jump of this break reached. */
  private furthest = 0;
  private stitched: { id: string | undefined; start: number; length: number; seenAt: number } | null = null;
  // A visible break can span bindings, but its timeline belongs to one session.
  private adOnScreen = false;
  private adDuration: number | null = null;
  /** Length of the source that already showed the video itself in this session. */
  private videoDuration: number | null = null;
  private liveSource: string | null = null;
  /** The ad on screen is part of the video's own source. */
  private joined = false;
  private breaks = 0;
  /** Breaks that played on a source as long as the video or longer: the ad came inside it. */
  private insideVideo = 0;
  /** Where this break began on that source; null until it plays there. */
  private insideFrom: number | null = null;
  private insideCounted = false;
  /**
   * The time update before the last one that showed the video itself; consumed by the break that
   * follows it. The mark can come one update after its ad, so the last one can already be the ad's.
   */
  private lastPlain: { time: number; next: number; duration: number } | null = null;
  /** Where the ad on screen starts on the timeline, never later than it does; null while unknown. */
  private joinedFrom: { start: number | null; duration: number; atStart: boolean; floor?: number; at: number; sought?: boolean } | null = null;
  private joinedPassed = 0;
  /** Seconds of ads passed in this break, and whether the server marked the last ones as all of it. */
  private joinedSeconds = 0;
  private markedPassed = false;
  private namedPassed = false;
  private readonly consumed = new Set<string>();
  private pending: { end: number; duration: number; from: number; ad: StitchedAdProgress | undefined } | null = null;
  private passed = 0;
  private attempted = 0;
  private missed = 0;
  private reverted = 0;
  /** Where the last jump landed, and where it was sent. */
  private landing: { at: number; end: number } | null = null;
  /** The end last asked for in this break, and how often. */
  private tried: { end: number; times: number } | null = null;
  /** The source under the mark before any video of a live broadcast was seen. */
  private unproven: { source: string; duration: number; time: number } | null = null;
  private saved: { muted: boolean; rate: number; applied?: number } | null = null;

  public constructor(private readonly deps: StitchedAdSkipperDeps) {}

  /** Recheck the live container on binding or preference changes, including a reused video. */
  public syncVideo(video: HTMLVideoElement | null): void {
    if (video !== this.countedVideo) this.forgetSession();
    const root = findAdStateElement(video);
    if (video && this.deps.isEnabled()) this.attach(video, root);
    else this.stopWatching();
    this.countedRoot = root;
    this.countedVideo = video;
  }

  /** Starts watching the player root of a new playback session; detaches the previous one. */
  public attach(media: StitchedAdMedia, root: Element | null): void {
    if (this.media === media && this.root === root) {
      this.sync();
      return;
    }
    this.stopWatching();
    if (!root) return;
    this.media = media;
    this.root = root;
    this.sync();
  }

  /** Re-evaluates after a settings change (FluxShield turned on or off). */
  public sync(): void {
    const enabled = this.media !== null && this.root !== null && this.deps.isEnabled();
    if (enabled && !this.observer) {
      this.observer = this.createObserver();
      this.observer?.observe(this.root as Element, { attributes: true, attributeFilter: ['class'] });
    } else if (!enabled && this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    const showing = enabled && showsAd(this.root);
    if (showing) this.applyAdState();
    else if (this.saved) this.stop();
  }

  public detach(): void {
    this.stopWatching();
    this.countedRoot = null;
    this.countedVideo = null;
    this.forgetSession();
  }

  public changeTitle(): void {
    this.adOnScreen = false;
    this.insideFrom = null;
    this.insideCounted = false;
    this.forgetSession();
  }

  private forgetSession(): void {
    if (this.pending) this.missed += 1;
    this.pending = null;
    this.videoDuration = null;
    this.liveSource = null;
    this.lastPlain = null;
    this.resetBreak();
  }

  private resetBreak(): void {
    this.landing = null;
    this.tried = null;
    this.unproven = null;
    this.namedPassed = false;
    this.consumed.clear();
    this.adDuration = null;
    this.jumps = 0;
    this.furthest = 0;
    this.stitched = null;
    this.joined = false;
    this.joinedFrom = null;
    this.restartJoined();
  }

  private restartJoined(): void {
    this.joinedPassed = 0;
    this.joinedSeconds = 0;
    this.markedPassed = false;
  }

  private stopWatching(): void {
    if (this.saved) this.stop();
    this.observer?.disconnect();
    this.observer = null;
    this.awaitingContentTime = false;
    this.media = null;
    this.root = null;
  }

  /**
   * Whether the element may still hold an ad's time and length, not the video's: from the mark until
   * the first time update of the video. Restoring the speed, or a `playing` event right after the
   * mark goes, still reports the ad's last position.
   */
  public deferContentActions(): boolean {
    return this.isActive() || this.awaitingContentTime || this.jumps > 0 || this.adDuration !== null ||
      showsAd(this.countedRoot);
  }

  /**
   * Whether the source of `video` that just ended is an ad, so the video itself goes on. The player
   * can drop the mark before the end is reported; until time passes without it, the ad still counts.
   * An ad joined to the video ends with it: that end is the video's.
   */
  public endsAd(video: HTMLVideoElement): boolean {
    const root = findAdStateElement(video);
    const showing = showsAd(root);
    if (!showing && (video !== this.countedVideo || this.adDuration !== video.duration)) return false;
    // The mark can stay, or an undeclared ad can be the last part, on the source that showed the video.
    if (video === this.countedVideo && this.isContentSource(video)) return false;
    // A mark that never went away hides the video's own time; its length still tells it from an ad.
    const length = this.deps.contentLength?.() ?? 0;
    if (length > MAX_AD_SEC && video.duration >= length - AD_LENGTH_MARGIN_SEC) return false;
    return !this.joined && this.joinedAd(video, length) === undefined;
  }

  private isContentSource(video: HTMLVideoElement): boolean {
    if (this.liveSource === null) return video.duration === this.videoDuration;
    // A live window can shrink or grow before the separate ad replaces it.
    if (this.liveSource && video.currentSrc) return video.currentSrc === this.liveSource;
    return this.videoDuration !== null && video.duration >= this.videoDuration;
  }

  public onTimeUpdate(): void {
    const video = this.countedVideo;
    const showing = showsAd(this.countedRoot);
    if (video && !video.seeking) this.checkLanding(video, showing);
    // The last timeupdate can follow removal of the mark but precede seeked and ended.
    // Keep the break through that update only on the same separate ad timeline.
    if (!showing && video && !this.joined && this.adDuration === video.duration &&
        (video.ended || (this.jumps > 0 && video.currentTime >= video.duration))) return;
    const began = showing && !this.adOnScreen;
    this.adOnScreen = showing;
    if (!this.isActive()) this.awaitingContentTime = false;
    if (!showing || !video) {
      if (this.adDuration !== null) this.resetBreak();
      this.notePlain(video);
      if (video && !video.seeking && (video.duration !== this.videoDuration ||
          (this.liveSource !== null && video.currentSrc !== this.liveSource))) {
        const length = this.deps.contentLength?.() ?? 0;
        const liveWindow = length === Infinity && video.currentTime > 0;
        this.liveSource = liveWindow ? video.currentSrc || '' : null;
        this.videoDuration = liveWindow || (length > 0 && video.duration >= length - AD_LENGTH_MARGIN_SEC) ? video.duration : null;
      }
      return;
    }
    this.adDuration = video.duration;
    if (!this.deps.isCounting?.()) return;
    if (began) {
      this.breaks += 1;
      this.insideFrom = null;
      this.insideCounted = false;
      this.deps.onAdBreak?.();
    }
    this.endAd(video);
  }

  /**
   * Takes an ad to its end. Only a source clearly shorter than the video, as the video's own
   * metadata gives it, is an ad with a source of its own. A source as long as the video, or
   * longer, can be the video with the ad inside: a jump there would skip the video.
   */
  private endAd(video: HTMLVideoElement): void {
    const { duration, currentTime } = video;
    const length = this.deps.contentLength?.() ?? 0;
    // Counting only reads, so protected videos count too; they are never jumped.
    if (!video.seeking && length > 0 && duration >= length - AD_LENGTH_MARGIN_SEC) {
      this.countInside(video, length);
      this.locateBreak(video);
    }
    this.lastPlain = null;
    if (video.mediaKeys || this.deps.playerManaged?.() || this.jumps >= MAX_AD_JUMPS) return;
    if (video.seeking) {
      this.stitched = null;
      return;
    }
    if (!(duration > 0 && duration <= MAX_AD_SEC && duration < length - AD_LENGTH_MARGIN_SEC)) {
      this.passStitchedAd(video, length);
      return;
    }
    if (length === Infinity && (this.isContentSource(video) || !this.isAdBeforeLive(video))) return;
    this.joined = false;
    if (duration - currentTime < 1) return;
    this.jump(video, duration);
  }

  /**
   * A short window of a live broadcast looks like an ad while the mark is on. Once the broadcast was
   * seen, any other source is the ad. Before that, an ad begins at its start and keeps its length,
   * and a window opens at its latest moment or grows.
   */
  private isAdBeforeLive(video: HTMLVideoElement): boolean {
    const { duration, currentTime: time, currentSrc: source } = video;
    if (this.liveSource !== null) return this.liveSource !== '' || time < longestStep(video);
    const known = this.unproven;
    if (!known || known.source !== source || known.duration !== duration || time < known.time) {
      this.unproven = { source, duration, time };
      return false;
    }
    return known.time < longestStep(video) && time - known.time >= STITCHED_CONFIRM_SEC;
  }

  private jump(video: HTMLVideoElement, end: number, ad?: StitchedAdProgress): void {
    this.jumps += 1;
    this.attempted += 1;
    this.pending = { end, duration: video.duration, from: video.currentTime, ad };
    try {
      video.currentTime = end;
    } catch {
      this.pending = null;
      this.missed += 1;
    }
  }

  /** A seek request alone says nothing about where playback resumed. */
  private checkLanding(video: HTMLVideoElement, showing: boolean): void {
    const pending = this.pending;
    if (pending) {
      this.pending = null;
      const { currentTime: time, duration } = video;
      const step = longestStep(video);
      const landed = duration === pending.duration && time <= pending.end + step &&
        (time >= pending.end - STITCHED_DRIFT_SEC ||
          (time > pending.from + step && time >= pending.end - MAX_SHORT_LANDING_SEC));
      if (!pending.ad && duration !== pending.duration) {
        // The ad had a source of its own and the player already left it.
        this.passed += 1;
      } else if (landed) {
        this.passed += 1;
        this.landing = { at: Math.min(time, pending.end), end: pending.end };
        if (pending.ad) this.acceptJoined(pending.ad, pending.end, pending.from, time);
        // A long break told piece by piece needs many jumps; only those that gain nothing are limited.
        if (pending.end > this.furthest) {
          this.furthest = pending.end;
          this.jumps = 1;
        }
      } else {
        this.missed += 1;
      }
    } else if (showing && this.landing !== null && video.duration === this.adDuration &&
               video.currentTime < this.landing.at - MAX_STEP_SEC) {
      this.reverted += 1;
      this.landing = null;
      this.tried = null;
    }
  }

  public get jumpStats() {
    return { attempts: this.attempted, confirmed: this.passed, unconfirmed: this.missed, returns: this.reverted };
  }

  /** The mark can precede the ad's own source, so only a second of playback under it counts. */
  private countInside(video: HTMLVideoElement, contentLength: number): void {
    const time = video.currentTime;
    if (this.insideCounted) return;
    if (this.insideFrom === null || time < this.insideFrom) this.insideFrom = time;
    else if (time - this.insideFrom >= STITCHED_CONFIRM_SEC) {
      this.insideCounted = true;
      this.insideVideo += 1;
      this.deps.onInsideBreak?.(video, contentLength);
    }
  }

  private notePlain(video: HTMLVideoElement | null): void {
    if (!video || video.seeking) {
      this.lastPlain = null;
      return;
    }
    const { currentTime: next, duration } = video;
    const step = this.lastPlain && next - this.lastPlain.next;
    const ran = step !== null && step >= 0 && step <= longestStep(video);
    this.lastPlain = { time: ran && this.lastPlain ? this.lastPlain.next : next, next, duration };
  }

  /**
   * Finds where a joined break starts: at the head of the timeline, or just before the last moment
   * the video itself showed, when playback ran from there into the break. That is not later than the
   * ad, so a jump by the ad's length does not land past its end. A break entered by a seek has none.
   */
  private locateBreak(video: HTMLVideoElement): void {
    const { currentTime: time, duration } = video;
    const known = this.joinedFrom;
    // A jump can land before the point it was sent to, on an earlier frame the decoder can start from.
    if (known && duration >= known.duration &&
        (known.start === null || time >= (known.floor ?? known.start - STITCHED_DRIFT_SEC))) {
      // A seek of the viewer's from this ad can have ended in another break, with a start of its own.
      // Inside the ad just passed, the next one still starts where it did.
      const passed = known.floor !== undefined && known.start !== null && time <= known.start;
      if (!passed && Math.abs(time - known.at) > longestStep(video)) known.sought = true;
      known.at = time;
      return;
    }
    const last = this.lastPlain;
    const ran = last !== null && time >= last.next && time - last.next <= longestStep(video) && duration >= last.duration;
    const atStart = time < longestStep(video);
    this.joinedFrom = { start: atStart ? 0 : ran ? last.time : null, duration, atStart, at: time };
    this.restartJoined();
  }

  /**
   * The ad on screen, by what its stream declares: the break the server marked, or the length of one
   * ad from where the break was seen to begin. The player can keep its mark on the video after the
   * last ad, so a length is not used again once the ads passed fill the time added to the video.
   */
  private streamedAd(video: HTMLVideoElement, contentLength: number): StitchedAdProgress | undefined {
    const from = this.joinedFrom;
    const extra = video.duration - contentLength;
    if (!from || !(contentLength > 0) || !(extra >= MIN_JOINED_SEC)) return undefined;
    const time = video.currentTime;
    const ad = this.deps.streamedAd?.(video, { extra, passed: this.joinedPassed, atStart: from.atStart, start: from.sought ? null : from.start, time, marked: this.markedPassed });
    if (!ad || (ad.named && ad.id !== undefined && this.consumed.has(ad.id))) return undefined;
    const { length } = ad;
    const marked = ad.start !== undefined;
    if (!marked && ((this.namedPassed && !ad.named) || this.markedPassed || this.joinedSeconds + length > extra + MIN_JOINED_SEC)) return undefined;
    // After a seek forward to another ad this start is too early, never too late: the jump falls short.
    const start = ad.start ?? from.start;
    if (start === null || time < start || time > start + length) return undefined;
    return { position: time - start, length, marked, ...(ad.id ? { id: ad.id, named: Boolean(ad.named) } : {}) };
  }

  /**
   * Passes over an ad joined to the video. The jump is the part of the ad still to play, on the
   * element's own timeline, so it lands where the ad ends. It needs all of this:
   * - the player declares a joined ad, or the stream does, short and shorter than the video;
   * - the timeline is as long as the video plus that ad, so the ad is inside it;
   * - after a second of playback the ad still starts at the same point. A report left over from the
   *   ad already passed stands still while the video moves, and would otherwise skip the video.
   */
  private passStitchedAd(video: HTMLVideoElement, contentLength: number): void {
    const { duration, currentTime } = video;
    const ad = this.joinedAd(video, contentLength);
    if (!ad) {
      this.stitched = null;
      return;
    }
    this.joined = true;
    const start = currentTime - ad.position;
    const known = this.stitched;
    if (!known || known.id !== ad.id || known.length !== ad.length || Math.abs(known.start - start) > STITCHED_DRIFT_SEC ||
        currentTime < known.seenAt) {
      this.stitched = { id: ad.id, start, length: ad.length, seenAt: currentTime };
      return;
    }
    const end = Math.min(currentTime + ad.length - ad.position, duration);
    // The jump over this ad landed a little before its end, and another would land in the same place.
    if (this.landing && Math.abs(this.landing.end - end) <= STITCHED_DRIFT_SEC) return;
    // The server's own mark, in a break where one was already confirmed, needs no second of its own.
    const confirm = ad.marked && this.joinedPassed > 0 ? 0 : STITCHED_CONFIRM_SEC;
    if (currentTime - known.seenAt < confirm || end - currentTime < 1) return;
    const again = this.tried !== null && Math.abs(this.tried.end - end) <= STITCHED_DRIFT_SEC;
    if (again && this.tried && this.tried.times >= MAX_SAME_JUMPS) return;
    // A segment at a time, the end of an ad moves on: each new one is a jump of its own.
    if (!again && (!this.tried || end > this.tried.end)) this.jumps = 0;
    this.tried = { end, times: again && this.tried ? this.tried.times + 1 : 1 };
    this.stitched = null;
    this.jump(video, end, ad);
  }

  /** Only advance the stream order once the element actually reached the destination. */
  private acceptJoined(ad: StitchedAdProgress, end: number, floor: number, at: number): void {
    if (ad.id) this.consumed.add(ad.id);
    if (ad.named) this.namedPassed = true;
    this.joinedPassed += 1;
    this.joinedSeconds += ad.length;
    this.markedPassed = ad.marked ?? false;
    // The next ad of the break starts where this one ends.
    if (this.joinedFrom) Object.assign(this.joinedFrom, { start: end, floor, at, sought: false });
  }

  /** The declared ad, when the video's timeline is long enough to hold both. */
  private joinedAd(video: HTMLVideoElement, contentLength: number): StitchedAdProgress | undefined {
    const { duration } = video;
    if (!(contentLength > 0) || !Number.isFinite(duration)) return undefined;
    return usableAd(this.deps.stitchedAd?.(video, contentLength), duration, contentLength) ??
      usableAd(this.streamedAd(video, contentLength), duration, contentLength);
  }

  /** Ad breaks the player showed since the app started while FluxShield was on. */
  public get adBreaksShown(): number {
    return this.breaks;
  }

  /** Of those, the breaks whose ad came inside the video's own source. */
  public get adBreaksInsideVideo(): number {
    return this.insideVideo;
  }

  /** Jumps over an ad since the app started. With `adBreaksShown`, it tells ads passed from ads left. */
  public get adsPassed(): number {
    return this.passed - this.reverted;
  }

  /** True during a detected residual ad, including protected mute-only playback. */
  public isActive(): boolean {
    return this.saved !== null;
  }

  private createObserver(): Pick<MutationObserver, 'observe' | 'disconnect'> | null {
    if (this.deps.createObserver) return this.deps.createObserver(() => this.sync());
    return typeof MutationObserver === 'undefined' ? null : new MutationObserver(() => this.sync());
  }

  private applyAdState(): void {
    const media = this.media;
    if (!media) return;
    // A new source can reset the same element without ending the ad break.
    if (!this.saved) {
      this.saved = { muted: media.muted, rate: media.playbackRate };
      this.deps.holdSpeed(true);
    }
    if (!media.muted) media.muted = true;
    if (media.mediaKeys || this.deps.playerManaged?.()) {
      this.releaseRate(media);
      return;
    }
    if (media.playbackRate === this.saved.applied) return;
    for (const rate of AD_RATES) {
      try {
        media.playbackRate = rate;
      } catch {
        continue;
      }
      if (media.playbackRate === rate) {
        this.saved.applied = rate;
        break;
      }
    }
  }

  private releaseRate(media: StitchedAdMedia): void {
    const saved = this.saved;
    if (!saved || saved.applied === undefined) return;
    const applied = saved.applied;
    delete saved.applied;
    if (media.playbackRate !== applied || saved.rate === applied) return;
    try {
      media.playbackRate = saved.rate;
    } catch {
      // The player can reject a rate after switching sources.
    }
  }

  private stop(): void {
    const media = this.media;
    const saved = this.saved;
    if (media && saved) {
      this.releaseRate(media);
      media.muted = saved.muted;
    }
    this.awaitingContentTime = true;
    this.saved = null;
    this.deps.holdSpeed(false);
  }
}
