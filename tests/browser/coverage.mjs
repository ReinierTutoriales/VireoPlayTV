// Which functions of the app a browser session ran, told by V8 and named by the bundle's source map.
import { readFileSync } from 'node:fs';
import { SourceMap } from 'node:module';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** `text` as the start of a function: `name(`, `const name = (` or `get name(`. */
function nameIn(text) {
  return /(?:function\s+|(?:get|set)\s+)([\w$#]+)\s*[(<]/.exec(text)?.[1] ??
    /(?:const|let|readonly|private|public|protected)\s+(?:static\s+)?(?:readonly\s+)?(?:async\s+)?([\w$#]+)[^=(<]*(?:=|\(|<)/.exec(text)?.[1] ??
    /^\s*(?:async\s+)?['"]?([\w$.#-]+)['"]?\s*[:(]/.exec(text)?.[1] ?? '';
}

export class Coverage {
  constructor(bundleFile) {
    this.bundle = readFileSync(bundleFile, 'utf8');
    this.map = new SourceMap(JSON.parse(readFileSync(`${bundleFile}.map`, 'utf8')));
    this.folder = path.dirname(bundleFile);
    this.lineStarts = [0];
    for (let at = this.bundle.indexOf('\n'); at >= 0; at = this.bundle.indexOf('\n', at + 1)) this.lineStarts.push(at + 1);
    this.sources = new Map();
    /** Start of each function in the bundle, with whether any session ran it. */
    this.functions = new Map();
    /** Parts inside functions that ran, with whether any session ran them. */
    this.blocks = new Map();
  }

  add(functions) {
    for (const { ranges, functionName } of functions) {
      const [whole, ...inner] = ranges;
      if (whole.startOffset === 0) continue; // The script itself.
      const known = this.functions.get(whole.startOffset);
      this.functions.set(whole.startOffset, { end: whole.endOffset, name: functionName, ran: known?.ran || whole.count > 0 });
      if (whole.count === 0) continue;
      const missed = inner.filter(({ count }) => count === 0).map(({ startOffset, endOffset }) => `${startOffset}-${endOffset}`);
      const before = this.blocks.get(whole.startOffset);
      this.blocks.set(whole.startOffset, before ? before.filter((part) => missed.includes(part)) : missed);
    }
  }

  place(offset) {
    const line = this.lineStarts.findLastIndex((start) => start <= offset);
    const entry = this.map.findEntry(line, offset - this.lineStarts[line]);
    if (!entry.originalSource) return null;
    const file = path.relative(ROOT, path.resolve(this.folder, entry.originalSource));
    if (!this.sources.has(file)) this.sources.set(file, readFileSync(path.join(ROOT, file), 'utf8').split('\n'));
    const text = this.sources.get(file)[entry.originalLine];
    return { file, line: entry.originalLine + 1, text: text.trim(), name: nameIn(text) };
  }

  /** Every function, by its place in the sources. */
  list() {
    const byPlace = new Map();
    for (const [start, { end, ran }] of this.functions) {
      const place = this.place(start);
      // The names the bundle exports, and functions that do nothing or give back what they got.
      if (!place || place.text.startsWith('import ') || /^(?:\(\w*\)|\w+)=>(?:\{\}|void 0|!0|!1|null|\w+)$/.test(this.bundle.slice(start, end))) continue;
      const key = `${place.file}:${place.line}:${place.name}`;
      byPlace.set(key, { ...place, ran: ran || (byPlace.get(key)?.ran ?? false) });
    }
    return [...byPlace.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  }

  /** Lines inside functions that ran where some branch never did. */
  missedBranches() {
    return [...this.blocks.values()].flat().map((part) => this.place(Number(part.split('-')[0])))
      .filter(Boolean).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  }
}
