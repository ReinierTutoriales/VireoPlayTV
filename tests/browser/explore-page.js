// Plays a random session in the simulated client and checks, all the time and after every step, what
// must hold whatever the viewer does. It runs after host-page.js. `plan` comes from explore.mjs.
window.explore = async ({ rate, chosen, steps }) => {
  const scenario = window.scenario;
  const { host } = window;
  const video = host.video();
  const spots = scenario.joined ? scenario.joined.spots ?? [scenario.joined] : [];
  const joinedSeconds = spots.reduce((sum, { seconds }) => sum + seconds, 0);
  const faults = [];
  const trace = [];
  const began = performance.now();
  let step = 'start';
  let over = false;
  const note = (text) => trace.push(`${((performance.now() - began) / 1000).toFixed(1)} ${text}`);
  const fault = (rule, detail) => {
    if (faults.some((known) => known.rule === rule)) return;
    faults.push({ rule, step, detail });
    note(`FAULT ${rule}: ${detail}`);
  };

  // What the viewer knows. `current` is null while nobody can tell what plays.
  const model = { current: null, queue: [], list: [], row: [], history: [], place: new Map(), played: new Set(), whole: false, back: false, repeat: false, paused: false };
  const isLive = () => model.current?.startsWith('live') ?? false;
  /** What a card or a video of `id` opens with: the rest of its list. */
  const restOf = (listId, id) => {
    const ids = scenario.lists?.[listId] ?? [];
    return ids.slice(ids.indexOf(id) + 1);
  };
  const contentLength = () => (scenario.lengths[model.current] ?? 40) + (isLive() ? 0 : joinedSeconds);
  const onContent = () => Math.abs(video.duration - contentLength()) < 0.5;
  const segments = () => scenario.known?.[model.current] ?? [];
  const spotAt = (time) => isLive() ? undefined : spots.find(({ at, seconds }) => time >= at && time < at + seconds);

  // Every seek and pause the bundle asks for. The client's own come from another script.
  const byBundle = () => new Error().stack.includes('vireoplay-bundle.js');
  const native = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'currentTime');
  let sleeping = false;
  let bundlePaused = false;
  /** The viewer pressed a key that moves the video. */
  let jumping = false;
  const onBundleSeek = (from, to) => {
    note(`bundle ${from.toFixed(1)} -> ${to.toFixed(1)}`);
    if (jumping) return;
    if (!onContent()) return; // An ad with its own source: nothing of the video can be lost.
    const again = model.repeat && to < 1 && from > video.duration - 1;
    if (scenario.protected?.includes(model.current) && !again) return void fault('a protected title is not moved', `${from} -> ${to}`);
    if (to < from) {
      if (!again) fault('playback does not go back by itself', `${from} -> ${to}`);
      return;
    }
    // Only ads and marked parts may be passed over.
    let lost = 0;
    for (let time = from; time < Math.min(to, video.duration); time += 0.1) {
      if (!spotAt(time) && !segments().some(([start, end]) => time >= start - 0.05 && time <= end)) lost += 0.1;
    }
    if (lost > 0.6) fault('no part of the video is lost', `${from.toFixed(1)} -> ${to.toFixed(1)} loses ${lost.toFixed(1)} s`);
  };
  Object.defineProperty(video, 'currentTime', {
    configurable: true,
    get: () => native.get.call(video),
    set: (value) => {
      if (byBundle()) onBundleSeek(native.get.call(video), value);
      native.set.call(video, value);
    },
  });
  video.pause = () => {
    if (byBundle()) {
      bundlePaused = true;
      if (!sleeping) fault('only the viewer pauses', `at ${video.currentTime.toFixed(1)}`);
    }
    HTMLMediaElement.prototype.pause.call(video);
  };
  // Chromium pauses about 1 in 100 videos some time after they start again, also without the bundle.
  video.addEventListener('pause', () => {
    if (model.paused || sleeping || bundlePaused || video.ended) return;
    setTimeout(() => {
      if (video.paused && !video.ended && !model.paused && !sleeping) void video.play().catch(() => undefined);
    }, 50);
  });

  // An ad told by the player or its stream does not stay on screen.
  let inAd = 0;
  let last = 0;
  video.addEventListener('timeupdate', () => {
    const time = native.get.call(video);
    const ran = time - last;
    last = time;
    const spot = onContent() && !scenario.protected?.includes(model.current) ? spotAt(time) : undefined;
    // The last second of an ad is not worth a jump.
    inAd = spot && ran > 0 && ran < 1.5 ? inAd + ran : 0;
    if (inAd > 4 * rate) fault('an ad inside the video is passed over', `${inAd.toFixed(1)} s of the one at ${spot.at}`);
  });

  const playing = (id) => host.until(() => model.current === id && onContent() &&
    !video.paused && !video.seeking && video.currentTime > 0.05, 8000);
  const opened = () => host.log.opened.length;
  const lastOpened = () => host.log.opened.at(-1);

  /** The video that must follow when this one ends, or by the next key; null when the app opens none. */
  const following = () => model.queue[0] ?? model.list[0] ?? model.row.find((id) => !model.played.has(id)) ?? siblings()[0] ?? null;
  /** What the client suggests of the channel on screen: every video is of `author` unless its card says otherwise. */
  const siblings = () => {
    // After a video from outside a channel, what is suggested under it is not of that channel. After a
    // list the client goes on: only then is it known to be over.
    if ((model.inList && !model.whole) || (model.whole && !model.row.includes(model.current))) return [];
    const authorOf = (id) => scenario.suggested?.find(([known]) => known === id)?.[1] ?? scenario.author;
    return (scenario.suggested ?? []).filter(([id, author]) => author === authorOf(model.current) && !model.played.has(id)).map(([id]) => id);
  };
  const recommended = () => `host:${host.recommended()}`;
  const unavailable = (id) => scenario.lengths[id] === 0;
  const goTo = async (id, listId = null) => {
    const inList = !model.queue.length && model.list[0] === id;
    const more = model.whole ? siblings() : [];
    if (more.includes(id)) model.row.push(...more);
    if (model.queue[0] === id) {
      model.queue.shift();
      model.list = []; // The client left the list for it, and does not go back.
    } else if (inList) model.list.shift();
    else model.list = restOf(listId ?? scenario.cards?.[id], id);
    model.inList = inList || model.list.length > 0;
    model.back = false;
    if (model.current) model.history.push({ id: model.current, inList: model.wasInList });
    model.wasInList = model.inList;
    // Where the channel was when this one came in between.
    if (model.row.includes(id)) model.at = model.row.indexOf(id);
    else if (model.whole && !model.inList) model.place.set(id, model.at);
    model.played.add(id);
    if (unavailable(id)) {
      // The app passes over it: nobody chose it, and nothing plays.
      const next = model.queue[0] ?? model.row.find((other) => !model.played.has(other)) ?? null;
      if (next === null || (scenario.autoplayOff && !model.queue.length)) return void (over = true);
      if (model.current) model.history.push({ id: model.current, inList: model.wasInList });
      model.current = id;
      const before = opened();
      if (!await host.until(() => opened() > before, 7000)) return void fault('a video that cannot play is passed over', id);
      const found = host.log.opened.slice(before);
      if (found.at(-1) !== next) return void fault('the right video follows', `after ${id}, which cannot play, wanted ${next}, opened ${JSON.stringify(found)}`);
      return goTo(next);
    }
    model.current = id;
    model.repeat = false;
    model.paused = false;
    if (!await playing(id)) fault('the video that opens plays', `${id}: ${video.currentTime} of ${video.duration}${video.paused ? ', paused' : ''}`);
  };
  /** Runs `action` and checks that it opened `next` and nothing else. */
  const opens = async (next, action, { byHost = false } = {}) => {
    const before = opened();
    await action();
    // A client that leaves by itself opens its own video first, some time after an ad if it closes with one.
    await host.until(() => opened() > before, byHost ? 9000 : next === null ? 700 : 4000);
    await host.wait(500);
    const found = host.log.opened.slice(before);
    if (byHost && found.length > 1 && found[0].startsWith('host:')) found.shift();
    const wanted = next === null ? [] : [next];
    if (JSON.stringify(found) !== JSON.stringify(wanted)) {
      fault('the right video follows', `wanted ${JSON.stringify(wanted)}, opened ${JSON.stringify(found)}`);
      return false;
    }
    return true;
  };
  const settled = () => {
    if (isLive() || model.paused || !onContent() || spotAt(video.currentTime) || video.seeking || host.adShowing()) return;
    if (!scenario.protected?.includes(model.current) && Math.abs(video.playbackRate - rate) > 0.01) fault('the chosen speed holds', `${video.playbackRate}, not ${rate}`);
    if (video.muted) fault('the sound comes back', `muted at ${video.currentTime.toFixed(1)}`);
  };
  const press = async (row) => {
    if (!await host.press('Playback', 'PlaybackMore', row)) fault('the menu answers', row);
  };
  /** A place of the video itself, away from ads, marked parts and the end. */
  const place = (share) => {
    const free = [];
    for (let time = 1; time < contentLength() - 12; time += 0.5) {
      const near = (start, end) => time > start - 4 && time < end + 1;
      if (!spots.some(({ at, seconds }) => near(at, at + seconds)) && !segments().some(([a, b]) => near(a, b))) free.push(time);
    }
    return free[Math.floor(share * free.length)] ?? 1;
  };
  const resume = async () => {
    if (!model.paused) return;
    model.paused = false;
    await video.play().catch(() => undefined);
  };

  const actions = {
    /** Any setting, in the middle of whatever plays: what plays, its speed and its sound stay. */
    async setting({ row, option }) {
      if (!model.paused && !scenario.protected?.includes(model.current)) video.currentTime = place(0.2);
      const at = video.currentTime;
      await opens(null, async () => {
        const element = await host.find(row);
        const off = element?.getAttribute('aria-disabled') === 'true';
        if (!element) fault('every setting is in the menu', row);
        if (element && !off) await host.use(row, option);
        else host.closeMenu();
      });
      if (model.paused ? Math.abs(video.currentTime - at) > 0.3 : video.currentTime < at) fault('a setting does not move the video', `${row}: ${at} -> ${video.currentTime}`);
      if (video.paused !== model.paused) fault('a setting does not stop the video', row);
    },
    async speed({ option }) {
      await opens(null, () => host.use('smartSpeed.defaultRate', option));
      rate = parseFloat(option);
      await host.wait(100);
    },
    /** The seek keys: ten seconds each, never out of the video. */
    async jump({ back, times }) {
      if (isLive() || model.repeat) return;
      await resume();
      video.currentTime = place(0.5);
      await host.wait(150);
      const at = video.currentTime;
      const wanted = Math.max(0, Math.min(video.duration, at + (back ? -10 : 10) * times));
      if (wanted > contentLength() - 6) return;
      jumping = true;
      await opens(null, async () => {
        for (let press = 0; press < times; press += 1) await host.tap(back ? 'MediaRewind' : 'MediaFastForward');
        await host.wait(100);
        jumping = false;
      });
      // An ad or a marked part where a press lands is passed over as always, and the next press goes on from there.
      const landing = Array.from({ length: times }, (_, press) => at + (back ? -10 : 10) * (press + 1))
        .some((to) => spotAt(to) || segments().some(([start, end]) => to > start - 3 && to < end));
      if (!landing && !spotAt(video.currentTime) && (video.currentTime < wanted - 0.5 || video.currentTime > wanted + 3 * rate)) {
        fault('a seek key moves ten seconds', `${at.toFixed(1)} ${back ? '-' : '+'}${10 * times}: ${video.currentTime.toFixed(1)}`);
      }
    },
    /** Home and back. The client can stop the video meanwhile. */
    async away({ ms, stopped }) {
      await resume();
      video.currentTime = place(0.3);
      await opens(null, async () => {
        host.visible(false);
        if (stopped) model.paused = true;
        if (stopped) video.pause();
        await host.wait(ms);
        host.visible(true);
        if (stopped) await resume();
      });
      if (document.querySelector('.vf-panel')) fault('the menu closes', 'after Home');
    },
    async dark() {
      await opens(null, async () => {
        await host.use('display.blackScreen');
        if (!document.getElementById('vireoplay-dim-overlay')) fault('the screen goes black', '');
        await host.wait(200);
        const { currentTime } = video;
        jumping = true;
        await host.tap('MediaRewind');
        jumping = false;
        if (video.currentTime < currentTime) fault('the key that brings the picture back does nothing else', `${currentTime} -> ${video.currentTime}`);
      });
      if (document.getElementById('vireoplay-dim-overlay')?.dataset.state === 'black') fault('a key brings the picture back', '');
    },
    async enqueue({ id }) {
      await opens(null, () => host.queue(id));
      model.queue.push(id);
    },
    async seek({ share }) {
      const at = place(share);
      await opens(null, () => { video.currentTime = at; });
      if (!model.paused && video.currentTime < at - 0.3) fault('a seek stays where the viewer went', `${at}: ${video.currentTime}`);
    },
    async pause() {
      model.paused = true;
      video.pause();
      const at = video.currentTime;
      await opens(null, () => host.wait(200));
      // One pressed as an ad inside the video begins stops after it.
      const spot = spotAt(at + 0.5);
      const passed = spot && Math.abs(video.currentTime - spot.at - spot.seconds) < 0.5;
      if (!video.paused || (Math.abs(video.currentTime - at) > 0.3 && !passed)) fault('a pause holds', `${at} -> ${video.currentTime}`);
    },
    resume,
    async repeat() {
      await opens(null, () => press('playback.repeat'));
      model.repeat = !model.repeat;
    },
    async menu({ keys }) {
      await opens(null, async () => {
        host.send('flux.ui.toggleSettings');
        await host.wait(80);
        for (const key of keys) await host.tap(key);
        if (document.querySelector('.vf-panel')) host.send('flux.ui.toggleSettings');
        await host.wait(80);
      });
      if (document.querySelector('.vf-panel')) fault('the menu closes', keys.join(' '));
    },
    async reload() {
      await resume();
      video.currentTime = place(0.5);
      await host.wait(100);
      await opens(null, () => host.reload());
      await playing(model.current);
    },
    async midroll({ seconds, unmarkOn }) {
      await resume();
      const at = place(0.6);
      video.currentTime = at;
      await host.wait(150);
      await opens(null, async () => {
        host.midroll({ seconds, unmarkOn });
        await host.wait(100);
        await host.until(onContent, 1000 * (seconds + 3));
        await playing(model.current);
      });
      const back = video.currentTime;
      if (back < at - 1 || back > at + 6 * rate) fault('after an ad the video goes on where it was', `${at} -> ${back}`);
    },
    async marked() {
      const [part] = segments();
      if (!part) return;
      await resume();
      await opens(null, async () => {
        video.currentTime = Math.max(0, part[0] - 0.6);
        await host.until(() => video.currentTime >= part[1] - 0.3 || video.currentTime < part[0] - 2, 4000);
      });
      if (video.currentTime < part[1] - 0.3) fault('a marked part is skipped', `${part}: at ${video.currentTime.toFixed(1)}`);
    },
    async joined({ index, inside }) {
      const spot = spots[index % Math.max(1, spots.length)];
      if (!spot || isLive() || scenario.protected?.includes(model.current)) return;
      await resume();
      const end = spot.at + spot.seconds;
      await opens(null, async () => {
        video.currentTime = inside ? spot.at + 2 : Math.max(0, spot.at - 0.6);
        await host.until(() => video.currentTime >= end - 0.3, 7000);
      });
      if (video.currentTime < end - 0.3) fault('an ad inside the video is passed over', `${spot.at}+${spot.seconds}: at ${video.currentTime.toFixed(1)}`);
    },
    async next() {
      // Nothing tells the app that this is the last of a list: the key is the client's.
      if (model.inList && !model.list.length && !model.queue.length) return;
      const id = following();
      const wanted = !model.queue.length && model.list.length ? `viewer:${id}` : id;
      // With nothing to go to, the key is the client's, and what it opens in the next seconds counts as chosen.
      if (!id && !scenario.leaves) {
        await opens(null, () => host.key('MediaTrackNext'));
        model.keyAt = performance.now();
      }
      if (id && await opens(wanted, () => host.key('MediaTrackNext'))) await goTo(id);
    },
    /** Another video, chosen with the remote, or `sent` from a phone or by voice, without a key. */
    async viewer({ id, list, sent }) {
      await opens(`viewer:${id}`, () => {
        if (!sent) host.key('Enter');
        host.open(id, list);
      });
      model.row = [];
      model.whole = false;
      await goTo(id, list);
    },
    /** Another account, or a guest, takes the TV and chooses a video: nothing of the one before follows it. */
    async account({ who, id }) {
      const changes = who !== (model.who ?? null);
      await opens(`viewer:${id}`, () => {
        host.account(who);
        host.key('Enter');
        host.open(id);
      });
      model.who = who;
      model.row = [];
      model.whole = false;
      if (changes) {
        model.queue = [];
        model.played.clear();
        model.place.clear();
      }
      await goTo(id);
    },
    /** The remote's previous key goes back to the video before, and what followed it follows again. */
    async previous() {
      const before = model.history.at(-1);
      if (!before || before.inList || model.inList || model.back || unavailable(before.id) || before.id === model.current) return;
      const left = model.current;
      const from = opened();
      host.key('MediaTrackPrevious');
      await host.until(() => opened() > from, 4000);
      await host.wait(500);
      const found = host.log.opened.slice(from);
      if (found.length !== 1 || found[0].replace('viewer:', '') !== before.id) return void fault('the previous key goes back', `from ${left} wanted ${before.id}, opened ${JSON.stringify(found)}`);
      // An entry of the queue left by our own key waits again; the client's own key does not know the queue.
      if (!found[0].startsWith('viewer:')) model.queue.unshift(left);
      const at = model.row.includes(before.id) ? model.row.indexOf(before.id) : model.place.get(before.id);
      if (at !== undefined) for (const id of model.row.slice(at + 1)) model.played.delete(id);
      const kept = model.queue;
      model.queue = [];
      await goTo(before.id);
      model.queue = kept;
      if (at !== undefined) model.at = at;
      model.back = true;
      // Outside a channel, the one left can follow again or not: both are the same channel's.
      if (at === undefined && scenario.suggested) return 'over';
    },
    /** The network goes away: in the middle of the video nothing changes, and at its end nothing is spent. */
    async offline({ atEnd, ms }) {
      await resume();
      if (!atEnd || model.repeat || scenario.leaves?.includes(model.current)) {
        await opens(null, async () => {
          host.network(false);
          await host.wait(ms);
          host.network(true);
        });
        return;
      }
      if (spotAt(video.currentTime)) {
        video.currentTime = place(0.5);
        await host.wait(300);
      }
      const id = !model.queue.length && scenario.autoplayOff && !model.list.length ? null : following();
      if (id === null || unavailable(id)) return;
      const wanted = !model.queue.length && model.list.length ? `host:${id}` : id;
      const done = await opens(wanted, async () => {
        host.network(false);
        await host.seekFromEnd(0);
        await host.wait(ms);
      });
      host.network(true);
      if (done) await goTo(id);
    },
    async end({ lead, paused }) {
      if (scenario.leaves?.includes(model.current)) paused = false; // Such a client leaves while it plays.
      // The player does not let the viewer leave an ad by a seek to the end.
      if (spotAt(video.currentTime)) {
        video.currentTime = place(0.5);
        await host.wait(300);
      }
      if (paused) {
        model.paused = true;
        video.pause();
        await host.wait(100);
      } else {
        await resume();
        await host.until(() => !video.paused && !video.seeking, 2000);
      }
      const byHost = scenario.leaves?.includes(model.current) && !paused;
      const app = following();
      if (byHost) {
        const next = model.repeat ? model.current : model.queue.length || !scenario.autoplayOff ? app : null;
        const wanted = !model.repeat && !model.queue.length && model.list.length ? `host:${model.list[0]}` : next ?? recommended();
        const again = model.repeat;
        if (!await opens(wanted, () => host.seekFromEnd(1.6), { byHost })) return;
        await goTo(wanted.replace('host:', ''));
        if (again) return 'over';
        // With autoplay off the channel keeps its place for the next key.
        if (next === null && !scenario.autoplayOff) [model.row, model.whole] = [[], false];
        return;
      }
      if (model.repeat) {
        await opens(null, () => host.seekFromEnd(lead));
        if (paused) return void (video.currentTime = place(0.3));
        if (!await host.until(() => video.currentTime < contentLength() - 12 && !video.paused, 4000)) fault('a repeated video starts again', `${video.currentTime}`);
        return;
      }
      if (paused) {
        // Paused a moment before the end, the video has not ended.
        if (lead > 0 || !model.queue.length) return void (video.currentTime = place(0.3));
        const [queued] = model.queue;
        if (await opens(queued, () => host.seekFromEnd(lead))) await goTo(queued);
        return;
      }
      // Without a queue, a client that does not go on by itself is not made to.
      const inList = !model.queue.length && model.list.length > 0;
      const wanted = inList ? `host:${app}` : model.queue.length || !scenario.autoplayOff ? app : null;
      // Playback stops at the end of a whole channel. Elsewhere the client goes on with its own.
      // After an album that closes the channel, the client goes on before the app can stop it.
      if (wanted === null && model.inList) return 'over';
      const next = wanted ?? (scenario.autoplayOff || model.whole ? null : recommended());
      // The client ends its list with a video of its own, which the app then replaces.
      if (!await opens(next, () => host.seekFromEnd(lead), { byHost: model.inList && next !== null })) return;
      if (next === null) return 'over';
      await goTo(next.replace('host:', ''));
    },
    async sleep({ lead }) {
      await resume();
      if (model.repeat) await actions.repeat();
      // The end of the video must come after what a key with nothing to open still counts for.
      await host.wait(Math.max(0, (model.keyAt ?? -Infinity) + 5000 - performance.now()));
      host.send('flux.ui.toggleSettings');
      for (const row of ['[role="tab"][data-page="Playback"]', '[data-id="page.PlaybackMore"]']) {
        await host.wait(80);
        document.querySelector(row)?.click();
      }
      await host.wait(80);
      document.querySelector('[data-id="playback.sleep"]')?.focus();
      for (let i = 0; i < 4; i += 1) await host.tap('ArrowRight');
      await host.wait(500);
      host.send('flux.ui.toggleSettings');
      await host.wait(80);
      sleeping = true;
      const leaves = scenario.leaves?.includes(model.current);
      await host.seekFromEnd(leaves ? 1.6 : lead);
      if (leaves) await host.until(() => lastOpened()?.startsWith('host:'), 9000);
      await host.wait(2500);
      if (!video.paused || !document.getElementById('vireoplay-dim-overlay')) fault('FluxSleep stops at the end', `paused ${video.paused}`);
      return 'over';
    },
  };

  if (chosen) {
    await host.wait(500);
    // Down the page from the chosen card, then what is above it. A live broadcast never opens by itself.
    const page = scenario.channel.flat().filter((id) => !id.startsWith('live'));
    const place = page.indexOf(chosen);
    model.row = [...page.slice(place), ...page.slice(0, place)];
    model.whole = true;
    host.choose(chosen);
  }
  await goTo(chosen ?? 'requested00');
  await host.wait(600);
  for (const [index, { name, ...options }] of steps.entries()) {
    if (faults.length || over) break;
    step = `${index + 1} ${name}`;
    note(`${step} ${JSON.stringify(options)} at ${video.currentTime.toFixed(1)}`);
    if (await actions[name](options) === 'over' || over) break;
    settled();
  }
  return { faults, trace };
};
