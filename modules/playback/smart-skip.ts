import { isRecord } from '../../core/validation/media-input.js';
import { videoHashPrefix } from '../../core/security/video-hash.js';
import {
  ALL_SPONSOR_CATEGORIES,
  type ConfigurationStore,
  type SkipPolicy,
  type SponsorCategory,
} from '../../core/configuration/configuration-store.js';
import type { BarMark } from './flux-skip-bar.js';
import type { DisposeFn } from '../../core/events/typed-event-bus.js';
import type { FeatureModule } from '../../core/lifecycle/module-registry.js';
import type {
  PlaybackSessionSnapshot,
  PlaybackStateMachine,
} from '../../core/lifecycle/playback-state-machine.js';

/** Phases in which a video is open and can be seeked; not loading, ended or failed. */
const MANUAL_SKIP_PHASES: ReadonlySet<string> = new Set(['playing', 'paused', 'buffering', 'seeking']);

export interface SponsorSegment {
  readonly uuid: string;
  readonly category: SponsorCategory;
  readonly startSec: number;
  readonly endSec: number;
  readonly policy: SkipPolicy;
}

export interface ManualSkipPrompt {
  readonly sessionId: number;
  readonly segment: SponsorSegment;
}

export interface SkipExecutionRecord {
  readonly sessionId: number;
  readonly videoId: string;
  readonly segmentUuid: string;
  readonly fromSec: number;
  readonly toSec: number;
}

