#!/usr/bin/env node
// Plays whole sessions in a real browser with the bundle that ships in the APK, so that the order
// of the media events is the browser's own and not one a test wrote down.
// Usage: node tests/browser/run-sessions.mjs [--bundle <file>] [--only <text>] [--stream-reader <file>]
// A scenario with `stream` lists the videos its stream carries, as [id, seconds], and the ad breaks
// the server marks in it, as { at, seconds }. With --stream-reader (built by
// tooling/test-embedded-ads.sh) that stream is written out as bytes and read by the native filter;
// otherwise the page gets what the filter would answer.
// The browser is CHROME_BIN, or the Chrome or Chromium installed here. Nothing reaches the network.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { scenarios } from './scenarios.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const ORIGIN = 'https://www.youtube.com';
const PARALLEL = 6;
const LIMIT_MS = 45_000;

const { values } = parseArgs({ options: {
  bundle: { type: 'string', default: path.join(ROOT, 'dist/modules/vireoplay-modules.js') },
  only: { type: 'string', default: '' },
  'stream-reader': { type: 'string', default: '' },
} });
const bundle = readFileSync(values.bundle, 'utf8');
const hostPage = readFileSync(path.join(import.meta.dirname, 'host-page.js'), 'utf8');

/** The parts of the native side that the menu reads and writes, on a 4K TV with HDR. */
const NATIVE = `{
  let blocks = true;
  const facts = { appVersion: '1.2.3', abi: 'armeabi-v7a', sdkInt: 34, supportsHdr: true, pictureInPicture: true,
    hardwareVideoCodecs: ['av1', 'vp9'], displayMode: { width: 3840, height: 2160 } };
  window.VireoPlayNativeBridge = {
    getDeviceCapabilitiesJson: () => JSON.stringify(facts),
    isContentEngineEnabled: () => blocks,
    setContentEngineEnabled: (on) => { blocks = on; return true; },
    getContentEngineGeneration: () => 2,
    setResponseOptions: (list) => { window.nativeOptions = list; return true; },
    // The filter reads a stream only when it is asked to.
    getContentEngineCounters: () => JSON.stringify({ requestsExamined: 1234, requestsBlocked: 56, streamWaitsCapped: 7,
      ...(window.nativeOptions?.split(',').includes('ads.read-stream') ? { streamVideos: window.scenario.streamVideos } : {}) }),
  };
}`;

function varint(value) {
  const bytes = [];
  for (let left = value; ; left = Math.floor(left / 128)) {
    if (left < 128) return [...bytes, left];
    bytes.push((left % 128) + 128);
  }
}

/** A mark of the server (part 69): an ad break that starts, its length and its place in 90 kHz ticks. */
function breakMark({ at, seconds }) {
  const field = (number, payload) => Buffer.concat([Buffer.from([number * 8 + 2, payload.length]), payload]);
  const length = Buffer.alloc(8);
  length.writeDoubleLE(seconds);
  const cue = Buffer.concat([Buffer.from([8, 1, 16, 1, 25]), length, field(6, Buffer.from(`break-${at}`))]);
  const range = Buffer.from([8, ...varint(at * 90_000), 24, ...varint(90_000)]);
  return field(1, Buffer.concat([field(1, cue), field(4, range)]));
}

/** Where the server places one ad (part 71), told from its first five seconds. */
function adPlace({ playback, at, seconds }) {
  const field = (number, payload) => Buffer.concat([Buffer.from([number * 8 + 2, ...varint(payload.length)]), payload]);
  const range = (start, length) => Buffer.from([8, ...varint(start * 1000), 16, ...varint(length * 1000), 24, ...varint(1000)]);
  const ad = Buffer.concat([field(2, range(at, 5)), field(5, Buffer.from(playback)), field(7, range(0, 5)), Buffer.from([64, ...varint(seconds * 1000)])]);
  return Buffer.concat([field(1, field(1, ad)), Buffer.from([16, 2])]);
}

/**
 * A response as the server sends it: each video described (part 42), then its media (20, 21, 22).
 * A marked break comes as its cue point alone, because its ads are segments of the video.
 */
