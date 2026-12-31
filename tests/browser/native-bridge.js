// A stand-in for the native side of the app on a TV: it answers the bridge the bundle takes at
// document start and keeps every call. It runs before the bundle. `scenario.tv` changes what the
// TV says about itself, and `scenario.hurry` shortens the long timers of the bundle.
(() => {
  const { tv = {}, hurry } = window.scenario;
  let blocks = tv.blocks ?? true;
  let copy = tv.settingsCopy ?? '';
  const calls = [];
  const facts = {
    appVersion: '1.2.3', abi: 'armeabi-v7a', sdkInt: 34, supportsHdr: true, pictureInPicture: true,
    hardwareVideoCodecs: ['av1', 'vp9'], displayMode: { width: 3840, height: 2160 }, platform: 'android-tv',
    supportsFrameRateHint: true, supportedRefreshRates: [24, 50, 60], matchContentFrameRate: 'always',
    contentEngineAvailable: true, ...tv.facts,
  };
  // `tv.silent` never answers, as a native side that lost the request.
  const later = (event, detail) => { if (!tv.silent) setTimeout(() => window.dispatchEvent(new CustomEvent(event, { detail })), 5); };
  const bridge = {
    getDeviceCapabilitiesJson: () => JSON.stringify(facts),
    isContentEngineEnabled: () => blocks,
    setContentEngineEnabled: (on) => { if (tv.refusesFilter) return false; blocks = on; return true; },
    getContentEngineGeneration: () => tv.generation ?? 2,
    setResponseOptions: (list) => { window.nativeOptions = list; return true; },
    // The filter reads a stream only when it is asked to.
    getContentEngineCounters: () => JSON.stringify({ requestsExamined: 1234, requestsBlocked: 56, streamWaitsCapped: 7, ...tv.counters,
      ...(window.nativeOptions?.split(',').includes('ads.read-stream') ? { streamVideos: window.scenario.streamVideos } : {}) }),
    getCosmeticSelectors: () => JSON.stringify({ status: 'ok', generation: 2, selectors: tv.selectors ?? [] }),
    setFrameRateHint: (_fps, _seamless, token) => { later('vireoplay:frame-rate-result', { token, result: tv.frameRate ?? 'accepted' }); return true; },
    restoreFrameRate: (token) => { later('vireoplay:frame-rate-result', { token, result: 'accepted' }); return true; },
    enterPictureInPicture: (_width, _height, token) => { later('vireoplay:picture-in-picture-result', { token, entered: tv.entersPictureInPicture !== false }); return true; },
    setAudioPreference: () => true,
    setVideoCodecPreference: () => true,
    getPlaybackOutputJson: () => JSON.stringify(tv.output ?? {}),
    showUpdateDialog: () => true,
    resumePendingUpdate: () => tv.pendingUpdate === true,
    storeSettingsSnapshot: (json) => { copy = json; return true; },
    readSettingsSnapshot: () => copy,
    logDiagnostic: () => true,
    cancelCommunityData: () => true,
    // Native asks for it outside the page, whose own requests to these hosts are refused.
    requestCommunityData: (token, url, etag) => {
      const reply = (status, body = '', tag = '') => later('vireoplay:community-data', { token, status, body, etag: tag });
      fetch(url).then(async (response) => {
        const tag = response.headers.get('etag') ?? '';
        if (etag && etag === tag) reply(304, '', tag);
        else reply(response.status, await response.text(), tag);
      }, () => reply(0));
      return true;
    },
  };
  window.VireoPlayNativeBridge = Object.fromEntries(Object.entries(bridge).map(([name, answer]) => [name, (...args) => {
    calls.push([name, ...args]);
    return answer(...args);
  }]));
  window.tv = {
    facts,
    calls,
    names: Object.keys(bridge),
    blocks: () => blocks,
    copy: () => copy,
    last: (name) => calls.findLast(([called]) => called === name)?.slice(1) ?? null,
    count: (name) => calls.filter(([called]) => called === name).length,
    logged: (event) => calls.filter(([name, line]) => name === 'logDiagnostic' && line.startsWith(event)).map(([, line]) => line),
  };
  if (hurry) {
    const { setTimeout: wait } = window;
    window.setTimeout = (work, ms = 0, ...rest) => wait(work, ms >= hurry.from ? ms / hurry.by : ms, ...rest);
  }
})();
