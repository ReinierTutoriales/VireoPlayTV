// Sessions for what goes on around playback: the player's own menus, a pointer, the app behind Home,
// a page that is left and shown again, data that stops arriving, and a native side that never answers.
import { LEVELS, FORMATS, PICTURE, CHANNEL_ID, READY, PNG, part } from './function-scenarios.mjs';

const native = true;
const CHANNEL = `/tv#/channel?id=${CHANNEL_ID}`;

/** An item of the player's menus, as the client writes it. */
const item = (text, endpoint, more = {}) => ({ compactLinkRenderer: { title: { simpleText: text }, serviceEndpoint: endpoint, ...more } });
const setting = (name, value) => ({ setClientSettingEndpoint: { settingDatas: [{ clientSettingEnum: { item: name }, ...value }] } });
const level = (text, quality) => item(text, { commandExecutorCommand: { commands: [
  setting('PLAYBACK_QUALITY', { stringValue: JSON.stringify({ quality, formatId: `${quality}-1` }) }), { signalAction: { signal: 'CLOSE_POPUP' } }] } });
const REOPEN = { openClientOverlayAction: { type: 'CLIENT_OVERLAY_TYPE_AUDIO' } };
const PLAYER_MENU = JSON.stringify([
  item('Quality', { openClientOverlayAction: { type: 'CLIENT_OVERLAY_TYPE_VIDEO_QUALITY' } }, { icon: { iconType: 'VIDEO_QUALITY' }, subtitle: { simpleText: 'Auto' } }),
  item('Captions', { openClientOverlayAction: { type: 'CLIENT_OVERLAY_TYPE_CAPTIONS' } })]);
const QUALITY_LIST = JSON.stringify([level('Auto', 'auto'), level('2160p HDR', 'hd2160'), level('1080p', 'hd1080'), level('720p', 'hd720'), item('Premium', { urlEndpoint: {} })]);
const MENU = `const text = (entry) => entry.compactLinkRenderer.title.simpleText + (entry.compactLinkRenderer.subtitle ? ': ' + entry.compactLinkRenderer.subtitle.simpleText : '');
    const named = (menu, name) => menu.items.find((entry) => text(entry).startsWith(name));
    const checked = (menu) => menu.items.filter((entry) => ['CHECK', 'CHECK_BOX'].includes(entry.compactLinkRenderer.secondaryIcon?.iconType)).map(text);`;

const dataOf = (...lines) => lines.join('\n');
const thumbnail = (id) => `<ytlr-thumbnail-details style="display:block;width:200px;height:100px;background-image:url('https://i.ytimg.com/vi/${id}/hqdefault.jpg')"></ytlr-thumbnail-details>`;

