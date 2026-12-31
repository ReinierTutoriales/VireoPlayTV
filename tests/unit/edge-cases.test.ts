import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConfigurationStore, CURRENT_SETTINGS_SCHEMA_VERSION, InMemoryStorageAdapter, MirroredSettingsStorage,
  SETTINGS_BACKUP_KEY, SETTINGS_STORAGE_KEY,
} from '../../core/configuration/configuration-store.js';
import { DocumentCommandAdapter } from '../../core/commands/document-command-adapter.js';
import { FluxCommandDispatcher } from '../../core/commands/flux-command.js';
import { ModuleRegistry } from '../../core/lifecycle/module-registry.js';
import { PlaybackStateMachine } from '../../core/lifecycle/playback-state-machine.js';
import { FluxPlaybackQueue } from '../../core/lifecycle/flux-queue.js';
import { BridgeGuard } from '../../core/security/bridge-guard.js';
import { FluxBridgeClient } from '../../core/security/flux-bridge.js';
import { StreamStartGuard, STREAM_START_TIMEOUT_MS } from '../../modules/content/stream-start-guard.js';
import { CosmeticShield } from '../../modules/content/cosmetic-shield.js';
import { FluxDisplayModule, type SwitchHoldMedia } from '../../modules/display/flux-display.js';
import { BLACK_SCREEN_WAIT_MS, FluxDim } from '../../modules/display/flux-dim.js';
import { SmartSkipModule } from '../../modules/playback/smart-skip.js';
import { SmartSpeedModule } from '../../modules/playback/smart-speed.js';
import { FluxResume } from '../../modules/playback/flux-resume.js';
import { FluxUIModule, listScrollOffset } from '../../modules/interface/flux-ui.js';

const CONTEXT = { origin: 'https://www.youtube.com', isTopFrame: true, documentVisibilityState: 'visible' as const };

describe('settings store', () => {
  const failing = () => {
    const area = new InMemoryStorageAdapter();
    const state = { fail: false };
    const storage = {
      read: (key: string) => area.read(key),
      writeAtomic: (key: string, value: string) => {
        if (state.fail && key === SETTINGS_STORAGE_KEY) throw new Error('QuotaExceededError');
        area.writeAtomic(key, value);
      },
    };
    return { area, state, storage };
  };

  it('keeps the earlier backup when the settings that would replace it cannot be stored', async () => {
    const { area, state, storage } = failing();
    const store = new ConfigurationStore(storage);
    await store.load();
    await store.update((s) => ({ ...s, ui: { ...s.ui, clock24Hour: true } }));
    await store.reset();
    const backup = area.read(SETTINGS_BACKUP_KEY);
    state.fail = true;
    await expect(store.restoreBackup()).rejects.toThrow('QuotaExceededError');
    expect(area.read(SETTINGS_BACKUP_KEY)).toBe(backup);
    state.fail = false;
    expect(await store.restoreBackup()).toBe(true);
    expect(store.get().ui.clock24Hour).toBe(true);
  });

  it('takes nothing more once disposed, and still stores the change made just before', async () => {
    const area = new InMemoryStorageAdapter();
    const store = new ConfigurationStore(area);
    await store.load();
    const last = store.update((s) => ({ ...s, ui: { ...s.ui, showClock: true } }));
    store.dispose();
    await last;
    expect(JSON.parse(area.read(SETTINGS_STORAGE_KEY) ?? '{}').ui.showClock).toBe(true);
    for (const work of [store.load(), store.reset(), store.restoreBackup(), store.update((s) => s)]) {
      await expect(work).rejects.toThrow('disposed');
    }
  });

  it('puts the native copy in the page storage at once, for what reads it at the next start', async () => {
    const primary = new InMemoryStorageAdapter();
    const copy = JSON.stringify({ schemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION, ui: { skipAccountQuestion: true } });
    const storage = new MirroredSettingsStorage(primary, { read: () => copy, write: () => true });
    expect((await new ConfigurationStore(storage).load()).ui.skipAccountQuestion).toBe(true);
    expect(primary.read(SETTINGS_STORAGE_KEY)).toBe(copy);
  });
});

