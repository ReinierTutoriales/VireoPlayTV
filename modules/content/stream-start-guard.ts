/**
 * FluxShield stream start guard.
 *
 * The TV client can start a video with one combined request (`initplayback`) whose answer carries
 * the player response inside the media stream. Ads scheduled there reach the screen: the JSON prune
 * rules and the no-ads mark act only on the `player` request. Refusing that combined request makes
 * the client ask for `player` instead, which costs one more round trip per video.
 *
 * So nothing changes until an ad break is actually seen. From then on the guard asks the native
 * filter to refuse the combined start. It stops asking, for the rest of the session, when a video
 * that can be played does not start with it. Ads that arrive another way are no reason to stop: they
 * would only get this way back too.
 *
 * Two things follow from an ad once it is closed:
 * - Several videos in a row without ads show that closing it works. That is kept for a day, so the
 *   next start of the app does not need another ad to learn it.
 * - Ads that go on in different videos arrive with the `player` request. The server is not honoring
 *   its no-ads mark, and the native filter is told to ask in another form.
 */

/** Response option the packaged `!vf-stream-start` rule is gated on. */
export const STREAM_START_OPTION = 'ads.block-stream-start';

/** A video with no metadata after this long counts as not started. */
export const STREAM_START_TIMEOUT_MS = 15_000;

/** Times this page saw ads although the request was marked; the native filter reads it as a total. */
export const ADS_SEEN_OPTION = 'ads.seen-marked';

/** Videos without ads that show the closed way was the one bringing them. */
const CLEAN_VIDEOS = 3;
/** Different videos with ads that make one report: the first can come from an earlier request. */
const AD_VIDEOS_PER_REPORT = 2;
/** Above the request forms a rule list may hold. */
const MAX_REPORTS = 8;
const KEEP_CLOSED_MS = 86_400_000;

export type StreamStartState = 'open' | 'closed' | 'withdrawn';

export type StreamStartReason = 'ad' | 'error' | 'timeout' | 'marked-ads';

/** Keeps until when the combined start stays closed, across starts of the app. */
export interface StreamStartMemory {
  readonly read: () => number;
  readonly write: (until: number) => void;
}

export interface StreamStartGuardDeps {
  /** Runs after every state change, with what caused it. */
  readonly onChange: (state: StreamStartState, reason: StreamStartReason) => void;
  /** Whether the watched video has started, read once when its time is up. */
  readonly hasStarted: () => boolean;
  /** The service itself says the watched video cannot be played: not starting is not our doing. */
  readonly isUnavailable: () => boolean;
  /** False while the app is hidden or offline: a video held back then is not a failure. */
  readonly canStart: () => boolean;
  readonly memory?: StreamStartMemory;
}

export class StreamStartGuard {
  private current: StreamStartState = 'open';
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The video asked for with the combined start closed. */
  private title: string | null = null;
  /** Whether the wait for that video ended with an answer. */
  private settled = false;
  private lastAdTitle: string | null = null;
  private adVideos = 0;
  private cleanVideos = 0;
  /** Closed by an ad seen here. A kept closure is not renewed, so it is tried again once a day. */
  private learned = false;

  public constructor(private readonly deps: StreamStartGuardDeps) {
    const left = (deps.memory?.read() ?? 0) - Date.now();
    if (left > 0 && left <= KEEP_CLOSED_MS) this.current = 'closed';
  }

  public get state(): StreamStartState {
    return this.current;
  }

  /** Reports of ads the marked request did not avoid. */
  public get adReports(): number {
    return Math.min(MAX_REPORTS, Math.floor(this.adVideos / AD_VIDEOS_PER_REPORT));
  }

  /** An ad break reached the screen. */
  public noteAdBreak(): void {
    if (this.current === 'open') {
      this.learned = true;
      this.change('closed', 'ad');
      return;
    }
    if (this.current !== 'closed' || this.title === null || this.title === this.lastAdTitle) return;
    this.lastAdTitle = this.title;
    this.cleanVideos = 0;
    this.deps.memory?.write(0);
    const before = this.adReports;
    this.adVideos += 1;
    if (this.adReports > before) this.deps.onChange(this.current, 'marked-ads');
  }

  /** The route asks for another video, or for none. Costs nothing unless the start is refused. */
  public watch(title: string | null): void {
    this.cancel();
    this.title = this.current === 'closed' ? title : null;
    this.settled = false;
    this.resume();
  }

  /** The app can load videos again: what is left of the wait starts over. */
  public resume(): void {
    if (this.title === null || this.settled || this.timer !== undefined || !this.deps.canStart()) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.settled = true;
      if (this.deps.hasStarted()) this.noteStarted();
      else if (!this.deps.isUnavailable()) this.change('withdrawn', 'timeout');
    }, STREAM_START_TIMEOUT_MS);
  }

  /** The video on screen failed before it had metadata. */
  public noteError(): void {
    // Without a title, the video on screen was asked for before the start was closed.
    if (this.current === 'closed' && this.title !== null && !this.deps.isUnavailable()) this.change('withdrawn', 'error');
  }

  /** Behind Home or without a connection a video cannot start, and that is no failure. */
  public pause(): void {
    this.cancel();
  }

  public cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private noteStarted(): void {
    if (!this.learned || this.title === this.lastAdTitle) return;
    this.cleanVideos += 1;
    if (this.cleanVideos === CLEAN_VIDEOS) this.deps.memory?.write(Date.now() + KEEP_CLOSED_MS);
  }

  private change(state: StreamStartState, reason: StreamStartReason): void {
    this.current = state;
    if (state === 'withdrawn') {
      this.cancel();
      this.title = null;
      this.deps.memory?.write(0);
    }
    this.deps.onChange(state, reason);
  }
}
