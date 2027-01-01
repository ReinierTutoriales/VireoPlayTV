// One session for each function of the app: the row of the menu, the key or the command that starts
// it, and what it must change on the TV or in the client. run-sessions.mjs checks that no row,
// option, command, native call or function of the bundle is left out (audit.mjs).
export const CHANNEL_ID = `UC${'a'.repeat(22)}`;
export const READY = "await host.playing('requested00');";
const native = true;

/** Uses each row twice and tells what it added and what stayed after the second press. */
const switches = (rows) => ({
  run: `${READY}
    const wrong = [];
    for (const [row, option] of ${JSON.stringify(rows)}) {
      await host.use(row);
      if (!host.options().includes(option)) wrong.push(row + ' did not reach the filter');
      await host.use(row);
      if (host.options().includes(option)) wrong.push(row + ' stayed in the filter');
    }
    return wrong;`,
  expect: [],
});

const format = (itag, height, fps, quality, more = {}) => ({
  itag, mimeType: 'video/webm; codecs="vp9"', width: Math.round((height * 16) / 9), height, fps, quality, qualityLabel: `${height}p${fps > 30 ? fps : ''}`, ...more });
const HDR = { colorInfo: { transferCharacteristics: 'COLOR_TRANSFER_CHARACTERISTICS_SMPTEST2084' } };
export const FORMATS = [
  format(313, 2160, 60, 'hd2160', HDR), format(271, 1440, 60, 'hd1440'), format(248, 1080, 30, 'hd1080'), format(247, 720, 24, 'hd720'),
  { itag: 251, mimeType: 'audio/webm; codecs="opus"', audioChannels: 2, bitrate: 130000, audioTrack: { id: 'es.4' } },
  { itag: 380, mimeType: 'audio/mp4; codecs="ac-3"', audioChannels: 6, bitrate: 384000, audioTrack: { id: 'en.4' } },
];
export const LEVELS = ['hd2160', 'hd1440', 'hd1080', 'hd720', 'large'];
export const PICTURE = { picture: { width: 1920, height: 1080, fps: 24 } };
const STATS = { resolution: '1920x1080@24', codecs: 'vp9 (248) / opus (251)', bandwidth_kbps: 25000 };

const SKIP_CATEGORIES = ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'preview', 'hook', 'music_offtopic', 'filler'];
export const part = (category, start, end, actionType = 'skip') => (
  { category, actionType, segment: [start, end], UUID: `${category}${start}`, locked: 0, votes: 1, videoDuration: 0 });

/** Plays up to and into the marked part from 10 to 20 and tells where that left the video. */
const INTO_PART = `const into = async () => {
      host.video().currentTime = 5;
      await host.wait(120);
      host.video().currentTime = 9.6;
      await host.until(() => host.video().currentTime > 19 || document.querySelector('#vireoplay-skip-toast'), 1500);
      await host.wait(150);
      return host.video().currentTime;
    };`;

/** The client's progress bar, as wide as the screen. */
const BAR = '<ytlr-progress-bar style="display:block;position:relative;width:90vw;height:20px"><div idomkey="slider" style="width:100%;height:6px"></div></ytlr-progress-bar>';
const card = (id, title) => `<ytlr-tile-renderer><a href="/tv#/watch?v=${id}"></a>
  <ytlr-thumbnail-details style="display:block;width:200px;height:100px;background-image:url('https://i.ytimg.com/vi/${id}/hqdefault.jpg')"></ytlr-thumbnail-details>
  <h3>${title}</h3></ytlr-tile-renderer>`;
export const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const APK = 'VireoPlayTV-1.3.0-armeabi-v7a-gold.apk';
const RELEASE = {
  tag_name: 'v1.3.0', draft: false, prerelease: false, body: `${'a'.repeat(64)}  ${APK}\n`,
  assets: [{ name: APK, size: 80_000_000, browser_download_url: `https://github.com/ReinierTutoriales/VireoPlayTV/releases/download/v1.3.0/${APK}` }],
};