describe('FluxDim', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const setup = () => {
    const view = new EventTarget();
    const doc = Object.assign(new EventTarget(), {
      defaultView: view, visibilityState: 'visible', body: { appendChild: () => undefined },
      createElement: () => ({ setAttribute: () => undefined, remove: () => undefined }),
    });
    const playback = new PlaybackStateMachine();
    const onWake = vi.fn();
    const dim = new FluxDim({ document: doc as unknown as Document, playback, getDimAfterMinutes: () => 5, onWake });
    const { sessionId } = playback.startSession({ videoId: 'aaaaaaaaaaa', durationSec: 3600 }).snapshot;
    playback.updateSession({ sessionId, phase: 'playing' });
    const show = (state: 'hidden' | 'visible'): void => {
      doc.visibilityState = state;
      doc.dispatchEvent(new Event('visibilitychange'));
    };
    return { dim, view, playback, sessionId, onWake, show };
  };

  it('brings the picture back after playback stopped, also when the idle time changes meanwhile', () => {
    const t = setup();
    vi.advanceTimersByTime(5 * 60_000);
    expect(t.dim.getState()).toBe('dimmed');
    t.playback.updateSession({ sessionId: t.sessionId, phase: 'paused' });
    t.dim.refresh();
    vi.advanceTimersByTime(BLACK_SCREEN_WAIT_MS);
    expect(t.dim.getState()).toBe('off');
    expect(t.onWake).toHaveBeenCalledOnce();
    t.dim.dispose();
  });

  it('is off when the app is opened again, and the idle time starts over', () => {
    const t = setup();
    t.dim.showBlackScreen(true);
    t.show('hidden');
    expect(t.dim.getState()).toBe('black');
    t.show('visible');
    expect(t.dim.getState()).toBe('off');
    vi.advanceTimersByTime(4 * 60_000);
    t.show('visible');
    vi.advanceTimersByTime(5 * 60_000 - 1);
    expect(t.dim.getState()).toBe('off');
    vi.advanceTimersByTime(1);
    expect(t.dim.getState()).toBe('dimmed');
    t.dim.dispose();
  });

  it('wakes for a pointer, whose press never reaches the page', () => {
    const t = setup();
    const press = (): Event => {
      const event = new Event('pointerdown', { cancelable: true });
      t.view.dispatchEvent(event);
      return event;
    };
    vi.advanceTimersByTime(4 * 60_000);
    expect(press().defaultPrevented).toBe(false);
    vi.advanceTimersByTime(4 * 60_000);
    expect(t.dim.getState()).toBe('off');
    t.dim.showBlackScreen(true);
    expect(press().defaultPrevented).toBe(true);
    expect(t.dim.getState()).toBe('off');
    t.dim.dispose();
  });
});

