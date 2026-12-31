// A stand-in for the TV client: it plays real media in a real browser and does what the client does
// around it. It opens videos by command, marks and unmarks ads on the player, reports the video's
// data and starts a recommendation of its own when a video ends. It runs before the page's content
// and after the bundle, and reads its scenario from `window.scenario`.
(() => {
  const RATE = 3000;
  const PLAYER_ID = 'ytlr-player__player-container-player';
  const scenario = window.scenario;
  const lengths = { requested00: 40, ...scenario.lengths };
  const log = { opened: [], hostEnds: 0, resumed: [], ranges: [], answersRead: 0 };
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

  function build() {
    player = document.createElement('div');
    player.id = PLAYER_ID;
    player.className = 'html5-video-player';
    video = document.createElement('video');
    player.append(video);
    document.body.append(player);
    if (scenario.channel) {
      const page = document.createElement('ytlr-browse-renderer');
      // One row, or the rows of a page with several sections.
      const rows = Array.isArray(scenario.channel[0]) ? scenario.channel : [scenario.channel];
      page.append(...rows.map((ids) => {
        const row = document.createElement('ytlr-horizontal-list-renderer');
        const tiles = ids.map(tile);
        row.__instance = { props: { data: { items: tiles.map((t) => ({ tileRenderer: t.__instance.props.data })) } } };
        row.append(...tiles);
        return row;
      }));
      page.__instance = { props: { data: { contents: [...page.children].map((row) => ({ shelfRenderer: { content: row.__instance.props.data } })) } } };
      document.body.append(page);
    }
    player.getVideoData = () => ({ video_id: current });
    player.seekTo = (seconds) => { video.currentTime = seconds; };
    if (scenario.levels) {
      player.getAvailableQualityLevels = () => scenario.levels;
      player.setPlaybackQualityRange = (min, max) => { log.ranges.push(`${min}..${max}`); };
    }
    player.getPlayerResponse = () => (log.answersRead += 1, {
      videoDetails: { videoId: current, ...(scenario.live || isLive(current) ? { isLive: true } : {}), ...(scenario.channelId ? { channelId: scenario.channelId } : {}), lengthSeconds: String(isLive(current) ? 0 : lengthOf(current)), author: authorOf(current) },
      playabilityStatus: { status: lengthOf(current) === 0 ? 'ERROR' : 'OK' },
      ...(scenario.playerConfig ? { playerConfig: scenario.playerConfig } : {}),
      ...(scenario.protected?.includes(current) ? { streamingData: { licenseInfos: [{}] } } : {}),
    });
    // The client can leave without an end of the video: before it, or after an ad that closes it.
    if (scenario.leavesBefore || scenario.closingAd) {
      let leaving = null;
      video.addEventListener('timeupdate', () => {
        if (ad || leaving === current || !scenario.leaves.includes(current) || video.src !== contentSource ||
            !(video.duration - video.currentTime <= (scenario.leavesBefore ?? 0.6))) return;
        leaving = current;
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
    window._yttv = { main: { instance: { resolveCommand(command) {
      const id = command?.watchEndpoint?.videoId;
      if (id) {
        if (scenario.refuse) throw new Error('refused');
        open(id, 'command', command.watchEndpoint.playlistId ?? null);
      }
      return true;
    } } } };
    if (scenario.suggested) suggest();
    if (!scenario.channel) open('requested00', 'viewer');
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
      this.key('Enter');
      open(id, 'viewer', scenario.cards?.[id]);
    },
    /** The videos opened after the first one. */
    opened: () => log.opened.slice(1),
  };

  document.addEventListener('DOMContentLoaded', build, { once: true });
})();
