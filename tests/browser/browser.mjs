// A real browser that opens the simulated TV client with the bundle of the APK. Shared by the written
// sessions (run-sessions.mjs) and the random ones (explore.mjs). Nothing reaches the network.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ORIGIN = 'https://www.youtube.com';

/** The parts of the native side that the menu reads and writes, on a 4K TV with HDR. */
const NATIVE = readFileSync(new URL('./native-bridge.js', import.meta.url), 'utf8');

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
  // What the scenario serves at an address, by a part of it: { status, type, etag, body }.
  const [, served] = Object.entries(scenario.serves ?? {}).find(([part]) => url.includes(part)) ?? [];
  if (served) return { type: 'application/json', ...served, body: typeof served.body === 'string' ? served.body : JSON.stringify(served.body ?? '') };
  if (url.includes('/api/skipSegments/')) {
    const found = Object.entries(scenario.segments ?? {}).map(([videoID, segments]) => ({ videoID, segments }));
    return { type: 'application/json', body: JSON.stringify(found) };
  }
  if (url.startsWith('https://i.ytimg.com/')) return { type: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="480"/>' };
  return null;
}

/** `covered` receives what the session ran of the bundle, as V8 reports it. */
export async function play({ send, listeners }, scenario, { bundle, page: hostPage, limitMs = 45_000, covered }) {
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
          requestId: params.requestId, responseCode: reply.status ?? 200, body: Buffer.from(reply.body).toString('base64'),
          responseHeaders: [
            { name: 'content-type', value: reply.type }, { name: 'access-control-allow-origin', value: '*' },
            ...(reply.etag ? [{ name: 'etag', value: reply.etag }, { name: 'access-control-expose-headers', value: 'etag' }] : [])],
        })
      : page('Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' })
    ).catch(() => undefined);
  });
  try {
    const settings = {
      schemaVersion: 6, contentFilter: { enabled: true }, ...scenario.settings,
    };
    // Most sessions represent an explicitly signed-out viewer. Scenarios can remove this key.
    const storage = { 'vireoplay.settings': JSON.stringify(settings),
      'yt.leanback.default::last-identity-used': JSON.stringify({ data: { identityType: 'GUEST' } }) };
    for (const [key, value] of Object.entries(scenario.storage ?? {})) {
      storage[key] = typeof value === 'function' ? value() : value;
    }
    const before = `window.scenario = ${JSON.stringify({ hurry: scenario.hurry, ...scenario.page })};
      ${scenario.native ? NATIVE : ''}
      for (const [key, value] of Object.entries(${JSON.stringify(storage)})) {
        if (value !== null) localStorage.setItem(key, value);
      }`;
    await page('Page.enable');
    await page('Runtime.enable');
    if (covered) {
      await page('Profiler.enable');
      await page('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    }
    await page('Fetch.enable', { patterns: [{ urlPattern: 'http*' }] });
    // The bundle goes first, as in the app, where it is registered at document start.
    await page('Page.addScriptToEvaluateOnNewDocument', { source: `if (location.origin === '${ORIGIN}') {${before}}` });
    const source = `${bundle}\n//# sourceURL=vireoplay-bundle.js`;
    if (!scenario.late) await page('Page.addScriptToEvaluateOnNewDocument', { source });
    await page('Page.addScriptToEvaluateOnNewDocument', { source: `if (location.origin === '${ORIGIN}') {${hostPage}}\n//# sourceURL=host-page.js` });
    await page('Page.navigate', { url: ORIGIN + (scenario.route ?? '/tv#/watch?v=requested00') });
    if (scenario.late) {
      // The native side can also add the bundle to a page that has loaded.
      await page('Runtime.evaluate', { expression: 'new Promise((done) => { const wait = () => (window.host?.video() ? done() : setTimeout(wait, 10)); wait(); })', awaitPromise: true });
      await page('Runtime.evaluate', { expression: source });
    }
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
        const value = await (async () => { ${scenario.run} })();
        return { value, rows: host.log.rows, used: [...host.log.used], called: [...new Set((window.tv?.calls ?? []).map(([name]) => name))],
          options: [...new Set((window.tv?.calls ?? []).filter(([name]) => name === 'setResponseOptions').flatMap(([, list]) => list.split(',')))] };
      })()`,
      awaitPromise: true, returnByValue: true,
    });
    const result = await Promise.race([run, new Promise((resolve) => {
      setTimeout(() => resolve({ result: { value: { value: 'did not finish' } } }), limitMs).unref();
    })]);
    if (result.exceptionDetails) errors.push(result.exceptionDetails.exception?.description ?? 'failed');
    if (covered) {
      const scripts = (await page('Profiler.takePreciseCoverage')).result;
      for (const { url, functions } of scripts) if (url === 'vireoplay-bundle.js') covered(functions);
    }
    return { ...result.result.value, errors };
  } finally {
    clearTimeout(offline);
    listeners.delete(sessionId);
    await send('Target.disposeBrowserContext', { browserContextId }).catch(() => undefined);
  }
}

/** Runs `work` with a browser of its own, and leaves nothing behind. */
export async function withBrowser(work) {
  const profile = mkdtempSync(path.join(tmpdir(), 'vireoplay-sessions-'));
  const connection = await connect(profile);
  try {
    return await work(connection);
  } finally {
    await connection.close();
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // A browser process still closing holds its files; they are in the temporary folder.
    }
  }
}
