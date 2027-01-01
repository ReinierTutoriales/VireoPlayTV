// Checks that the simulated sessions use everything the app has, so that a function added to the app
// and left out of the simulator fails. Nothing here is a list to keep by hand but the exceptions:
// the rows and options come from the menu, the commands and native calls from the sources, and the
// functions from the bundle.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Coverage } from './coverage.mjs';
import { WITHOUT_SESSION } from './without-session.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');
const all = (text, pattern) => [...text.matchAll(pattern)].map(([, name]) => name);
/** The body of a declaration, from `start` to the first line that closes it. */
const body = (text, start) => {
  const from = text.indexOf(start);
  if (from < 0) throw new Error(`The audit no longer finds "${start}"`);
  return text.slice(from, text.indexOf('\n}', from));
};

export class Audit {
  constructor(bundleFile) {
    this.used = new Set();
    this.called = new Set();
    this.options = new Set();
    this.rows = [];
    this.coverage = existsSync(`${bundleFile}.map`) ? new Coverage(bundleFile) : null;
  }

  get covered() {
    return this.coverage ? (functions) => this.coverage.add(functions) : undefined;
  }

  add({ used = [], called = [], options = [], rows = [] }) {
    for (const item of used) this.used.add(item);
    for (const item of called) this.called.add(item);
    // An empty list clears the native settings. It is not an additional filter option.
    for (const item of options) if (item) this.options.add(item.split('=', 1)[0]);
    if (rows.length > this.rows.length) this.rows = rows;
  }

  /** What the app has and no session used, one line each. */
  missing() {
    const lines = [];
    if (this.rows.length < 90) lines.push(`the menu gave only ${this.rows.length} rows`);
    for (const { id, segments, choices } of this.rows) {
      if (!this.used.has(id)) lines.push(`menu row ${id}`);
      else {
        segments.forEach((text, index) => {
          if (!this.used.has(`${id}#${index}`)) lines.push(`option ${text} of ${id}`);
        });
        if (!segments.length) for (const value of choices) if (!this.used.has(`${id}=${value}`)) lines.push(`option ${value} of ${id}`);
      }
    }
    const document = read('core/runtime/tv-document.ts');
    for (const name of all(body(document, 'VireoPlayNativeBridge?: {'), /^ {4}(\w+)\?:/gm)) {
      if (!this.called.has(name)) lines.push(`native call ${name}`);
    }
    const names = body(read('modules/content/response-options.ts'), 'RESPONSE_OPTION_NAMES = [').split('] as const')[0];
    const constants = { STREAM_START_OPTION: 'ads.block-stream-start', ADS_SEEN_OPTION: 'ads.seen-marked', READ_STREAM_OPTION: 'ads.read-stream' };
    const declared = new Set([...all(names, /'([\w.-]+)'/g), ...all(names, /^ {2}(\w+),/gm).map((constant) => constants[constant] ?? constant)]);
    for (const name of declared) if (!this.options.has(name)) lines.push(`filter option ${name}`);
    for (const name of this.options) if (!declared.has(name)) lines.push(`undeclared filter option ${name}`);
    if (!this.coverage) return [...lines, 'the functions were not looked at: build the bundle with --map (npm run test:sessions)'];
    const needed = new Set();
    for (const { file, line, name, text, ran } of this.coverage.list()) {
      if (ran) continue;
      const reason = WITHOUT_SESSION.find(({ file: where, text: what }) => file.endsWith(where) && text.includes(what));
      if (reason) needed.add(reason);
      else lines.push(`function ${file}:${line} ${name}: ${text.slice(0, 100)}`);
    }
    for (const entry of WITHOUT_SESSION) {
      if (!needed.has(entry)) lines.push(`without-session.mjs names ${entry.file} "${entry.text}", which a session uses or is no longer in the app`);
    }
    return lines;
  }

  summary() {
    const options = this.rows.reduce((sum, { segments, choices }) => sum + (segments.length || choices.length), 0);
    const functions = this.coverage?.list() ?? [];
    return `Used by the sessions: ${this.rows.length} rows of the menu with ${options} options, ${this.called.size} native calls, ` +
      `${this.options.size} filter options and ${functions.filter(({ ran }) => ran).length} of ${functions.length} functions; ` +
      `${WITHOUT_SESSION.length} have their reason in without-session.mjs.`;
  }
}