function streamBytes(entries) {
  const part = (type, payload) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(payload.length);
    return Buffer.concat([Buffer.from([type, 0xf0]), size, payload]);
  };
  const describe = ([id, seconds]) => [
    part(42, Buffer.from([10, id.length, ...Buffer.from(id), 24, ...varint(seconds * 1000)])),
    part(20, Buffer.from([8, 0, 18, id.length, ...Buffer.from(id)])),
    // Media that looks like descriptions must not be read as one.
    part(21, Buffer.alloc(300_000, part(42, Buffer.from([10, 1, 65, 24, 1])))),
    part(22, Buffer.from([0])),
  ];
  const element = (id, payload) => {
    const size = Buffer.alloc(2);
    size.writeUInt16BE(0x4000 + payload.length);
    return Buffer.concat([Buffer.from(id), size, payload]);
  };
  // What a segment says of itself, before its media: in MP4 an event, in WebM a tag.
  const segmentBytes = (text, webm) => {
    const scheme = 'http://youtube.com/streaming/metadata/segment/102015';
    if (webm) {
      const tag = Buffer.concat([element([0x45, 0xa3], Buffer.from(scheme)), element([0x44, 0x87], Buffer.from(text))]);
      return Buffer.concat([element([0x1a, 0x45, 0xdf, 0xa3], Buffer.from([0x42, 0x86, 0x81, 1])),
        Buffer.from([0x18, 0x53, 0x80, 0x67, 1, 255, 255, 255, 255, 255, 255, 255]),
        element([0x12, 0x54, 0xc3, 0x67], element([0x73, 0x73], element([0x67, 0xc8], tag))),
        element([0x1f, 0x43, 0xb6, 0x75], Buffer.alloc(9000, 0x44))]);
    }
    const body = Buffer.concat([Buffer.alloc(4), Buffer.from(`${scheme}\0\0`), Buffer.from([0, 0, 3, 232]), Buffer.alloc(12), Buffer.from(text)]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length + 8);
    return Buffer.concat([size, Buffer.from('emsg'), body, Buffer.from([0, 0, 0, 8]), Buffer.from('moof')]);
  };
  // `pieces` are the videos a segment holds in order, as [id, seconds, seconds of it before].
  const segment = ({ title, pieces, at, seconds, webm }) => {
    const list = (name, values) => `${name}: ${values.map((value) => `${value},`).join('')}\r\n`;
    const data = segmentBytes([list('Stitched-Video-Id', pieces.map(([id]) => id)),
      list('Stitched-Video-Duration-Us', pieces.map(([, length]) => length * 1e6)),
      list('Stitched-Video-Start-Time-Within-Ad-Us', pieces.map(([, , before]) => before * 1e6)), '\r\n'].join(''), webm);
    return [
      part(20, Buffer.from([8, 3, 18, title.length, ...Buffer.from(title), 88, ...varint(at * 1000), 96, ...varint(seconds * 1000), 112, ...varint(data.length)])),
      part(21, Buffer.from([3, ...data])), part(22, Buffer.from([3])),
    ];
  };
  const entryParts = (entry) => {
    if (Array.isArray(entry)) return describe(entry);
    if (entry.pieces) return segment(entry);
    return [entry.playback ? part(71, adPlace(entry)) : part(69, breakMark(entry))];
  };
  return Buffer.concat(entries.flatMap(entryParts));
}

function streamVideos(entries, simulated) {
  if (!entries) return undefined;
  if (!values['stream-reader']) {
    if (simulated) return simulated;
    return entries.map((entry) => (Array.isArray(entry) ? `${entry[0]}:${entry[1] * 1000}:0:1`
      : `+${entry.at * 1000}:${entry.seconds * 1000}:0:1`)).join(',');
  }
  return execFileSync(values['stream-reader'], [path.join(ROOT, 'engine/content-filter/lists/default-rules.txt')],
    { input: streamBytes(entries), encoding: 'utf8' });
}

function findBrowser() {
  const candidates = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium',
    '/usr/bin/chromium-browser', '/opt/pw-browsers/chromium'];
  const found = candidates.find((file) => file && existsSync(file));
  if (!found) throw new Error('No Chrome or Chromium found; set CHROME_BIN');
  return found;
}

/** One DevTools connection, shared by every page. */
async function connect(profile) {
  const browser = spawn(findBrowser(), [
    '--headless=new', '--no-sandbox', '--no-first-run', '--disable-gpu', '--mute-audio',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--autoplay-policy=no-user-gesture-required', '--disable-background-networking', '--no-proxy-server',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  const address = await new Promise((resolve, reject) => {
    let output = '';
    browser.stderr.on('data', (chunk) => {
      output += chunk;
      const match = /listening on (ws:\S+)/.exec(output);
      if (match) resolve(match[1]);
    });
    browser.once('error', reject);
    browser.once('exit', () => reject(new Error(`The browser closed:\n${output}`)));
  });
  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const waiting = new Map();
  const listeners = new Map();
  let lastId = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id === undefined) {
      listeners.get(message.sessionId)?.(message.method, message.params);
      return;
    }
    const { resolve, reject } = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  const send = (method, params = {}, sessionId = undefined) => new Promise((resolve, reject) => {
    lastId += 1;
    waiting.set(lastId, { resolve, reject });
    socket.send(JSON.stringify({ id: lastId, method, params, sessionId }));
  });
  return { send, listeners, close: async () => {
    const gone = new Promise((resolve) => { browser.once('exit', resolve); });
    socket.close();
    browser.kill();
    await gone;
  } };
}

