import { readFileSync } from 'node:fs';

// Whole playback sessions, each one the case of a fault that isolated tests did not show or could
// not show. `run` is evaluated in the page, with `host` from host-page.js; it returns what
// happened, and `expect` is what must have happened.

/** A card under a video, as the TV client rendered it. */
const TILE = readFileSync(new URL('../fixtures/tv-client/tile-watch-next.html', import.meta.url), 'utf8');
const renderedTile = (id, author) => TILE.replace('ANxg71I37yQ', id).replace('SampleWatchNextChannel', author);

const AD = { seconds: 12 };
const SEGMENT = (start, end) => ({ category: 'sponsor', actionType: 'skip', segment: [start, end], UUID: `s${start}`, locked: 0, votes: 1, videoDuration: 0 });
const CHANNEL = `/tv#/channel?id=UC${'a'.repeat(22)}`;
const ALWAYS_SKIP = { smartSkip: { enabled: true } };

/** Settled: whatever the end of the video started has already started. */
const AFTER = 700;

const queueAfter = (action) => `
  await host.playing('requested00');
  await host.queue('queued00001', 'queued00002');
  ${action}
  await host.until(() => host.opened().length > 0);
  await host.wait(${AFTER});
  return { opened: host.opened(), hostEnds: host.log.hostEnds };`;

const queueless = `
  await host.playing('requested00');
  await host.wait(150);
  await host.seekFromEnd(0);
  await host.until(() => host.opened().length > 0);
  await host.wait(${AFTER});
  return { opened: host.opened(), hostEnds: host.log.hostEnds };`;

const markCases = ['ended', 'seeked', 'pause', 'timeupdate'].flatMap((unmarkOn) => [
  {
    name: `ad before the video, mark dropped on ${unmarkOn}: the queue waits for the video`,
    page: { preroll: { requested00: { ...AD, unmarkOn } } },
    run: `
      await host.queue('queued00001');
      const seen = await host.playing('requested00');
      const early = host.opened().length;
      await host.seekFromEnd(0.4);
      await host.until(() => host.opened().length > 0);
      await host.wait(${AFTER});
      return { seen, early, opened: host.opened(), hostEnds: host.log.hostEnds };`,
    expect: { seen: true, early: 0, opened: ['queued00001'], hostEnds: 0 },
  },
  {
    name: `ad in the middle, mark dropped on ${unmarkOn}: the video goes on where it was`,
    run: `
      await host.playing('requested00');
      await host.queue('queued00001');
      await host.seekFromEnd(20);
      await host.wait(200);
      host.midroll({ seconds: 12, unmarkOn: '${unmarkOn}' });
      await host.wait(200);
      const seen = await host.playing('requested00');
      const at = Math.round(host.video().currentTime / 5) * 5;
      return { seen, at, opened: host.opened() };`,
    expect: { seen: true, at: 20, opened: [] },
  },
]);

/** The sleep timer set to the end of the video with the remote, and the menu closed at once. */
const SLEEP_AT_END = `
      host.send('flux.ui.toggleSettings');
      for (const step of ['[role="tab"][data-page="Playback"]', '[data-id="page.PlaybackMore"]']) {
        await host.wait(80);
        document.querySelector(step).click();
      }
      await host.wait(80);
      document.querySelector('[data-id="playback.sleep"]').focus();
      for (let i = 0; i < 4; i += 1) await host.tap('ArrowRight');
      host.send('flux.ui.toggleSettings');`;

/** Runs into an ad joined at `from` and reports whether only it was passed over. */
const EMBEDDED = (from, to) => `
  const video = host.video();
  await host.until(() => video.currentTime > 0.1);
  if (${from} > 2) video.currentTime = ${from} - 1.5;
  let last = video.currentTime, watched = 0, landed = 0;
  video.addEventListener('timeupdate', () => {
    const now = video.currentTime;
    if (now >= ${from} && now < ${to}) watched += Math.max(0, Math.min(1, now - last));
    if (now - last > 1) landed = now;
    last = now;
  });
  await host.until(() => video.currentTime > ${to} + 1, 15000);
  return { onlyAd: landed > ${from} && landed <= ${to} + 0.3, adLeft: landed >= ${to} - 1.2, watchedAd: watched < 5 };`;

