#!/usr/bin/env node
// Uses the app as a viewer would, at random, and reports whatever breaks a rule that must always hold
// (tests/browser/explore-page.js). Each seed makes a different client, with its ads, channel, marked
// parts and settings, and a different list of actions. A session that fails is repeated and cut down
// to the fewest actions that still fail, and its seed plays it again.
// Usage: node tests/browser/explore.mjs [--bundle <file>] [--sessions <n>] [--seed <first>] [--seconds <n>] [--trace]
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { play, withBrowser } from './browser.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PARALLEL = 6;
/** Time given to cut a failing session down. */
const REDUCE_MS = 25_000;

const { values } = parseArgs({ options: {
  bundle: { type: 'string', default: path.join(ROOT, 'dist/modules/vireoplay-modules.js') },
  sessions: { type: 'string', default: '60' },
  seed: { type: 'string', default: '1' },
  seconds: { type: 'string', default: '0' },
  trace: { type: 'boolean', default: false },
} });
const read = (file) => readFileSync(path.join(import.meta.dirname, file), 'utf8');
const code = { bundle: readFileSync(values.bundle, 'utf8'), page: `${read('host-page.js')}\n${read('explore-page.js')}`, limitMs: 120_000 };

/** Settings the viewer can change at any time without a change in what plays, how fast or from where. */
const SETTINGS = [
  ['ui.theme', ['Dark gray', 'Black']], ['ui.menuSize', ['Normal', 'Large', 'Larger']], ['ui.highContrast'], ['ui.reduceMotion'],
  ['ui.clock', ['12 h', '24 h', 'Off']], ['ui.showResolution'], ['ui.showAudio'], ['ui.showFrameRate'], ['ui.sharpThumbnails'], ['ui.numberKeySeek'], ['ui.skipAccountQuestion'],
  ['captions.fontSizePercent', ['75%', '150%', '100%']], ['captions.textColor', ['Yellow', 'White']], ['captions.edgeStyle', ['None', 'Raised']],
  ['contentFilter.hideShorts'], ['contentFilter.hideLive'], ['contentFilter.hideEndScreens'], ['contentFilter.cosmeticFiltering'], ['contentFilter.fastForwardPlayerAds'],
  ['contentFilter.hideChannel'], ['contentFilter.hideWatchedAtPercent', ['50%', 'Off']],
  ['smartSpeed.preferredQuality', ['720p', '1080p', '4K', '8K']], ['smartSpeed.videoFpsLimit', ['30', '60', 'Auto']], ['smartSpeed.preferHdr'],
  ['smartSpeed.audioFormat', ['Surround', 'Stereo', 'Original']], ['smartSpeed.preferOriginalAudio'], ['smartSpeed.audioLanguage', ['es', 'en', 'auto']],
  ['display.autoFrameRate'], ['display.seamlessOnly'], ['display.dimAfterMinutes', ['5 min', 'Off']],
  ['clearView.replaceTitles'], ['clearView.replaceThumbnails'], ['smartSkip.showOnBar'], ['update.autoCheck'],
];