export const system = [
  {
    name: 'accounts: each one, and the guest, goes on only where it left a video itself',
    native, page: { lengths: { requested00: 400, second00000: 400 } }, settings: { ui: { resumePosition: true } },
    // Of a version that kept one list for the whole TV: it goes to who uses it now.
    storage: { 'vireoplay.resume.v1': () => JSON.stringify([['second00000', 200, Date.now() - 1000]]),
      'yt.leanback.default::last-identity-used': JSON.stringify({ data: { effectiveObfuscatedGaiaId: '111' } }) },
    run: dataOf(READY, `
      const at = async (id) => {
        host.open(id);
        await host.playing(id);
        await host.wait(1200);
        return Math.round(host.video().currentTime / 100) * 100;
      };
      const earlier = await at('second00000');
      await at('requested00');
      host.video().currentTime = 100;
      await host.wait(500);
      host.account('222');
      const other = [await at('second00000'), await at('requested00')];
      host.account(null);
      const guest = [await at('second00000'), await at('requested00')];
      host.account('111');
      const back = [await at('second00000'), await at('requested00')];
      const kept = localStorage.getItem('vireoplay.resume.v2');
      return { earlier, other, guest, back, named: /111|222/.test(kept), shared: localStorage.getItem('vireoplay.resume.v1') };`),
    expect: { earlier: 200, other: [0, 0], guest: [0, 0], back: [200, 100], named: false, shared: '' },
  },
  {
    name: 'accounts: incognito and uncertain identity leave guest and legacy records untouched',
    native, settings: { ui: { resumePosition: true } }, page: { lengths: { requested00: 600, second00000: 600, third000000: 600 } },
    storage: { 'vireoplay.resume.v1': () => JSON.stringify([['requested00', 200, Date.now()]]), 'yt.leanback.default::last-identity-used': null },
    run: dataOf(READY, `
      const key = 'yt.leanback.default::last-identity-used';
      const at = async (id) => { host.open(id); await host.playing(id); await host.wait(500); };
      const shared = localStorage.getItem('vireoplay.resume.v1');
      const before = localStorage.getItem('vireoplay.resume.v2');
      await at('second00000');
      const unknown = [localStorage.getItem('vireoplay.resume.v1'), localStorage.getItem('vireoplay.resume.v2')];
      localStorage.setItem(key, JSON.stringify({ data: { identityType: 'INCOGNITO' } }));
      await at('third000000');
      host.video().currentTime = 150;
      await host.wait(300);
      await at('requested00');
      const privateRecords = [localStorage.getItem('vireoplay.resume.v1'), localStorage.getItem('vireoplay.resume.v2')];
      host.account(null);
      await at('second00000');
      await at('requested00');
      await host.wait(700);
      return { legacyKept: unknown[0] === shared && privateRecords[0] === shared, noWrites: before === null && unknown[1] === null && privateRecords[1] === null, guest: Math.round(host.video().currentTime / 100) * 100 };`),
    expect: { legacyKept: true, noWrites: true, guest: 200 },
  },
  {
    name: 'accounts: changing to incognito while the same video plays stops persistent history',
    native, settings: { ui: { resumePosition: true } }, page: { lengths: { requested00: 600 } },
    storage: { 'yt.leanback.default::last-identity-used': JSON.stringify({ data: { identityType: 'GUEST' } }) },
    run: dataOf(READY, `
      host.video().currentTime = 100;
      await host.wait(800);
      localStorage.setItem('yt.leanback.default::last-identity-used', JSON.stringify({ data: { identityType: 'INCOGNITO' } }));
      await host.wait(700);
      const saved = localStorage.getItem('vireoplay.resume.v2');
      host.video().currentTime = 300;
      await host.wait(1500);
      host.video().pause();
      await host.wait(400);
      return { unchanged: localStorage.getItem('vireoplay.resume.v2') === saved, guestSaved: Boolean(saved?.includes('guest')) };`),
    expect: { unchanged: true, guestSaved: true },
  },
  {
    name: 'accounts: the queue of one does not play for the next, and signing out counts as a change',
    native,
    run: dataOf(READY, `
      const after = async () => {
        await host.seekFromEnd(0.2);
        await host.wait(1500);
        return host.opened().at(-1);
      };
      host.account('111');
      host.open('second00000');
      await host.playing('second00000');
      await host.queue('queued00001');
      host.account(null);
      host.open('third000000');
      await host.playing('third000000');
      const guest = await after();
      await host.queue('queued00002');
      host.account(null);
      host.open('third000000');
      await host.playing('third000000');
      return { guest, same: await after() };`),
    expect: { guest: 'host:recommend00', same: 'queued00002' },
  },
  {
    name: 'accounts: hidden channels and the other settings belong to the TV',
    native, settings: { contentFilter: { enabled: true, hiddenChannels: [CHANNEL_ID] } },
    run: dataOf(READY, `
      const hidden = () => window.nativeOptions.includes('${CHANNEL_ID}') && host.settings().contentFilter.hiddenChannels.length;
      const before = hidden();
      host.account('222');
      host.open('second00000');
      await host.playing('second00000');
      return [before, hidden()];`),
    expect: [1, 1],
  },
  {
    name: 'accounts: with no storage the app plays and has one viewer',
    native, page: { withoutStorage: true },
    run: `${READY}
      host.open('second00000');
      await host.playing('second00000');
      return host.opened();`,
    expect: ['viewer:second00000'],
  },
  {
    name: 'bridge: a frame of the same origin inside the TV document has none, nor does it run the app',
    native,
    run: dataOf(READY, `
      const frame = document.createElement('iframe');
      frame.src = '/tv/inside';
      const loaded = new Promise((done) => { frame.addEventListener('load', done, { once: true }); });
      document.body.append(frame);
      await loaded;
      await host.wait(300);
      const inside = frame.contentWindow;
      return { origin: inside.location.origin === location.origin, stood: Array.isArray(inside.tv?.calls),
        page: 'VireoPlayNativeBridge' in window, frame: 'VireoPlayNativeBridge' in inside, app: inside.document.querySelector('[id^=vireoplay]') !== null };`),
    expect: { origin: true, stood: true, page: false, frame: false, app: false },
  },
  {
    name: "player menu: its rows, with only what can act now, and what each one does",
    native, page: { levels: LEVELS, formats: FORMATS, ...PICTURE },
    segments: { requested00: [part('sponsor', 5, 10), part('poi_highlight', 25, 25, 'poi')] },
    settings: { smartSkip: { enabled: true, highlight: true } },
    run: dataOf(READY, MENU, `
      const open = () => host.popup('playback-settings', ${PLAYER_MENU});
      await host.wait(300);
      const first = open().items.map(text);
      await host.queue('queued00001');
      host.video().currentTime = 4.7;
      await host.until(() => host.video().currentTime >= 9.9, 2500);
      const later = open().items.map(text);
      host.pick(named(open(), 'Undo'));
      await host.wait(150);
      const undone = host.video().currentTime < 8;
      host.pick(named(open(), 'Go to highlight'));
      await host.wait(150);
      const reached = host.video().currentTime >= 24.9;
      host.pick(named(open(), 'Quality'));
      await host.wait(100);
      const alone = document.querySelector('.vf-alone .vf-pane').dataset.view;
      document.querySelector('[data-value="1080p"]').click();
      await host.wait(100);
      const chosen = [host.log.ranges.at(-1), document.querySelector('.vf-panel') === null, text(named(open(), 'Quality'))];
      host.pick(named(open(), 'Share'));
      await host.wait(80);
      const shared = document.querySelector('#vireoplay-share-overlay') !== null;
      await host.tap('Escape');
      host.pick(named(open(), 'Next in queue'));
      await host.playing('queued00001');
      const closed = host.log.commands.filter((command) => JSON.stringify(command.commandExecutorCommand?.commands ?? '').includes('CLOSE_POPUP')).length;
      return { first, later: later.filter((row) => !first.includes(row)), undone, reached, alone, chosen, shared, opened: host.opened(), closed };`),
    expect: {
      first: ['Quality: 4K (2160p)', 'Captions', "Preferred audio: Video's original", 'Go to highlight', 'Share this video: FluxShare', 'Picture-in-picture: FluxDisplay', 'Screen off: FluxDim', 'VireoPlayTV'],
      later: ['Next in queue', 'Undo skip'], undone: true, reached: true, alone: 'choice', chosen: ['hd1080..hd1080', true, 'Quality: Full HD (1080p)'], shared: true, opened: ['queued00001'], closed: 5,
    },
  },
  {
    name: 'player menu: its own quality list shows the stored level and stores the pressed one',
    native, page: { levels: LEVELS, formats: FORMATS, ...PICTURE },
    run: dataOf(READY, MENU, `
      const open = () => host.popup('quality-selector', ${QUALITY_LIST});
      const first = open();
      const seen = [first.items.map(text), checked(first), first.selectedIndex];
      host.pick(named(first, '720p'));
      await host.wait(150);
      const stored = () => [host.settings().smartSpeed.preferredQuality, host.settings().smartSpeed.preferHdr === true];
      seen.push(stored(), checked(open()));
      // The player still gets the exact format it listed.
      seen.push(JSON.stringify(host.log.commands).includes('hd720-1'));
      host.pick(named(open(), '2160p HDR'));
      await host.wait(150);
      seen.push(stored(), checked(open()));
      // A level sent by a phone, with no list on screen.
      host.command(${JSON.stringify(setting('PLAYBACK_QUALITY', { stringValue: 'hd1080' }))});
      await host.wait(150);
      seen.push(stored());
      host.command(${JSON.stringify(setting('PLAYBACK_QUALITY', { stringValue: '{broken' }))});
      await host.wait(100);
      seen.push(stored());
      return seen;`),
    expect: [['2160p HDR', '1080p', '720p', 'Premium'], ['2160p HDR'], 0, ['720p', false], ['720p'], true, ['2160p', true], ['2160p HDR'], ['1080p', true], ['1080p', true]],
  },
  {
    name: 'player menu: with no level stored or known, its quality list keeps the row it was on',
    native, page: { tv: { facts: { displayMode: null } }, levels: LEVELS, formats: FORMATS, ...PICTURE },
    run: dataOf(READY, MENU, `
      const list = host.popup('quality-selector', ${QUALITY_LIST}, 2);
      return [checked(list), text(list.items[list.selectedIndex])];`),
    expect: [[], '1080p'],
  },
  {
    name: 'player menu: the surround switch of its audio panel stores the channels, and reopens with them',
    native, page: { formats: FORMATS },
    settings: { smartSpeed: { audioChannels: 'stereo' } },
    run: dataOf(READY, MENU, `
      const open = () => host.popup('audio-overlay', ${JSON.stringify([item('Surround', { commandExecutorCommand: { commands: [setting('USER_AUDIO_51_PREFERENCE', { boolValue: true }), REOPEN] } })])});
      const seen = [checked(open())];
      host.pick(open().items[0]);
      const early = host.log.commands.some((command) => command.openClientOverlayAction);
      await host.wait(150);
      seen.push(early, host.log.commands.some((command) => command.openClientOverlayAction), host.settings().smartSpeed.audioChannels, tv.last('setAudioPreference')[0], checked(open()));
      host.pick(open().items[0]);
      await host.wait(150);
      seen.push(host.settings().smartSpeed.audioChannels, checked(open()));
      return seen;`),
    expect: [[], false, true, '5.1', '5.1:auto:auto', ['Surround: Custom'], 'stereo', []],
  },
  {
    name: 'player menu: a protected title keeps the choices of the player',
    native, page: { levels: LEVELS, protected: ['requested00'] },
    run: dataOf(READY, MENU, `
      const list = host.popup('quality-selector', ${QUALITY_LIST});
      const menu = host.popup('playback-settings', ${PLAYER_MENU}).items.map(text);
      host.pick(named(list, '720p'));
      host.send('flux.ui.openChoice', { item: 'smartSpeed.preferredQuality' });
      await host.wait(150);
      return [list.items.length, menu, host.settings().smartSpeed?.preferredQuality ?? 'none', document.querySelector('.vf-panel') === null, host.log.ranges.length];`),
    expect: [5, ['Quality: Auto', 'Captions', 'Share this video: FluxShare', 'Picture-in-picture: FluxDisplay', 'Screen off: FluxDim', 'VireoPlayTV'], 'none', true, 0],
  },
  {
    name: 'player menu: the menu of a card offers the queue, with the title of the card',
    native, page: { markup: '<ytlr-tile-renderer><ytlr-thumbnail-details style="background-image:url(https://i.ytimg.com/vi/tile0000001/hqdefault.jpg)"></ytlr-thumbnail-details><h3>The one of the card</h3></ytlr-tile-renderer>' },
    run: dataOf(READY, MENU, `
      const open = (id) => host.popup('tile-context-menu', [{ compactLinkRenderer: { title: { simpleText: 'Watch' }, serviceEndpoint: { watchEndpoint: { videoId: id } } } }]);
      const menu = open('tile0000001');
      host.pick(named(menu, 'Add to queue'));
      await host.wait(60);
      host.pick(named(open('other000001'), 'Play next'));
      await host.wait(60);
      const none = host.popup('tile-context-menu', [{ compactLinkRenderer: { title: { simpleText: 'Help' }, serviceEndpoint: {} } }]).items.length;
      return [menu.items.map(text), none, (await host.read('playback.queue')).text];`),
    expect: [['Watch', 'Play next', 'Add to queue'], 1, '1. other000001\n2. The one of the card'],
  },
  {
    name: 'player menu: a repeat from the menu plays the video again, and only while it is on',
    native, page: { lengths: { requested00: 20 } },
    run: dataOf(READY, `
      await host.use('playback.repeat');
      await host.seekFromEnd(0.2);
      await host.until(() => host.video().currentTime > 0.05 && host.video().currentTime < 5, 3000);
      const again = [host.opened(), host.video().currentTime < 5];
      await host.use('playback.repeat');
      await host.seekFromEnd(0.2);
      await host.until(() => host.opened().length > 0, 3000);
      return [...again, host.opened()];`),
    expect: [[], true, ['host:recommend00']],
  },
  {
    name: 'audio: each language of the menu is stored and taken when the video has it',
    native, page: { formats: FORMATS, tracks: ['es.4', 'en.4', 'pt.4', 'fr.4', 'de.4', 'it.4', 'ja.4'].map((id) => ({ id, original: id === 'es.4' })) },
    run: dataOf(READY, `
      const seen = [];
      let count = 0;
      for (const language of ['en', 'pt', 'fr', 'de', 'it', 'ja', 'es', 'auto']) {
        await host.use('smartSpeed.audioLanguage', language);
        const id = 'language00' + (count += 1);
        host.open(id);
        await host.playing(id);
        await host.wait(100);
        seen.push(audioTrack());
      }
      return seen;`),
    expect: ['en.4', 'pt.4', 'fr.4', 'de.4', 'it.4', 'ja.4', 'es.4', 'es.4'],
  },
  {
    name: 'menu: a pointer lights the row under it, scrolls, goes back by the title and enters a category',
    // At the largest size the lists overflow with the fonts of any machine.
    native, page: { channelId: CHANNEL_ID }, settings: { ui: { enabled: true, locale: 'en', menuSize: 'larger' } },
    run: dataOf(READY, `
      host.send('flux.ui.toggleSettings');
      await host.wait(100);
      const view = () => document.querySelector('.vf-pane').dataset.view;
      const rows = () => [...document.querySelectorAll('.vireoplay-setting-row')];
      const over = (element, by = 0) => {
        const { left, top } = element.getBoundingClientRect();
        element.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: left + 5 + by, clientY: top + 5 }));
      };
      const seen = [];
      for (const tab of [...document.querySelectorAll('[role=tab]')]) {
        tab.click();
        await host.wait(40);
        if (view() !== tab.dataset.page || !document.activeElement.classList.contains('vireoplay-setting-row')) seen.push('category ' + tab.dataset.page);
      }
      const page = rows().find((row) => row.dataset.kind === 'page');
      const before = document.activeElement;
      over(page);
      seen.push(document.activeElement === before);
      over(page, 3);
      seen.push(document.activeElement === page);
      page.click();
      await host.wait(40);
      seen.push(view() === page.dataset.id.slice(5));
      document.querySelector('.vf-return').click();
      await host.wait(40);
      seen.push(view() === document.querySelector('.vf-pane').dataset.page);
      document.querySelector('[role=tab][data-page="Ads"], [role=tab]').click();
      await host.wait(40);
      let moved = false;
      for (const tab of [...document.querySelectorAll('[role=tab]')]) {
        tab.click();
        await host.wait(40);
        const top = rows()[0].getBoundingClientRect().top;
        const wheel = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 200 });
        rows()[0].dispatchEvent(wheel);
        await host.wait(30);
        if (!wheel.defaultPrevented) seen.push('the page behind scrolls');
        if (rows()[0].getBoundingClientRect().top < top) moved = true;
      }
      seen.push(moved);
      const press = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      document.querySelector('#vireoplay-tv-settings-overlay').dispatchEvent(press);
      seen.push(press.defaultPrevented);
      document.body.tabIndex = 0;
      document.querySelector('video').tabIndex = 0;
      document.querySelector('video').focus();
      seen.push(document.activeElement.closest('.vf-panel') !== null);
      return seen;`),
    expect: [true, true, true, true, true, true, true],
  },
  {
    name: 'menu: the key of the remote opens and closes it through the native side',
    native,
    run: dataOf(READY, `
      const seen = [];
      for (let i = 0; i < 2; i += 1) {
        window.dispatchEvent(new Event('vireoplay:open-settings'));
        await host.wait(80);
        seen.push(document.querySelector('.vf-panel') !== null);
      }
      return seen;`),
    expect: [true, false],
  },
  {
    name: 'menu: a setting that cannot be stored says so and stays as it was',
    native,
    run: dataOf(READY, `
      await host.find('ui.showResolution');
      const { setItem } = Storage.prototype;
      Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
      document.querySelector('[data-id="ui.showResolution"]').click();
      await host.wait(150);
      Storage.prototype.setItem = setItem;
      const told = host.toast();
      const on = document.querySelector('[data-id="ui.showResolution"]').getAttribute('aria-checked');
      host.closeMenu();
      await host.wait(100);
      await host.use('ui.showResolution');
      return [told !== '', on, host.settings().ui.showResolution];`),
    expect: [true, 'false', true],
  },
  {
    name: 'menu: what shows for a time goes away by itself',
    native, hurry: { from: 2500, by: 25 }, page: { lengths: { requested00: 400, queued00001: 90 } },
    segments: { requested00: [part('sponsor', 5, 300)] }, settings: { smartSkip: { enabled: true, categoryPolicies: { sponsor: 'manual' } } },
    run: dataOf(READY, `
      const there = (id) => document.querySelector(id) !== null;
      const shown = async (id) => [await host.until(() => there(id), 1500), await host.until(() => !there(id), 4500)];
      const seen = [];
      host.video().currentTime = 4.8;
      seen.push(await shown('#vireoplay-skip-toast'));
      host.send('flux.ui.runAction', { item: 'playback.share' });
      seen.push(await shown('#vireoplay-share-overlay'));
      await host.queue('queued00001');
      host.video().currentTime = 390;
      await host.until(() => there('#vireoplay-up-next'), 1500);
      host.video().pause();
      seen.push(document.querySelector('#vireoplay-up-next').textContent.includes('Up next'), await host.until(() => !there('#vireoplay-up-next'), 3000));
      return seen;`),
    expect: [[true, true], [true, true], true, true],
  },
  {
    name: 'menu: the clock goes on by itself, and not behind Home',
    native, hurry: { from: 300, by: 300 }, settings: { ui: { showClock: true } },
    run: dataOf(READY, `
      const clock = () => document.querySelector('#vireoplay-tv-clock');
      clock().textContent = 'old';
      const on = await host.until(() => clock().textContent !== 'old', 2000);
      host.visible(false);
      await host.wait(300);
      clock().textContent = 'old';
      const behind = await host.until(() => clock().textContent !== 'old', 700);
      host.visible(true);
      return [on, behind, clock().textContent !== 'old'];`),
    expect: [true, false, true],
  },
  {
    name: 'queue: the next video is named over the end of this one, until it plays',
    native, page: { lengths: { requested00: 90 }, suggested: [['queued00001', 'Other']] },
    run: dataOf(READY, `
      const card = () => document.querySelector('#vireoplay-up-next');
      host.send('flux.queue.enqueue', { videoId: 'queued00001', title: 'The next one' });
      await host.wait(50);
      host.video().currentTime = 60;
      await host.wait(400);
      const early = card() !== null;
      host.video().currentTime = 80;
      await host.until(() => card(), 1500);
      const named = card()?.textContent.includes('The next one');
      host.video().currentTime = 40;
      await host.until(() => !card(), 1500);
      const back = card() !== null;
      host.video().currentTime = 89.7;
      await host.playing('queued00001');
      await host.until(() => !card(), 1500);
      return [early, named, back, card() !== null, host.opened()];`),
    expect: [false, true, false, false, ['queued00001']],
  },
  {
    name: 'queue: a recommendation already seen gives way to another of the suggested ones',
    native, slow: true, settings: { smartSpeed: { defaultRate: 2 } }, page: { author: 'Mine', recommends: ['second00000'], suggested: [['second00000', 'Other'], ['third000000', 'Other']], lengths: { second00000: 90 } },
    run: dataOf(READY, `
      host.open('second00000');
      await host.playing('second00000');
      // Half a minute of it counts as seen.
      await host.until(() => localStorage.getItem('vireoplay.discovery.v2'), 20_000);
      const kept = localStorage.getItem('vireoplay.discovery.v2')?.includes('second00000') ?? false;
      host.open('requested00');
      await host.playing('requested00');
      await host.wait(200);
      await host.seekFromEnd(0.2);
      await host.playing('third000000');
      return [kept, host.opened()];`),
    expect: [true, ['viewer:second00000', 'viewer:requested00', 'host:second00000', 'third000000']],
  },
  ...['copy', 'none'].map((channelData) => ({
    name: `channel: the row goes on when the data of the page is ${channelData === 'copy' ? 'not that of its cards' : 'out of reach'}`,
    native, route: CHANNEL, page: { channelData, channel: [['channel0001', 'channel0002', 'channel0003'], ['channel0004', 'channel0005']] },
    run: `await host.wait(500);
      host.choose('channel0002');
      for (const id of ['channel0002', 'channel0003']) {
        await host.playing(id);
        await host.wait(200);
        await host.seekFromEnd(0);
      }
      await host.wait(700);
      return host.log.opened;`,
    // The cards on screen tell where this row goes, and nothing about the ones under it.
    expect: ['viewer:channel0002', 'channel0003', ...(channelData === 'copy' ? ['channel0004'] : [])],
  })),
  {
    name: 'channel: a playlist chosen by a command ends it, unless its own card belongs to that list',
    native, route: CHANNEL, page: { channel: ['channel0001', 'channel0002'] },
    run: `await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.wait(200);
      const during = (await host.read('playback.playQueue')).off;
      host.command({ watchEndpoint: { videoId: 'albumsong01', playlistId: 'PLalbum0001' } });
      await host.playing('albumsong01');
      await host.wait(200);
      await host.seekFromEnd(0);
      await host.until(() => host.log.opened.length > 2, 2000);
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'albumsong01', 'host:recommend00'],
  },
  {
    name: 'app: behind Home the menu closes and nothing recovers; back, the rate and the level are asked again',
    native, page: { levels: LEVELS, formats: FORMATS, ...PICTURE },
    settings: { smartSpeed: { preferredQuality: '1080p' }, display: { enabled: true, autoFrameRate: true } },
    run: dataOf(READY, `
      await host.until(() => tv.count('setFrameRateHint') > 0, 3000);
      await host.use('ui.showResolution');
      host.send('flux.ui.toggleSettings');
      await host.wait(80);
      const before = [tv.count('setFrameRateHint'), host.log.ranges.length];
      host.visible(false);
      const closed = document.querySelector('.vf-panel') === null;
      const copied = tv.copy().includes('"showResolution":true');
      host.visible(true);
      await host.wait(300);
      return { closed, copied, rate: tv.count('setFrameRateHint') - before[0], level: host.log.ranges.length - before[1] };`),
    expect: { closed: true, copied: true, rate: 1, level: 1 },
  },
  {
    name: 'app: back on a TV that shows fewer lines, the automatic level follows',
    native, page: { levels: LEVELS, formats: FORMATS, ...PICTURE },
    run: dataOf(READY, `
      const before = host.log.ranges.at(-1);
      host.visible(false);
      tv.facts.displayMode = { width: 1280, height: 720 };
      tv.facts.supportsHdr = false;
      host.visible(true);
      await host.wait(300);
      return [before, host.log.ranges.at(-1), (await host.find('smartSpeed.preferHdr'))?.getAttribute('aria-disabled') ?? 'gone'];`),
    expect: ['tiny..hd2160', 'tiny..hd720', 'true'],
  },
  {
    name: 'app: the rate of the TV stays between two videos, and comes back on Home or when nothing plays',
    native, page: { ...PICTURE, neverStarts: ['broken00000'] }, settings: { display: { enabled: true, autoFrameRate: true } },
    run: dataOf(READY, `
      // Keep the real five-second carry window. Each video must claim the surface itself.
      const hinted = (n) => host.until(() => tv.count('setFrameRateHint') > n, 5000);
      if (!await hinted(0)) return 'first hint missing';
      const first = tv.count('setFrameRateHint');
      host.open('second00000');
      await host.playing('second00000');
      if (!await hinted(first)) return 'second hint missing';
      await host.wait(5200);
      const seen = [tv.count('restoreFrameRate')];
      host.leave();
      await host.until(() => tv.count('restoreFrameRate') > 0, 1000);
      seen.push(tv.count('restoreFrameRate'));
      const second = tv.count('setFrameRateHint');
      host.open('third000000');
      await host.playing('third000000');
      if (!await hinted(second)) return 'third hint missing';
      host.open('broken00000');
      await host.wait(300);
      seen.push(tv.count('restoreFrameRate'));
      await host.until(() => tv.count('restoreFrameRate') > 1, 6500);
      return [...seen, tv.count('restoreFrameRate')];`),
    expect: [0, 1, 1, 2],
  },
  {
    name: 'app: a page that is left takes everything of ours away, and one shown again has it back',
    native, page: { levels: LEVELS, formats: FORMATS, stats: { resolution: '1920x1080@24', codecs: 'vp9 (248) / opus (251)' }, ...PICTURE, tv: { selectors: ['.promo'] },
      markup: '<p class="promo">Ad</p><span class="ytp-caption-segment">Text</span>', channelId: CHANNEL_ID },
    segments: { requested00: [part('sponsor', 1, 30)] },
    settings: { contentFilter: { enabled: true, cosmeticFiltering: true }, smartSkip: { enabled: true, categoryPolicies: { sponsor: 'manual' } }, display: { enabled: true, autoFrameRate: true },
      smartSpeed: { defaultRate: 1.5 }, clearView: { enabled: true, replaceTitles: true }, captions: { enabled: true, textColor: '#FFFF00' }, ui: { showClock: true, showResolution: true, sharpThumbnails: true, highContrast: true } },
    run: dataOf(READY, `
      await host.until(() => document.querySelector('#vireoplay-player-hud') && document.querySelector('#vireoplay-skip-toast'), 7000);
      const ours = () => [...document.querySelectorAll('[id^="vireoplay"]')].map((element) => element.id)
        .concat([...document.documentElement.attributes].map(({ name }) => name).filter((name) => name.startsWith('data-vireoplay')));
      const state = () => [ours().length > 0, document.adoptedStyleSheets.length > 0, getComputedStyle(document.querySelector('.promo')).display];
      const on = state();
      host.page(false);
      await host.wait(300);
      const left = [ours(), document.adoptedStyleSheets.length, state().at(-1), tv.count('restoreFrameRate')];
      host.send('flux.ui.toggleSettings');
      await host.wait(80);
      const dead = document.querySelector('.vf-panel') === null;
      host.page(true);
      await host.wait(600);
      const back = state();
      return { on, left, dead, back, menu: await host.find('ui.clock') !== null };`),
    expect: { on: [true, true, 'none'], left: [[], 0, 'block', 1], dead: true, back: [true, true, 'none'], menu: true },
  },
  {
    name: 'app: leaving before the frame rate reply cancels the pending request',
    native, page: { ...PICTURE, tv: { silent: true } }, settings: { display: { enabled: true, autoFrameRate: true } },
    run: dataOf('', `
      if (!await host.until(() => tv.count('setFrameRateHint') > 0, 3000)) return false;
      host.page(false);
      return host.until(() => tv.logged('display.frame-rate').some((line) => line.includes('aborted')), 1000);`),
    expect: true,
  },
  {
    name: 'app: a page left while the native side owes answers throws nothing',
    native, page: { ...PICTURE, tv: { silent: true } }, settings: { smartSkip: { enabled: true }, display: { enabled: true, autoFrameRate: true } },
    run: dataOf(READY, `
      await host.until(() => tv.count('setFrameRateHint') > 0, 3000);
      await host.use('display.pictureInPicture');
      const owed = tv.count('requestCommunityData') > 0;
      host.page(false);
      await host.wait(200);
      return [owed, tv.count('cancelCommunityData') > 0, tv.logged('display.picture-in-picture').length];`),
    expect: [true, true, 1],
  },
  {
    name: 'app: a native side that never answers leaves the video playing, and each request ends',
    native, hurry: { from: 2400, by: 10 }, page: { ...PICTURE, tv: { silent: true } }, settings: { smartSkip: { enabled: true }, display: { enabled: true, autoFrameRate: true, switchHoldMs: 1000 } },
    run: dataOf(READY, `
      await host.until(() => tv.count('setFrameRateHint') > 0, 3000);
      await host.use('display.pictureInPicture', undefined, { keep: true });
      await host.until(() => tv.logged('display.picture-in-picture').length > 0, 1500);
      await host.until(() => tv.count('cancelCommunityData') > 0, 4000);
      const at = host.video().currentTime;
      await host.wait(400);
      return [tv.logged('display.picture-in-picture')[0].includes('timeout'), tv.count('cancelCommunityData') > 0, host.video().currentTime > at];`),
    expect: [true, true, true],
  },
  {
    name: 'app: added to a page that has already loaded, it works the same',
    native, late: true, page: { levels: LEVELS, formats: FORMATS }, settings: { smartSpeed: { defaultRate: 1.25 } },
    run: dataOf(READY, `
      await host.until(() => host.video().playbackRate === 1.25, 2000);
      await host.queue('queued00001');
      await host.seekFromEnd(0);
      await host.playing('queued00001');
      return [host.opened(), host.log.ranges.length > 0, await host.find('ui.clock') !== null];`),
    expect: [['queued00001'], true, true],
  },
  {
    name: 'app: the flags of the client that shake the picture are changed, and the rest is kept',
    native, page: { environment: { flags: { supports_player_resize_animation: true, section_list_continuation_threshold: 1, other: 7 }, kept: true } },
    run: dataOf(READY, 'return window.environment;'),
    expect: { flags: { supports_player_resize_animation: false, section_list_continuation_threshold: 4, other: 7 }, kept: true },
  },
  {
    name: 'app: the filter was turned off on the native side, and the menu says it',
    native, page: { tv: { blocks: false } },
    run: dataOf(READY, `
      const { on } = await host.read('contentFilter.enabled');
      return [on, tv.blocks()];`),
    expect: [false, false],
  },
  {
    name: 'settings: stored ones that cannot be read are kept aside, and the first values are used',
    native, storage: { 'vireoplay.settings': '{"schemaVersion":6,"ui":' },
    run: dataOf(READY, `
      await host.use('ui.showResolution');
      return [localStorage.getItem('vireoplay.settings.backup'), host.settings().ui.showResolution];`),
    expect: ['{"schemaVersion":6,"ui":', true],
  },
  {
    name: 'settings: a module turned off does nothing, starts with its row and stops with a reset',
    native, hurry: { from: 60_000, by: 60 }, page: { stats: { resolution: '1920x1080@24' } },
    settings: { smartSkip: { enabled: false }, display: { enabled: false, autoFrameRate: true }, update: { enabled: false } }, segments: { requested00: [part('sponsor', 10, 20)] },
    run: dataOf(READY, `
      await host.wait(1300);
      const off = [tv.count('requestCommunityData'), tv.count('setFrameRateHint')];
      await host.use('display.autoFrameRate');
      await host.wait(200);
      const on = tv.count('setFrameRateHint');
      await host.use('ui.resetSettings', 'Confirm');
      await host.wait(100);
      const restored = tv.count('restoreFrameRate');
      return { off, on, restored, stored: host.settings().display.autoFrameRate };`),
    expect: { off: [0, 0], on: 1, restored: 1, stored: false },
  },
  ...[['seekTo of the player', {}], ['the command of the client', { withoutLoad: true }]].map(([what, more]) => ({
    name: `recovery: a video whose data stops is asked for again, and then loaded again with ${what}`,
    native, hurry: { from: 7000, by: 20 }, page: { ...more },
    run: dataOf(READY, `
      host.video().currentTime = 12;
      await host.wait(150);
      host.stall();
      await host.until(() => host.log.seeks.length > 0, 2500);
      const asked = host.log.seeks.slice();
      await host.until(() => host.log.loads.length > 0 || host.opened().length > 0, 2500);
      const loaded = [host.log.loads, host.opened()];
      host.flow();
      await host.playing('requested00');
      return { asked, loaded, steps: tv.logged('playback.stallRecovery').length };`),
    expect: more.withoutLoad ? { asked: [12], loaded: [[], ['requested00']], steps: 2 } : { asked: [12], loaded: [[['requested00', 12]], []], steps: 2 },
  })),
  {
    name: 'recovery: a video that stops while the network is lost waits for it',
    native, hurry: { from: 7000, by: 20 },
    run: dataOf(READY, `
      host.stall();
      host.network(false);
      await host.wait(1500);
      const offline = [host.log.seeks.length, host.log.loads.length];
      host.network(true);
      await host.until(() => host.log.seeks.length > 0, 2500);
      return [offline, host.log.seeks.length];`),
    expect: [[0, 0], 1],
  },
  {
    name: 'recovery: a fixed level that never starts gives way to an adaptive one, and the video is loaded again',
    native, hurry: { from: 7000, by: 12 }, page: { levels: LEVELS, formats: FORMATS, neverStarts: ['second00000'] },
    settings: { smartSpeed: { preferredQuality: '2160p' } },
    run: dataOf(READY, `
      const fixed = host.log.ranges.at(-1);
      host.open('second00000');
      await host.until(() => host.log.ranges.at(-1).startsWith('tiny..'), 3000);
      const lower = host.log.ranges.at(-1);
      await host.playing('second00000');
      return [fixed, lower, host.log.loads];`),
    expect: ['hd2160..hd2160', 'tiny..hd2160', [['second00000', 0]]],
  },
  ...[['never arrives', { neverStarts: ['second00000'] }, 'timeout'], ['fails', { fails: ['second00000'] }, 'error']].map(([what, more, reason]) => ({
    name: `FluxShield: closing the joined start is given up when a video ${what}`,
    native, page: { ...more, withoutLoad: true },
    storage: { 'vireoplay.stream-start.v1': () => String(Date.now() + 3_600_000) },
    run: dataOf(READY, `
      const closed = () => host.options().includes('ads.block-stream-start');
      const before = closed();
      host.open('second00000');
      await host.until(() => !closed(), 17_000);
      return [before, closed(), tv.logged('ads.streamStart').some((line) => line.includes('${reason}')), localStorage.getItem('vireoplay.stream-start.v1')];`),
    expect: [true, false, true, null],
  })),
  {
    name: 'FluxShield: ads seen with the joined start closed change the way of asking, and clean videos keep it closed',
    native, page: { preroll: Object.fromEntries(['second00000', 'third000000', 'fourth00000'].map((id) => [id, { seconds: 8 }])) }, hurry: { from: 14_000, by: 5 },
    run: dataOf(READY, `
      const seen = [];
      for (const id of ['second00000', 'third000000', 'fourth00000', 'clean000001', 'clean000002', 'clean000003', 'clean000004']) {
        host.open(id);
        await host.playing(id);
        // Only a clean start needs the guard's timer. An ad is reported during playback.
        if (id.startsWith('clean')) await host.wait(3200);
        seen.push([host.options().includes('ads.block-stream-start'), host.options().find((option) => option.startsWith('ads.seen-marked')) ?? 'none']);
      }
      return { seen, kept: Number(localStorage.getItem('vireoplay.stream-start.v1')) > Date.now() };`),
    expect: { seen: [[true, 'none'], [true, 'none'], ...Array(5).fill([true, 'ads.seen-marked=1'])], kept: true },
  },
  {
    name: 'FluxShield: a title found to be protected while it plays goes back to the player',
    native, page: { levels: LEVELS, formats: FORMATS }, settings: { smartSpeed: { defaultRate: 1.5 } },
    run: dataOf(READY, `
      const before = host.video().playbackRate;
      host.video().dispatchEvent(new Event('encrypted', { bubbles: true }));
      await host.wait(150);
      return [before, host.video().playbackRate];`),
    expect: [1.5, 1],
  },
  {
    name: 'quality: the range is given as soon as the player knows the video, before it loads',
    native, route: '/tv', page: { home: true, levels: LEVELS, formats: FORMATS, neverStarts: ['second00000'] }, settings: { smartSpeed: { preferredQuality: '1080p' } },
    run: `await host.wait(300);
      host.open('second00000');
      await host.wait(400);
      const before = host.log.ranges.length;
      document.querySelector('#ytlr-player__player-container-player').dispatchEvent(new Event('videodatachange'));
      await host.wait(50);
      return [before, host.log.ranges.length, host.log.ranges.at(-1)];`,
    expect: [0, 1, 'hd1080..hd1080'],
  },
  {
    name: 'FluxSkip: a service that fails is left alone for a while, and playback goes on',
    native, serves: { '/api/skipSegments/': { status: 500 } }, settings: { smartSkip: { enabled: true } },
    run: dataOf(READY, `
      await host.wait(300);
      const first = tv.count('requestCommunityData');
      host.open('second00000');
      await host.playing('second00000');
      await host.wait(200);
      return [first, tv.count('requestCommunityData')];`),
    expect: [1, 1],
  },
  {
    name: 'home: a sharper thumbnail that does not exist leaves the small one',
    native, serves: { 'sddefault': { status: 404, type: 'text/plain' } }, settings: { ui: { sharpThumbnails: true } },
    page: { markup: '<ytlr-thumbnail-details style="background-image:url(\'https://i.ytimg.com/vi/tile0000001/hqdefault.jpg\')"></ytlr-thumbnail-details>' },
    run: dataOf(READY, `
      await host.wait(500);
      return document.querySelector('ytlr-thumbnail-details').style.backgroundImage.includes('hqdefault');`),
    expect: true,
  },
  {
    name: 'FluxSleep: a video resumed from a phone after the timer brings the picture back',
    native, hurry: { from: 60_000, by: 1500 }, page: { lengths: { requested00: 400 } },
    run: dataOf(READY, `
      const dark = () => document.querySelector('#vireoplay-dim-overlay')?.dataset.state ?? 'on';
      await host.use('playback.sleep', '30 min');
      await host.until(() => host.video().paused, 6000);
      const seen = [dark()];
      await host.video().play();
      await host.wait(200);
      return [...seen, dark(), host.video().paused];`),
    expect: ['black', 'on', false],
  },
  {
    name: 'frame rate: a wait for the TV ends when the viewer resumes, and covers a video that starts late',
    native, page: { ...PICTURE, stats: { resolution: '1920x1080@24' } }, settings: { display: { enabled: true, autoFrameRate: false, switchHoldMs: 3000 } },
    run: dataOf(READY, `
      await host.use('display.autoFrameRate');
      await host.until(() => host.video().paused, 2000);
      const held = host.video().paused;
      await host.video().play().catch(() => undefined);
      await host.wait(200);
      const resumed = !host.video().paused;
      await host.use('display.switchHoldMs', '0.5 s');
      host.video().pause();
      await host.use('display.autoFrameRate');
      await host.use('display.autoFrameRate');
      await host.until(() => tv.count('setFrameRateHint') > 1, 1000);
      await host.wait(700);
      const paused = host.video().paused;
      await host.video().play();
      await host.wait(100);
      return [held, resumed, paused, host.video().paused];`),
    expect: [true, true, true, false],
  },
  {
    name: 'on screen: the sound of a track that comes in several forms, and levels the service does not name',
    native, page: {
      stats: { resolution: '1920x1080@24', codecs: 'vp9 (248) / opus (251)' }, picture: { width: 1920, height: 800, fps: 24 }, tracks: [{ id: 'es.4', original: true }],
      formats: [
        { itag: 248, mimeType: 'video/webm; codecs="vp9"', width: 1920, height: 800, fps: 24, quality: 'hd1080' },
        { itag: 247, mimeType: 'video/webm; codecs="vp9"', width: 1280, height: 534, fps: 24 }, { itag: 244, mimeType: 'video/webm; codecs="vp9"', width: 854, height: 480, fps: 24 },
        ...[false, true].map((isDrc) => ({ itag: 251, mimeType: 'audio/webm; codecs="opus"', audioChannels: 2, bitrate: 130000, isDrc, audioTrack: { id: 'es.4' } })),
      ] },
    settings: { ui: { showAudio: true } },
    run: dataOf(READY, `
      await host.until(() => document.querySelector('#vireoplay-player-hud')?.textContent, 7000);
      const hud = document.querySelector('#vireoplay-player-hud')?.textContent;
      const { text } = await host.read('playback.videoState');
      return [hud, ['1080p', '1280×534', '480p'].filter((name) => !text.includes(name))];`),
    expect: ['Opus 2.0', []],
  },
  {
    name: 'queue: a recommendation already seen gives way to a card on screen when the data is out of reach',
    native, page: { author: 'Mine', recommends: ['second00000'], suggested: [], renderedTiles: ['second00000', 'third000000'].map((id) => `<ytlr-tile-renderer>${thumbnail(id)}3:20</ytlr-tile-renderer>`) },
    run: dataOf(READY, `
      host.open('second00000');
      await host.playing('second00000');
      host.open('requested00');
      await host.playing('requested00');
      await host.wait(200);
      await host.seekFromEnd(0.2);
      await host.playing('third000000');
      return host.opened();`),
    expect: ['viewer:second00000', 'viewer:requested00', 'host:second00000', 'third000000'],
  },
  {
    name: 'queue: one nobody can play is left behind, though the video before is still in the player',
    native, page: { lengths: { broken00000: 0 } },
    run: dataOf(READY, `
      await host.queue('broken00000', 'queued00002');
      await host.tap('MediaTrackNext');
      const next = await host.until(() => host.opened().includes('queued00002'), 6000);
      return [next, host.opened()];`),
    expect: [true, ['broken00000', 'queued00002']],
  },
  {
    name: 'queue: a queued video that never loads is left behind',
    native, hurry: { from: 3900, by: 20 }, page: { neverStarts: ['queued00001'], withoutLoad: true },
    run: dataOf(READY, `
      await host.queue('queued00001', 'queued00002');
      await host.seekFromEnd(0.2);
      await host.playing('queued00002');
      return [host.opened().at(-1), tv.logged('playback.skipUnavailable').length];`),
    expect: ['queued00002', 1],
  },
  {
    name: 'channel: a playlist of it opened as a page plays to its end, and the channel follows',
    native, route: CHANNEL, page: { channel: [['channel0001', 'channel0002'], ['channel0003']], cards: { channel0001: 'PLalbum0001' } },
    run: `await host.wait(500);
      scenario.cards = {};
      host.openPage('channel0001', '#/browse?c=VLPLalbum0001', ['channel0001', 'albumsong02']);
      await host.wait(200);
      host.choose('channel0001');
      for (const id of ['channel0001', 'albumsong02', 'channel0002']) {
        await host.playing(id);
        await host.wait(200);
        if (id !== 'channel0002') await host.seekFromEnd(0);
      }
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'albumsong02', 'channel0002'],
  },
  {
    name: 'channel: a queued video the client refuses is tried again at the end, and the row goes on after it',
    native, route: CHANNEL, page: { channel: ['channel0001', 'channel0002'] },
    run: `await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.queue('queued00001');
      scenario.refuse = true;
      host.send('flux.playback.next');
      await host.wait(150);
      scenario.refuse = false;
      const refused = host.log.opened.length;
      for (const id of ['queued00001', 'channel0002']) {
        await host.seekFromEnd(0);
        await host.playing(id);
        await host.wait(150);
      }
      return [refused, host.log.opened];`,
    expect: [1, ['viewer:channel0001', 'queued00001', 'channel0002']],
  },
  {
    name: 'community: a request is taken back when its video or its card is gone',
    native, page: { tv: { silent: true }, markup: `<ytlr-app style="display:block"><ytlr-tile-renderer>${thumbnail('tile0000001')}<h3>One</h3></ytlr-tile-renderer></ytlr-app>` },
    settings: { smartSkip: { enabled: true }, clearView: { enabled: true, replaceTitles: true } },
    run: dataOf(READY, `
      await host.until(() => tv.count('requestCommunityData') > 1, 2000);
      const asked = tv.count('requestCommunityData');
      document.querySelector('ytlr-tile-renderer').remove();
      await host.until(() => tv.count('cancelCommunityData') > 0, 1000);
      const card = tv.count('cancelCommunityData');
      host.open('second00000');
      await host.playing('second00000');
      return [asked, card, tv.count('cancelCommunityData')];`),
    expect: [2, 1, 2],
  },
  {
    name: 'audio: when the video does not say which track is the original, the only track that is not a dub is taken',
    native, page: { formats: [{ itag: 251, mimeType: 'audio/webm; codecs="opus"', audioChannels: 2, audioTrack: { id: 'en.4' } }], tracks: [{ id: 'es.10', dubbed: true }, { id: 'en.4' }] },
    run: dataOf(READY, `
      await host.until(() => audioTrack() === 'en.4', 1500);
      return audioTrack();`),
    expect: 'en.4',
  },
  {
    name: 'quality: a fixed level whose frames are lost is given up, at the start or minutes later',
    native, hurry: { from: 7900, by: 5 }, page: { levels: LEVELS, formats: FORMATS, ...PICTURE, lengths: { requested00: 400, second00000: 400 } }, settings: { smartSpeed: { preferredQuality: '2160p' } },
    run: dataOf(READY, `
      let frames = 0;
      let dropped = 0;
      let share = 0;
      const count = setInterval(() => { frames += 400; dropped += 400 * share; }, 100);
      Object.defineProperty(host.video(), 'getVideoPlaybackQuality', { value: () => ({ totalVideoFrames: frames, droppedVideoFrames: dropped, corruptedVideoFrames: 0, creationTime: 0 }) });
      const seen = [];
      for (const [id, late] of [['second00000', false], ['third000000', true]]) {
        scenario.lengths = {};
        share = late ? 0 : 0.5;
        host.open(id);
        await host.playing(id);
        seen.push(host.log.ranges.at(-1));
        if (late) {
          await host.wait(2400);
          seen.push(host.log.ranges.at(-1));
          share = 0.5;
        }
        await host.until(() => host.log.ranges.at(-1).startsWith('tiny'), 15_000);
        seen.push(host.log.ranges.at(-1));
      }
      clearInterval(count);
      return seen;`),
    expect: ['hd2160..hd2160', 'tiny..hd2160', 'hd2160..hd2160', 'hd2160..hd2160', 'tiny..hd2160'],
  },
  {
    name: 'frame rate: with no measure at the start, it is taken when the video goes on',
    native, page: { stats: {} }, settings: { display: { enabled: true, autoFrameRate: true } },
    run: dataOf(READY, `
      delete HTMLVideoElement.prototype.requestVideoFrameCallback;
      let none;
      host.video().addEventListener('loadedmetadata', () => {
        none = tv.count('setFrameRateHint');
        scenario.stats.resolution = '1920x1080@50';
      });
      host.open('second00000');
      await host.playing('second00000');
      await host.until(() => tv.count('setFrameRateHint') > 0, 1500);
      return [none, tv.last('setFrameRateHint')[0]];`),
    expect: [0, 50],
  },
  {
    name: 'frame rate: refused on coming back, it is asked once more, and then the TV keeps its own',
    native, page: { stats: { resolution: '1920x1080@24' }, tv: {} }, settings: { display: { enabled: true, autoFrameRate: true } },
    run: dataOf(READY, `
      await host.until(() => tv.count('setFrameRateHint') > 0, 2000);
      scenario.tv.frameRate = 'no-surface';
      host.visible(false);
      host.visible(true);
      await host.wait(500);
      return tv.count('setFrameRateHint');`),
    expect: 3,
  },
  {
    name: 'home: the start page opens also when the client takes its time to be ready',
    native, route: '/tv', page: { home: true, clientAfter: 1500, markup: '<ytlr-tile-renderer></ytlr-tile-renderer>' }, settings: { ui: { startPage: 'subscriptions' } },
    run: `await host.until(() => host.log.commands.length > 0, 4000);
      return host.log.commands;`,
    expect: [{ browseEndpoint: { browseId: 'FEsubscriptions' } }],
  },
  {
    name: 'home: a key pressed before the page is ready cancels the start page',
    native, route: '/tv', page: { home: true }, settings: { ui: { startPage: 'subscriptions' } },
    run: `await host.wait(300);
      await host.tap('ArrowDown');
      document.body.insertAdjacentHTML('beforeend', '<ytlr-tile-renderer></ytlr-tile-renderer>');
      await host.wait(700);
      return host.log.commands.length;`,
    expect: 0,
  },
  {
    name: 'home: a page left before it is ready opens nothing',
    native, route: '/tv', page: { home: true }, settings: { ui: { startPage: 'subscriptions' } },
    run: `await host.wait(300);
      host.page(false);
      document.body.insertAdjacentHTML('beforeend', '<ytlr-tile-renderer></ytlr-tile-renderer>');
      await host.wait(700);
      return host.log.commands.length;`,
    expect: 0,
  },
  {
    name: 'app: a client that is ready after the video gets its queue all the same',
    native, page: { clientAfter: 700 },
    run: dataOf(READY, `
      await host.until(() => window._yttv, 2000);
      await host.tap('ArrowUp');
      await host.queue('queued00001');
      await host.seekFromEnd(0);
      await host.playing('queued00001');
      return host.opened();`),
    expect: ['queued00001'],
  },
  {
    name: 'FluxShield: a native side that refuses to turn off leaves the switch as it was, and says so',
    native, page: { tv: { refusesFilter: true } },
    run: dataOf(READY, `
      const told = await host.use('contentFilter.enabled');
      await host.wait(100);
      return [told !== '' || host.toast() !== '', host.settings().contentFilter.enabled, tv.blocks()];`),
    expect: [true, true, true],
  },
  {
    name: 'FluxShield: a break told by the server and a segment of the same ad count once',
    native, page: { joined: { at: 10, seconds: 15, undeclared: true }, lengths: { requested00: 40 } },
    simulatedStream: '+10000:15000:0:1,requested00:0:0:1,!requested00:10000:15000:0:1,!requested00:30000:0:0:1', stream: [['requested00', 40]],
    run: dataOf(READY, `
      host.video().currentTime = 9.5;
      await host.until(() => host.video().currentTime > 24, 3000);
      return host.video().currentTime > 24 && host.video().currentTime < 27;`),
    expect: true,
  },
  {
    name: 'screen: a dimmed one comes back when nothing plays any more',
    native, hurry: { from: 1400, by: 200 }, settings: { display: { dimAfterMinutes: 5 } }, page: { autoplayOff: true },
    run: dataOf(READY, `
      const dark = () => document.querySelector('#vireoplay-dim-overlay')?.dataset.state ?? 'on';
      await host.until(() => dark() === 'dimmed', 5000);
      const seen = [dark()];
      host.video().pause();
      await host.until(() => dark() === 'on', 2000);
      return [...seen, dark()];`),
    expect: ['dimmed', 'on'],
  },
  {
    name: 'menu: the keys go down and up the cards and the categories, and to the one beside',
    native, serves: { 'mqdefault': { status: 404, type: 'text/plain' } }, page: { lengths: { requested00: 90 } },
    run: dataOf(READY, `
      host.send('flux.ui.toggleSettings');
      await host.wait(100);
      const tabs = [...document.querySelectorAll('[role=tab]')];
      const page = () => document.querySelector('.vf-pane').dataset.page;
      tabs[2].focus();
      await host.wait(30);
      const seen = [page() === tabs[2].dataset.page];
      await host.tap('ArrowRight');
      const at = () => document.activeElement.dataset.id;
      const path = [at()];
      for (const key of ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp']) {
        await host.tap(key);
        path.push(at());
      }
      seen.push(path[1] !== path[0], path[2] !== path[1], path[3] === path[1], path[4] === path[0]);
      host.closeMenu();
      await host.queue('queued00001');
      host.video().currentTime = 82;
      // The failed thumbnail must disappear while the next-video card is still on screen.
      seen.push(await host.until(() => document.querySelector('#vireoplay-up-next') &&
        !document.querySelector('#vireoplay-up-next img'), 3000));
      return seen;`),
    expect: [true, true, true, true, true, true],
  },
  {
    name: 'app: settings that cannot be read stop the app before it touches the page, and the client plays',
    native, page: { withoutStorage: true },
    run: dataOf(READY, `
      await host.wait(200);
      return [[...document.querySelectorAll('[id^="vireoplay"]')].length, document.adoptedStyleSheets.length, host.video().paused];`),
    expect: [0, 0, false],
  },
  {
    name: 'app: without the digest of the browser the community is not asked, and the video plays',
    native, settings: { smartSkip: { enabled: true } }, page: { withoutDigest: true },
    run: dataOf(READY, `
      await host.wait(200);
      return [tv.count('requestCommunityData'), host.video().paused];`),
    expect: [0, false],
  },
  {
    name: 'on screen: the resolution follows the picture when the player changes it',
    native, page: { ...PICTURE }, settings: { ui: { showResolution: true } },
    run: dataOf(READY, `
      const hud = () => document.querySelector('#vireoplay-player-hud')?.textContent ?? '';
      await host.until(() => hud().includes('1920×1080'), 7000);
      Object.defineProperties(host.video(), { videoWidth: { get: () => 1280 }, videoHeight: { get: () => 720 } });
      host.video().dispatchEvent(new Event('resize'));
      await host.until(() => hud().includes('1280×720'), 1000);
      return hud();`),
    expect: '1280×720',
  },
  {
    name: 'app: a module that fails to start is written down, and the others go on',
    native, page: { failingSheet: 'ytp-caption-segment', markup: '<span class="ytp-caption-segment">Text</span>' }, settings: { captions: { textColor: '#FFFF00' }, smartSpeed: { defaultRate: 1.5 } },
    run: dataOf(READY, `
      await host.until(() => host.video().playbackRate === 1.5, 1000);
      return [tv.logged('module.error').length, host.video().playbackRate, await host.find('ui.clock') !== null];`),
    expect: [1, 1.5, true],
  },
  {
    name: 'channel: a seek key pressed just before the end does not lose it',
    native, route: CHANNEL, page: { channel: ['channel0001', 'channel0002'], leaves: ['channel0001'], leavesBefore: 1 },
    run: `await host.wait(500);
      host.choose('channel0001');
      await host.playing('channel0001');
      await host.seekFromEnd(12.5);
      await host.tap('MediaFastForward');
      await host.playing('channel0002');
      return host.log.opened;`,
    expect: ['viewer:channel0001', 'host:recommend00', 'channel0002'],
  },
  {
    name: 'queue: a video sent from a phone as an opening ad ends stays on screen',
    native, page: { author: 'Mine', suggested: [['mine0000001', 'Mine']], preroll: { second00000: { seconds: 3, unmarkOn: 'ended' } } },
    run: dataOf(READY, `
      host.open('second00000');
      await host.until(() => host.adShowing(), 2000);
      await host.until(() => !host.adShowing(), 4000);
      host.open('third000000');
      await host.playing('third000000');
      await host.wait(500);
      return host.opened();`),
    expect: ['viewer:second00000', 'viewer:third000000'],
  },
  {
    name: 'menu: a press on the card of a selector takes the next option, and the page still follows the change',
    native, route: '/tv', page: { home: true },
    run: dataOf('await host.wait(300);', `
      const size = await host.find('captions.fontSizePercent');
      const values = [size.getAttribute('aria-valuetext')];
      size.click();
      await host.wait(500);
      values.push(document.querySelector('[data-id="captions.fontSizePercent"]').getAttribute('aria-valuetext'), host.settings()?.captions?.fontSizePercent);
      host.closeMenu();
      await host.wait(100);
      await host.use('contentFilter.hideShorts');
      const reloads = () => host.log.commands.filter((command) => JSON.stringify(command).includes('SOFT_RELOAD_PAGE')).length;
      await host.until(() => reloads() > 0, 1500);
      return [...values, reloads()];`),
    expect: ['100%', '125%', 125, 1],
  },
  {
    name: 'menu: an open list has no caption sample over it, and the tab of its page closes it',
    native, settings: { ui: { menuSize: 'largest' } },
    run: dataOf(READY, `
      const sample = () => document.querySelector('.vf-sample') !== null;
      const view = () => document.querySelector('.vf-pane').dataset.view;
      const row = await host.find('smartSpeed.audioLanguage');
      const seen = [view(), sample()];
      row.click();
      await host.wait(50);
      seen.push(view(), sample());
      document.querySelector('[role=tab][data-page="Audio"]').click();
      await host.wait(50);
      seen.push(view(), sample());
      return seen;`),
    expect: ['Audio', true, 'choice', false, 'Audio', true],
  },
  {
    name: 'menu: a question says what it asks, and a quality nobody knows yet is said as automatic',
    native, page: { tv: { facts: { displayMode: null } }, levels: LEVELS, formats: FORMATS, ...PICTURE },
    run: dataOf(READY, `
      const quality = (await host.find('smartSpeed.preferredQuality')).getAttribute('aria-valuetext');
      const row = await host.find('discover.clear');
      const name = row.querySelector('.vf-row-label').textContent;
      row.click();
      await host.wait(50);
      const answers = [...document.querySelectorAll('.vf-list [data-value]')];
      return [quality, answers.map((answer) => answer.getAttribute('aria-label').startsWith(name + '. ')), answers.some((answer) => answer.hasAttribute('aria-selected'))];`),
    expect: ['Auto', [true, true], false],
  },
  {
    name: 'menu: a message shown in it goes with it',
    native,
    run: dataOf(READY, `
      const row = await host.find('ui.showResolution');
      Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
      row.click();
      await host.until(() => host.toast() !== '', 1500);
      const said = host.toast();
      host.closeMenu();
      const left = host.toast();
      return [said.length > 0, left];`),
    expect: [true, ''],
  },
  {
    name: 'keys: a held next or previous key moves one video, inside the queue',
    native, page: { lengths: { requested00: 60, queued00001: 60, queued00002: 60 } },
    run: dataOf(READY, `
      await host.queue('queued00001', 'queued00002');
      const hold = async (key) => {
        for (const repeat of [false, true, true, true]) {
          document.body.dispatchEvent(new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true }));
          await host.wait(40);
        }
        document.body.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
      };
      await hold('MediaTrackNext');
      await host.playing('queued00001');
      await hold('MediaTrackNext');
      await host.playing('queued00002');
      await hold('MediaTrackPrevious');
      await host.playing('queued00001');
      return host.opened();`),
    expect: ['queued00001', 'queued00002', 'queued00001'],
  },
  ...[['', {}], [', nor a player that does not name its video', { unnamed: true }]].map(([what, how]) => ({
    name: `repeat: a client that leaves before each end does not stop it${what}`,
    native, page: { lengths: { requested00: 20 }, leaves: ['requested00'], leavesBefore: 1, ...how },
    run: dataOf(READY, `
      await host.use('playback.repeat');
      const cycles = [];
      for (let cycle = 0; cycle < 3; cycle += 1) {
        await host.seekFromEnd(0.9);
        await host.until(() => host.opened().length > cycle * 2 + 1, 3000);
        await host.until(() => host.video().currentTime < 5, 3000);
        cycles.push(await host.playing('requested00'));
        await host.wait(150);
      }
      return [cycles, host.opened()];`),
    expect: [[true, true, true], ['host:recommend00', 'requested00', 'host:recommend00', 'requested00', 'host:recommend00', 'requested00']],
  })),
  {
    name: 'FluxSleep: at the end with a queue and a client that leaves early, the screen stays dark over the queued video',
    native, page: { lengths: { requested00: 20 }, leaves: ['requested00'], leavesBefore: 1.6 },
    run: dataOf(READY, `
      await host.queue('queued00001');
      await host.use('playback.sleep', 'At end');
      await host.seekFromEnd(1.5);
      await host.until(() => host.opened().includes('queued00001'), 3000);
      await host.until(() => host.video().readyState > 1 && host.video().paused, 3000);
      await host.wait(500);
      return [document.querySelector('#vireoplay-dim-overlay')?.dataset.state, host.video().paused, host.opened().at(-1)];`),
    expect: ['black', true, 'queued00001'],
  },
  {
    name: 'FluxDim: a dark screen is lit again on return from Home, and by a pointer',
    native,
    run: dataOf(READY, `
      const dark = () => document.querySelector('#vireoplay-dim-overlay')?.dataset.state ?? 'on';
      const seen = [];
      await host.use('display.blackScreen');
      seen.push(dark());
      host.visible(false);
      host.visible(true);
      seen.push(dark());
      await host.use('display.blackScreen');
      seen.push(dark());
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
      return [...seen, dark()];`),
    expect: ['black', 'on', 'black', 'on'],
  },
  {
    name: 'home: a sharper thumbnail that does not exist is asked for once, however many cards show it',
    native, serves: { 'sddefault': { status: 404, type: 'text/plain' } }, settings: { ui: { sharpThumbnails: true } },
    page: { home: true, markup: Array.from({ length: 6 }, (_, i) => thumbnail(i < 4 ? `tile000000${i}` : 'tile0000000')).join('') },
    route: '/tv',
    run: `await host.wait(700);
      return performance.getEntriesByType('resource').filter(({ name }) => name.includes('tile0000000/sddefault')).length;`,
    expect: 1,
  },
  {
    name: 'ClearView: a title drawn again over our own picture is replaced again, and one of another video is not',
    native, route: '/tv',
    page: { home: true, markup: `<ytlr-app style="display:block"><ytlr-tile-renderer>${thumbnail('tile0000001')}<h3>SHOCKING!!</h3></ytlr-tile-renderer></ytlr-app>` },
    settings: { clearView: { enabled: true, replaceTitles: true, replaceThumbnails: true } },
    serves: {
      '/api/branding/': { body: { tile0000001: { titles: [{ title: 'What NASA found', votes: 3, locked: false }], thumbnails: [{ timestamp: 12.345, votes: 2 }] } } },
      '/api/v1/getThumbnail': { type: 'text/plain', body: PNG },
    },
    run: `const card = document.querySelector('ytlr-tile-renderer');
      const title = () => card.querySelector('h3').textContent;
      const ours = () => card.querySelector('ytlr-thumbnail-details').style.backgroundImage.includes('data:image');
      await host.until(() => ours() && title() === 'What NASA found', 3000);
      const seen = [title(), ours()];
      card.querySelector('h3').outerHTML = '<h3>SHOCKING!!</h3>';
      await host.wait(100);
      seen.push(title());
      card.querySelector('h3').outerHTML = '<h3>Another video</h3>';
      await host.wait(100);
      return [...seen, title()];`,
    expect: ['What NASA found', true, 'What NASA found', 'Another video'],
  },
];