describe('FluxDisplay rate ownership', () => {
  type Call = { op: string; fps?: number; answer: (value: unknown) => void };

  async function setup(isWatching = false) {
    const config = new ConfigurationStore();
    await config.update((s) => ({
      ...s, display: { ...s.display, enabled: true, autoFrameRate: true, switchHoldMs: 1000 },
    }));
    const playback = new PlaybackStateMachine();
    const calls: Call[] = [];
    const display = new FluxDisplayModule({
      config, playback, getContext: () => CONTEXT, isWatching: () => isWatching,
      bridge: new FluxBridgeClient({
        transport: {
          invoke: (op, payload) => {
            if (op === 'capabilities.query') {
              return { platform: 'android-tv', supportsFrameRateHint: true, supportedRefreshRates: [24, 60], matchContentFrameRate: 'always' };
            }
            if (op !== 'display.setFrameRateHint') {
              calls.push({ op, answer: () => undefined });
              return true;
            }
            return new Promise((answer) => calls.push({ op, fps: (JSON.parse(payload) as { fps: number }).fps, answer }));
          },
        },
      }),
    });
    display.enable();
    const play = (videoId: string): number => {
      const { sessionId } = playback.startSession({ videoId, durationSec: 600 }).snapshot;
      playback.updateSession({ sessionId, phase: 'playing' });
      return sessionId;
    };
    const sent = (count: number) => vi.waitFor(() => expect(calls.length).toBe(count));
    const restores = () => calls.filter(({ op }) => op === 'display.restoreFrameRate').length;
    return { display, playback, calls, play, sent, restores };
  }

  it('leaves the rate of a new video alone when the return to the earlier one ends late', async () => {
    const t = await setup();
    t.play('aaaaaaaaaaa');
    const first = t.display.applyVideoFrameRate(24);
    await t.sent(1);
    t.calls[0]?.answer(true);
    await first;
    const resumed = t.display.reapplyAfterResume();
    await t.sent(2);
    t.play('bbbbbbbbbbb');
    const second = t.display.applyVideoFrameRate(24);
    await vi.waitFor(() => expect(t.calls.filter(({ fps }) => fps === 24)).toHaveLength(3));
    const before = t.restores();
    t.calls.at(-1)?.answer(true);
    await second;
    t.calls[1]?.answer(true);
    await resumed;
    expect(t.display.getRequestedFps()).toBe(24);
    expect(t.restores()).toBe(before);
    t.display.dispose();
  });

  it('gives the rate back when the video ended before native answered', async () => {
    const t = await setup();
    const session = t.play('aaaaaaaaaaa');
    const first = t.display.applyVideoFrameRate(24);
    await t.sent(1);
    t.calls[0]?.answer(true);
    await first;
    const second = t.display.applyVideoFrameRate(60);
    await t.sent(2);
    t.playback.updateSession({ sessionId: session, phase: 'ended' });
    t.calls[1]?.answer(true);
    expect(await second).toBe(false);
    expect(t.restores()).toBe(1);
    expect(t.display.getRequestedFps()).toBeNull();
    t.display.dispose();
  });

  it('does not leave the rate of the earlier video when the request of the new one fails', async () => {
    const t = await setup();
    t.play('aaaaaaaaaaa');
    const first = t.display.applyVideoFrameRate(24);
    await t.sent(1);
    t.play('bbbbbbbbbbb');
    const second = t.display.applyVideoFrameRate(60);
    await t.sent(2);
    t.calls[0]?.answer(true);
    await first;
    t.calls[1]?.answer(false);
    expect(await second).toBe(false);
    expect(t.restores()).toBe(1);
    t.display.dispose();
  });

  it('keeps a held video paused behind Home and lets it go on return', async () => {
    const t = await setup();
    t.play('aaaaaaaaaaa');
    const media = Object.assign(new EventTarget(), {
      paused: false,
      pause: vi.fn(() => { media.paused = true; }),
      play: vi.fn(() => { media.paused = false; }),
    });
    const first = t.display.applyVideoFrameRate(24, media as unknown as SwitchHoldMedia);
    await t.sent(1);
    vi.useFakeTimers();
    try {
      t.calls[0]?.answer(true);
      await first;
      expect(media.pause).toHaveBeenCalledOnce();
      t.display.pauseHold();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(media.play).not.toHaveBeenCalled();
      void t.display.reapplyAfterResume();
      await vi.advanceTimersByTimeAsync(0);
      expect(media.play).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
    t.display.dispose();
  });
});

describe('ads and the marks of the video', () => {
  it('takes the highlight offer away when an ad starts, and makes it again after the ad', async () => {
    const config = new ConfigurationStore();
    await config.update((s) => ({ ...s, smartSkip: { ...s.smartSkip, enabled: true, highlight: true } }));
    const playback = new PlaybackStateMachine();
    const videoId = 'highlight001';
    let ad = false;
    let now = 0;
    const offers = vi.fn();
    const dismiss = vi.fn();
    const seeks: number[] = [];
    const skip = new SmartSkipModule({
      config, playback, deferForAd: () => ad, onHighlightPrompt: offers, onManualDismiss: dismiss,
      scheduler: { nowMs: () => now, setTimer: () => 1, clearTimer: () => undefined },
      fetchFn: async () => Response.json([{ videoID: videoId, segments: [
        { UUID: 'poi-1', category: 'poi_highlight', actionType: 'poi', segment: [60, 60] },
      ] }]),
      onSeekTo: (time) => seeks.push(time),
    });
    skip.enable();
    const { sessionId } = playback.startSession({ videoId, durationSec: 90 }).snapshot;
    const at = (currentTimeSec: number): void => { playback.updateSession({ sessionId, phase: 'playing', currentTimeSec }); };
    at(1);
    await vi.waitFor(() => expect(offers).toHaveBeenCalledOnce());
    ad = true;
    now = 1000;
    at(2);
    at(3);
    expect(dismiss).toHaveBeenCalledOnce();
    expect(skip.goToHighlight(sessionId)).toBe(false);
    ad = false;
    at(4);
    expect(offers).toHaveBeenCalledTimes(2);
    expect(skip.goToHighlight(sessionId)).toBe(true);
    // The way back waits for the ad too, and is not lost.
    ad = true;
    expect([skip.canUndoSkip(), skip.undoLastSkip()]).toEqual([false, false]);
    ad = false;
    expect(skip.undoLastSkip()).toBe(true);
    expect(seeks).toEqual([60, 4]);
    skip.dispose();
  });

  it('counts the start of the video from the end of its opening ad, and returns the rate it stored', async () => {
    const config = new ConfigurationStore();
    await config.update((s) => ({ ...s, smartSpeed: { ...s.smartSpeed, defaultRate: 1.5 } }));
    const playback = new PlaybackStateMachine();
    let ad = true;
    const speed = new SmartSpeedModule({ config, playback, isAdShowing: () => ad });
    const media = Object.assign(new EventTarget(), { playbackRate: 1, defaultPlaybackRate: 1 });
    const set = (rate: number): number => {
      media.playbackRate = rate;
      media.dispatchEvent(new Event('ratechange'));
      return media.playbackRate;
    };
    vi.useFakeTimers();
    try {
      speed.enable();
      speed.attachMediaElement(media as unknown as HTMLMediaElement);
      const { sessionId } = playback.startSession({ videoId: 'aaaaaaaaaaa', durationSec: 60 }).snapshot;
      playback.updateSession({ sessionId, phase: 'playing', currentTimeSec: 1 });
      vi.advanceTimersByTime(20_000);
      playback.updateSession({ sessionId, phase: 'playing', currentTimeSec: 20 });
      ad = false;
      playback.updateSession({ sessionId, phase: 'playing', currentTimeSec: 0 });
      expect(set(1)).toBe(1.5);
      speed.setHeld(true);
      media.playbackRate = 4;
      expect(await speed.setPlaybackRate(1.25)).toBe(1.25);
      expect(media.playbackRate).toBe(4);
      speed.setHeld(false);
      expect(await speed.setPlaybackRate(2, 'UC_OTHER')).toBe(2);
      expect(media.playbackRate).toBe(1.25);
    } finally {
      vi.useRealTimers();
      speed.dispose();
    }
  });

  it('stores where the video was, not the time of the ad it was left in', async () => {
    const storage = new InMemoryStorageAdapter();
    const playback = new PlaybackStateMachine();
    let ad = false;
    const resume = new FluxResume({
      storage, isEnabled: () => true, isHeld: () => ad, getContentLength: () => 600,
      seek: () => undefined, onResume: () => undefined,
    });
    playback.on('stateChanged', ({ previous, current }) => resume.observe(previous, current));
    await resume.load();
    const { sessionId } = playback.startSession({ videoId: 'aaaaaaaaaaa', durationSec: 600 }).snapshot;
    const at = (currentTimeSec: number): void => { playback.updateSession({ sessionId, phase: 'playing', currentTimeSec }); };
    at(1);
    at(300);
    ad = true;
    at(45);
    // The ad is already forgotten when the next video reports.
    ad = false;
    playback.startSession({ videoId: 'bbbbbbbbbbb', durationSec: 600 });
    await vi.waitFor(() => expect(storage.read('vireoplay.resume.v2')).toContain(',300,'));
    expect(storage.read('vireoplay.resume.v2')).not.toContain(',45,');
  });
});

describe('start of the stream', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const setup = () => {
    const world = { started: false, able: true };
    const guard = new StreamStartGuard({
      onChange: () => undefined, hasStarted: () => world.started, canStart: () => world.able, isUnavailable: () => false,
      memory: { read: () => 0, write: () => undefined },
    });
    return { world, guard };
  };

  it('is not judged by an error of the video that was open before it closed', () => {
    const { guard } = setup();
    guard.watch('before');
    guard.noteAdBreak();
    guard.noteError();
    expect(guard.state).toBe('closed');
    guard.watch('after');
    guard.noteError();
    expect(guard.state).toBe('withdrawn');
  });

  it('does not count the time behind Home or without a connection', () => {
    const { guard, world } = setup();
    guard.noteAdBreak();
    guard.watch('a');
    vi.advanceTimersByTime(1000);
    world.able = false;
    guard.pause();
    vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS * 4);
    guard.resume();
    expect(vi.getTimerCount()).toBe(0);
    world.able = true;
    guard.resume();
    vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS - 1);
    expect(guard.state).toBe('closed');
    vi.advanceTimersByTime(1);
    expect(guard.state).toBe('withdrawn');
  });
});