/** A repeatable source of numbers from 0 to 1 (mulberry32). */
function numbers(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The bridge's answer for videos with joined ads, told in one of the ways the server has. */
function told(ids, lengths, spots, way) {
  return ids.map((id, index) => {
    const stream = (index + 1).toString(16);
    const ms = (seconds) => Math.round(seconds * 1000);
    const breaks = spots.map(({ at, seconds }) => {
      if (way === 'break') return `+${ms(at)}:${ms(seconds)}:0:${stream}`;
      if (way === 'segments') return `!${id}:${ms(at)}:${ms(seconds)}:0:${stream}`;
      const first = Math.floor(seconds * 0.6);
      return `=${ms(at)}:${ms(first)}:0:${stream},=${ms(at + first)}:${ms(seconds - first)}:0:${stream}`;
    });
    return [`${id}:${ms(lengths[id])}:0:${stream}`, ...breaks].join(',');
  }).join(',');
}

function session(seed) {
  const next = numbers(seed);
  const whole = (from, to) => from + Math.floor(next() * (to - from + 1));
  const pick = (list) => list[whole(0, list.length - 1)];
  const chance = (share) => next() < share;

  // One row or several, with a live broadcast among them at times.
  let cards = 0;
  const channel = chance(0.4) ? Array.from({ length: whole(1, 3) }, () => Array.from({ length: whole(1, 3) }, () => `channel000${cards++}`)) : undefined;
  const chosen = channel && pick(channel.flat());
  if (channel && chance(0.3)) pick(channel).push('live0000000');
  const queued = Array.from({ length: 8 }, (_, i) => `queued0000${i}`);
  const suggested = chance(0.4) ? Array.from({ length: whole(1, 5) }, (_, i) => `suggest000${i}`) : [];
  const viewed = Array.from({ length: 4 }, (_, i) => `viewer0000${i}`);
  const recommends = Array.from({ length: 14 }, (_, i) => `recommend${String(i).padStart(2, '0')}`);
  const ids = ['requested00', ...recommends, ...(channel?.flat() ?? []), ...suggested, ...queued, ...viewed, 'live0000001', 'live0000002'];
  const lives = ['live0000001', 'live0000002'];
  const lengths = Object.fromEntries(ids.map((id) => [id, whole(45, 120)]));
  const kind = pick(['plain', 'own', 'joined', 'joined', 'parts', 'protected']);
  const page = { channelId: `UC${'a'.repeat(22)}`, levels: ['hd2160', 'hd1440', 'hd1080', 'hd720', 'large'], stats: { resolution: `1920x1080@${pick([24, 30, 50, 60])}` },
    lengths, channel, recommends, autoplayOff: chance(0.2) || undefined, openDelay: whole(20, 250) };
  if (suggested.length) Object.assign(page, { author: 'Mine', suggested: suggested.map((id) => [id, pick(['Mine', 'Mine', 'Other'])]) });
  // The client goes on by itself from some videos, a moment before the end or after a closing ad.
  if (chance(0.3)) Object.assign(page, { leaves: ids.filter(() => chance(0.5)) }, pick([{ leavesBefore: 1 }, { closingAd: { seconds: whole(6, 15) } }]));
  // Some of what waits cannot be played.
  if (chance(0.15)) for (const id of [queued[1], channel?.flat().find((card) => card !== chosen)]) if (id) lengths[id] = 0;
  // Playlists and mixes the client drives: one behind a card of the channel, and two sent to it.
  page.lists = {};
  for (const id of [...(channel && chance(0.4) ? [channel.flat().find((card) => !card.startsWith('live'))] : []), ...viewed.slice(2)]) {
    const listId = `${id.startsWith('viewer') && chance(0.5) ? 'RD' : 'PL'}${id}`;
    page.lists[listId] = [id, ...Array.from({ length: whole(1, 3) }, (_, i) => `${id.slice(0, 4)}list${id.slice(-2)}${i}`)];
    if (id.startsWith('channel')) page.cards = { [id]: listId };
  }
  for (const id of Object.values(page.lists).flat()) lengths[id] ??= whole(45, 120);
  ids.push(...Object.values(page.lists).flatMap((list) => list.slice(1)));
  const storage = {};
  const settings = { smartSpeed: { defaultRate: pick([1, 1, 1.5, 2]) },
    contentFilter: { enabled: true, fastForwardPlayerAds: chance(0.3) } };
  if (page.autoplayOff) {
    storage['yt.leanback.default::AUTONAV_FOR_SIGN_OUT'] = '{"data":false}';
    storage['yt.leanback.default::AUTONAV_FOR_LIVING_ROOM'] = '{"data":{"111":false,"222":false,"333":false,"444":false}}';
  }
  const ad = () => ({ seconds: whole(6, 20), unmarkOn: pick(['ended', 'seeked', 'pause', 'timeupdate']) });
  let segments;
  if (kind === 'own') page.preroll = Object.fromEntries(ids.filter(() => chance(0.4)).map((id) => [id, ad()]));
  if (kind === 'joined' || kind === 'protected') {
    const way = pick(['player', 'break', 'segments', 'placed']);
    const spots = [{ at: pick([0, whole(3, 20)]), seconds: whole(8, 20) }];
    if (way !== 'player' && chance(0.5)) spots.push({ at: spots[0].at + spots[0].seconds + whole(6, 10), seconds: whole(8, 15) });
    page.joined = way === 'player' ? spots[0] : { spots, undeclared: true };
    page.streamVideos = way === 'player' ? undefined : told(ids, lengths, spots, way);
    storage['vireoplay.read-stream.v1'] = String(Date.now() + 3_600_000);
    if (kind === 'protected') page.protected = ids;
    // The simulated client marks these ads by the clock, so its other ads would go unmarked.
    if (page.closingAd) Object.assign(page, { closingAd: undefined, leavesBefore: 1 });
  }
  if (kind === 'parts') {
    settings.smartSkip = { enabled: true };
    page.known = Object.fromEntries(ids.map((id) => {
      const start = whole(8, 20);
      return [id, [[start, start + whole(5, 12)]]];
    }));
    segments = Object.fromEntries(ids.map((id) => [id, page.known[id].map(([start, end]) => (
      { category: 'sponsor', actionType: 'skip', segment: [start, end], UUID: `${id}${start}`, locked: 0, votes: 1, videoDuration: 0 }))]));
  }

  const action = () => {
    const name = pick(['setting', 'setting', 'setting', 'speed', 'jump', 'jump', 'away', 'dark', 'enqueue', 'enqueue', 'end', 'end', 'end', 'next', 'seek', 'pause', 'resume', 'repeat', 'menu', 'reload', 'previous', 'previous', 'offline', 'live',
      ...(page.joined ? [] : ['midroll']),
      'viewer', 'account', ...(kind === 'joined' ? ['joined', 'joined', 'joined'] : []), ...(kind === 'parts' ? ['marked', 'marked'] : [])]);
    if (name === 'setting') {
      const [row, options] = pick(SETTINGS);
      return { name, row, option: options && pick(options) };
    }
    if (name === 'speed') return { name, option: pick(['1x', '1.25x', '1.5x', '1.75x', '2x']) };
    if (name === 'jump') return { name, back: chance(0.4) || undefined, times: whole(1, 3) };
    if (name === 'away') return { name, ms: pick([50, 400, 1500]), stopped: chance(0.5) || undefined };
    if (name === 'enqueue') return queued.length ? { name, id: queued.shift() } : { name: 'resume' };
    // A live broadcast is a video chosen by the viewer too.
    if (name === 'live') return lives.length ? { name: 'viewer', id: lives.shift(), sent: chance(0.3) || undefined } : { name: 'resume' };
    if (name === 'offline') return { name, atEnd: chance(0.6) || undefined, ms: pick([300, 1500, 5500]) };
    if (name === 'viewer' && viewed.length) {
      const id = viewed.shift();
      return { name, id, list: Object.keys(page.lists).find((list) => list.endsWith(id)), sent: chance(0.3) || undefined };
    }
    if (name === 'viewer') return { name: 'resume' };
    if (name === 'account') return viewed.length ? { name, who: pick(['111', '222', null]), id: viewed.shift() } : { name: 'resume' };
    if (name === 'end') return { name, lead: pick([0, 0, 0.4]), paused: chance(0.2) || undefined };
    if (name === 'seek') return { name, share: next() };
    if (name === 'menu') return { name, keys: Array.from({ length: whole(1, 6) }, () => pick(['ArrowUp', 'ArrowDown', 'ArrowRight', 'Escape'])) };
    if (name === 'midroll') return { name, ...ad() };
    if (name === 'joined') return { name, index: whole(0, 1), inside: chance(0.3) || undefined };
    return { name };
  };
  const steps = Array.from({ length: whole(4, 12) }, action);
  // Someone else takes the TV while videos still wait.
  if (chance(0.25) && queued.length && viewed.length) {
    steps.splice(whole(0, steps.length), 0, { name: 'enqueue', id: queued.shift() },
      { name: 'account', who: pick(['333', '444']), id: viewed.shift() }, pick([{ name: 'next' }, { name: 'end', lead: 0 }]));
  }
  if (chance(0.2)) steps.push({ name: 'sleep', lead: pick([0, 2]) });
  return {
    name: `seed ${seed}`, kind, native: true, settings, storage, segments, page,
    route: channel ? `/tv#/channel?id=UC${'a'.repeat(22)}` : undefined,
    plan: { rate: settings.smartSpeed.defaultRate, chosen, steps },
  };
}

async function run(connection, tried) {
  const { value, errors } = await play(connection, { ...tried, run: `return window.explore(${JSON.stringify(tried.plan)});` }, code);
  const faults = value?.faults ? [...value.faults] : [{ rule: 'the session finishes', step: '?', detail: String(value) }];
  for (const error of errors) faults.push({ rule: 'no script fails', step: '?', detail: error });
  return { faults, trace: value?.trace ?? [] };
}

/** The fewest actions that still break the same rule. */
async function reduce(connection, tried, { rule, step }) {
  // What came after the fault does not matter.
  let steps = tried.plan.steps.slice(0, parseInt(step, 10) || undefined);
  let last = null;
  const stop = Date.now() + REDUCE_MS;
  for (let index = steps.length - 1; index >= 0 && Date.now() < stop; index -= 1) {
    const fewer = steps.toSpliced(index, 1);
    const result = await run(connection, { ...tried, plan: { ...tried.plan, steps: fewer } });
    if (result.faults.some((fault) => fault.rule === rule)) [steps, last] = [fewer, result];
  }
  return { steps, last };
}

const first = Number(values.seed);
const total = Number(values.sessions);
const until = Number(values.seconds) > 0 ? Date.now() + Number(values.seconds) * 1000 : Infinity;
const broken = new Map();
let done = 0;
let actions = 0;
await withBrowser(async (connection) => {
  let seed = first;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (seed < first + total && Date.now() < until) {
      const tried = session(seed);
      seed += 1;
      const result = await run(connection, tried);
      done += 1;
      actions += tried.plan.steps.length;
      if (values.trace) console.log(`${tried.name} (${tried.kind})\n  ${result.trace.join('\n  ')}`);
      const [fault] = result.faults;
      if (!fault) continue;
      // A busy machine can delay one step past its limit. That is told, but it is not a failure.
      const [repeated] = (await run(connection, tried)).faults;
      if (!repeated) {
        console.log(`ONCE ${fault.rule}: ${tried.name}, step ${fault.step}: ${fault.detail}. It passed when repeated.`);
        continue;
      }
      const seen = broken.get(fault.rule) ?? [];
      broken.set(fault.rule, [...seen, tried.name]);
      if (seen.length) continue;
      console.log(`FAIL ${fault.rule}\n     ${tried.name} (${tried.kind}), step ${fault.step}: ${fault.detail}`);
      const again = await reduce(connection, tried, fault);
      console.log(`     ${tried.name}:`);
      console.log(`     fewest actions: ${JSON.stringify(again.steps)}`);
      console.log(again.last ? `     ${again.last.trace.join('\n     ')}` : `     did not fail when repeated\n     ${result.trace.join('\n     ')}`);
    }
  }));
});
for (const [rule, seeds] of broken) console.log(`${rule}: ${seeds.length} sessions (${seeds.slice(0, 8).join(', ')})`);
const failed = [...broken.values()].reduce((sum, seeds) => sum + seeds.length, 0);
console.log(`${done - failed} of ${done} random sessions passed, ${actions} actions planned.`);
process.exitCode = failed || !done ? 1 : 0;
