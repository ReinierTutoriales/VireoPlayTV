import type { DisposeFn } from '../events/typed-event-bus.js';
import type { PlaybackStateMachine } from '../lifecycle/playback-state-machine.js';

export interface QueuedVideoItem {
  readonly videoId: string;
  readonly title?: string;
}

const MAX_QUEUE_ITEMS = 100;

/**
 * Bounded playback queue with stable item identity and single-advance on `ended`.
 */
export class FluxPlaybackQueue {
  private readonly items: QueuedVideoItem[] = [];
  private currentIndex = -1;
  /** Entries that played right after the one before them. */
  private readonly chained = new WeakSet<QueuedVideoItem>();
  private lastEndedSessionId = 0;
  private sub: DisposeFn | null = null;

  public constructor(
    private readonly playback: PlaybackStateMachine,
    /** Returns false when the video could not be opened; the queue then keeps its position. */
    private readonly onOpenVideo: (item: QueuedVideoItem) => boolean,
    /** While true, the end of a video leaves the queue where it is. */
    private readonly isHeld: () => boolean = () => false,
  ) {
    this.sub = this.playback.on('stateChanged', ({ current }) => {
      // The same video played again after its end has another end of its own.
      if (current.phase === 'playing') this.lastEndedSessionId = 0;
      if (current.phase === 'ended' && current.sessionId !== this.lastEndedSessionId && !this.isHeld()) {
        this.lastEndedSessionId = current.sessionId;
        this.next();
      }
    });
  }

  private openAt(index: number): boolean {
    const item = this.items[index];
    if (!item) return false;
    const playing = this.isPlaying();
    if (!this.onOpenVideo(item)) return false;
    if (!playing) this.chained.delete(item);
    else if (index > this.currentIndex) this.chained.add(item);
    this.currentIndex = this.items.indexOf(item);
    return true;
  }

  /** Room for one more entry: at the limit, the oldest entry already played gives way. */
  private makeRoom(): boolean {
    if (this.items.length < MAX_QUEUE_ITEMS) return true;
    if (this.currentIndex < 1) return false;
    this.items.shift();
    this.currentIndex -= 1;
    return true;
  }

  public add(item: QueuedVideoItem): boolean {
    if (!item.videoId || !this.makeRoom()) {
      return false;
    }
    this.items.push(item);
    return true;
  }

  public insertNext(item: QueuedVideoItem): boolean {
    if (!item.videoId || !this.makeRoom()) {
      return false;
    }
    const insertPos = Math.max(0, this.currentIndex + 1);
    this.items.splice(insertPos, 0, item);
    return true;
  }

  public getCurrentIndex(): number {
    return this.currentIndex;
  }

  public getItems(): readonly QueuedVideoItem[] {
    return this.items;
  }

  /** Entries that have not played yet, in order. */
  public getPending(): readonly QueuedVideoItem[] {
    return this.items.slice(this.currentIndex + 1);
  }

  public clear(): void {
    this.items.length = 0;
    this.currentIndex = -1;
  }

  public next(): boolean {
    return this.openAt(this.currentIndex + 1);
  }

  /** Back from one entry to the one before. From any other video, going back is the client's. */
  public previous(): boolean {
    const item = this.items[this.currentIndex];
    return item !== undefined && this.chained.has(item) && this.isPlaying() && this.openAt(this.currentIndex - 1);
  }

  /** Whether the video on screen is the queue's current entry. */
  private isPlaying(): boolean {
    const item = this.items[this.currentIndex];
    return item !== undefined && item.videoId === this.playback.getSnapshot().videoId;
  }

  public dispose(): void {
    this.sub?.();
    this.sub = null;
    this.clear();
  }
}