export interface Scheduler {
  nowMs(): number;
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

const defaultScheduler: Scheduler = {
  nowMs: () => Date.now(),
  setTimer: (cb, delayMs) => setTimeout(cb, delayMs),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

interface VideoMarks {
  readonly segments: readonly RawValidatedSegment[];
  readonly highlight: HighlightMark | null;
  readonly wholeVideo: WholeVideoLabel | null;
}

/** What the community says the whole video is, so it has no single part to skip. */
export type WholeVideoLabel = 'sponsor' | 'selfpromo' | 'exclusive_access';

interface HighlightMark {
  readonly uuid: string;
  readonly timeSec: number;
}

interface CacheEntry extends VideoMarks {
  readonly etag?: string | null;
  readonly expiresAtMs: number;
}

interface RawValidatedSegment {
  readonly uuid: string;
  readonly category: SponsorCategory;
  readonly startSec: number;
  readonly endSec: number;
}

const SUPPORTED_CATEGORIES: ReadonlySet<string> = new Set<SponsorCategory>(ALL_SPONSOR_CATEGORIES);

const POSITIVE_TTL_MS = 10 * 60 * 1000;
const NEGATIVE_TTL_MS = 2 * 60 * 1000;
const MAX_CACHE_ENTRIES = 128;
const MIN_SEGMENT_LENGTH_SEC = 0.25;
const HIGHLIGHT_CATEGORY = 'poi_highlight';
/** A highlight closer than this is about to play anyway. */
const MIN_HIGHLIGHT_LEAD_SEC = 10;
/** Keeps the highlight prompt from replacing a segment prompt that is still on screen. */
const PROMPT_GAP_MS = 6500;
const NO_MARKS: VideoMarks = { segments: [], highlight: null, wholeVideo: null };
/** Each whole-video label follows the choice for its own kind of part. */
const WHOLE_VIDEO_POLICY: ReadonlyMap<string, SponsorCategory> = new Map<WholeVideoLabel, SponsorCategory>([
  ['sponsor', 'sponsor'], ['selfpromo', 'selfpromo'], ['exclusive_access', 'sponsor'],
]);

/**
 * SmartSkip (SponsorBlock) module.
 * - Makes zero network requests when disabled.
 * - Uses SHA-256 4-hex hash-prefix queries to avoid direct videoId URL path disclosure.
 * - Maintains at most one pending timer, recomputed on pause/play/seek/rate/session replacement.
 * - Normalizes compatible overlapping intervals without merging distinct user policies (`auto` vs `manual`).
 */
export class SmartSkipModule implements FeatureModule {
  public readonly id = 'smart-skip';

  private readonly config: ConfigurationStore;
  private readonly playback: PlaybackStateMachine;
  private readonly fetchFn: FetchLike;
  private readonly scheduler: Scheduler;
  private readonly readMediaTime: ((manual?: boolean) => number | undefined) | undefined;
  private readonly onSeekTo: (targetTimeSec: number, sessionId: number) => void;
  private readonly onManualPrompt: ((prompt: ManualSkipPrompt) => void) | undefined;
  private readonly onManualDismiss: (() => void) | undefined;
  private manualSegment: SponsorSegment | null = null;
  private readonly onAutoSkip: ((category: SponsorCategory) => void) | undefined;
  private readonly deferForAd: (() => boolean) | undefined;
  private readonly onHighlightPrompt: ((sessionId: number) => void) | undefined;
  private readonly onWholeVideo: ((label: WholeVideoLabel) => void) | undefined;
  private readonly onMarks: ((marks: readonly BarMark[]) => void) | undefined;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly skippedUuidsInSession = new Set<string>();
  /** The undone skips of one video: a source loaded again starts a session, not another visit. */
  private readonly undone = { videoId: '', uuids: new Set<string>() };
  private readonly cleanups: DisposeFn[] = [];

  private activeSegments: readonly SponsorSegment[] = [];
  private highlight: HighlightMark | null = null;
  private highlightPrompted = false;
  /** When the highlight was offered, until another prompt or the jump replaces the offer. */
  private highlightAtMs = -PROMPT_GAP_MS;
  private wholeVideo: WholeVideoLabel | null = null;
  private lastPromptAtMs = -PROMPT_GAP_MS;
  private activeSessionId = 0;
  private pendingTimer: unknown = null;
  private fetchController: AbortController | null = null;
  private lastSkipRecord: SkipExecutionRecord | null = null;
  private consecutiveFailures = 0;
  private backoffUntilMs = 0;
  private enabled = false;

  public constructor(deps: {
    readonly config: ConfigurationStore;
    readonly playback: PlaybackStateMachine;
    readonly fetchFn?: FetchLike;
    readonly scheduler?: Scheduler;
    readonly readMediaTime?: (manual?: boolean) => number | undefined;
    readonly onSeekTo: (targetTimeSec: number, sessionId: number) => void;
    readonly onManualDismiss?: () => void;
    readonly onManualPrompt?: (prompt: ManualSkipPrompt) => void;
    /** Called after a segment was skipped without asking. */
    readonly onAutoSkip?: (category: SponsorCategory) => void;
    readonly deferForAd?: () => boolean;
    /** Called once per video when it has a highlight ahead. */
    readonly onHighlightPrompt?: (sessionId: number) => void;
    /** Called once per video that is paid or own promotion from start to end. */
    readonly onWholeVideo?: (label: WholeVideoLabel) => void;
    /** The parts to draw on the progress bar: those of the open video, or none. */
    readonly onMarks?: (marks: readonly BarMark[]) => void;
  }) {
    this.config = deps.config;
    this.playback = deps.playback;
    this.fetchFn = deps.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.readMediaTime = deps.readMediaTime;
    this.scheduler = deps.scheduler ?? defaultScheduler;
    this.onSeekTo = deps.onSeekTo;
    this.onManualPrompt = deps.onManualPrompt;
    this.onManualDismiss = deps.onManualDismiss;
    this.onAutoSkip = deps.onAutoSkip;
    this.deferForAd = deps.deferForAd;
    this.onHighlightPrompt = deps.onHighlightPrompt;
    this.onMarks = deps.onMarks;
    this.onWholeVideo = deps.onWholeVideo;
  }

  public initialize(): void {
    // Defer subscriptions until enabled.
  }

  public enable(): void {
    if (this.enabled) {
      return;
    }
    this.enabled = true;

    this.cleanups.push(
      this.playback.on('sessionStarted', ({ snapshot, signal }) => {
        void this.handleSessionStarted(snapshot, signal);
      }),
    );
    this.cleanups.push(
      this.playback.on('stateChanged', ({ previous, current }) => {
        if (previous.phase === 'ended' && previous.sessionId === current.sessionId &&
            current.phase !== 'ended' && current.currentTimeSec < 1) this.restart();
        // A timer may see a newer position than the stored snapshot, and late channel data or a new
        // speed reports none. Only a position that changed can expire the prompt.
        const manual = this.manualSegment;
        const at = current.currentTimeSec;
        const moved = at !== previous.currentTimeSec;
        // Back before a part, it counts again, unless its skip was undone.
        if (moved && at < previous.currentTimeSec && previous.sessionId === current.sessionId) {
          for (const { uuid, startSec } of this.activeSegments) {
            if (at < startSec && !this.undone.uuids.has(uuid)) this.skippedUuidsInSession.delete(uuid);
          }
        }
        if (manual && moved && at < manual.startSec) this.rewindManual(manual);
        else if (manual && ((moved && at >= manual.endSec) || this.deferForAd?.() ||
            !this.isEffectiveEnabled(current))) this.dismissManual();
        else if (this.scheduler.nowMs() - this.highlightAtMs < PROMPT_GAP_MS && this.deferForAd?.()) {
          // An ad opened over the offer: it comes back with the video.
          this.highlightAtMs = -PROMPT_GAP_MS;
          this.highlightPrompted = false;
          this.onManualDismiss?.();
        }
        if (previous.sessionId === current.sessionId && previous.channelId !== current.channelId &&
            !this.isEffectiveEnabled(previous) && this.isEffectiveEnabled(current)) {
          const signal = this.playback.getActiveSignal();
          if (signal) void this.handleSessionStarted(current, signal);
          return;
        }
        this.recomputeSchedule(current);
      }),
    );
    this.cleanups.push(
      this.playback.on('sessionEnded', () => {
        this.resetSessionWork();
      }),
    );
    this.cleanups.push(
      this.config.onChange(({ previous, current }) => {
        if (JSON.stringify(previous.smartSkip) !== JSON.stringify(current.smartSkip)) {
          if (!current.smartSkip.enabled) {
            this.resetSessionWork();
            return;
          }
          const snap = this.playback.getSnapshot();
          const signal = this.playback.getActiveSignal();
          if (snap.sessionId > 0 && snap.videoId && signal) {
            void this.handleSessionStarted(snap, signal);
          }
        }
      }),
    );

    const snapshot = this.playback.getSnapshot();
    const signal = this.playback.getActiveSignal();
    if (snapshot.sessionId > 0 && snapshot.videoId && signal && this.isEffectiveEnabled(snapshot)) {
      void this.handleSessionStarted(snapshot, signal);
    }
  }

  public disable(): void {
    if (!this.enabled) {
      return;
    }
    this.enabled = false;
    while (this.cleanups.length > 0) {
      this.cleanups.pop()?.();
    }
    this.resetSessionWork();
  }

  public dispose(): void {
    this.disable();
    this.cache.clear();
  }

  /** Whether the playing video has a highlight ahead of the current position. */
  public canGoToHighlight(): boolean {
    const snapshot = this.playback.getSnapshot();
    return this.highlight !== null && !this.deferForAd?.() && snapshot.sessionId > 0 && snapshot.sessionId === this.activeSessionId &&
      MANUAL_SKIP_PHASES.has(snapshot.phase) && this.isEffectiveEnabled(snapshot) &&
      (snapshot.durationSec === null || this.highlight.timeSec < snapshot.durationSec) &&
      this.highlight.timeSec > snapshot.currentTimeSec + MIN_HIGHLIGHT_LEAD_SEC;
  }

  /** Jumps to the highlight, with the same undo record as a skip. A prompt passes its session. */
  public goToHighlight(sessionId?: number): boolean {
    const snapshot = this.playback.getSnapshot();
    const mark = this.highlight;
    this.highlightAtMs = -PROMPT_GAP_MS;
    if (!mark || !this.canGoToHighlight() || (sessionId !== undefined && sessionId !== snapshot.sessionId)) return false;
    return this.seekWithUndo(snapshot, mark.uuid, mark.timeSec);
  }

  /** Whether the playing video has a skip that can be undone. */
  public canUndoSkip(): boolean {
    // During an ad the element can hold the ad's own time.
    return this.lastSkipRecord !== null && !this.deferForAd?.() &&
      this.lastSkipRecord.sessionId === this.playback.getSnapshot().sessionId;
  }

  public undoLastSkip(): boolean {
    const record = this.lastSkipRecord;
    const snap = this.playback.getSnapshot();
    if (!record || !this.canUndoSkip()) {
      return false;
    }
    this.lastSkipRecord = null;
    // Keep segment UUID in skippedUuidsInSession so immediate auto-skip does not trap user in a loop.
    this.skippedUuidsInSession.add(record.segmentUuid);
    this.undone.uuids.add(record.segmentUuid);
    this.onSeekTo(record.fromSec, snap.sessionId);
    return true;
  }

  /**
   * The same video plays again from its start: its parts are skipped or offered again, except those
   * whose skip the viewer undid. A repeated video keeps its session, so nothing else resets them.
   */
  public restart(): void {
    if (this.activeSessionId === 0) return;
    this.dismissManual();
    this.skippedUuidsInSession.clear();
    for (const uuid of this.undone.uuids) this.skippedUuidsInSession.add(uuid);
    this.highlightPrompted = false;
    this.lastSkipRecord = null;
  }

  private isEffectiveEnabled(snapshot: PlaybackSessionSnapshot): boolean {
    if (!this.enabled) {
      return false;
    }
    const settings = this.config.get().smartSkip;
    if (!settings.enabled) {
      return false;
    }
    // A skip cannot be reversed automatically if late metadata identifies an exempt channel.
    if (settings.channelAllowlist.length > 0 &&
        (!snapshot.channelId || settings.channelAllowlist.includes(snapshot.channelId))) {
      return false;
    }
    return settings.highlight || Object.values(settings.categoryPolicies).some((policy) => policy !== 'off');
  }

  private async handleSessionStarted(
    snapshot: PlaybackSessionSnapshot,
    sessionSignal: AbortSignal,
  ): Promise<void> {
    this.resetSessionWork();
    this.activeSessionId = snapshot.sessionId;
    if (snapshot.videoId !== this.undone.videoId) {
      this.undone.videoId = snapshot.videoId ?? '';
      this.undone.uuids.clear();
    }
    for (const uuid of this.undone.uuids) this.skippedUuidsInSession.add(uuid);

    if (!snapshot.videoId || !this.isEffectiveEnabled(snapshot)) {
      return;
    }

    const controller = new AbortController();
    this.fetchController = controller;
    const onAbort = (): void => controller.abort();
    sessionSignal.addEventListener('abort', onAbort, { once: true });

    try {
      const marks = await this.loadMarksForVideo(
        snapshot.videoId,
        controller.signal,
      );
      const current = this.playback.getSnapshot();
      if (controller.signal.aborted || !this.enabled || current.sessionId !== snapshot.sessionId) {
        return;
      }
      const { categoryPolicies: policies, highlight, showOnBar } = this.config.get().smartSkip;
      // During an ad the element has the ad's length, which would drop the segments past it.
      this.activeSegments = normalizeSegmentsByPolicy(marks.segments, policies,
        this.deferForAd?.() ? null : current.durationSec);
      this.highlight = highlight ? marks.highlight : null;
      const labelled = marks.wholeVideo && WHOLE_VIDEO_POLICY.get(marks.wholeVideo);
      this.wholeVideo = labelled && policies[labelled] !== 'off' ? marks.wholeVideo : null;
      if (showOnBar) {
        // Each part keeps its own category here; the skip list above joins overlapping ones.
        this.onMarks?.([
          ...marks.segments.filter((segment) => policies[segment.category] !== 'off'),
          ...(this.highlight ? [{ category: 'highlight' as const, startSec: this.highlight.timeSec, endSec: null }] : []),
        ]);
      }
      this.recomputeSchedule(current);
    } finally {
      sessionSignal.removeEventListener('abort', onAbort);
    }
  }

  private async loadMarksForVideo(videoId: string, signal: AbortSignal): Promise<VideoMarks> {
    const { apiBaseUrl, categoryPolicies, highlight } = this.config.get().smartSkip;
    const activeCategories: string[] = ALL_SPONSOR_CATEGORIES.filter((category) => categoryPolicies[category] !== 'off');
    if (highlight) activeCategories.push(HIGHLIGHT_CATEGORY);
    if (categoryPolicies.sponsor !== 'off') activeCategories.push('exclusive_access');
    if (signal.aborted || activeCategories.length === 0) return NO_MARKS;

    const categories = JSON.stringify(activeCategories);
    const cacheKey = JSON.stringify([apiBaseUrl, videoId, categories]);
    const now = this.scheduler.nowMs();
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAtMs > now) {
      // Refresh LRU ordering.
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return cached;
    }
    if (cached) {
      this.cache.delete(cacheKey);
    }

    if (now < this.backoffUntilMs) {
      return NO_MARKS;
    }

    const prefix = await videoHashPrefix(videoId).catch(() => null);
    if (prefix === null || signal.aborted) return NO_MARKS;

    const endpoint = new URL(
      `/api/skipSegments/${encodeURIComponent(prefix)}`,
      apiBaseUrl,
    );
    endpoint.searchParams.set('categories', categories);
    endpoint.searchParams.set('actionTypes', highlight ? '["skip","full","poi"]' : '["skip","full"]');

    try {
      const response = await this.fetchFn(endpoint.toString(), {
        method: 'GET',
        signal,
        headers: { Accept: 'application/json', ...(cached?.etag && { 'If-None-Match': cached.etag }) },
      });

      if (signal.aborted) return NO_MARKS;
      const now = this.scheduler.nowMs();
      if (response.status === 304 && cached?.etag) {
        this.consecutiveFailures = 0;
        this.putCache(cacheKey, { ...cached, expiresAtMs: now + POSITIVE_TTL_MS });
        return cached;
      }
      if (response.status === 404) {
        this.consecutiveFailures = 0;
        this.putCache(cacheKey, {
          ...NO_MARKS,
          expiresAtMs: now + NEGATIVE_TTL_MS,
        });
        return NO_MARKS;
      }

      if (!response.ok) {
        this.recordProviderFailure();
        return NO_MARKS;
      }

      const payload: unknown = await response.json();
      if (signal.aborted) return NO_MARKS;
      const validated = extractMatchingVideoMarks(payload, videoId);
      this.consecutiveFailures = 0;
      this.putCache(cacheKey, {
        ...validated,
        etag: response.headers.get('etag'),
        expiresAtMs: now + POSITIVE_TTL_MS,
      });
      return validated;
    } catch {
      if (!signal.aborted) {
        this.recordProviderFailure();
      }
      return NO_MARKS;
    }
  }

  private recordProviderFailure(): void {
    this.consecutiveFailures = Math.min(6, this.consecutiveFailures + 1);
    const backoffMs = Math.min(60_000, 1000 * 2 ** (this.consecutiveFailures - 1));
    this.backoffUntilMs = this.scheduler.nowMs() + backoffMs;
  }

  private putCache(cacheKey: string, entry: CacheEntry): void {
    if (this.cache.has(cacheKey)) {
      this.cache.delete(cacheKey);
    } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(cacheKey, entry);
  }

  private dismissManual(): void {
    if (!this.manualSegment) return;
    this.manualSegment = null;
    this.onManualDismiss?.();
  }

  /** Playback went back before the part: offer it again when playback returns to it. */
  private rewindManual(segment: SponsorSegment): void {
    this.skippedUuidsInSession.delete(segment.uuid);
    this.dismissManual();
  }

  private recomputeSchedule(snapshot: PlaybackSessionSnapshot): void {
    this.clearPendingTimer();
    if (
      (this.activeSegments.length === 0 && this.highlight === null && this.wholeVideo === null) ||
      snapshot.phase !== 'playing' ||
      snapshot.sessionId === 0 ||
      snapshot.sessionId !== this.activeSessionId ||
      this.deferForAd?.() ||
      !this.isEffectiveEnabled(snapshot)
    ) {
      return;
    }

    if (this.wholeVideo) {
      const label = this.wholeVideo;
      this.wholeVideo = null;
      this.onWholeVideo?.(label);
    }
    const nowSec = snapshot.currentTimeSec;
    const candidate = this.activeSegments.find(
      (seg) => !this.skippedUuidsInSession.has(seg.uuid) && seg.endSec > nowSec + 0.05,
    );
    if (candidate && nowSec >= candidate.startSec) {
      this.triggerSegment(snapshot, candidate);
      return;
    }
    this.offerHighlight(snapshot);
    if (!candidate) {
      return;
    }

    const rate = snapshot.playbackRate > 0 ? snapshot.playbackRate : 1;
    const deltaMediaSec = candidate.startSec - nowSec;
    const delayMs = Math.max(15, Math.round((deltaMediaSec / rate) * 1000));
    const expectedSessionId = snapshot.sessionId;

    this.pendingTimer = this.scheduler.setTimer(() => {
      this.pendingTimer = null;
      const latest = this.playback.getSnapshot();
      if (
        this.deferForAd?.() ||
        !this.isEffectiveEnabled(latest) ||
        latest.sessionId !== expectedSessionId ||
        latest.phase !== 'playing'
      ) {
        return;
      }
      // Wall time can advance while playback stalls. The next media event will reschedule.
      const position = this.readMediaTime ? this.readMediaTime() : latest.currentTimeSec;
      if (position === undefined || !Number.isFinite(position) ||
          position < candidate.startSec || position >= candidate.endSec - 0.05) return;
      this.triggerSegment({ ...latest, currentTimeSec: position }, candidate);
    }, delayMs);
  }

  private offerHighlight(snapshot: PlaybackSessionSnapshot): void {
    if (this.highlightPrompted || this.scheduler.nowMs() - this.lastPromptAtMs < PROMPT_GAP_MS ||
        !this.canGoToHighlight()) return;
    this.manualSegment = null;
    this.highlightPrompted = true;
    this.highlightAtMs = this.scheduler.nowMs();
    this.onHighlightPrompt?.(snapshot.sessionId);
  }

  private triggerSegment(snapshot: PlaybackSessionSnapshot, segment: SponsorSegment): void {
    if (!this.isEffectiveEnabled(snapshot) || this.skippedUuidsInSession.has(segment.uuid) || !snapshot.videoId) {
      return;
    }
    this.skippedUuidsInSession.add(segment.uuid);

    if (segment.policy === 'manual') {
      this.lastPromptAtMs = this.scheduler.nowMs();
      this.highlightAtMs = -PROMPT_GAP_MS;
      this.manualSegment = segment;
      this.onManualPrompt?.({
        sessionId: snapshot.sessionId,
        segment,
      });
      this.recomputeSchedule(this.playback.getSnapshot());
      return;
    }

    if (segment.policy === 'auto' && this.skipPast(snapshot, segment)) {
      this.onAutoSkip?.(segment.category);
    }
  }

  /**
   * Skips a segment the user accepted from its prompt, with the same undo record as
   * an automatic skip. Declines when the prompt's video is no longer playing or the segment is over.
   */
  public acceptManualSkip(prompt: ManualSkipPrompt): boolean {
    const snapshot = this.playback.getSnapshot();
    if (
      !this.isEffectiveEnabled(snapshot) ||
      prompt.sessionId !== snapshot.sessionId || this.manualSegment !== prompt.segment || this.deferForAd?.() ||
      !MANUAL_SKIP_PHASES.has(snapshot.phase)
    ) {
      return false;
    }
    // The remote can be pressed after a seek but before the next timeupdate.
    const position = this.readMediaTime ? this.readMediaTime(true) : snapshot.currentTimeSec;
    if (position !== undefined && position < prompt.segment.startSec) {
      this.rewindManual(prompt.segment);
      return false;
    }
    this.dismissManual();
    if (position === undefined || !Number.isFinite(position)) return false;
    return this.skipPast({ ...snapshot, currentTimeSec: position }, prompt.segment);
  }

  private skipPast(snapshot: PlaybackSessionSnapshot, segment: SponsorSegment): boolean {
    return this.seekWithUndo(snapshot, segment.uuid, segment.endSec);
  }

  private seekWithUndo(snapshot: PlaybackSessionSnapshot, segmentUuid: string, toSec: number): boolean {
    const fromSec = snapshot.currentTimeSec;
    if (!snapshot.videoId || toSec <= fromSec + 0.05) {
      return false;
    }
    this.lastSkipRecord = {
      sessionId: snapshot.sessionId,
      videoId: snapshot.videoId,
      segmentUuid,
      fromSec,
      toSec,
    };
    this.onSeekTo(toSec, snapshot.sessionId);
    return true;
  }

  private clearPendingTimer(): void {
    if (this.pendingTimer !== null) {
      this.scheduler.clearTimer(this.pendingTimer);
      this.pendingTimer = null;
    }
  }

  private resetSessionWork(): void {
    this.clearPendingTimer();
    if (this.fetchController) {
      this.fetchController.abort();
      this.fetchController = null;
    }
    this.dismissManual();
    this.activeSegments = [];
    this.highlight = null;
    this.highlightPrompted = false;
    this.wholeVideo = null;
    this.lastPromptAtMs = -PROMPT_GAP_MS;
    this.highlightAtMs = -PROMPT_GAP_MS;
    this.activeSessionId = 0;
    this.skippedUuidsInSession.clear();
    this.lastSkipRecord = null;
    this.onMarks?.([]);
  }
}

export function normalizeSegmentsByPolicy(
  rawSegments: readonly RawValidatedSegment[],
  policies: Readonly<Record<SponsorCategory, SkipPolicy>>,
  durationSec: number | null,
): readonly SponsorSegment[] {
  const mapped: SponsorSegment[] = [];
  for (const seg of rawSegments) {
    const policy = policies[seg.category];
    if (policy === 'off') {
      continue;
    }
    const clampedEnd = durationSec !== null ? Math.min(seg.endSec, durationSec) : seg.endSec;
    if (clampedEnd - seg.startSec < MIN_SEGMENT_LENGTH_SEC) {
      continue;
    }
    mapped.push({
      ...seg,
      endSec: clampedEnd,
      policy,
    });
  }

  mapped.sort((a, b) => a.startSec - b.startSec || b.endSec - a.endSec);

  const normalized: SponsorSegment[] = [];
  // A manual interval between two overlapping automatic intervals must not split the jump.
  const last: Partial<Record<SkipPolicy, number>> = {};
  for (const seg of mapped) {
    const index = last[seg.policy] ?? -1;
    const prev = normalized[index];
    if (prev && seg.startSec <= prev.endSec + 0.05) {
      normalized[index] = {
        ...prev,
        endSec: Math.max(prev.endSec, seg.endSec),
      };
    } else {
      last[seg.policy] = normalized.length;
      normalized.push(seg);
    }
  }
  return normalized;
}

function extractMatchingVideoMarks(payload: unknown, expectedVideoId: string): VideoMarks {
  if (!Array.isArray(payload)) {
    return NO_MARKS;
  }
  const results: RawValidatedSegment[] = [];
  let highlight: HighlightMark | null = null;
  let wholeVideo: WholeVideoLabel | null = null;
  for (const entry of payload) {
    if (!isRecord(entry) || entry['videoID'] !== expectedVideoId) {
      continue;
    }
    const segments = entry['segments'];
    if (!Array.isArray(segments)) {
      continue;
    }
    for (const rawSeg of segments) {
      if (results.length >= 64) return { segments: results, highlight, wholeVideo };
      if (!isRecord(rawSeg)) {
        continue;
      }
      const uuid = typeof rawSeg['UUID'] === 'string' ? rawSeg['UUID'].trim() : '';
      const category = typeof rawSeg['category'] === 'string' ? rawSeg['category'] : '';
      const actionType =
        typeof rawSeg['actionType'] === 'string' ? rawSeg['actionType'] : 'skip';
      const bounds = rawSeg['segment'];
      if (category === HIGHLIGHT_CATEGORY && actionType === 'poi') {
        const timeSec: unknown = Array.isArray(bounds) ? bounds[0] : undefined;
        if (!highlight && uuid.length > 0 && typeof timeSec === 'number' && Number.isFinite(timeSec) && timeSec > 0) {
          highlight = { uuid, timeSec };
        }
        continue;
      }
      if (actionType === 'full') {
        if (!wholeVideo && WHOLE_VIDEO_POLICY.has(category)) wholeVideo = category as WholeVideoLabel;
        continue;
      }
      if (
        uuid.length === 0 ||
        !SUPPORTED_CATEGORIES.has(category) ||
        actionType !== 'skip' ||
        !Array.isArray(bounds) ||
        bounds.length !== 2
      ) {
        continue;
      }
      const startSec = bounds[0];
      const endSec = bounds[1];
      if (
        typeof startSec !== 'number' ||
        typeof endSec !== 'number' ||
        !Number.isFinite(startSec) ||
        !Number.isFinite(endSec) ||
        startSec < 0 ||
        endSec - startSec < MIN_SEGMENT_LENGTH_SEC
      ) {
        continue;
      }
      results.push({
        uuid,
        category: category as SponsorCategory,
        startSec,
        endSec,
      });
    }
  }
  return { segments: results, highlight, wholeVideo };
}
