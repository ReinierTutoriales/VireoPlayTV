import type { PlaybackPhase, PlaybackStateMachine, StartSessionInput } from '../lifecycle/playback-state-machine.js';
import type { SmartSpeedModule } from '../../modules/playback/smart-speed.js';
import type { StitchedAdSkipper } from '../../modules/playback/stitched-ad-skipper.js';

const phases = {
  playing: 'playing', pause: 'paused', waiting: 'buffering', seeking: 'seeking',
  ended: 'ended', error: 'error',
} as const satisfies Record<string, PlaybackPhase>;

export class MediaSessionBinding {
  private video: HTMLVideoElement | null = null;
  private sessionId = 0;

  public constructor(
    private readonly playback: PlaybackStateMachine,
    private readonly speed: SmartSpeedModule,
    private readonly adSkipper: StitchedAdSkipper | null = null,
    private readonly onVideoResize?: () => void,
  ) {}

  public bind(video: HTMLVideoElement, identity: Pick<StartSessionInput, 'videoId' | 'channelId'>): void {
    const current = this.playback.getSnapshot();
    if (video === this.video && current.videoId === identity.videoId) {
      this.adSkipper?.syncVideo(video);
      if (identity.channelId != null && current.channelId !== identity.channelId) {
        this.playback.updateSession({ sessionId: current.sessionId, channelId: identity.channelId });
      }
      return;
    }

    const { snapshot, signal } = this.playback.startSession({
      ...identity, durationSec: video.duration, initialRate: video.playbackRate,
    });
    this.video = video;
    this.sessionId = snapshot.sessionId;
    this.speed.attachMediaElement(video);
    this.adSkipper?.syncVideo(video);
    signal.addEventListener('abort', () => {
      this.video = null;
      this.sessionId = 0;
      this.adSkipper?.detach();
      this.speed.attachMediaElement(null);
    }, { once: true });

    const update = (phase?: PlaybackPhase): void => {
      this.playback.updateSession({
        sessionId: snapshot.sessionId, currentTimeSec: video.currentTime,
        durationSec: video.duration, playbackRate: video.playbackRate,
        ...(phase === undefined ? {} : { phase }),
        ...(video.error ? { errorCode: String(video.error.code) } : {}),
      });
    };
    const mediaPhase = (): PlaybackPhase => {
      if (video.error) return 'error';
      if (video.ended) return 'ended';
      if (video.seeking) return 'seeking';
      if (video.paused) return 'paused';
      return video.readyState >= 3 ? 'playing' : 'buffering';
    };
    // The end of an ad with its own source is not the end of the video: the queue would open its
    // next entry and skip what the viewer asked for. The session waits for the video.
    const settle = (phase: PlaybackPhase): void => {
      // The client's own listener runs first and can already have loaded the next source here: that
      // end was an ad's. The end of a video is taken earlier, before the client sees it.
      if (phase === 'ended' && (!video.ended || this.adSkipper?.endsAd(video))) return;
      update(phase);
    };
    for (const [event, phase] of Object.entries(phases)) {
      video.addEventListener(event, () => settle(phase), { signal });
    }
    // Chromium marks the video paused before it reports `seeked` at the end, so whether it was
    // playing is noted earlier.
    let running = !video.paused;
    for (const event of ['play', 'pause', 'seeking']) {
      video.addEventListener(event, () => { running = !video.paused; }, { signal });
    }
    video.addEventListener('seeked', () => {
      // A jump to the end while playing reports `seeked` first and `ended` after it. Ending the
      // session here would open the next video before `ended` decides about repeat and the queue.
      // A paused video sends no `ended`, so this is its only sign.
      if (video.ended && running) return;
      settle(mediaPhase());
    }, { signal });
    for (const event of ['timeupdate', 'durationchange', 'ratechange']) {
      video.addEventListener(event, () => {
        if (event === 'timeupdate') {
          this.adSkipper?.onTimeUpdate();
          if (video === this.video && video.playbackRate === 1 && this.playback.getSnapshot().playbackRate !== 1) {
            this.speed.recoverSilentReset();
          }
        }
        update();
      }, { signal });
    }
    if (this.onVideoResize) video.addEventListener('resize', this.onVideoResize, { signal });
    video.addEventListener('emptied', () => this.unbind(), { signal });
    // The client changes the route, and its player reports the new id, while the element still holds
    // the finished media of the previous video. That end belongs to the replaced session.
    if (!video.ended) update(mediaPhase());
  }

  /** The video element of the active playback session, if any. */
  public getActiveVideo(): HTMLVideoElement | null {
    return this.video;
  }

  public getBoundVideo(videoId: string): HTMLVideoElement | null {
    return this.playback.getSnapshot().videoId === videoId ? this.video : null;
  }

  public seek(time: number, sessionId: number): void {
    if (this.video && this.sessionId === sessionId && Number.isFinite(time) && time >= 0) {
      this.video.currentTime = time;
    }
  }

  public unbind(): void {
    if (this.video) this.playback.resetToIdle();
  }
}
