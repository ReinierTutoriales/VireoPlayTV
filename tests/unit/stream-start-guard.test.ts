import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STREAM_START_TIMEOUT_MS, StreamStartGuard } from '../../modules/content/stream-start-guard.js';

describe('StreamStartGuard', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(kept = 0) {
    const store = { until: kept };
    const world = { started: false, visible: true, unavailable: false };
    const changes: string[] = [];
    const guard = new StreamStartGuard({
      onChange: (state, reason) => changes.push(`${state}:${reason}`),
      hasStarted: () => world.started,
      canStart: () => world.visible,
      isUnavailable: () => world.unavailable,
      memory: { read: () => store.until, write: (until) => { store.until = until; } },
    });
    const play = (title: string, ad = false): void => {
      world.started = true;
      guard.watch(title);
      if (ad) guard.noteAdBreak();
      vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS);
    };
    return { guard, world, changes, store, play };
  }

  it('changes nothing and sets no timer while no ad is seen', () => {
    const { guard, changes } = setup();
    guard.watch('a');
    guard.noteError();
    expect(vi.getTimerCount()).toBe(0);
    expect(guard.state).toBe('open');
    expect(changes).toEqual([]);
  });

  it('closes on the first ad and stays closed while videos start', () => {
    const { guard, world, changes } = setup();
    guard.noteAdBreak();
    world.started = true;
    for (const title of ['a', 'b', 'c']) {
      guard.watch(title);
      vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS);
    }
    expect(changes).toEqual(['closed:ad']);
  });

  it('withdraws for good when a video does not start', () => {
    const { guard, changes } = setup();
    guard.noteAdBreak();
    guard.watch('a');
    vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS - 1);
    expect(guard.state).toBe('closed');
    vi.advanceTimersByTime(1);
    guard.noteAdBreak();
    guard.watch('b');
    expect(vi.getTimerCount()).toBe(0);
    expect(changes).toEqual(['closed:ad', 'withdrawn:timeout']);
  });

  it('withdraws on a playback error', () => {
    const { guard, changes } = setup();
    guard.noteAdBreak();
    guard.watch('a');
    guard.noteError();
    guard.noteError();
    expect(vi.getTimerCount()).toBe(0);
    expect(changes).toEqual(['closed:ad', 'withdrawn:error']);
  });

  it('stays closed however many ads arrive another way', () => {
    const { guard, changes } = setup();
    for (let i = 0; i < 20; i += 1) guard.noteAdBreak();
    expect(changes).toEqual(['closed:ad']);
  });

  it('does not take a video that nobody can play for a failure of its own', () => {
    const { guard, world, changes } = setup();
    guard.noteAdBreak();
    world.unavailable = true;
    guard.watch('private');
    guard.noteError();
    vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS);
    expect(changes).toEqual(['closed:ad']);
    world.unavailable = false;
    guard.watch('b');
    vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS);
    expect(changes).toEqual(['closed:ad', 'withdrawn:timeout']);
  });

  it('does not judge a video left before its time or while the app is hidden', () => {
    const { guard, world } = setup();
    guard.noteAdBreak();
    guard.watch('a');
    vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS - 1);
    guard.watch(null);
    vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS);
    world.visible = false;
    guard.watch('b');
    vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS);
    expect(guard.state).toBe('closed');
  });

  const DAY = 86_400_000;

  it('keeps the way closed for a day once three videos start without ads', () => {
    const { guard, store, play } = setup();
    play('seen', true);
    play('a');
    play('b');
    expect(store.until).toBe(0);
    play('c');
    const until = store.until;
    expect(until - Date.now()).toBe(DAY);
    play('d');
    expect(store.until, 'not renewed').toBe(until);
    expect(guard.state).toBe('closed');

    const next = setup(until);
    expect(next.guard.state).toBe('closed');
    for (const title of ['e', 'f', 'g', 'h']) next.play(title);
    expect(next.store.until, 'a kept closure is tried again when it ends').toBe(until);
    vi.advanceTimersByTime(DAY);
    expect(setup(until).guard.state).toBe('open');
  });

  it('forgets a kept closure on a failed start, on an ad, and when the clock is wrong', () => {
    const failed = setup(Date.now() + DAY);
    failed.guard.watch('a');
    vi.advanceTimersByTime(STREAM_START_TIMEOUT_MS);
    expect(failed.guard.state).toBe('withdrawn');
    expect(failed.store.until).toBe(0);

    const seen = setup(Date.now() + DAY);
    seen.play('a', true);
    expect(seen.store.until).toBe(0);

    expect(setup(Date.now() + 2 * DAY).guard.state).toBe('open');
    expect(setup(NaN).guard.state).toBe('open');
  });

  it('reports ads that go on in different videos asked for with the way closed', () => {
    const { guard, changes, play } = setup();
    play('first', true);
    guard.noteAdBreak(); // Same video, asked for before the closure.
    play('a', true);
    guard.noteAdBreak();
    expect(guard.adReports, 'one video is no proof').toBe(0);
    play('b', true);
    expect(guard.adReports).toBe(1);
    expect(changes).toEqual(['closed:ad', 'closed:marked-ads']);
    for (let i = 0; i < 40; i += 1) play(`v${i}`, true);
    expect(guard.adReports).toBe(8);
    expect(changes).toHaveLength(9);
  });

  it('reports nothing once the way is open again', () => {
    const { guard, world } = setup();
    guard.noteAdBreak();
    guard.watch('a');
    guard.noteError();
    world.started = true;
    for (const title of ['b', 'c', 'd']) {
      guard.watch(title);
      guard.noteAdBreak();
    }
    expect(guard.adReports).toBe(0);
  });
});