it('never enables a module that failed to initialize, and tries it again when asked', async () => {
  const steps: string[] = [];
  let fail = true;
  const module = (id: string, failing: boolean) => ({
    id,
    initialize: () => { steps.push(`${id}:init`); if (failing && fail) throw new Error('boom'); },
    enable: () => { steps.push(`${id}:on`); }, disable: () => undefined, dispose: () => undefined,
  });
  const registry = new ModuleRegistry();
  registry.register(module('broken', true));
  await registry.initializeAll();
  expect(await registry.setEnabled('broken', true)).toBe(false);
  expect(steps).toEqual(['broken:init', 'broken:init']);
  fail = false;
  expect(await registry.setEnabled('broken', true)).toBe(true);
  // Turned off before it was ever made: it is made when it is turned on.
  registry.register(module('late', false));
  await registry.setEnabled('late', false);
  expect(await registry.setEnabled('late', true)).toBe(true);
  expect(steps.slice(2)).toEqual(['broken:init', 'broken:on', 'late:init', 'late:on']);
  await registry.disposeAll();
});

it('goes back to the video that was on when a queued one was opened over it', () => {
  const playback = new PlaybackStateMachine();
  const queue = new FluxPlaybackQueue(playback, () => true);
  for (const videoId of ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']) queue.add({ videoId });
  const play = (videoId: string): void => { playback.startSession({ videoId, durationSec: 100 }); };
  queue.next();
  play('aaaaaaaaaaa');
  queue.next();
  play('bbbbbbbbbbb');
  queue.next();
  play('ccccccccccc');
  // Twice back inside the queue.
  expect(queue.previous()).toBe(true);
  play('bbbbbbbbbbb');
  expect(queue.previous()).toBe(true);
  play('aaaaaaaaaaa');
  // Another video, and the second one opened again over it: before it comes that video, not the first.
  play('zzzzzzzzzzz');
  expect(queue.next()).toBe(true);
  play('bbbbbbbbbbb');
  expect(queue.previous()).toBe(false);
  queue.dispose();
});

it('takes one press of a held track key, and repeats of a seek key', () => {
  const view = new EventTarget();
  const dispatcher = new FluxCommandDispatcher();
  const calls: string[] = [];
  for (const id of ['playback.next', 'playback.previous']) {
    dispatcher.register({ id, description: id, execute: () => { calls.push(id); return true; } });
  }
  const adapter = new DocumentCommandAdapter({ defaultView: view } as unknown as Document, dispatcher);
  for (const repeat of [false, true, true]) {
    for (const key of ['MediaTrackNext', 'MediaTrackPrevious']) {
      view.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key, repeat }));
    }
  }
  expect(calls).toEqual(['playback.next', 'playback.previous']);
  adapter.dispose();
});