export const scenarios = [
  {
    name: 'queue: natural end',
    run: queueAfter('await host.seekFromEnd(0.5);'),
    expect: { opened: ['queued00001'], hostEnds: 0 },
  },
  {
    name: 'queue: jump to the end while playing',
    run: queueAfter('await host.seekFromEnd(0);'),
    expect: { opened: ['queued00001'], hostEnds: 0 },
  },
  {
    name: 'queue: jump to the end while paused',
    run: queueAfter('host.video().pause(); await host.wait(100); await host.seekFromEnd(0);'),
    expect: { opened: ['queued00001'], hostEnds: 0 },
  },
  {
    name: 'queue: every entry plays once, then the client goes on',
    run: `
      await host.playing('requested00');
      await host.queue('queued00001', 'queued00002');
      for (const id of ['requested00', 'queued00001', 'queued00002']) {
        await host.playing(id);
        await host.seekFromEnd(id === 'queued00001' ? 0 : 0.4);
        await host.until(() => host.video().ended || host.video().currentTime < 5);
      }
      await host.playing('recommend00');
      return host.opened();`,
    expect: ['queued00001', 'queued00002', 'host:recommend00'],
  },
  {
    name: 'queue: the same video played again to its end',
    run: `
      await host.playing('requested00');
      await host.queue('requested00', 'queued00002');
      await host.seekFromEnd(0);
      await host.until(() => host.opened().length === 1);
      await host.wait(400);
      await host.playing('requested00');
      await host.seekFromEnd(0);
      await host.until(() => host.opened().length === 2);
      await host.wait(${AFTER});
      return host.opened();`,
    expect: ['requested00', 'queued00002'],
  },
  {
    name: 'queue: the source of the video is loaded again before its end',
    run: queueAfter(`await host.seekFromEnd(10); host.reload(); await host.wait(300);
      await host.playing('requested00'); await host.seekFromEnd(0);`),
    expect: { opened: ['queued00001'], hostEnds: 0 },
  },
  {
    name: 'queue: autoplay turned off in the client still plays the queue',
    page: { autoplayOff: true },
    storage: { 'yt.leanback.default::AUTONAV_FOR_SIGN_OUT': '{"data":false}' },
    run: queueAfter('await host.seekFromEnd(0);'),
    expect: { opened: ['queued00001'], hostEnds: 0 },
  },
  {
    name: 'queue: next-track key',
    run: queueAfter("host.key('MediaTrackNext');"),
    expect: { opened: ['queued00001'], hostEnds: 0 },
  },
  {
    name: 'queue: an entry with an ad before it',
    page: { preroll: { queued00001: { ...AD, unmarkOn: 'pause' } } },
    run: `
      await host.playing('requested00');
      await host.queue('queued00001', 'queued00002');
      await host.seekFromEnd(0);
      const seen = await host.playing('queued00001');
      await host.wait(${AFTER});
      return { seen, opened: host.opened() };`,
    expect: { seen: true, opened: ['queued00001'] },
  },
  {
    name: 'queue: an unavailable entry is passed over',
    page: { lengths: { queued00001: 0 } },
    slow: true,
    run: `
      await host.playing('requested00');
      await host.queue('queued00001', 'queued00002');
      await host.seekFromEnd(0);
      await host.until(() => host.opened().length === 2, 23000);
      await host.playing('queued00002');
      return host.opened();`,
    expect: ['queued00001', 'queued00002'],
  },
  {
    name: 'queue: nothing is used up without a connection',
    page: { lengths: { queued00001: 0 } },
    slow: true,
    offlineAfterMs: 1500,
    run: `
      await host.playing('requested00');
      await host.queue('queued00001', 'queued00002');
      await host.wait(300);
      await host.seekFromEnd(0);
      await host.wait(22000);
      return { online: navigator.onLine, opened: host.opened() };`,
    expect: { online: false, opened: ['queued00001'] },
  },
  {
    name: 'repeat: the video starts again and the queue waits',
    run: `
      await host.playing('requested00');
      await host.queue('queued00001');
      const pressed = await host.press('Playback', 'PlaybackMore', 'playback.repeat');
      const again = [];
      for (const lead of [0.4, 0]) {
        await host.seekFromEnd(lead);
        // Chromium itself pauses about 1 in 100 videos restarted twice, half a second later, also
        // without the bundle. So this looks for the restart, not for the state after a fixed time.
        again.push(await host.until(() => host.video().currentTime > 0.05 && host.video().currentTime < 5 && !host.video().paused));
      }
      await host.wait(900);
      return { pressed, again, opened: host.opened() };`,
    expect: { pressed: true, again: [true, true], opened: [] },
  },
  {
    name: 'repeat: the end reached while paused opens nothing',
    run: `
      await host.playing('requested00');
      await host.queue('queued00001');
      await host.press('Playback', 'PlaybackMore', 'playback.repeat');
      host.video().pause();
      await host.wait(100);
      await host.seekFromEnd(0);
      await host.wait(${AFTER});
      return host.opened();`,
    expect: [],
  },
  {
    name: 'channel: the row goes on in order, at a jump too',
    page: { channel: ['channel0001', 'channel0002', 'channel0003'] },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      for (const lead of [0, 0.4]) {
        const id = 'channel000' + (host.log.opened.length);
        await host.playing(id);
        await host.wait(200);
        await host.seekFromEnd(lead);
        const count = host.log.opened.length;
        await host.until(() => host.log.opened.length > count);
      }
      await host.wait(${AFTER});
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'channel0002', 'channel0003'],
  },
  {
    name: 'channel: a queued video plays first and the row goes on after it',
    page: { channel: ['channel0001', 'channel0002', 'channel0003'] },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.queue('queued00001');
      await host.seekFromEnd(0);
      await host.playing('queued00001');
      await host.seekFromEnd(0);
      await host.playing('channel0002');
      await host.wait(${AFTER});
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'queued00001', 'channel0002'],
  },
  ...markCases,
  {
    name: 'ad: the mark left on the video does not stop the queue',
    page: { staleMark: true, lengths: { requested00: 600 }, preroll: { requested00: { ...AD } } },
    run: `
      await host.queue('queued00001');
      await host.playing('requested00');
      await host.wait(400);
      await host.seekFromEnd(0);
      await host.until(() => host.opened().length > 0);
      await host.wait(${AFTER});
      return { opened: host.opened(), hostEnds: host.log.hostEnds };`,
    expect: { opened: ['queued00001'], hostEnds: 0 },
  },
  {
    name: 'ad: two in a row before the video',
    page: { preroll: { requested00: { seconds: 6, unmarkOn: 'seeked' } } },
    run: `
      const seen = await host.playing('requested00');
      await host.queue('queued00001');
      host.midroll({ seconds: 15, unmarkOn: 'pause' });
      await host.wait(100);
      const back = await host.playing('requested00');
      return { seen, back, muted: host.video().muted, rate: host.video().playbackRate, opened: host.opened() };`,
    expect: { seen: true, back: true, muted: false, rate: 1, opened: [] },
  },
  {
    name: 'FluxSkip: a part up to the end hands over to the queue once',
    settings: ALWAYS_SKIP,
    segments: { requested00: [SEGMENT(25, 40)] },
    run: queueAfter('await host.wait(400); await host.seekFromEnd(15.5);'),
    expect: { opened: ['queued00001'], hostEnds: 0 },
  },
  {
    name: 'FluxSkip: a part later than the length of the ad is still skipped',
    settings: ALWAYS_SKIP,
    page: { preroll: { requested00: { ...AD, unmarkOn: 'pause' } } },
    segments: { requested00: [SEGMENT(20, 30)] },
    run: `
      await host.playing('requested00');
      host.video().currentTime = 19.6;
      await host.wait(1200);
      return host.video().currentTime > 29.5;`,
    expect: true,
  },
  {
    name: 'FluxSkip: a rewind takes the skip button away and it comes back with the part',
    settings: ALWAYS_SKIP,
    segments: { requested00: [{ ...SEGMENT(10, 30), category: 'intro' }] },
    run: `
      const button = () => document.getElementById('vireoplay-skip-toast');
      await host.playing('requested00');
      await host.wait(300);
      host.video().currentTime = 9.7;
      const offered = Boolean(await host.until(button));
      host.video().currentTime = 5;
      const gone = Boolean(await host.until(() => !button()));
      host.video().currentTime = 9.7;
      const again = Boolean(await host.until(button));
      host.video().currentTime = 15;
      const seeking = host.video().seeking;
      button()?.click();
      await host.wait(400);
      return { offered, gone, again, seeking, skipped: host.video().currentTime > 29.5 };`,
    expect: { offered: true, gone: true, again: true, seeking: true, skipped: true },
  },
  {
    name: 'FluxSleep: the end of the video stops playback before the queue',
    run: `
      await host.playing('requested00');
      await host.wait(300);
      await host.queue('queued00001');
      ${SLEEP_AT_END}
      await host.seekFromEnd(2);
      await host.wait(2500);
      return { dark: Boolean(document.getElementById('vireoplay-dim-overlay')), paused: host.video().paused, opened: host.opened() };`,
    expect: { dark: true, paused: true, opened: [] },
  },
  {
    name: 'FluxSleep: the client leaves a moment before the end, and nothing else plays',
    page: { leaves: ['requested00'], leavesBefore: 1.5 },
    run: `
      await host.playing('requested00');
      await host.wait(300);
      ${SLEEP_AT_END}
      await host.seekFromEnd(1.7);
      await host.wait(2500);
      return { dark: Boolean(document.getElementById('vireoplay-dim-overlay')), paused: host.video().paused, opened: host.opened() };`,
    expect: { dark: true, paused: true, opened: ['host:recommend00'] },
  },
  {
    name: 'repeat: a video sent from a phone after the video came back is not replaced',
    run: `
      await host.playing('requested00');
      await host.wait(300);
      await host.press('Playback', 'PlaybackMore', 'playback.repeat');
      await host.seekFromEnd(0);
      await host.until(() => host.video().currentTime > 0.05 && host.video().currentTime < 5 && !host.video().paused);
      host.open('sent0000001');
      await host.playing('sent0000001');
      await host.wait(1500);
      return host.opened();`,
    expect: ['viewer:sent0000001'],
  },
  {
    name: 'FluxSleep: a jump to the end leaves the queued video paused',
    run: `
      await host.playing('requested00');
      await host.wait(300);
      await host.queue('queued00001');
      ${SLEEP_AT_END}
      await host.seekFromEnd(0);
      await host.wait(2500);
      return { dark: Boolean(document.getElementById('vireoplay-dim-overlay')), paused: host.video().paused, opened: host.opened() };`,
    expect: { dark: true, paused: true, opened: ['queued00001'] },
  },
  {
    name: 'FluxSleep: the end of a repeated video stops playback',
    run: `
      await host.playing('requested00');
      await host.wait(300);
      await host.press('Playback', 'PlaybackMore', 'playback.repeat');
      ${SLEEP_AT_END}
      await host.seekFromEnd(2);
      await host.wait(2500);
      return { dark: Boolean(document.getElementById('vireoplay-dim-overlay')), paused: host.video().paused, opened: host.opened() };`,
    expect: { dark: true, paused: true, opened: [] },
  },
  {
    name: 'FluxSleep: a jump to the end of a repeated video stops playback',
    run: `
      await host.playing('requested00');
      await host.wait(300);
      await host.press('Playback', 'PlaybackMore', 'playback.repeat');
      ${SLEEP_AT_END}
      await host.seekFromEnd(0);
      await host.wait(2500);
      return { dark: Boolean(document.getElementById('vireoplay-dim-overlay')), paused: host.video().paused, opened: host.opened() };`,
    expect: { dark: true, paused: true, opened: [] },
  },
  {
    name: 'FluxSkip: a repeated video skips its marked parts again',
    settings: ALWAYS_SKIP,
    segments: { requested00: [SEGMENT(10, 30)] },
    run: `
      const skips = async () => {
        host.video().currentTime = 9.7;
        return Boolean(await host.until(() => host.video().currentTime > 29));
      };
      await host.playing('requested00');
      await host.press('Playback', 'PlaybackMore', 'playback.repeat');
      await host.wait(300);
      const first = await skips();
      await host.seekFromEnd(0.4);
      await host.until(() => host.video().currentTime < 5);
      const second = await skips();
      host.send('flux.skip.undo');
      await host.until(() => host.video().currentTime < 15);
      await host.seekFromEnd(0.4);
      await host.until(() => host.video().currentTime < 5);
      host.video().currentTime = 9.7;
      await host.wait(1500);
      return { first, second, undone: host.video().currentTime < 15 };`,
    expect: { first: true, second: true, undone: true },
  },
  {
    name: 'ad: an early mark leaves a live window playing',
    page: { live: true },
    run: `
      await host.playing('requested00');
      const video = host.video();
      await host.until(() => video.currentTime > 1);
      video.closest('.html5-video-player').classList.add('ad-showing');
      const before = video.currentTime;
      await host.wait(1100);
      return { continued: video.currentTime > before && video.currentTime < before + 3 && !video.ended };`,
    expect: { continued: true },
  },
  {
    name: 'ad: before a live broadcast it is passed over, and nothing of the broadcast is',
    page: { preroll: { live0000001: { seconds: 15 } } },
    run: `
      await host.playing('requested00');
      host.open('live0000001');
      await host.until(() => host.video().duration === 15);
      const passed = await host.until(() => host.video().duration === 40, 3000);
      await host.wait(1200);
      return { passed, at: host.video().currentTime < 5 };`,
    expect: { passed: true, at: true },
  },
  {
    name: "channel: the next key inside an album goes on with it, and the channel follows",
    page: { channel: ['channel0001', 'channel0002'], lists: { PLalbum0001: ['channel0001', 'albumsong02'] }, cards: { channel0001: 'PLalbum0001' } },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      host.key('MediaTrackNext');
      await host.playing('albumsong02');
      await host.wait(150);
      await host.seekFromEnd(0);
      await host.playing('channel0002');
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'viewer:albumsong02', 'host:recommend00', 'channel0002'],
  },
  {
    name: 'queue: the previous key goes back to the video before, not to an older entry',
    run: `
      await host.playing('requested00');
      await host.queue('queued00001', 'queued00002');
      for (const id of ['requested00', 'queued00001']) {
        await host.playing(id);
        await host.wait(150);
        await host.seekFromEnd(0);
      }
      await host.playing('queued00002');
      host.open('viewer00001');
      await host.playing('viewer00001');
      host.key('MediaTrackPrevious');
      await host.playing('queued00002');
      await host.wait(150);
      host.key('MediaTrackPrevious');
      await host.playing('queued00001');
      return host.opened();`,
    expect: ['queued00001', 'queued00002', 'viewer:viewer00001', 'viewer:queued00002', 'queued00001'],
  },
  {
    name: 'ad: a phone can replace the video just after its opening ad',
    page: { channel: ['channel0001', 'channel0002'], preroll: { channel0001: { seconds: 15 } } },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      host.open('viewer00001');
      await host.wait(700);
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'viewer:viewer00001'],
  },
  {
    name: 'channel: a video sent from a phone ends it, also just after using the menu',
    page: { channel: ['channel0001', 'channel0002'] },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.press('Playback', 'PlaybackMore', 'playback.repeat');
      host.open('viewer00001');
      await host.playing('viewer00001');
      await host.wait(150);
      await host.seekFromEnd(0);
      await host.wait(${AFTER});
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'viewer:viewer00001', 'host:recommend00'],
  },
  {
    name: 'FluxSkip: a part is skipped again after going back before it',
    settings: ALWAYS_SKIP,
    segments: { requested00: [SEGMENT(10, 30)] },
    run: `
      const skips = async () => {
        host.video().currentTime = 9.7;
        return Boolean(await host.until(() => host.video().currentTime > 29));
      };
      await host.playing('requested00');
      await host.wait(300);
      return [await skips(), await skips()];`,
    expect: [true, true],
  },
  {
    name: 'FluxSkip: an undone skip stays undone when the source is loaded again',
    settings: ALWAYS_SKIP,
    segments: { requested00: [SEGMENT(10, 30)] },
    run: `
      await host.playing('requested00');
      await host.wait(300);
      host.video().currentTime = 9.7;
      await host.until(() => host.video().currentTime > 29);
      host.send('flux.skip.undo');
      await host.wait(300);
      const undone = host.video().currentTime < 15;
      host.reload();
      await host.wait(900);
      return { undone, stays: host.video().currentTime < 15 };`,
    expect: { undone: true, stays: true },
  },
  {
    name: 'FluxResume: the saved position waits for the ad before the video',
    settings: { ui: { resumePosition: true } },
    page: { lengths: { requested00: 600 }, preroll: { requested00: { ...AD, unmarkOn: 'seeked' } } },
    storage: { 'vireoplay.resume.v1': () => JSON.stringify([['requested00', 300, Date.now() - 1000]]) },
    run: `
      await host.playing('requested00');
      const resumed = await host.until(() => host.video().currentTime > 299);
      return { resumed, length: Math.round(host.video().duration) };`,
    expect: { resumed: true, length: 600 },
  },
  {
    name: 'queue: an entry the client refuses keeps its place',
    run: `
      await host.playing('requested00');
      await host.queue('queued00001');
      window.scenario.refuse = true;
      await host.seekFromEnd(0);
      await host.playing('recommend00');
      window.scenario.refuse = false;
      await host.seekFromEnd(0);
      await host.playing('queued00001');
      return host.opened();`,
    expect: ['host:recommend00', 'queued00001'],
  },
  {
    name: 'queue: a video the viewer opens meanwhile does not use it up',
    run: `
      await host.playing('requested00');
      await host.queue('queued00001');
      host.open('chosen00001');
      await host.playing('chosen00001');
      await host.seekFromEnd(0);
      await host.playing('queued00001');
      return host.opened();`,
    expect: ['viewer:chosen00001', 'queued00001'],
  },
  {
    name: 'channel: autoplay turned off in the client stops at the end',
    page: { autoplayOff: true, channel: ['channel0001', 'channel0002'] },
    route: CHANNEL,
    storage: { 'yt.leanback.default::AUTONAV_FOR_SIGN_OUT': '{"data":false}' },
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.seekFromEnd(0);
      await host.wait(1200);
      const stopped = host.log.opened.slice();
      host.key('MediaTrackNext');
      await host.playing('channel0002');
      return { stopped, then: host.log.opened };`,
    expect: { stopped: ['viewer:channel0001'], then: ['viewer:channel0001', 'channel0002'] },
  },
  {
    name: 'repeat: an ad in the middle does not start the video again',
    run: `
      await host.playing('requested00');
      await host.press('Playback', 'PlaybackMore', 'playback.repeat');
      await host.seekFromEnd(20);
      host.midroll({ seconds: 12, unmarkOn: 'ended' });
      await host.wait(100);
      const seen = await host.playing('requested00');
      return { seen, at: Math.round(host.video().currentTime / 5) * 5, opened: host.opened() };`,
    expect: { seen: true, at: 20, opened: [] },
  },
  {
    name: 'FluxSpeed: a silent startup reset is recovered on timeupdate at most three times',
    settings: { smartSpeed: { defaultRate: 1.5 } },
    run: `
      await host.playing('requested00');
      const video = host.video();
      const rates = [video.playbackRate];
      // Keep all four resets in one task, before Chromium delivers its queued ratechange events.
      for (let attempt = 0; attempt < 4; attempt++) {
        video.playbackRate = 1;
        video.dispatchEvent(new Event('timeupdate'));
        rates.push(video.playbackRate);
      }
      return rates;`,
    expect: [1.5, 1.5, 1.5, 1.5, 1],
  },
  {
    name: 'FluxSpeed: the chosen speed and sound come back after an ad played faster',
    settings: { smartSpeed: { defaultRate: 1.5 }, contentFilter: { enabled: true, fastForwardPlayerAds: true } },
    run: `
      await host.playing('requested00');
      await host.wait(200);
      const before = host.video().playbackRate;
      host.midroll({ seconds: 12, unmarkOn: 'ended' });
      await host.wait(100);
      await host.playing('requested00');
      await host.wait(400);
      return { before, after: host.video().playbackRate, muted: host.video().muted };`,
    expect: { before: 1.5, after: 1.5, muted: false },
  },
  {
    name: 'ad joined to the video and declared: only the ad is passed over',
    page: { lengths: { requested00: 40 }, joined: { at: 10, seconds: 15 } },
    run: `
      await host.until(() => host.video().currentTime > 0.1);
      host.video().currentTime = 9.5;
      await host.until(() => host.video().currentTime > 24, 5000);
      const landed = Math.round(host.video().currentTime);
      await host.queue('queued00001');
      await host.seekFromEnd(0);
      await host.until(() => host.opened().length > 0);
      await host.wait(${AFTER});
      return { landed, opened: host.opened(), hostEnds: host.log.hostEnds };`,
    expect: { landed: 25, opened: ['queued00001'], hostEnds: 0 },
  },
  {
    name: 'embedded ad known only from the events of its three MP4 segments',
    native: true,
    // Without the native reader, simulate the merged interval returned by the bridge.
    simulatedStream: 'requested00:0:0:1,!requested00:10000:15000:0:1',
    stream: [10, 15, 20].map((at) => ({ title: 'requested00', pieces: [['adAAAAAAAAA', 5, at - 10]], at, seconds: 5 })),
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    page: { lengths: { requested00: 40 }, joined: { at: 10, seconds: 15, undeclared: true } },
    run: EMBEDDED(10, 25),
    expect: { onlyAd: true, adLeft: true, watchedAd: true },
  },
  {
    name: 'embedded ad in WebM that ends inside a segment: the video that follows is kept',
    native: true,
    simulatedStream: 'requested00:0:0:1,!requested00:10000:12000:0:1',
    stream: [[10, [['adAAAAAAAAA', 5, 0]]], [15, [['adAAAAAAAAA', 5, 5]]], [20, [['adAAAAAAAAA', 2, 10], ['requested00', 3, 10]]]]
      .map(([at, pieces]) => ({ title: 'requested00', pieces, at, seconds: 5, webm: true })),
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    page: { lengths: { requested00: 40 }, joined: { at: 10, seconds: 12, undeclared: true } },
    run: EMBEDDED(10, 22),
    expect: { onlyAd: true, adLeft: true, watchedAd: true },
  },
  {
    name: 'embedded ad: the shorter break wins while the player still marks the old forecast',
    native: true,
    simulatedStream: 'requested00:40000:0:1,=10000:15000:0:1,+10000:5000:0:1',
    stream: [['requested00', 40], { playback: 'own', at: 0, seconds: 40 }, { playback: 'one', at: 10, seconds: 15 }, { at: 10, seconds: 5 }],
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    // Five seconds here and ten later. The client leaves its mark on for two seconds after the first.
    page: { joined: { spots: [{ at: 10, seconds: 5 }, { at: 30, seconds: 10 }], undeclared: true, linger: 2 } },
    run: EMBEDDED(10, 15),
    expect: { onlyAd: true, adLeft: true, watchedAd: true },
  },
  {
    name: 'embedded ads the server places one by one: both passed over, the video kept',
    native: true,
    simulatedStream: 'requested00:40000:0:1,=10000:9000:0:1,=19000:6000:0:1',
    stream: [['requested00', 40], { playback: 'own', at: 0, seconds: 40 }, { playback: 'one', at: 10, seconds: 9 }, { playback: 'two', at: 19, seconds: 6 }],
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    page: { lengths: { requested00: 40 }, joined: { at: 10, seconds: 15, undeclared: true } },
    run: EMBEDDED(10, 25),
    expect: { onlyAd: true, adLeft: true, watchedAd: true },
  },
  {
    name: 'embedded ad the player does not declare: passed over by what its stream says',
    native: true,
    stream: [['requested00', 40], ['adAAAAAAAAA', 15]],
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    page: { lengths: { requested00: 40 }, joined: { at: 10, seconds: 15, undeclared: true } },
    run: EMBEDDED(10, 25),
    expect: { onlyAd: true, adLeft: true, watchedAd: true },
  },
  {
    name: 'embedded ad with the main clock returned for ad timing',
    native: true,
    stream: [['requested00', 40], ['adAAAAAAAAA', 15]],
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    page: { lengths: { requested00: 40 }, joined: { at: 10, seconds: 15, undeclared: true, videoClock: true } },
    run: EMBEDDED(10, 25),
    expect: { onlyAd: true, adLeft: true, watchedAd: true },
  },
  {
    name: 'embedded ads before the video: each one passed over, and none of the video',
    native: true,
    stream: [['adAAAAAAAAA', 15], ['adBBBBBBBBB', 6], ['requested00', 40]],
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    page: { lengths: { requested00: 40 }, joined: { at: 0, seconds: 21, undeclared: true } },
    run: EMBEDDED(0, 21),
    expect: { onlyAd: true, adLeft: true, watchedAd: true },
  },
  {
    name: 'embedded break the server marks, entered by a seek: passed over whole',
    native: true,
    stream: [['requested00', 40], { at: 10, seconds: 21 }],
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    page: { lengths: { requested00: 40 }, joined: { at: 10, seconds: 21, undeclared: true } },
    run: `
      const video = host.video();
      await host.until(() => video.currentTime > 0.1);
      video.currentTime = 14;
      await host.until(() => video.currentTime > 25, 5000);
      const landed = video.currentTime;
      await host.wait(2500);
      return { landed: landed >= 30.9 && landed < 31.5, plays: video.currentTime - landed < 4 };`,
    expect: { landed: true, plays: true },
  },
  {
    name: 'embedded breaks in two places of a video: each passed over, and what is between them kept',
    native: true,
    stream: [['requested00', 40], { at: 3, seconds: 12 }, { at: 18, seconds: 9 }],
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    page: { lengths: { requested00: 40 }, joined: { spots: [{ at: 3, seconds: 12 }, { at: 18, seconds: 9 }], undeclared: true } },
    run: `
      const video = host.video();
      const landed = [];
      let last = 0;
      video.addEventListener('timeupdate', () => {
        const now = video.currentTime;
        if (now - last > 1) landed.push(Math.round(now));
        last = now;
      });
      await host.until(() => video.currentTime > 28, 20000);
      return { landed };`,
    expect: { landed: [15, 27] },
  },
  {
    name: 'embedded ad: the menu stops the stream reader and jumps, then restores both',
    native: true,
    stream: [['requested00', 40], { at: 10, seconds: 15 }],
    page: { joined: { at: 10, seconds: 15, undeclared: true }, playerConfig: { daiConfig: { enableServerStitchedDai: true } } },
    run: `
      await host.playing('requested00');
      const reads = () => window.nativeOptions?.split(',').includes('ads.read-stream');
      const video = host.video();
      const before = reads();
      await host.press('Ads', 'contentFilter.enabled');
      const off = reads();
      video.currentTime = 11;
      await host.wait(1900);
      const stayed = video.currentTime > 11 && video.currentTime < 15;
      await host.press('Ads', 'contentFilter.enabled');
      const jumped = await host.until(() => video.currentTime >= 24.9, 4500);
      return { before, off, stayed, restored: reads(), jumped, kept: video.currentTime < 26 };`,
    expect: { before: true, off: false, stayed: true, restored: true, jumped: true, kept: true },
  },
  {
    name: 'first embedded ad on a TV, in a video announced with joined ads: passed over',
    native: true,
    stream: [['requested00', 40], { at: 10, seconds: 15 }],
    page: { lengths: { requested00: 40 }, joined: { at: 10, seconds: 15, undeclared: true },
      playerConfig: { daiConfig: { enableServerStitchedDai: true } } },
    run: EMBEDDED(10, 25),
    expect: { onlyAd: true, adLeft: true, watchedAd: true },
  },
  {
    name: 'embedded ads: streams are not read on a protected title, and are again after it',
    native: true,
    stream: [['requested00', 40]],
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    page: { protected: ['requested00'] },
    run: `
      const reads = () => (window.nativeOptions ?? '').includes('ads.read-stream');
      await host.until(() => host.video().currentTime > 0.5);
      const during = reads();
      await host.queue('queued00001');
      await host.seekFromEnd(0);
      await host.until(() => host.opened().length > 0);
      return { during, after: await host.until(reads) };`,
    expect: { during: false, after: true },
  },
  {
    name: 'embedded ad with a stream that does not add up: it plays, and the video stays whole',
    native: true,
    stream: [['requested00', 40], ['adAAAAAAAAA', 9]],
    storage: { 'vireoplay.read-stream.v1': () => String(Date.now() + 3_600_000) },
    page: { lengths: { requested00: 40 }, joined: { at: 3, seconds: 5, undeclared: true } },
    run: `
      const jumps = [];
      let last = 0;
      host.video().addEventListener('timeupdate', () => {
        const now = host.video().currentTime;
        if (now - last > 1) jumps.push(now);
        last = now;
      });
      await host.until(() => host.video().currentTime > 9, 14000);
      return { jumps, reached: host.video().currentTime > 9 };`,
    expect: { jumps: [], reached: true },
  },
  {
    name: 'first undeclared embedded ad: from then on every stream is read',
    native: true,
    stream: [['requested00', 40], ['adAAAAAAAAA', 15]],
    page: { lengths: { requested00: 40 }, joined: { at: 1, seconds: 15, undeclared: true } },
    run: `
      const before = window.nativeOptions ?? '';
      await host.until(() => (window.nativeOptions ?? '').includes('ads.read-stream'), 6000);
      return { before: before.includes('ads.read-stream'), after: window.nativeOptions.includes('ads.read-stream'),
        kept: Number(localStorage.getItem('vireoplay.read-stream.v1')) > Date.now() + 29 * 86_400_000 };`,
    expect: { before: false, after: true, kept: true },
  },
  {
    name: 'channel: from Home, playback stays with the channel that is on',
    page: { author: 'Mine', suggested: [['other000001', 'Other'], ['mine0000001', 'Mine'], ['other000002', 'Other'], ['mine0000002', 'Mine']] },
    run: `
      for (const id of ['requested00', 'mine0000001', 'mine0000002']) {
        await host.playing(id);
        await host.wait(150);
        await host.seekFromEnd(0);
        await host.wait(500);
      }
      return host.opened();`,
    expect: ['mine0000001', 'mine0000002', 'host:recommend00'],
  },
  {
    name: 'channel: once its page has played, other videos of the channel, and then it stops',
    page: { author: 'Mine', channel: ['channel0001', 'channel0002'], suggested: [['other000001', 'Other'], ['channel0001', 'Mine'], ['mine0000001', 'Mine']] },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      for (const id of ['channel0001', 'channel0002', 'mine0000001']) {
        await host.playing(id);
        await host.wait(150);
        await host.seekFromEnd(0);
        await host.wait(500);
      }
      await host.wait(${AFTER});
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'channel0002', 'mine0000001'],
  },
  {
    name: 'channel: after the queue it goes on where it was, with an ad in between',
    page: { channel: ['channel0001', 'channel0002', 'channel0003'], preroll: { queued00001: { ...AD }, channel0002: { ...AD, unmarkOn: 'pause' } } },
    route: '/tv#/channel?c=UC' + 'a'.repeat(22),
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.queue('queued00001');
      for (const id of ['channel0001', 'queued00001', 'channel0002']) {
        await host.playing(id);
        await host.seekFromEnd(0);
        await host.wait(300);
      }
      await host.playing('channel0003');
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'queued00001', 'channel0002', 'channel0003'],
  },
  {
    name: "channel: the player's next button follows it",
    page: { channel: ['channel0001', 'channel0002'], suggested: [['other000001', 'Other']] },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      document.getElementById('next').focus();
      host.key('Enter');
      await host.wait(${AFTER});
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'channel0002'],
  },
  ...[['a moment before the end', { leavesBefore: 1 }], ['after a closing ad', { closingAd: AD }]].flatMap(([when, how]) => [
    {
      name: `the client leaves ${when}: the queue plays, and the channel after it`,
      page: { channel: ['channel0001', 'channel0002', 'channel0003'], leaves: ['channel0001', 'queued00001'], ...how },
      route: CHANNEL,
      run: `
        await host.wait(500);
        host.choose('channel0001');
        await host.playing('channel0001');
        await host.queue('queued00001');
        for (const id of ['channel0001', 'queued00001']) {
          await host.playing(id);
          await host.wait(150);
          await host.seekFromEnd(1.5);
          await host.until(() => host.adShowing() || location.hash.endsWith('recommend00'), 3000);
          if (host.adShowing()) {
            await host.until(() => host.video().duration === 12);
            await host.seekFromEnd(0);
          }
        }
        await host.playing('channel0002');
        await host.wait(${AFTER});
        return host.log.opened.filter((id) => !id.startsWith('host:'));`,
      expect: ['viewer:channel0001', 'queued00001', 'channel0002'],
    },
    {
      name: `the client leaves ${when}: from Home, playback stays with the channel that is on`,
      page: { author: 'Mine', suggested: [['other000001', 'Other'], ['mine0000001', 'Mine']], leaves: ['requested00'], ...how },
      run: `
        await host.playing('requested00');
        await host.wait(150);
        await host.seekFromEnd(1.5);
        await host.until(() => host.adShowing() || host.opened().length > 0, 3000);
        if (host.adShowing()) {
            await host.until(() => host.video().duration === 12);
            await host.seekFromEnd(0);
          }
        await host.playing('mine0000001');
        await host.wait(${AFTER});
        return host.opened();`,
      expect: ['host:recommend00', 'mine0000001'],
    },
  ]),
  {
    name: 'repeat: the client leaves a moment before the end, and the video comes back',
    page: { leaves: ['requested00'], leavesBefore: 1 },
    run: `
      await host.playing('requested00');
      await host.press('Playback', 'PlaybackMore', 'playback.repeat');
      await host.seekFromEnd(1.5);
      await host.until(() => host.opened().length > 1, 3000);
      await host.wait(${AFTER});
      return host.opened();`,
    expect: ['host:recommend00', 'requested00'],
  },
  {
    name: 'channel: a video the viewer chooses at the very end is kept',
    page: { channel: ['channel0001', 'channel0002'] },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.seekFromEnd(1);
      host.key('Enter');
      host.open('chosen00001');
      await host.playing('chosen00001');
      await host.wait(${AFTER});
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'viewer:chosen00001'],
  },
  {
    name: 'channel: a video sent in the middle of another is kept',
    page: { channel: ['channel0001', 'channel0002'] },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      host.open('chosen00001');
      await host.playing('chosen00001');
      await host.wait(${AFTER});
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'viewer:chosen00001'],
  },
  {
    name: 'channel: from a lower section on, down the page, past a live stream, and the top last',
    page: { channel: [['top00000001'], ['channel0001', 'channel0002', 'live0000001', 'channel0003'], ['below000001']] },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0002');
      for (const id of ['channel0002', 'channel0003', 'below000001', 'top00000001', 'channel0001']) {
        await host.playing(id);
        await host.wait(150);
        await host.seekFromEnd(0);
        await host.wait(300);
      }
      return host.log.opened;`,
    expect: ['viewer:channel0002', 'channel0003', 'below000001', 'top00000001', 'channel0001'],
  },
  {
    name: 'channel: back to an earlier video, and on from there',
    page: { channel: ['channel0001', 'channel0002', 'channel0003'] },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.seekFromEnd(0);
      await host.playing('channel0002');
      host.open('channel0001');
      await host.playing('channel0001');
      await host.seekFromEnd(0);
      await host.playing('channel0002');
      await host.seekFromEnd(0);
      await host.playing('channel0003');
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'channel0002', 'viewer:channel0001', 'channel0002', 'channel0003'],
  },
  {
    name: 'channel: a video that cannot be played is passed over in seconds',
    page: { channel: ['channel0001', 'channel0002', 'channel0003'], lengths: { channel0002: 0 } },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.seekFromEnd(0);
      const passed = await host.until(() => host.log.opened.includes('channel0003'), 6000);
      return { passed, opened: host.log.opened };`,
    expect: { passed: true, opened: ['viewer:channel0001', 'channel0002', 'channel0003'] },
  },
  {
    name: 'channel: the client gives up on a video that cannot be played, and the channel goes on',
    page: { channel: ['channel0001', 'channel0002', 'channel0003'], lengths: { channel0002: 0 }, leavesErrorAfter: 800 },
    route: CHANNEL,
    run: `
      await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.seekFromEnd(0);
      await host.playing('channel0003');
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'channel0002', 'host:recommend00', 'channel0003'],
  },
  {
    name: 'queue: emptied by the viewer, the client decides',
    page: { author: 'Mine', suggested: [['mine0000001', 'Mine']] },
    run: `
      await host.playing('requested00');
      await host.queue('queued00001');
      await host.press('Playback', 'PlaybackMore', 'playback.clearQueue', 'confirm');
      await host.seekFromEnd(0);
      await host.wait(${AFTER});
      return host.opened();`,
    expect: ['host:recommend00'],
  },
  {
    name: 'channel: from Home, read from the cards the client rendered',
    page: { author: 'Mine', suggested: [], renderedTiles: [renderedTile('other000001', 'Other'), renderedTile('mine0000001', 'Mine')] },
    run: queueless,
    expect: { opened: ['mine0000001'], hostEnds: 0 },
  },
  {
    name: 'picture: a video opened at its middle keeps the chosen quality, and a later wait gives it up',
    settings: { smartSpeed: { preferredQuality: '1080p' } },
    page: { startAt: 300, lengths: { requested00: 600 }, levels: ['hd1080', 'hd720'] },
    run: `
      await host.playing('requested00');
      // A nonzero start position can satisfy host.playing before the initial seek settles.
      // The player intentionally ignores waiting during a seek.
      await host.until(() => !host.video().seeking && host.video().currentTime > 300.05);
      const started = [...new Set(host.log.ranges)];
      host.video().dispatchEvent(new Event('waiting'));
      await host.wait(100);
      return { at: Math.floor(host.video().currentTime / 100), started, later: host.log.ranges.at(-1) };`,
    expect: { at: 3, started: ['hd1080..hd1080'], later: 'tiny..hd1080' },
  },
  ...[
    ['a video with marked parts and no controls on screen', { segments: { requested00: [SEGMENT(300, 320)] } }, {}],
    ['a live stream', {}, { live: true }],
  ].map(([what, more, page]) => ({
    name: `smoothness: ${what} plays without extra work`,
    settings: { smartSkip: { enabled: true, showOnBar: true } },
    ...more,
    page: { lengths: { requested00: 600 }, ...page },
    run: `
      await host.playing('requested00');
      await host.wait(1500);
      let frames = 0;
      let updates = 0;
      const ask = window.requestAnimationFrame;
      window.requestAnimationFrame = (step) => { frames += 1; return ask.call(window, step); };
      host.video().addEventListener('timeupdate', () => { updates += 1; });
      const read = host.log.answersRead;
      await host.wait(2000);
      return { played: updates > 4, frames, answersRead: host.log.answersRead - read };`,
    expect: { played: true, frames: 0, answersRead: 0 },
  })),
  ...['es', 'en'].flatMap((locale) => ['normal', 'larger'].map((menuSize) => ({
    name: `menu: every page and row answers the remote (${locale}, ${menuSize})`,
    slow: true,
    native: true,
    page: { author: 'Mine', channelId: `UC${'a'.repeat(22)}`, lengths: { requested00: 600 } },
    settings: { ...ALWAYS_SKIP, ui: { enabled: true, locale, menuSize }, display: { enabled: true, autoFrameRate: true } },
    run: `
      await host.playing('requested00');
      return host.walkMenu();`,
    expect: { pages: 17, faults: [] },
  }))),
  {
    name: 'bridge: scripts of the page do not find it, and the menu still reads it',
    native: true,
    page: { lengths: { requested00: 600 } },
    run: `
      const found = 'VireoPlayNativeBridge' in window;
      await host.playing('requested00');
      host.send('flux.ui.toggleSettings');
      await host.wait(80);
      document.querySelector('[data-page="Ads"]').click();
      await host.wait(80);
      document.querySelector('[data-id="page.Activity"]').click();
      await host.wait(80);
      document.querySelector('[data-id="contentFilter.activity"]').click();
      await host.wait(150);
      return { found, reads: /1[.,]?234/.test(document.body.textContent) };`,
    expect: { found: false, reads: true },
  },
  {
    name: 'menu: an open page follows what changes behind it',
    page: { author: 'Mine', lengths: { requested00: 600 } },
    run: `
      await host.playing('requested00');
      host.send('flux.ui.toggleSettings');
      await host.wait(80);
      document.querySelector('[data-page="Playback"]').click();
      await host.wait(80);
      document.querySelector('[data-id="page.PlaybackMore"]').click();
      await host.wait(80);
      const text = () => document.querySelector('[data-id="playback.queue"] .vf-row-desc').textContent;
      const usable = () => document.querySelector('[data-id="playback.clearQueue"]').getAttribute('aria-disabled') === 'false';
      const before = [text(), usable()];
      await host.queue('queued00001', 'queued00002');
      await host.until(() => usable(), 3000);
      return [before, [text(), usable()]];`,
    expect: [['No videos in the queue', false], ['1. queued00001\n2. queued00002', true]],
  },
];
