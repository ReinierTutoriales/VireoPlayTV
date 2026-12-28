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
 */

/** Response option the packaged `!vf-stream-start` rule is gated on. */
export const STREAM_START_OPTION = 'ads.block-stream-start';

/** A video with no metadata after this long counts as not started. */
export const STREAM_START_TIMEOUT_MS = 15_000;

export type StreamStartState = 'open' | 'closed' | 'withdrawn';

export interface StreamStartGuardDeps {
  /** Runs after every state change, with what caused it. */
  readonly onChange: (state: StreamStartState, reason: 'ad' | 'error' | 'timeout') => void;
  /** Whether the watched video has started, read once when its time is up. */
  readonly hasStarted: () => boolean;
  /** The service itself says the watched video cannot be played: not starting is not our doing. */
  readonly isUnavailable: () => boolean;
  /** False while the app is hidden or offline: a video held back then is not a failure. */
  readonly canStart: () => boolean;
}

export class StreamStartGuard {
  private current: StreamStartState = 'open';
  private timer: ReturnType<typeof setTimeout> | undefined;

  public constructor(private readonly deps: StreamStartGuardDeps) {}

  public get state(): StreamStartState {
    return this.current;
  }

  /** An ad break reached the screen. */
  public noteAdBreak(): void {
    if (this.current === 'open') this.change('closed', 'ad');
  }

  /** The route asks for another video, or for none. Costs nothing unless the start is refused. */
  public watch(title: string | null): void {
    this.cancel();
    if (!title || this.current !== 'closed') return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.deps.canStart() && !this.deps.hasStarted() && !this.deps.isUnavailable()) this.change('withdrawn', 'timeout');
    }, STREAM_START_TIMEOUT_MS);
  }

  /** The video on screen failed before it had metadata. */
  public noteError(): void {
    if (this.current === 'closed' && !this.deps.isUnavailable()) this.change('withdrawn', 'error');
  }

  public cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private change(state: StreamStartState, reason: Parameters<StreamStartGuardDeps['onChange']>[1]): void {
    this.current = state;
    if (state === 'withdrawn') this.cancel();
    this.deps.onChange(state, reason);
  }
}
