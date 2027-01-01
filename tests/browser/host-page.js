// A stand-in for the TV client: it plays real media in a real browser and does what the client does
// around it. It opens videos by command, marks and unmarks ads on the player, reports the video's
// data and starts a recommendation of its own when a video ends. It runs before the page's content
// and after the bundle, and reads its scenario from `window.scenario`.
(() => {
  const RATE = 3000;
  const PLAYER_ID = 'ytlr-player__player-container-player';
  const scenario = window.scenario;
  const lengths = { requested00: 40, ...scenario.lengths };
  if (scenario.withoutStorage) Storage.prototype.getItem = () => { throw new DOMException('denied', 'SecurityError'); };
  if (scenario.failingSheet) {
    const { replaceSync } = CSSStyleSheet.prototype;
    CSSStyleSheet.prototype.replaceSync = function (css) {
      if (css.includes(scenario.failingSheet)) throw new Error('no style');
      return replaceSync.call(this, css);
    };
  }
  if (scenario.withoutDigest) SubtleCrypto.prototype.digest = () => Promise.reject(new Error('none'));
  if (scenario.environment) window.environment = scenario.environment;
  // Discover each path from the live menu. Keep selectors only, since the rows are rebuilt.
  const menuPaths = new Map();
  const log = { opened: [], seeks: [], loads: [], hostEnds: 0, resumed: [], ranges: [], answersRead: 0, commands: [], used: new Set() };
  let current = 'requested00';
  let video;
  let player;
  let ad = null;
  let afterAd = null;
  let contentSource = null;
  /** The playlist or mix on screen, with what is left of it: the client drives it. */
  let list = null;
  /** What the client has shown, for its previous key. */
  const shown = [];
  let online = true;
  /** What waits for the network. */
  let waiting = null;

  /** Silence, with its length in the last sample so that equal lengths still differ in address. */
  function silence(seconds) {
    const samples = Math.round(seconds * RATE);
    const buffer = new ArrayBuffer(44 + samples);
    const view = new DataView(buffer);
    const text = (offset, value) => [...value].forEach((char, i) => view.setUint8(offset + i, char.charCodeAt(0)));
    text(0, 'RIFF');
    view.setUint32(4, 36 + samples, true);
    text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, RATE, true);
    view.setUint32(28, RATE, true);
    view.setUint16(32, 1, true);
    view.setUint16(34, 8, true);
    text(36, 'data');
    view.setUint32(40, samples, true);
    new Uint8Array(buffer, 44).fill(128);
    return URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
  }

  /** The client's own next video; with `recommends`, one it has not opened. */
  const recommended = () => list?.rest[0] ?? scenario.recommends?.find((id) => !log.opened.includes(`host:${id}`)) ?? 'recommend00';
  const lengthOf = (id) => lengths[id] ?? 40;
  const authorOf = (id) => scenario.suggested?.find(([known]) => known === id)?.[1] ?? scenario.author ?? '';
  /** The breaks joined to the video: `joined` itself, or each of its `spots`. */
  const spots = scenario.joined ? scenario.joined.spots ?? [scenario.joined] : [];
  const isLive = (id) => id.startsWith('live');
  const mark = (on) => player.classList.toggle('ad-showing', on);

  function play(seconds, at = 0) {
    video.src = silence(seconds);
    // One whose data never arrives, or cannot be read, until the player loads it again.
    if (!ad && scenario.neverStarts?.includes(current)) video.src = URL.createObjectURL(new MediaSource());
    if (!ad && scenario.fails?.includes(current)) video.src = 'data:video/mp4;base64,AAAA';
    // The client can ask for a position before anything has loaded.
    if (scenario.startAt && !ad) video.currentTime = scenario.startAt;
    if (at > 0) video.addEventListener('loadedmetadata', () => { video.currentTime = at; }, { once: true });
    void video.play().catch(() => undefined);
  }

  function playVideo(id, at = 0) {
    ad = null;
    if (!online) {
      // The media of the video before is gone and nothing arrives until the network is back.
      video.removeAttribute('src');
      video.load();
      waiting = () => playVideo(id, at);
      return;
    }
    if (lengthOf(id) === 0) { // An unavailable video: the error page, with no media at all.
      if (scenario.leavesErrorAfter) setTimeout(() => goOn(), scenario.leavesErrorAfter);
      return;
    }
    // Ads joined to a live broadcast are not simulated.
    play(lengthOf(id) + (isLive(id) ? 0 : spots.reduce((sum, { seconds }) => sum + seconds, 0)), at);
    contentSource = video.src;
    if (scenario.staleMark) return;
    mark(false);
  }

  /** An ad with its own source, before the video or in the middle of it. */
  function playAd({ seconds, unmarkOn = 'ended' }, then) {
    ad = { unmarkOn };
    afterAd = then;
    mark(true);
    play(seconds);
  }

  function open(id, from = 'command', listId = null) {
    const ids = scenario.lists?.[listId];
    list = ids ? { id: listId, rest: ids.slice(ids.indexOf(id) + 1) } : null;
    waiting = null;
    // One replaced before it showed is not a place to go back to.
    if (shown.length && shown.at(-1).id !== current) shown.pop();
    shown.push({ id, listId });
    log.opened.push(from === 'command' ? id : `${from}:${id}`);
    // The route changes first; the player goes on with the earlier media for a moment.
    location.hash = `#/watch?v=${id}${listId ? `&list=${listId}` : ''}`;
    setTimeout(() => {
      current = id;
      const preroll = scenario.preroll?.[id];
      if (preroll) playAd(preroll, () => playVideo(id));
      else playVideo(id);
    }, scenario.openDelay ?? 120);
  }

  /** What the client opens by itself: the next of its list, or a recommendation. */
  function goOn() {
    open(recommended(), 'host', list?.rest.length ? list.id : null);
  }

  function onEnded() {
    if (ad) {
      const next = afterAd;
      if (!scenario.staleMark) mark(false);
      ad = null;
      next();
      return;
    }
    log.hostEnds += 1;
    if (!scenario.autoplayOff || list?.rest.length) goOn();
  }

  /** Suggestions under the video: each one an ID and the channel its card names. */
  function suggest() {
    document.querySelector('ytlr-watch-default')?.remove();
    const page = document.createElement('ytlr-watch-default');
    const row = document.createElement('ytlr-horizontal-list-renderer');
    row.__instance = { props: { data: { items: scenario.suggested.map(([id, author]) => {
      const data = tile(id).__instance.props.data;
      data.metadata.tileMetadataRenderer.lines = [{ lineRenderer: { items: [{ lineItemRenderer: { text: { runs: [{ text: author }] } } }] } }];
      return { tileRenderer: data };
    }) } } };
    if (scenario.renderedTiles) {
      // The client's data can be out of reach: then only its cards, as they are on screen.
      delete row.__instance;
      row.innerHTML = scenario.renderedTiles.join('');
    }
    // The player's next button, which starts a recommendation.
    const next = document.createElement('button');
    next.id = 'next';
    next.__instance = { props: { data: { icon: { iconType: 'SKIP_NEXT' } } } };
    next.addEventListener('keydown', (event) => { if (event.key === 'Enter') goOn(); });
    page.append(row, next);
    document.body.append(page);
  }

  const tile = (id) => {
    const element = document.createElement('ytlr-tile-renderer');
    const listId = scenario.cards?.[id];
    element.textContent = listId ? '12 videos' : '3:20';
    element.tabIndex = 0;
    element.__instance = { props: { data: {
      header: { tileHeaderRenderer: { thumbnailOverlays: [
        { thumbnailOverlayTimeStatusRenderer: listId ? { text: { simpleText: '12 videos' }, style: 'DEFAULT' }
          : isLive(id) ? { text: { simpleText: 'LIVE' }, style: 'LIVE' }
          : { text: { simpleText: '3:20' }, style: 'DEFAULT' } }] } },
      metadata: { tileMetadataRenderer: { title: { simpleText: id } } },
      onSelectCommand: { watchEndpoint: { videoId: id, ...(listId ? { playlistId: listId } : {}) } },
    } } };
    return element;
  };

  /** A page of cards, one row or several, in place of the one before. */
  function showPage(ids) {
    document.querySelector('ytlr-browse-renderer')?.remove();
    const page = document.createElement(scenario.channelData === 'none' ? 'ytlr-other-page' : 'ytlr-browse-renderer');
    // One row, or the rows of a page with several sections.
    const rows = Array.isArray(ids[0]) ? ids : [ids];
    page.append(...rows.map((videos) => {
      const row = document.createElement('ytlr-horizontal-list-renderer');
      const tiles = videos.map(tile);
      row.__instance = { props: { data: { items: tiles.map((t) => ({ tileRenderer: t.__instance.props.data })) } } };
      row.append(...tiles);
      return row;
    }));
    page.__instance = { props: { data: { contents: [...page.children].map((row) => ({ shelfRenderer: { content: row.__instance.props.data } })) } } };
    if (scenario.channelData) {
      for (const card of page.querySelectorAll('ytlr-tile-renderer')) {
        const { videoId } = card.__instance.props.data.onSelectCommand.watchEndpoint;
        card.insertAdjacentHTML('beforeend', `<ytlr-thumbnail-details style="background-image:url('https://i.ytimg.com/vi/${videoId}/hqdefault.jpg')"></ytlr-thumbnail-details>`);
      }
    }
    if (scenario.channelData === 'copy') for (const holder of [page, ...page.children]) holder.__instance.props.data = structuredClone(holder.__instance.props.data);
    if (scenario.channelData === 'none') {
      // Nothing but the cards on screen, recycled out of order, under an element of another name.
      delete page.__instance;
      for (const row of page.children) {
        delete row.__instance;
        [...row.children].forEach((card, index) => { card.className = `card row-item-${index}`; });
        row.prepend(row.lastChild);
      }
    }
    document.body.append(page);
  }

  function build() {
    player = document.createElement('div');
    player.id = PLAYER_ID;
    player.className = 'html5-video-player';
    video = document.createElement('video');
    player.append(video);
    document.body.append(player);
    if (scenario.channel) showPage(scenario.channel);
    player.getVideoData = () => (scenario.unnamed ? {} : { video_id: current });
    player.seekTo = (seconds) => { video.currentTime = seconds; };
    player.loadVideoById = (id, seconds) => {
      log.loads.push([id, Math.round(seconds)]);
      window.host.flow();
      scenario.neverStarts = [];
      play(lengthOf(id), seconds);
    };
    if (scenario.withoutLoad) delete player.loadVideoById;
    if (scenario.levels) {
      player.getAvailableQualityLevels = () => scenario.levels;
      player.setPlaybackQualityRange = (min, max) => { log.ranges.push(`${min}..${max}`); };
    }
    if (scenario.picture) {
      // The media here has no picture: its size and its frames are told as the element would.
      const { width, height } = scenario.picture;
      Object.defineProperties(video, { videoWidth: { configurable: true, get: () => width }, videoHeight: { configurable: true, get: () => height } });
      let frames = 0;
      if (scenario.picture.fps) {
        // A frame is told only once one is shown.
        const waits = new Map();
        video.requestVideoFrameCallback = (work) => {
          const handle = waits.size + frames + 1;
          waits.set(handle, setInterval(() => {
            if (video.paused || video.readyState < 3) return;
            clearInterval(waits.get(handle));
            waits.delete(handle);
            frames += 1;
            work(performance.now(), { mediaTime: frames / scenario.picture.fps, presentedFrames: frames });
          }, 5));
          return handle;
        };
        video.cancelVideoFrameCallback = (handle) => clearInterval(waits.get(handle));
      }
    }
    if (scenario.stats) player.getStatsForNerds = () => scenario.stats;
    if (scenario.tracks) {
      const tracks = scenario.tracks.map(({ id, original, dubbed }) => ({ getId: () => id, getIsDefault: () => original === true, getIsAutoDubbed: () => dubbed === true }));
      let track = tracks[0];
      player.getAvailableAudioTracks = () => tracks;
      player.getAudioTrack = () => track;
      player.setAudioTrack = (chosen) => { track = chosen; return true; };
      window.audioTrack = () => track.getId();
    }
    player.getPlayerResponse = () => (log.answersRead += 1, {
      videoDetails: { videoId: current, ...(scenario.live || isLive(current) ? { isLive: true } : {}), ...(scenario.channelId ? { channelId: scenario.channelId } : {}), lengthSeconds: String(isLive(current) ? 0 : lengthOf(current)), author: authorOf(current) },
      playabilityStatus: { status: lengthOf(current) === 0 ? 'ERROR' : 'OK' },
      ...(scenario.playerConfig ? { playerConfig: scenario.playerConfig } : {}),
      ...(scenario.formats ? { streamingData: { adaptiveFormats: scenario.formats } } : {}),
      ...(scenario.protected?.includes(current) ? { streamingData: { licenseInfos: [{}] } } : {}),
    });
    // The client can leave without an end of the video: before it, or after an ad that closes it.
    if (scenario.leavesBefore || scenario.closingAd) {
      let leaving = null;
      video.addEventListener('timeupdate', () => {
        if (ad || leaving === video.src || !scenario.leaves.includes(current) || video.src !== contentSource ||
            !(video.duration - video.currentTime <= (scenario.leavesBefore ?? 0.6))) return;
        leaving = video.src;
        const next = () => (scenario.leavesTo ? open(scenario.leavesTo, 'host') : goOn());
        if (scenario.closingAd) playAd(scenario.closingAd, next);
        else next();
      });
    }
    // The player can drop the mark before, with or after the end of the ad's source.
    for (const event of ['timeupdate', 'seeked', 'pause']) {
      video.addEventListener(event, () => {
        if (ad?.unmarkOn === event && video.duration - video.currentTime < 0.5) mark(false);
      });
    }
    if (scenario.joined) {
      // An ad inside the video's own source, which the player reports while it plays.
      const { at, seconds } = scenario.joined;
      const inside = () => !isLive(current) && spots.some((spot) => video.currentTime >= spot.at && video.currentTime < spot.at + spot.seconds - 0.05);
      video.addEventListener('timeupdate', () => {
        const time = video.currentTime;
        const linger = scenario.joined.linger;
        mark(inside() || Boolean(linger && spots.some((spot) => time >= spot.at + spot.seconds - 0.05 && time < spot.at + spot.seconds + linger)));
      });
      if (scenario.joined.videoClock) {
        player.getAdState = () => inside() ? 1 : 0;
        player.getCurrentTime = () => video.currentTime;
        player.getDuration = () => video.duration;
      }
      if (!scenario.joined.undeclared) player.getStatsForNerds = () => ({ debug_info: inside() ? 'SSAP, AD' : '' });
      if (!scenario.joined.undeclared) player.getProgressState = () => (inside() ? { current: video.currentTime - at, duration: seconds } : {});
    }
    video.addEventListener('ended', onEnded);
    // The client's own next key inside a list, and its previous one, when nobody took them.
    window.addEventListener('keydown', (event) => {
      if (event.key === 'MediaTrackNext' && !event.defaultPrevented && list?.rest.length) open(list.rest[0], 'viewer', list.id);
      if (event.key !== 'MediaTrackPrevious' || event.defaultPrevented || shown.length < 2) return;
      shown.pop();
      const { id, listId } = shown.pop();
      open(id, 'viewer', listId);
    });
    const client = { main: { instance: { resolveCommand(command) {
      const id = command?.watchEndpoint?.videoId;
      if (id) {
        if (scenario.refuse) throw new Error('refused');
        open(id, 'command', command.watchEndpoint.playlistId ?? null);
      } else log.commands.push(command);
      return true;
    } } } };
    // The client can be ready after the video.
    setTimeout(() => { window._yttv = client; }, scenario.clientAfter ?? 0);
    if (scenario.markup) document.body.insertAdjacentHTML('beforeend', scenario.markup);
    if (scenario.suggested) suggest();
    if (!scenario.channel && !scenario.home) open('requested00', 'viewer');
  }

  const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  async function until(check, limit = 6000) {
    for (let waited = 0; waited < limit; waited += 20) {
      if (check()) return true;
      await wait(20);
    }
    return false;
  }

  window.host = {
    log,
    wait,
    until,
    recommended,
    open: (id, listId) => open(id, 'viewer', listId),
    /** Another account uses the client now, or a guest with null. The client keeps who it is here. */
    account(id) {
      const data = id === null ? { identityType: 'GUEST' } : { identityType: 'USER', effectiveObfuscatedGaiaId: id };
      localStorage.setItem('yt.leanback.default::last-identity-used', JSON.stringify({ data }));
    },
    /** The viewer goes back to Home, and the player lets its video go a moment later. */
    leave() {
      location.hash = '#/browse?c=FEtopics';
      setTimeout(() => {
        video.removeAttribute('src');
        video.load();
      }, 100);
    },
    /** OK on a card that opens another page of cards instead of a video. */
    openPage(id, route, ids) {
      [...document.querySelectorAll('ytlr-tile-renderer')].find((element) => element.__instance?.props.data.onSelectCommand.watchEndpoint.videoId === id).focus();
      this.key('Enter');
      location.hash = route;
      showPage(ids);
    },
    /** Home is pressed on the remote, and the app comes back. */
    visible(on) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (on ? 'visible' : 'hidden') });
      document.dispatchEvent(new Event('visibilitychange'));
    },
    /** The page is left with the engine keeping it, or shown again. */
    page(on) {
      window.dispatchEvent(new PageTransitionEvent(on ? 'pageshow' : 'pagehide', { persisted: true }));
    },
    /** The data of the video stops arriving where it is, until it is loaded again or `flow`. */
    stall() {
      const at = video.currentTime;
      Object.defineProperties(video, {
        currentTime: { configurable: true, get: () => at, set: (to) => { log.seeks.push(Math.round(to)); } },
        readyState: { configurable: true, get: () => 2 },
      });
      video.dispatchEvent(new Event('waiting'));
    },
    flow() {
      delete video.currentTime;
      delete video.readyState;
    },
    /** Runs a command as the client's own controls do. */
    command: (command) => window._yttv.main.instance.resolveCommand(command),
    /** The client opens one of its menus: what it gets to draw after our code saw it. */
    popup(uniqueId, items, selectedIndex) {
      this.command({ openPopupAction: { uniqueId, popup: { overlaySectionRenderer: { overlay: { overlayTwoPanelRenderer: { actionPanel: {
        overlayPanelRenderer: { content: { overlayPanelItemListRenderer: { items, selectedIndex } } } } } } } } } });
      const { popup } = log.commands.at(-1).openPopupAction;
      return popup.overlaySectionRenderer.overlay.overlayTwoPanelRenderer.actionPanel.overlayPanelRenderer.content.overlayPanelItemListRenderer;
    },
    /** The viewer presses an item of a menu of the client. */
    pick(item) {
      this.command(Object.values(item).find((value) => value.serviceEndpoint).serviceEndpoint);
    },
    /** The network goes away and comes back. What had loaded goes on playing. */
    network(on) {
      online = on;
      Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => online });
      window.dispatchEvent(new Event(on ? 'online' : 'offline'));
      if (on) {
        waiting?.();
        waiting = null;
      }
    },
    video: () => video,
    adShowing: () => player.classList.contains('ad-showing'),
    /** Until the video itself plays: its own length, no ad and time going on. */
    playing: (id) => until(() => current === id && !ad && !video.paused && video.currentTime > 0.05 &&
      Math.abs(video.duration - lengthOf(id)) < 0.5),
    send: (action, parameters = {}) =>
      window._yttv.main.instance.resolveCommand({ signalAction: { customAction: { action, parameters } } }),
    async queue(...ids) {
      for (const videoId of ids) {
        this.send('flux.queue.enqueue', { videoId });
        await wait(0);
      }
    },
    /** Where the viewer moves the player to, counted from the end. */
    async seekFromEnd(seconds) {
      video.currentTime = video.duration - seconds;
      await wait(60);
    },
    /** The player takes the same video from another source, as after a change of quality. */
    reload() {
      const at = video.currentTime;
      playVideo(current, at);
    },
    /** Presses a row of the VireoPlayTV panel, through the pages that lead to it. */
    async press(...path) {
      this.send('flux.ui.toggleSettings');
      let row = null;
      for (const step of path) {
        await wait(80);
        row = document.querySelector(`[data-id="${step}"], [data-id="page.${step}"], [role="tab"][data-page="${step}"], [data-value="${step}"]`);
        row?.click();
      }
      await wait(80);
      this.send('flux.ui.toggleSettings');
      return row !== null;
    },
    /** A row of the menu, wherever it is: opens the page that holds it. */
    async find(id) {
      if (!document.querySelector('.vf-panel')) this.send('flux.ui.toggleSettings');
      await wait(30);
      const row = () => document.querySelector(`.vireoplay-setting-row[data-id="${id}"]`);
      const enter = async (step) => {
        document.querySelector(step)?.click();
        await wait(30);
      };
      const locate = (tab, page) => {
        for (const item of document.querySelectorAll('.vireoplay-setting-row')) {
          menuPaths.set(item.dataset.id, { tab, page });
        }
        if (!row()) return null;
        if (page) log.used.add(page);
        return row();
      };
      const known = menuPaths.get(id);
      if (known) {
        await enter(`[role=tab][data-page="${known.tab}"]`);
        if (known.page) await enter(`[data-id="${known.page}"]`);
        const found = locate(known.tab, known.page);
        if (found) return found;
      }
      for (const tab of [...document.querySelectorAll('[role=tab]')].map((element) => element.dataset.page)) {
        await enter(`[role=tab][data-page="${tab}"]`);
        const main = locate(tab);
        if (main) return main;
        for (const page of [...document.querySelectorAll('[data-kind=page]')].map((element) => element.dataset.id)) {
          await enter(`[data-id="${page}"]`);
          const found = locate(tab, page);
          if (found) return found;
          await this.tap('Escape');
          await wait(15);
        }
      }
      return null;
    },
    /** Every row of the menu, with its options, whatever page it is on. */
    async rows() {
      const found = [];
      const visit = async () => {
        for (const id of [...document.querySelectorAll('.vireoplay-setting-row')].map((element) => element.dataset.id)) {
          const row = document.querySelector(`[data-id="${id}"]`);
          const segments = [...row.querySelectorAll('.vf-segment')].map((option) => option.textContent.trim());
          const choices = [];
          row.focus();
          if (row.dataset.kind === 'choice' && !segments.length) {
            await this.tap('Enter');
            await wait(30);
            choices.push(...[...document.querySelectorAll('.vf-list [data-value]')].map((option) => option.dataset.value));
            await this.tap('Escape');
          }
          found.push({ id, segments, choices });
          if (row.dataset.kind !== 'page') continue;
          await this.tap('Enter');
          await wait(20);
          await visit();
          await this.tap('Escape');
        }
      };
      this.send('flux.ui.toggleSettings');
      await wait(80);
      for (const page of [...document.querySelectorAll('[role=tab]')].map((element) => element.dataset.page)) {
        document.querySelector(`[role=tab][data-page="${page}"]`).click();
        await wait(30);
        await visit();
      }
      this.closeMenu();
      return found;
    },
    /** What a row shows now, without using it. */
    async read(id) {
      const row = await this.find(id);
      // The information of a page arrives after the page.
      await wait(60);
      const shown = row?.isConnected ? row : document.querySelector(`[data-id="${id}"]`);
      if (!shown) throw new Error(`no row ${id}`);
      if (shown.dataset.kind === 'info') log.used.add(id);
      const text = shown?.querySelector('.vf-row-state, .vf-value, .vf-row-desc')?.textContent ?? '';
      this.closeMenu();
      await wait(30);
      return { text, off: shown?.getAttribute('aria-disabled') === 'true', on: shown?.getAttribute('aria-checked') === 'true' };
    },
    closeMenu() {
      if (document.querySelector('.vf-panel')) this.send('flux.ui.toggleSettings');
    },
    /**
     * Uses a row of the menu as the viewer does: presses a switch or an action, or takes an option
     * by its place, told by its text or its value. An action that asks is confirmed.
     */
    async use(id, option, { keep = false, skipDisabled = false } = {}) {
      const row = await this.find(id);
      if (!row) throw new Error(`no row ${id}`);
      if (row.getAttribute('aria-disabled') === 'true') {
        if (!skipDisabled) throw new Error(`${id} is off`);
        if (!keep) this.closeMenu();
        return;
      }
      const segments = [...row.querySelectorAll('.vf-segment')];
      const wanted = (element) => element.dataset.value === option || element.textContent.trim() === option;
      if (segments.length && segments.some(wanted)) {
        log.used.add(`${id}#${segments.findIndex(wanted)}`);
        segments.find(wanted).click();
      } else {
        row.click();
        await wait(40);
        if (document.querySelector('.vf-pane')?.dataset.view === 'choice') {
          const options = [...document.querySelectorAll('.vf-list [data-value]')];
          const chosen = option === undefined ? options.at(-1) : options.find(wanted);
          if (!chosen) throw new Error(`${id} has no ${option}: ${options.map((element) => element.dataset.value)}`);
          if (option !== undefined) log.used.add(`${id}=${chosen.dataset.value}`);
          chosen.click();
        } else if (option !== undefined) throw new Error(`${id} has no list for ${option}`);
      }
      log.used.add(id);
      await wait(60);
      const toast = this.toast();
      if (!keep) this.closeMenu();
      await wait(40);
      return toast;
    },
    toast: () => document.querySelector('#vireoplay-action-toast')?.textContent ?? '',
    settings: () => JSON.parse(localStorage.getItem('vireoplay.settings')),
    options: () => (window.nativeOptions ?? '').split(',').filter(Boolean),
    midroll(options) {
      const at = video.currentTime;
      playAd(options, () => playVideo(current, at));
    },
    key(key) {
      (document.activeElement ?? document.body).dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    },
    /** One press of the remote: the key goes down and up. */
    async tap(key) {
      this.key(key);
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }));
      await wait(15);
    },
    /**
     * Goes through every page of the VireoPlayTV menu and uses every switch, selector and list
     * there with the remote, both ways. Returns what did not answer, or did not fit its card.
     */
    async walkMenu() {
      const faults = [];
      const pages = [];
      const rows = () => [...document.querySelectorAll('.vireoplay-setting-row')];
      const row = (id) => document.querySelector(`[data-id="${id}"]`);
      const view = () => document.querySelector('.vf-pane').dataset.view;
      const shown = (id) => row(id).getAttribute('aria-checked') ??
        row(id).getAttribute('aria-valuetext') ?? row(id).querySelector('.vf-row-state, .vf-value')?.textContent;
      const stored = async () => {
        await wait(60);
        return localStorage.getItem('vireoplay.settings');
      };
      const visit = async (page) => {
        pages.push(page);
        if (view() !== page) return void faults.push(`${page}: opened ${view()}`);
        const ids = rows().map((element) => element.dataset.id);
        for (const id of ids) {
          row(id).focus();
          const { kind } = row(id).dataset;
          const text = [...row(id).querySelectorAll('.vf-row-label, .vf-row-state, .vf-row-desc, .vf-segment, .vf-value')];
          const card = row(id).getBoundingClientRect();
          if (text.some((el) => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().bottom > card.bottom + 1)) {
            faults.push(`${id}: text cut off`);
          }
          const list = document.querySelector('.vf-list').getBoundingClientRect();
          if (card.top < list.top - 4 || card.bottom > list.bottom + 4) faults.push(`${id}: out of view with focus`);
          if (!row(id).querySelector('.vf-icon')?.textContent) faults.push(`${id}: no icon`);
          if (row(id).getAttribute('aria-disabled') === 'true') {
            if (!document.querySelector('.vf-help').textContent) faults.push(`${id}: does not say why it is off`);
          } else if (kind === 'page') {
            await this.tap('Enter');
            await visit(id.slice('page.'.length));
            await this.tap('Escape');
            if (document.activeElement !== row(id)) faults.push(`${id}: Back lost its row`);
          } else if (kind === 'switch') {
            const before = shown(id);
            await this.tap('Enter');
            await wait(60);
            if (shown(id) === before) faults.push(`${id}: did not change`);
            await this.tap('Enter');
            await wait(60);
            if (shown(id) !== before) faults.push(`${id}: did not change back`);
          } else if (row(id).querySelector('.vf-segment')) {
            const count = row(id).querySelectorAll('.vf-segment').length;
            const seen = new Set([shown(id)]);
            // To the last option, and back to the first: one more would leave the page.
            for (const [key, end] of [['ArrowRight', ':last-child'], ['ArrowLeft', ':first-child']]) {
              for (let i = 0; i < count && row(id).querySelector(`.vf-segment${end}`).dataset.on !== 'true'; i += 1) {
                await this.tap(key);
                seen.add(shown(id));
              }
            }
            await wait(420);
            if (seen.size !== count) faults.push(`${id}: ${seen.size} of ${count} options`);
          } else if (row(id).getAttribute('aria-haspopup')) {
            const before = await stored();
            await this.tap('Enter');
            if (view() !== 'choice') faults.push(`${id}: no list`);
            await this.tap('Escape');
            if (view() !== page || document.activeElement !== row(id)) faults.push(`${id}: Back lost its row`);
            if (await stored() !== before) faults.push(`${id}: Back changed a setting`);
          }
        }
      };
      this.send('flux.ui.toggleSettings');
      await wait(80);
      const categories = [...document.querySelectorAll('[role=tab]')].map((tab) => tab.dataset.page);
      for (const [index, category] of categories.entries()) {
        if (index > 0) await this.tap('ArrowDown');
        await this.tap('ArrowRight');
        await visit(category);
        await this.tap('Escape');
        if (document.activeElement.dataset.page !== category) faults.push(`${category}: Back lost its category`);
      }
      await this.tap('Escape');
      if (document.querySelector('.vf-panel')) faults.push('Back did not close the menu');
      return { pages: pages.length, faults };
    },
    choose(id) {
      const card = [...document.querySelectorAll('ytlr-tile-renderer')]
        .find((element) => element.__instance.props.data.onSelectCommand.watchEndpoint.videoId === id);
      card.focus();
      void this.tap('Enter');
      open(id, 'viewer', scenario.cards?.[id]);
    },
    /** The videos opened after the first one. */
    opened: () => log.opened.slice(1),
  };

  document.addEventListener('DOMContentLoaded', build, { once: true });
})();