/** Everything the page asks for is answered here. */
function answer(url, scenario) {
  if (url.startsWith(`${ORIGIN}/tv`)) {
    return { type: 'text/html', body: '<!doctype html><html><head></head><body></body></html>' };
  }
  if (url.includes('/api/skipSegments/')) {
    const found = Object.entries(scenario.segments ?? {}).map(([videoID, segments]) => ({ videoID, segments }));
    return { type: 'application/json', body: JSON.stringify(found) };
  }
  return null;
}

async function play({ send, listeners }, scenario) {
  const { browserContextId } = await send('Target.createBrowserContext');
  const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  const errors = [];
  let offline;
  listeners.set(sessionId, (method, params) => {
    if (method === 'Runtime.exceptionThrown') {
      errors.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    }
    if (method !== 'Fetch.requestPaused') return;
    const reply = answer(params.request.url, scenario);
    void (reply
      ? page('Fetch.fulfillRequest', {
          requestId: params.requestId, responseCode: 200, body: Buffer.from(reply.body).toString('base64'),
          responseHeaders: [
            { name: 'content-type', value: reply.type }, { name: 'access-control-allow-origin', value: '*' }],
        })
      : page('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' })
    ).catch(() => undefined);
  });
  try {
    const settings = {
      schemaVersion: 6, contentFilter: { enabled: true }, ...scenario.settings,
    };
    const storage = { 'vireoplay.settings': JSON.stringify(settings) };
    for (const [key, value] of Object.entries(scenario.storage ?? {})) {
      storage[key] = typeof value === 'function' ? value() : value;
    }
    const before = `window.scenario = ${JSON.stringify({ ...scenario.page, streamVideos: streamVideos(scenario.stream, scenario.simulatedStream) })};
      ${scenario.native ? NATIVE : ''}
      for (const [key, value] of Object.entries(${JSON.stringify(storage)})) localStorage.setItem(key, value);`;
    await page('Page.enable');
    await page('Runtime.enable');
    await page('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] });
    // The bundle goes first, as in the app, where it is registered at document start.
    await page('Page.addScriptToEvaluateOnNewDocument', { source: `if (location.origin === '${ORIGIN}') {${before}}` });
    await page('Page.addScriptToEvaluateOnNewDocument', { source: bundle });
    await page('Page.addScriptToEvaluateOnNewDocument', { source: `if (location.origin === '${ORIGIN}') {${hostPage}}` });
    await page('Page.navigate', { url: ORIGIN + (scenario.route ?? '/tv#/watch?v=requested00') });
    if (scenario.offlineAfterMs) {
      offline = setTimeout(() => {
        void page('Network.emulateNetworkConditions', {
          offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
        }).catch(() => undefined);
      }, scenario.offlineAfterMs);
    }
    const run = page('Runtime.evaluate', {
      expression: `(async () => {
        while (!window.host || document.readyState !== 'complete') await new Promise((r) => { setTimeout(r, 10); });
        await host.until(() => host.video());
        await host.wait(150);
        ${scenario.run}
      })()`,
      awaitPromise: true, returnByValue: true,
    });
    const result = await Promise.race([run, new Promise((resolve) => {
      setTimeout(() => resolve({ result: { value: 'did not finish' } }), LIMIT_MS).unref();
    })]);
    if (result.exceptionDetails) errors.push(result.exceptionDetails.exception?.description ?? 'failed');
    return { value: result.result.value, errors };
  } finally {
    clearTimeout(offline);
    listeners.delete(sessionId);
    await send('Target.disposeBrowserContext', { browserContextId }).catch(() => undefined);
  }
}

const chosen = scenarios.filter(({ name }) => name.includes(values.only))
  .sort((a, b) => Number(b.slow ?? false) - Number(a.slow ?? false));
const profile = mkdtempSync(path.join(tmpdir(), 'vireoplay-sessions-'));
const connection = await connect(profile);
let failures = 0;
try {
  const queue = [...chosen];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let scenario = queue.shift(); scenario; scenario = queue.shift()) {
      const { value, errors } = await play(connection, scenario);
      const passed = errors.length === 0 && isDeepStrictEqual(value, scenario.expect);
      if (!passed) failures += 1;
      console.log(`${passed ? 'ok  ' : 'FAIL'} ${scenario.name}`);
      if (!passed) {
        console.log(`     expected ${JSON.stringify(scenario.expect)}\n     got      ${JSON.stringify(value)}`);
        for (const error of errors) console.log(`     ${error}`);
      }
    }
  }));
} finally {
  await connection.close();
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // A browser process still closing holds its files; they are in the temporary folder.
  }
}
console.log(`${chosen.length - failures} of ${chosen.length} sessions passed.`);
process.exitCode = failures || !chosen.length ? 1 : 0;