it('refuses a frame rate request with members it does not know', () => {
  const guard = new BridgeGuard({ allowedOrigins: ['https://www.youtube.com'] });
  const ask = (payload: Record<string, unknown>) => guard.validate(CONTEXT, { operation: 'display.setFrameRateHint', sessionId: 1, payload }).ok;
  expect(ask({ fps: 24, seamlessOnly: true })).toBe(true);
  expect(ask({ fps: 24, force: true })).toBe(false);
});

it('writes one rule for each trimmed selector and refuses those that could swallow the next', () => {
  const style = { id: '', textContent: '', remove: () => undefined };
  const doc = {
    head: { appendChild: () => undefined }, getElementById: () => null, createElement: () => style,
  } as unknown as Document;
  const shield = new CosmeticShield(doc);
  shield.setSelectors(['  .one ', '.one', '.two/* open', '.three\\', '.four']);
  shield.setEnabled(true);
  expect(shield.getActiveSelectors()).toEqual(['.one', '.four']);
  expect(style.textContent).toBe('.one{display:none!important}\n.four{display:none!important}');
});

it('keeps the start of a row as tall as the list in sight', () => {
  expect(listScrollOffset(0, 300, 490, 500, 2000, 15)).toBe(300);
  expect(listScrollOffset(0, 300, 470, 500, 2000, 15)).toBe(285);
});

it('shows the newest read of a counter when its answers arrive out of order', async () => {
  const ui = new FluxUIModule({ config: new ConfigurationStore() });
  const view: { info?: string } = {};
  const inside = ui as unknown as { rows: unknown[]; loadInfo(row: unknown, item: unknown): void };
  inside.rows = [view];
  const answers: ((text: string) => void)[] = [];
  const item = { getInfo: () => new Promise<string>((resolve) => { answers.push(resolve); }) };
  for (let i = 0; i < 3; i += 1) inside.loadInfo(view, item);
  answers[1]?.('second');
  await vi.waitFor(() => expect(view.info).toBe('second'));
  answers[0]?.('first');
  await Promise.resolve();
  expect(view.info).toBe('second');
  answers[2]?.('third');
  await vi.waitFor(() => expect(view.info).toBe('third'));
});