export const functions = [
  {
    name: 'menu: its rows and options, for the audit',
    native, page: { channelId: CHANNEL_ID, levels: LEVELS, formats: FORMATS, tv: { facts: { hardwareVideoCodecs: ['av1', 'vp9', 'avc'] } } },
    settings: { smartSkip: { enabled: true }, display: { enabled: true, autoFrameRate: true } },
    run: `${READY}
      host.log.rows = await host.rows();
      return host.log.rows.length > 90;`,
    expect: true,
  },
  {
    name: 'FluxShield: each switch of the menu reaches the filter, and leaves it',
    native,
    ...switches([
      ['contentFilter.hidePaidPromotionOverlay', 'clarity.paid-overlay'], ['contentFilter.hidePlayerExtras', 'clarity.player-extras'],
      ['contentFilter.hideEndScreens', 'clarity.end-screen'], ['contentFilter.hideSignInReminders', 'clarity.signin-reminder'],
      ['contentFilter.suppressStillWatching', 'presence.still-watching'], ['contentFilter.hideShorts', 'feed.shorts'],
      ['contentFilter.hideLive', 'feed.live'], ['contentFilter.hideUpcoming', 'feed.upcoming'],
      ...['music', 'live', 'gaming', 'news', 'sports'].map((entry) => [`contentFilter.guide.${entry}`, `guide.hide-${entry}`]),
    ]),
  },
  {
    name: 'FluxShield: watched videos are hidden from the chosen share',
    native,
    run: `${READY}
      const seen = [];
      for (const share of ['50%', '75%', '90%', '100%', 'Off']) {
        await host.use('contentFilter.hideWatchedAtPercent', share);
        seen.push(host.options().find((option) => option.startsWith('feed.watched')) ?? 'none');
      }
      return seen;`,
    expect: ['feed.watched=50', 'feed.watched=75', 'feed.watched=90', 'feed.watched=100', 'none'],
  },
  {
    name: 'FluxShield: a channel is hidden, shown again, and all of them at once',
    native, page: { channelId: CHANNEL_ID },
    run: `${READY}
      const hidden = () => host.options().find((option) => option.startsWith('channel.hidden')) ?? 'none';
      const seen = [];
      for (const row of ['contentFilter.hideChannel', 'contentFilter.hideChannel', 'contentFilter.hideChannel', 'contentFilter.showHiddenChannels']) {
        await host.use(row);
        seen.push(hidden());
      }
      return { seen, off: (await host.read('contentFilter.showHiddenChannels')).off };`,
    expect: { seen: [`channel.hidden=${CHANNEL_ID}`, 'none', `channel.hidden=${CHANNEL_ID}`, 'none'], off: true },
  },
  {
    name: 'FluxShield: turned off and on in the menu, the native filter follows',
    native, page: { tv: { selectors: ['.promo', 'bad{selector'] }, markup: '<p class="promo">Ad</p>' },
    run: `${READY}
      const shown = () => getComputedStyle(document.querySelector('.promo')).display !== 'none';
      const seen = [shown()];
      await host.use('contentFilter.cosmeticFiltering');
      await host.until(() => !shown(), 1000);
      seen.push(shown());
      await host.use('contentFilter.enabled');
      await host.wait(50);
      seen.push(tv.blocks(), shown());
      await host.use('contentFilter.enabled');
      await host.until(() => !shown(), 1000);
      seen.push(tv.blocks(), shown());
      await host.use('contentFilter.cosmeticFiltering');
      seen.push(shown());
      return seen;`,
    expect: [true, false, false, true, true, false, true],
  },
  {
    name: 'FluxShield: activity and rule version tell what the native filter counted',
    native, page: { tv: { generation: 1798631548, counters: { mediaHostChanges: 3, playerResponsesCleaned: 9, requestsBeforeRules: 41 } } },
    run: `${READY}
      const { text } = await host.read('contentFilter.activity');
      return { counts: ['1,234', '56', '9', '7', '3', '41 requests before'].filter((count) => !text.replace('1234', '1,234').includes(count)),
        rules: (await host.read('contentFilter.ruleVersion')).text.includes('1798631548') };`,
    expect: { counts: [], rules: true },
  },
  {
    name: 'FluxShield: an ad inside the video that nobody declares plays fast and silent only when that is on',
    native, page: { joined: { at: 8, seconds: 30, undeclared: true } },
    run: `${READY}
      const during = async () => {
        host.video().currentTime = 7.5;
        await host.until(() => host.adShowing(), 3000);
        await host.wait(500);
        const inside = [host.video().playbackRate > 1, host.video().muted];
        host.video().currentTime = 45;
        await host.until(() => !host.adShowing(), 2000);
        await host.wait(400);
        return [...inside, host.video().playbackRate, host.video().muted];
      };
      const off = await during();
      await host.use('contentFilter.fastForwardPlayerAds');
      return { off, on: await during() };`,
    expect: { off: [false, false, 1, false], on: [true, true, 1, false] },
  },
  {
    name: 'FluxShield: what changes behind the menu reloads the page when it closes',
    native, route: '/tv', page: { home: true, markup: card('tile0000001', 'One') },
    run: `await host.wait(300);
      const reloads = () => host.log.commands.filter((command) => JSON.stringify(command).includes('SOFT_RELOAD_PAGE')).length;
      await host.use('contentFilter.hideShorts');
      await host.until(() => reloads() > 0, 1500);
      const once = reloads();
      await host.use('ui.showResolution');
      await host.wait(300);
      return [once, reloads()];`,
    expect: [1, 1],
  },
  {
    name: 'quality: each level of the menu reaches the player',
    native, page: { levels: LEVELS, formats: FORMATS, ...PICTURE },
    run: `${READY}
      const seen = [];
      for (const level of ['720p', '1080p', '1440p', '4K', '8K']) {
        await host.use('smartSpeed.preferredQuality', level);
        await host.wait(100);
        seen.push([host.settings().smartSpeed.preferredQuality, host.log.ranges.at(-1)]);
      }
      return seen;`,
    expect: [['720p', 'hd720..hd720'], ['1080p', 'hd1080..hd1080'], ['1440p', 'hd1440..hd1440'], ['2160p', 'hd2160..hd2160'], ['4320p', 'hd2160..hd2160']],
  },
  {
    name: 'quality: the frame limit takes the highest level within it, and none lifts it',
    native, page: { levels: LEVELS, formats: FORMATS, ...PICTURE },
    run: `${READY}
      const seen = [];
      for (const limit of ['24', '30', '60', 'Auto']) {
        await host.use('smartSpeed.videoFpsLimit', limit);
        await host.wait(100);
        seen.push(host.log.ranges.at(-1));
      }
      return seen;`,
    expect: ['tiny..hd720', 'tiny..hd1080', 'tiny..hd2160', 'tiny..hd2160'],
  },
  {
    name: 'quality: HDR and codec reach the native side',
    native, page: { tv: { facts: { hardwareVideoCodecs: ['av1', 'vp9', 'avc'] } }, levels: LEVELS, formats: FORMATS },
    run: `${READY}
      const seen = [];
      const step = async (...use) => {
        await host.use(...use);
        await host.wait(60);
        seen.push(tv.last('setVideoCodecPreference')[0]);
      };
      await step('smartSpeed.preferHdr');
      await step('smartSpeed.preferredCodec', 'AVC');
      await step('smartSpeed.preferredCodec', 'VP9');
      await step('smartSpeed.preferHdr');
      await step('smartSpeed.preferredCodec', 'Auto');
      return seen;`,
    expect: ['auto:hdr', 'avc:hdr', 'vp9:hdr', 'vp9', 'auto'],
  },
  {
    name: 'quality: a TV without HDR or hardware codecs offers neither',
    native, page: { tv: { facts: { supportsHdr: false, hardwareVideoCodecs: [], displayMode: { width: 1920, height: 1080 } } }, levels: LEVELS, formats: FORMATS },
    run: `${READY}
      const hdr = await host.find('smartSpeed.preferHdr');
      const off = hdr === null || hdr.getAttribute('aria-disabled') === 'true';
      const codecs = [...(await host.find('smartSpeed.preferredCodec')).querySelectorAll('.vf-segment')].map((option) => option.textContent);
      host.closeMenu();
      return { off, codecs, range: host.log.ranges.at(-1) };`,
    expect: { off: true, codecs: ['Auto'], range: 'tiny..hd1080' },
  },
  {
    name: 'quality: at double speed the level goes down to one the TV decodes',
    native, page: { levels: LEVELS, formats: FORMATS, ...PICTURE },
    run: `${READY}
      MediaSource.isTypeSupported = (type) => !/height=2160; framerate=120|height=1440; framerate=120/.test(type);
      await host.use('smartSpeed.preferredQuality', '4K (2160p)');
      await host.wait(100);
      const before = host.log.ranges.at(-1);
      await host.use('smartSpeed.defaultRate', '2x');
      await host.wait(1500);
      return [before, host.log.ranges.at(-1)];`,
    expect: ['hd2160..hd2160', 'hd1080..hd1080'],
  },
  {
    name: 'quality: a fixed level that gives no picture is given up for an adaptive one',
    native, page: { levels: LEVELS, formats: FORMATS, ...PICTURE },
    settings: { smartSpeed: { preferredQuality: '2160p' } },
    run: `${READY}
      const fixed = host.log.ranges.at(-1);
      Object.defineProperty(host.video(), 'getVideoPlaybackQuality', { value: () => ({ totalVideoFrames: 100, droppedVideoFrames: 0, corruptedVideoFrames: 0, creationTime: 0 }) });
      host.video().dispatchEvent(new Event('waiting'));
      await host.until(() => host.log.ranges.at(-1) !== fixed, 9000);
      return [fixed, host.log.ranges.at(-1).startsWith('tiny..')];`,
    expect: ['hd2160..hd2160', true],
  },
  {
    name: 'audio: each format of the list reaches the native side',
    native,
    run: `${READY}
      const seen = [];
      for (const value of ['audio-surround', 'audio-stereo', 'audio-eac3', 'audio-ac3', 'audio-opus-high', 'audio-opus-low', 'audio-aac', 'audio-original']) {
        host.send('flux.ui.openChoice', { item: 'smartSpeed.audioFormat' });
        await host.wait(60);
        document.querySelector('[data-value="' + value + '"]').click();
        await host.wait(80);
        seen.push(tv.last('setAudioPreference')[0]);
      }
      for (const text of ['Surround', 'Stereo', 'Original']) {
        await host.use('smartSpeed.audioFormat', text);
        seen.push(tv.last('setAudioPreference')[0]);
      }
      return seen;`,
    expect: ['5.1:auto:highest', 'stereo:auto:highest', '5.1:eac3:highest', '5.1:ac3:highest', 'stereo:opus:highest', 'stereo:opus:lowest', 'stereo:aac:highest', 'auto:auto:auto',
      '5.1:auto:highest', 'stereo:auto:highest', 'auto:auto:auto'],
  },
  {
    name: 'audio: the original track is taken by itself, and the chosen language from the next video on',
    native, page: { formats: FORMATS, tracks: [{ id: 'es.10', dubbed: true }, { id: 'en.4', original: true }, { id: 'fr.3', dubbed: true }] },
    run: `${READY}
      await host.until(() => audioTrack() === 'en.4', 1500);
      const first = audioTrack();
      const row = await host.find('smartSpeed.audioLanguage');
      row.click();
      await host.wait(60);
      const offered = [...document.querySelectorAll('.vf-list [data-value]')].map((option) => option.dataset.value);
      host.closeMenu();
      await host.wait(40);
      await host.use('smartSpeed.audioLanguage', 'fr');
      const kept = audioTrack();
      host.open('second00000');
      await host.playing('second00000');
      await host.until(() => audioTrack() === 'fr.3', 1500);
      return { first, offered: ['auto', 'es', 'en', 'fr'].every((code) => offered.includes(code)), kept, chosen: audioTrack() };`,
    expect: { first: 'en.4', offered: true, kept: 'en.4', chosen: 'fr.3' },
  },
  {
    name: 'audio: with the original track off, the track of the player stays',
    native, page: { tracks: [{ id: 'es.10', dubbed: true }, { id: 'en.4', original: true }] },
    settings: { smartSpeed: { preferOriginalAudio: false } },
    run: `${READY}
      await host.wait(500);
      const kept = audioTrack();
      await host.use('smartSpeed.preferOriginalAudio');
      await host.until(() => audioTrack() === 'en.4', 1500);
      return [kept, audioTrack()];`,
    expect: ['es.10', 'en.4'],
  },
  {
    name: 'on screen: resolution, sound and frame rate show and go away',
    native, page: { formats: FORMATS, stats: STATS, ...PICTURE, tracks: [{ id: 'es.4', original: true }] },
    settings: { display: { enabled: true, autoFrameRate: true } },
    run: `${READY}
      const hud = () => document.querySelector('#vireoplay-player-hud')?.textContent ?? '';
      const seen = [];
      for (const [row, text] of [['ui.showResolution', '1920×1080'], ['ui.showAudio', 'Opus 2.0'], ['ui.showFrameRate', '24']]) {
        await host.use(row);
        await host.until(() => hud().includes(text), 7000);
        seen.push(hud().includes(text));
        await host.use(row);
        await host.until(() => !hud(), 7000);
        seen.push(hud());
      }
      return seen;`,
    expect: [true, '', true, '', true, ''],
  },
  {
    name: 'on screen: the details of the playing video and its sound',
    native, page: { formats: FORMATS, stats: STATS, ...PICTURE, tracks: [{ id: 'es.4', original: true }],
      tv: { output: { width: 1920, height: 1080, transfer: 3, encoding: 5, channels: 6, rate: 48000, route: 10 } } },
    run: `${READY}
      const { text: video } = await host.read('playback.videoState');
      const { text: audio } = await host.read('playback.audioInfo');
      return [['1080p', '1920×1080', 'vp9', 'SDR', '25.0 Mb/s', '2160p'].filter((text) => !video.includes(text)),
        ['Opus 2.0', '130 kb/s', 'AC-3', '6 ch', '48000 Hz', 'HDMI ARC'].filter((text) => !audio.includes(text))];`,
    expect: [[], []],
  },
  {
    name: 'frame rate: the TV is asked for the rate of the video, and gets its own back',
    native, page: { ...PICTURE },
    run: `${READY}
      await host.use('display.autoFrameRate');
      await host.until(() => tv.last('setFrameRateHint') && tv.last('setFrameRateHint')[0] === 24, 3000);
      const asked = tv.last('setFrameRateHint')?.slice(0, 2);
      await host.use('display.seamlessOnly');
      await host.wait(100);
      const seamless = tv.last('setFrameRateHint').slice(0, 2);
      await host.use('display.seamlessOnly');
      await host.wait(100);
      await host.use('display.autoFrameRate');
      await host.until(() => tv.count('restoreFrameRate') > 0, 1000);
      return { asked, seamless, back: tv.count('restoreFrameRate') };`,
    expect: { asked: [24, false], seamless: [24, true], back: 1 },
  },
  {
    name: 'frame rate: the video waits still while the TV changes, for the chosen time',
    native, page: { ...PICTURE },
    settings: { display: { enabled: true, autoFrameRate: false } },
    run: `${READY}
      await host.use('display.autoFrameRate');
      await host.wait(200);
      const seen = [];
      for (const hold of ['0.5 s', '1 s', '1.5 s', '2 s', '3 s', 'Off']) {
        await host.use('display.switchHoldMs', hold);
        seen.push(host.settings().display.switchHoldMs);
      }
      await host.use('display.switchHoldMs', '1 s');
      // The same rate needs no change of the TV, and no wait.
      scenario.picture.fps = 60;
      host.open('second00000');
      await host.until(() => tv.last('setFrameRateHint')[0] === 60, 4000);
      await host.until(() => host.video().paused, 500);
      const since = performance.now();
      await host.until(() => !host.video().paused, 3000);
      const held = performance.now() - since;
      return { seen, held: held > 700 && held < 1500, playing: !host.video().paused };`,
    expect: { seen: [500, 1000, 1500, 2000, 3000, 0], held: true, playing: true },
  },
  ...[['no-mode', { frameRate: 'accepted-no-mode' }], ['not-seamless', { frameRate: 'accepted-not-seamless' }], ['blocked by the TV', { facts: { matchContentFrameRate: 'never' } }]].map(([what, tv]) => ({
    name: `frame rate: the viewer is told when the TV cannot change (${what})`,
    native, page: { ...PICTURE, tv },
    settings: { display: { enabled: true, autoFrameRate: true, seamlessOnly: what === 'not-seamless' } },
    run: `${READY}
      await host.until(() => host.toast(), 3000);
      return host.toast().includes('24');`,
    expect: true,
  })),
  {
    name: 'captions: size, color, background and edge reach the letters, and the first values leave them alone',
    native, page: { markup: '<span class="ytp-caption-segment" style="color:red">Text</span>' },
    run: `${READY}
      const style = getComputedStyle(document.querySelector('.ytp-caption-segment'));
      const seen = [style.color];
      const each = async (row, options, read) => {
        for (const option of options) {
          await host.use(row, option);
          seen.push(read());
        }
      };
      await each('captions.fontSizePercent', ['75%', '125%', '150%', '175%', '200%', '100%'], () => style.zoom);
      await each('captions.textColor', ['Yellow', 'Cyan', 'Green', 'White'], () => style.color);
      await each('captions.backgroundColor', ['None', '50%', 'Solid', '75%'], () => style.backgroundColor);
      await each('captions.edgeStyle', ['None', 'Raised', 'Depressed', 'Outline', 'Shadow'], () => style.textShadow === 'none' ? 'none' : style.textShadow.split(',').length + style.textShadow.replace(/^rgb\\([^)]*\\) /, ' '));
      return seen;`,
    expect: ['rgb(255, 0, 0)', '0.75', '1.25', '1.5', '1.75', '2', '1', 'rgb(255, 255, 0)', 'rgb(0, 255, 255)', 'rgb(0, 255, 0)', 'rgb(255, 0, 0)',
      'rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0.5)', 'rgb(0, 0, 0)', 'rgba(0, 0, 0, 0)', 'none', '3 1px 1px 0px', '3 -1px -1px 0px', '6 0px 0px 3px, rgb(0, 0, 0) 0px 0px 3px', 'none'],
  },
  ...SKIP_CATEGORIES.map((category) => ({
    name: `FluxSkip: ${category} is skipped, asked about or left, as chosen in the menu`,
    native, segments: { requested00: [part(category, 10, 20)] },
    settings: { smartSkip: { enabled: true, categoryPolicies: { [category]: 'off' }, showOnBar: true } },
    run: `${READY}
      ${INTO_PART}
      const seen = [];
      const row = 'smartSkip.policy.${category}';
      seen.push(await into() < 13);
      await host.use(row, 'Skip');
      await host.wait(200);
      seen.push(await into() >= 19.9);
      await host.use(row, 'Ask');
      await host.wait(200);
      const at = await into();
      const asked = document.querySelector('#vireoplay-skip-toast') !== null;
      await host.tap('Enter');
      await host.wait(150);
      seen.push(at < 13, asked, host.video().currentTime >= 19.9);
      await host.use(row, 'Off');
      await host.wait(200);
      seen.push(await into() < 13);
      return seen;`,
    expect: [true, true, true, true, true, true],
  })),
  {
    name: 'FluxSkip: turned off and on, for this channel only and for all',
    native, page: { channelId: CHANNEL_ID }, segments: { requested00: [part('sponsor', 10, 20)] },
    run: `${READY}
      ${INTO_PART}
      const seen = [await into() < 13];
      for (const [row, skips] of [['smartSkip.enabled', true], ['smartSkip.channelExemption', false], ['smartSkip.channelExemption', true], ['smartSkip.enabled', false]]) {
        await host.use(row);
        await host.wait(200);
        seen.push((await into() >= 19.9) === skips);
      }
      return seen;`,
    expect: [true, true, true, true, true],
  },
  {
    name: 'FluxSkip: the highlight is offered, reached with the key and by its command, and a skip undone by its command',
    native, segments: { requested00: [part('poi_highlight', 25, 25, 'poi'), part('sponsor', 5, 10), part('exclusive_access', 0, 0, 'full')] },
    settings: { smartSkip: { enabled: true } },
    run: `${READY}
      await host.until(() => host.toast(), 3000);
      const label = host.toast() !== '';
      await host.use('smartSkip.highlight');
      const asked = await host.until(() => document.querySelector('#vireoplay-skip-toast'), 7000);
      await host.tap('Enter');
      await host.until(() => host.video().currentTime >= 24.9, 1500);
      const reached = host.video().currentTime >= 24.9;
      host.video().currentTime = 4.7;
      await host.until(() => host.video().currentTime >= 9.9, 2500);
      const skipped = host.video().currentTime >= 9.9;
      host.send('flux.skip.undo');
      await host.wait(150);
      const undone = host.video().currentTime < 8;
      host.send('flux.skip.highlight');
      await host.wait(150);
      return { label, asked, reached, skipped, undone, again: host.video().currentTime >= 24.9 };`,
    expect: { label: true, asked: true, reached: true, skipped: true, undone: true, again: true },
  },
  {
    name: 'FluxSkip: the parts are drawn on the progress bar, follow it, and go away with the setting',
    native, page: { markup: BAR }, segments: { requested00: [part('sponsor', 10, 20), part('intro', 0, 4)] },
    settings: { smartSkip: { enabled: true } },
    run: `${READY}
      const marks = () => [...document.querySelectorAll('#vireoplay-skip-bar > i')].map((mark) => [mark.style.left, mark.style.width]).sort();
      await host.until(() => marks().length === 2, 3000);
      const drawn = marks();
      const bar = document.querySelector('ytlr-progress-bar');
      const layer = document.querySelector('#vireoplay-skip-bar').getBoundingClientRect();
      const over = Math.abs(layer.width - bar.firstChild.getBoundingClientRect().width) < 1;
      bar.classList.add('zylon-hidden');
      const hidden = getComputedStyle(document.querySelector('#vireoplay-skip-bar')).display;
      bar.remove();
      await host.wait(100);
      const gone = marks().length;
      document.body.append(bar);
      bar.classList.remove('zylon-hidden');
      await host.until(() => marks().length === 2, 1500);
      const back = marks().length;
      await host.use('smartSkip.showOnBar');
      await host.wait(200);
      return { drawn, over, hidden, gone, back, off: marks().length };`,
    expect: { drawn: [['0%', '10%'], ['25%', '25%']], over: true, hidden: 'none', gone: 0, back: 2, off: 0 },
  },
  {
    name: 'FluxSpeed: each speed of the menu, and one kept for the channel',
    native, page: { channelId: CHANNEL_ID },
    run: `${READY}
      const seen = [];
      for (const rate of ['0.5x', '0.75x', '1.25x', '1.75x', '2x', '1x', '1.5x']) {
        await host.use('smartSpeed.defaultRate', rate);
        seen.push(host.video().playbackRate);
      }
      await host.use('smartSpeed.channelRate');
      await host.use('smartSpeed.defaultRate', '1x');
      host.open('second00000');
      await host.playing('second00000');
      await host.wait(100);
      const channel = host.video().playbackRate;
      await host.use('smartSpeed.channelRate');
      host.open('third000000');
      await host.playing('third000000');
      await host.wait(100);
      return { seen, channel, cleared: host.video().playbackRate, kept: Object.keys(host.settings().smartSpeed.channelRates).length };`,
    expect: { seen: [0.5, 0.75, 1.25, 1.75, 2, 1, 1.5], channel: 1.5, cleared: 1, kept: 0 },
  },
  {
    name: 'FluxSeek: number keys only when they are on, and the seek keys always',
    native,
    run: `${READY}
      const at = async (key) => {
        await host.tap(key);
        await host.wait(100);
        return Math.round(host.video().currentTime);
      };
      const off = await at('5') < 10;
      await host.use('ui.numberKeySeek');
      const half = await at('5');
      const forward = await at('MediaFastForward');
      const back = await at('MediaRewind');
      const input = document.createElement('input');
      document.body.append(input);
      input.focus();
      const typed = await at('0') > 15;
      return { off, half, forward, back, typed };`,
    expect: { off: true, half: 20, forward: 30, back: 20, typed: true },
  },
  {
    name: 'FluxResume: a video goes on where it was left, until its history is cleared',
    native, page: { lengths: { requested00: 400 } },
    run: `${READY}
      await host.use('ui.resumePosition');
      await host.wait(300);
      const again = async (id) => {
        host.open(id);
        await host.playing(id);
        await host.wait(1200);
        return host.video().currentTime > 90;
      };
      host.video().currentTime = 100;
      await host.wait(500);
      await again('second00000');
      const kept = await again('requested00');
      await again('second00000');
      await host.use('discover.clear', 'Confirm');
      await host.wait(100);
      return { kept, cleared: !await again('requested00'), stored: localStorage.getItem('vireoplay.resume.v2') };`,
    expect: { kept: true, cleared: true, stored: '{}' },
  },
  {
    name: 'FluxResume: the moment a video was left for Home is kept, not one from before',
    native, page: { lengths: { requested00: 400 } }, settings: { ui: { resumePosition: true } },
    run: `${READY}
      await host.wait(1000);
      host.video().currentTime = 100;
      await host.wait(400);
      host.video().currentTime = 110;
      await host.wait(600);
      host.leave();
      await host.wait(300);
      const [[id, seconds]] = JSON.parse(localStorage.getItem('vireoplay.resume.v2')).guest;
      return [id, seconds];`,
    expect: ['requested00', 110],
  },
  {
    name: 'FluxSkip: a question that comes while the menu is open waits for it, unless its part is over',
    native, segments: { requested00: [part('sponsor', 5, 12), part('intro', 20, 22), part('intro', 30, 32)] },
    settings: { smartSkip: { enabled: true, categoryPolicies: { sponsor: 'manual', intro: 'manual' } } },
    run: `${READY}
      const asked = () => document.querySelector('#vireoplay-skip-toast') !== null;
      const during = async (from, until, seek) => {
        host.send('flux.ui.toggleSettings');
        host.video().currentTime = from;
        if (!await host.until(() => !host.video().seeking && host.video().currentTime >= until)) return 'stalled';
        const covered = asked();
        // Close before the next timeupdate can tell the app about the seek.
        if (seek !== undefined) host.video().currentTime = seek;
        host.closeMenu();
        return [covered, asked()];
      };
      const waits = await during(4.7, 5.8);
      host.send('flux.ui.toggleSettings');
      await host.wait(100);
      host.closeMenu();
      await host.wait(50);
      const back = asked();
      await host.tap('Enter');
      await host.wait(150);
      return { waits, back, skipped: host.video().currentTime >= 11.9, over: await during(19.7, 22.5), sought: await during(29.7, 30.8, 32.5) };`,
    expect: { waits: [false, true], back: true, skipped: true, over: [false, false], sought: [false, false] },
  },
  {
    name: 'FluxQueue: played next, listed, played from the menu and cleared',
    native,
    run: `${READY}
      const empty = (await host.read('playback.playQueue')).off;
      await host.queue('queued00001');
      host.send('flux.queue.playNext', { videoId: 'queued00002', title: 'First of all' });
      await host.wait(50);
      const { text } = await host.read('playback.queue');
      await host.use('playback.playQueue');
      await host.playing('queued00002');
      await host.wait(300);
      const opened = host.opened();
      await host.use('playback.clearQueue', 'Confirm');
      await host.wait(50);
      return { empty, listed: text.indexOf('First of all') < text.indexOf('queued00001'), opened, cleared: (await host.read('playback.playQueue')).off };`,
    expect: { empty: true, listed: true, opened: ['queued00002'], cleared: true },
  },
  {
    name: 'FluxShare: the code of the video and of each support page, closed with a key',
    native,
    run: `${READY}
      const seen = [];
      for (const row of ['playback.share', 'support.report', 'support.donate', 'support.recommend', 'support.repository']) {
        await host.use(row, undefined, { keep: true });
        const code = document.querySelector('#vireoplay-share-overlay canvas');
        const url = code?.getAttribute('aria-label') ?? '';
        const pixels = code ? new Set(code.getContext('2d').getImageData(0, 0, code.width, code.height).data.filter((_, i) => i % 4 === 0)).size : 0;
        await host.tap('Escape');
        seen.push([/requested00/.test(url) ? 'video' : new URL(url).hostname.replace('www.', ''), pixels, document.querySelector('#vireoplay-share-overlay') === null]);
        host.closeMenu();
        await host.wait(40);
      }
      const { text } = await host.read('support.device');
      return { seen, device: ['1.2.3', 'Android 14', 'armeabi-v7a', '2160p', 'HDR', 'VP9'].filter((fact) => !text.includes(fact)) };`,
    expect: { seen: [['video', 2, true], ['github.com', 2, true], ['paypal.com', 2, true], ['github.com', 2, true], ['github.com', 2, true]], device: [] },
  },
  {
    name: 'screen: off with the sound on, back with a key that does nothing else, and dimmed when the remote rests',
    native, hurry: { from: 60_000, by: 100 },
    run: `${READY}
      const dark = () => document.querySelector('#vireoplay-dim-overlay')?.dataset.state ?? 'on';
      const seen = [];
      await host.use('display.blackScreen');
      seen.push(dark(), host.video().paused);
      await host.tap('AudioVolumeUp');
      seen.push(dark());
      const at = host.video().currentTime;
      await host.tap('MediaFastForward');
      seen.push(dark(), host.video().currentTime < at + 5);
      for (const [minutes, stored] of [['10 min', 10], ['15 min', 15], ['30 min', 30], ['5 min', 5]]) {
        await host.use('display.dimAfterMinutes', minutes);
        if (host.settings().display.dimAfterMinutes !== stored) seen.push(minutes);
      }
      await host.until(() => dark() === 'dimmed', 5000);
      seen.push(dark());
      await host.tap('ArrowUp');
      seen.push(dark());
      await host.use('display.dimAfterMinutes', 'Off');
      await host.wait(3500);
      seen.push(dark());
      return seen;`,
    expect: ['black', false, 'black', 'on', true, 'dimmed', 'on', 'on'],
  },
  {
    name: 'FluxSleep: each time of the menu pauses the video and leaves the screen black',
    native, hurry: { from: 60_000, by: 1500 }, page: { lengths: { requested00: 400 } },
    run: `${READY}
      const dark = () => document.querySelector('#vireoplay-dim-overlay')?.dataset.state ?? 'on';
      const seen = [];
      for (const minutes of ['30 min', '60 min', '90 min']) {
        await host.use('playback.sleep', minutes);
        await host.until(() => host.video().paused, 6000);
        seen.push([host.video().paused, dark()]);
        await host.tap('Enter');
        await host.video().play();
        await host.wait(100);
        seen.push([host.video().paused, dark()]);
      }
      await host.use('playback.sleep', 'At end');
      await host.use('playback.sleep', 'Off');
      await host.seekFromEnd(0.3);
      await host.until(() => host.opened().length > 0, 2000);
      seen.push(host.opened(), dark());
      return seen;`,
    expect: [[true, 'black'], [false, 'on'], [true, 'black'], [false, 'on'], [true, 'black'], [false, 'on'], ['host:recommend00'], 'on'],
  },
  ...[true, false].map((entersPictureInPicture) => ({
    name: `picture in picture: Android is asked with the shape of the video, and ${entersPictureInPicture ? 'takes it' : 'a refusal is told'}`,
    native, page: { ...PICTURE, tv: { entersPictureInPicture } },
    run: `${READY}
      await host.use('display.pictureInPicture');
      await host.until(() => tv.logged('display.picture-in-picture').length > 0, 1000);
      await host.wait(50);
      return [tv.last('enterPictureInPicture').slice(0, 2), host.toast() !== ''];`,
    expect: [[1920, 1080], !entersPictureInPicture],
  })),
  {
    name: 'menu: theme, language, size, contrast and motion change it at once',
    native,
    run: `${READY}
      const root = document.documentElement;
      const seen = [];
      const each = async (row, options, read) => {
        for (const option of options) {
          await host.use(row, option, { keep: true });
          // An option taken with the menu open is stored once the remote rests.
          await host.wait(480);
          seen.push(read());
          host.closeMenu();
          await host.wait(30);
        }
      };
      const panel = () => getComputedStyle(document.querySelector('.vf-panel'));
      await each('ui.theme', ['Dark gray', 'Black'], () => root.dataset.vireoplayTheme);
      const small = () => Math.round(parseFloat(getComputedStyle(document.querySelector('.vf-row-label')).fontSize) * 10);
      const sizes = [];
      await each('ui.menuSize', ['Large', 'Larger', 'Normal'], () => { sizes.push(small()); return root.dataset.vireoplaySize ?? 'normal'; });
      seen.push(sizes[2] < sizes[0] && sizes[0] < sizes[1]);
      await each('ui.highContrast', [undefined, undefined], () => root.dataset.vireoplayContrast ?? 'plain');
      await each('ui.reduceMotion', [undefined, undefined], () => root.dataset.vireoplayReduceMotion);
      await each('ui.locale', ['Español', 'English', 'Auto'], () => document.querySelector('#vireoplay-tv-settings-overlay').lang);
      return seen;`,
    expect: ['standard', 'amoled', 'large', 'larger', 'normal', true, 'high', 'plain', 'true', 'false', 'es', 'en', 'en'],
  },
  {
    name: 'menu: the clock in 12 and 24 hours, on time, and off',
    native,
    run: `${READY}
      const clock = () => document.querySelector('#vireoplay-tv-clock')?.textContent ?? 'none';
      const seen = [clock()];
      await host.use('ui.clock', '12 h');
      seen.push(/^1?[0-9]:[0-5][0-9].[AP]M$/i.test(clock()));
      await host.use('ui.clock', '24 h');
      const now = new Date();
      seen.push(clock() === String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0'));
      await host.use('ui.clock', 'Off');
      seen.push(clock());
      return seen;`,
    expect: ['none', true, true, 'none'],
  },
  ...[['subscriptions', 'FEsubscriptions'], ['library', 'FElibrary'], ['music', 'FEtopics_music'], ['live', 'FEtopics_live'], ['home', null]].map(([startPage, browseId]) => ({
    name: `home: the app starts on ${startPage}`,
    native, route: '/tv', page: { home: true, markup: card('tile0000001', 'One') }, settings: { ui: { startPage } },
    run: `await host.wait(1500);
      const pages = host.log.commands.map((command) => command.browseEndpoint?.browseId).filter(Boolean);
      // The choice itself is made in the menu.
      for (const value of ['start-home', 'start-${startPage}']) await host.use('ui.startPage', value);
      return { pages, stored: host.settings().ui.startPage };`,
    expect: { pages: browseId ? [browseId] : [], stored: startPage },
  })),
  {
    name: 'home: the account question is put off, and comes back when that is turned off',
    native,
    storage: { 'yt.leanback.default::recurring_actions': () => JSON.stringify({ data: { data: { 'startup-screen-account-selector-with-guest': { lastFired: Date.now() - 1000 }, other: { lastFired: 5 } } } }) },
    run: `${READY}
      const fired = (name) => JSON.parse(localStorage.getItem('yt.leanback.default::recurring_actions')).data.data[name].lastFired;
      const question = 'startup-screen-account-selector-with-guest';
      const before = fired(question) < Date.now();
      await host.use('ui.skipAccountQuestion');
      const put = fired(question) > Date.now() + 86_400_000;
      await host.use('ui.skipAccountQuestion');
      return { before, put, back: fired(question) <= Date.now(), other: fired('other') };`,
    expect: { before: true, put: true, back: true, other: 5 },
  },
  {
    name: 'home: sharper thumbnails load and replace the small ones, only while that is on',
    native, page: { markup: card('tile0000001', 'One') },
    run: `${READY}
      const image = (element = document.querySelector('ytlr-thumbnail-details')) => /(\\w+)\\.jpg/.exec(element.style.backgroundImage)?.[1];
      const seen = [image()];
      await host.use('ui.sharpThumbnails');
      await host.until(() => image() === 'sddefault', 1500);
      seen.push(image());
      const more = document.querySelector('ytlr-thumbnail-details').cloneNode();
      more.style.backgroundImage = 'url("https://i.ytimg.com/vi/tile0000002/mqdefault.jpg")';
      document.body.append(more);
      await host.until(() => image(more) === 'sddefault', 1500);
      seen.push(image(more));
      await host.use('ui.sharpThumbnails');
      more.style.backgroundImage = 'url("https://i.ytimg.com/vi/tile0000003/mqdefault.jpg")';
      await host.wait(200);
      seen.push(image(more));
      return seen;`,
    expect: ['hqdefault', 'sddefault', 'sddefault', 'mqdefault'],
  },
  {
    name: 'ClearView: titles and thumbnails of the community replace those of the cards, and go back',
    native, route: '/tv', page: { home: true, markup: `<ytlr-app style="display:block">${card('tile0000001', 'SHOCKING!!')}${card('tile0000002', 'Plain')}</ytlr-app>` },
    serves: {
      '/api/branding/': { etag: '"one"', body: { tile0000001: { titles: [{ title: 'What >NASA found', votes: 3, locked: false }], thumbnails: [{ timestamp: 12.345, votes: 2 }] } } },
      '/api/v1/getThumbnail': { type: 'text/plain', body: PNG },
    },
    run: `await host.wait(300);
      const card = (id) => document.querySelector('a[href*="' + id + '"]').closest('ytlr-tile-renderer');
      const title = (id = 'tile0000001') => card(id).querySelector('h3').textContent;
      const image = () => card('tile0000001').querySelector('ytlr-thumbnail-details').style.backgroundImage.slice(5, 15);
      const seen = [title(), image()];
      await host.use('clearView.replaceTitles');
      await host.until(() => title() !== 'SHOCKING!!', 2000);
      seen.push(title(), title('tile0000002'), image());
      await host.use('clearView.replaceThumbnails');
      await host.until(() => image() === 'data:image', 2000);
      seen.push(title(), image());
      // The client draws its own picture again over ours.
      card('tile0000001').querySelector('ytlr-thumbnail-details').style.backgroundImage = "url('https://i.ytimg.com/vi/tile0000001/hqdefault.jpg')";
      await host.wait(60);
      seen.push(image());
      card('tile0000001').remove();
      await host.wait(100);
      document.querySelector('ytlr-app').insertAdjacentHTML('beforeend', ${JSON.stringify(card('tile0000001', 'SHOCKING!!'))});
      await host.until(() => title() !== 'SHOCKING!!', 2000);
      seen.push(title());
      await host.use('clearView.replaceTitles');
      await host.use('clearView.replaceThumbnails');
      await host.wait(200);
      seen.push(title(), image());
      return seen;`,
    expect: ['SHOCKING!!', 'https://i.', 'What NASA found', 'Plain', 'https://i.', 'What NASA found', 'data:image', 'data:image', 'What NASA found', 'SHOCKING!!', 'https://i.'],
  },
  {
    name: 'updates: a newer release is told, offered and installed from the menu',
    native, serves: { 'api.github.com/repos': { etag: '"r1"', body: RELEASE } },
    run: `${READY}
      const before = (await host.read('update.status')).text;
      await host.use('update.checkNow', undefined, { keep: true });
      await host.until(() => tv.count('showUpdateDialog') > 0, 2000);
      host.closeMenu();
      await host.wait(50);
      const after = (await host.read('update.status')).text;
      await host.use('update.checkNow', undefined, { keep: true });
      await host.until(() => tv.count('showUpdateDialog') > 1, 2000);
      return [before.includes('1.2.3'), after.includes('1.3.0'), tv.count('showUpdateDialog'), tv.last('requestCommunityData')[2]];`,
    expect: [true, true, 2, '"r1"'],
  },
  ...[
    ['the installed one is the last', { 'api.github.com/repos': { body: { ...RELEASE, tag_name: 'v1.2.3' } } }, 'up to date', false],
    ['there is no release', { 'api.github.com/repos': { status: 404 } }, 'up to date', false],
    ['the service is busy, and the mirror answers', { 'api.github.com/repos': { status: 403 }, 'rules-channel': { body: RELEASE } }, '1.3.0', true],
    ['nothing answers', { 'api.github.com/repos': { status: 500 } }, 'not', false],
    ['the file is not for this TV', { 'api.github.com/repos': { body: { ...RELEASE, assets: [] } } }, '1.3.0', false],
    ['the file has no digest', { 'api.github.com/repos': { body: { ...RELEASE, body: 'Notes' } } }, 'not', false],
  ].map(([what, serves, text, offered]) => ({
    name: `updates: ${what}`,
    native, serves,
    run: `${READY}
      await host.use('update.checkNow', undefined, { keep: true });
      await host.until(() => !/checking/i.test(host.toast()), 3000);
      await host.wait(50);
      const told = host.toast();
      return [told.toLowerCase().includes('${text}') || told, tv.count('showUpdateDialog') > 0];`,
    expect: [true, offered],
  })),
  {
    name: 'updates: one check by itself after the start, unless it is turned off, and a pending install goes on',
    native, hurry: { from: 60_000, by: 30 }, page: { tv: { pendingUpdate: true } }, serves: { 'api.github.com/repos': { body: RELEASE } },
    run: `${READY}
      await host.until(() => host.toast().includes('1.3.0'), 4000);
      const told = host.toast().includes('1.3.0');
      await host.use('update.autoCheck');
      await host.use('update.checkNow');
      return [told, host.settings().update.autoCheck, tv.count('requestCommunityData'), tv.count('resumePendingUpdate')];`,
    expect: [true, false, 1, 1],
  },
  {
    name: 'updates: turned off, nothing is asked by itself',
    native, hurry: { from: 60_000, by: 60 }, settings: { update: { enabled: true, autoCheck: false } },
    run: `${READY}
      await host.wait(1500);
      return tv.count('requestCommunityData');`,
    expect: 0,
  },
  {
    name: 'settings: reset to the first values, restored, and kept in the copy of the native side',
    native,
    run: `${READY}
      await host.use('ui.theme', 'Dark gray');
      await host.use('smartSpeed.defaultRate', '1.5x');
      const changed = host.settings();
      const none = (await host.read('ui.restoreSettings')).off;
      await host.use('ui.resetSettings', 'Confirm');
      await host.wait(100);
      const reset = [host.settings().smartSpeed.defaultRate, host.video().playbackRate];
      await host.use('ui.restoreSettings', 'Confirm');
      await host.wait(100);
      const restored = [host.settings().smartSpeed.defaultRate, host.settings().ui.theme === changed.ui.theme, host.video().playbackRate];
      await host.until(() => tv.copy().includes('"defaultRate":1.5'), 4000);
      return { none, reset, restored, copied: tv.copy() === localStorage.getItem('vireoplay.settings') };`,
    expect: { none: true, reset: [1, 1], restored: [1.5, true, 1.5], copied: true },
  },
  {
    name: 'settings: when the page lost them, the copy of the native side brings them back',
    native, storage: { 'vireoplay.settings': null }, page: { tv: { settingsCopy: JSON.stringify({ schemaVersion: 6, contentFilter: { enabled: true }, smartSpeed: { defaultRate: 1.25 } }) } },
    run: `${READY}
      await host.wait(100);
      return host.video().playbackRate;`,
    expect: 1.25,
  },
];
