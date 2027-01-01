#!/usr/bin/env node
// Plays whole sessions in a real browser with the bundle that ships in the APK, so that the order
// of the media events is the browser's own and not one a test wrote down.
// Usage: node tests/browser/run-sessions.mjs [--bundle <file>] [--only <text>] [--stream-reader <file>]
// A scenario with `stream` lists the videos its stream carries, as [id, seconds], and the ad breaks
// the server marks in it, as { at, seconds }. With --stream-reader (built by
// tooling/test-embedded-ads.sh) that stream is written out as bytes and read by the native filter;
// otherwise the page gets what the filter would answer.
// The browser is CHROME_BIN, or the Chrome or Chromium installed here. Nothing reaches the network.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { Audit } from './audit.mjs';
import { play, withBrowser } from './browser.mjs';
import { functions } from './function-scenarios.mjs';
import { scenarios } from './scenarios.mjs';
import { system } from './system-scenarios.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const BUNDLE = path.join(ROOT, 'dist/modules/vireoplay-modules.js');
// Under heavy contention even a healthy first frame can miss a simulated timeout.
const PARALLEL = Math.min(9, 2 * availableParallelism());

const { values } = parseArgs({ options: {
  bundle: { type: 'string', default: BUNDLE },
  only: { type: 'string', default: '' },
  'stream-reader': { type: 'string', default: '' },
} });
const bundle = readFileSync(values.bundle, 'utf8');
// Told only when every session ran on the bundle of these sources.
const audit = values.only || values['stream-reader'] || values.bundle !== BUNDLE ? null : new Audit(values.bundle);
const hostPage = readFileSync(path.join(import.meta.dirname, 'host-page.js'), 'utf8');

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

const chosen = [...scenarios, ...functions, ...system].filter(({ name }) => name.includes(values.only))
  .sort((a, b) => Number(b.slow ?? false) - Number(a.slow ?? false));
let failures = 0;
await withBrowser(async (connection) => {
  const queue = [...chosen];
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let scenario = queue.shift(); scenario; scenario = queue.shift()) {
      const page = { ...scenario.page, streamVideos: streamVideos(scenario.stream, scenario.simulatedStream) };
      const result = await play(connection, { ...scenario, page }, { bundle, page: hostPage, covered: audit?.covered });
      const { value, errors } = result;
      audit?.add(result);
      const passed = errors.length === 0 && isDeepStrictEqual(value, scenario.expect);
      if (!passed) failures += 1;
      console.log(`${passed ? 'ok  ' : 'FAIL'} ${scenario.name}`);
      if (!passed) {
        console.log(`     expected ${JSON.stringify(scenario.expect)}\n     got      ${JSON.stringify(value)}`);
        for (const error of errors) console.log(`     ${error}`);
      }
    }
  }));
});
const missing = audit?.missing() ?? [];
for (const line of missing) console.log(`NOT SIMULATED ${line}`);
if (audit) console.log(audit.summary());
console.log(`${chosen.length - failures} of ${chosen.length} sessions passed.`);
process.exitCode = failures || missing.length || !chosen.length ? 1 : 0;
