import { fileSource } from './task-text.mjs';
import { CODE_LIMITS } from '../extension/core/code-changes.js';

const { lines: MAX_LINES, bytes: MAX_BYTES, files: MAX_FILES, total: MAX_TOTAL } = CODE_LIMITS;
const MAX_PARSE_LINES = 4096, MAX_PARSE_CHARS = 256 * 1024, MAX_PATCH_FILES = 128;
const LIMIT = Symbol('limit');
const size = value => Buffer.byteLength(JSON.stringify(value));
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const lineNumber = n => Number.isSafeInteger(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER - MAX_PARSE_LINES;
const pathKey = s => typeof s === 'string' && s.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
const absolute = s => /^(?:[a-z]:)?\//i.test(s);
const matches = (a, b) => a && b && (a === b || !absolute(a) && absolute(b) && b.endsWith('/' + a));

function split(text) {
  if (typeof text !== 'string') return;
  if (text.length > MAX_PARSE_CHARS) return LIMIT;
  const lines = text.split(/\r?\n/, MAX_PARSE_LINES + 1);
  if (lines.length > MAX_PARSE_LINES) return LIMIT;
  if (!lines.at(-1)) lines.pop();
  return lines;
}

function addition(text) {
  if (typeof text !== 'string') return;
  const lines = text.slice(0, MAX_BYTES + 1).split(/\r?\n/, MAX_LINES + 2);
  if (!lines.at(-1)) lines.pop();
  return [{ oldStart: 0, newStart: 1, lines: lines.map(s => '+' + s) }];
}

function unified(text) {
  const lines = split(text);
  if (!lines || lines === LIMIT) return lines;
  const hunks = [];
  for (const line of lines) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(line);
    if (header) {
      hunks.push({ oldStart: +header[1], oldLines: +(header[2] ?? 1), newStart: +header[3], newLines: +(header[4] ?? 1), lines: [] });
    } else if (hunks.length) hunks.at(-1).lines.push(line);
    else return;
  }
  return hunks;
}

function* context({ oldStart, newStart }, lines) {
  let offset = 0;
  for (let i = 0; i < lines.length;) {
    if (lines[i][0] === ' ') { i++; continue; }
    const start = Math.max(0, i - 2);
    while (offset < start) {
      const mark = lines[offset++][0];
      if (mark !== '+' && lineNumber(oldStart)) oldStart++;
      if (mark !== '-' && lineNumber(newStart)) newStart++;
    }
    let last = i;
    while (++i < lines.length && i <= last + 5) if (lines[i][0] !== ' ') last = i;
    yield { ...(lineNumber(oldStart) && { oldStart }), ...(lineNumber(newStart) && { newStart }), lines: lines.slice(start, last + 3) };
  }
}

function hunksOf(patch) {
  if (!Array.isArray(patch)) return;
  if (patch.length > MAX_PARSE_LINES) return LIMIT;
  const hunks = [];
  let count = 0, chars = 0;
  for (const h of patch) {
    if (!Array.isArray(h?.lines)) return;
    count += h.lines.length;
    if (count > MAX_PARSE_LINES) return LIMIT;
    const lines = [];
    let old = 0, added = 0;
    for (const s of h.lines) {
      if (s === '\\ No newline at end of file') continue;
      if (typeof s !== 'string') return;
      chars += s.length;
      if (chars > MAX_PARSE_CHARS) return LIMIT;
      const line = s.replace(/\r$/, '');
      if (!/^[ +\-]/.test(line) || /[\0\r\n\u2028\u2029]/.test(line)) return;
      if (line[0] !== '+') old++;
      if (line[0] !== '-') added++;
      lines.push(line);
    }
    if (h.oldLines != null && h.oldLines !== old || h.newLines != null && h.newLines !== added) return;
    for (const part of context(h, lines)) hunks.push(part);
  }
  return hunks;
}

function change(op, paths, patch) {
  const files = paths.map(fileSource);
  if (files.some(f => !f)) return { file: 'Sensitive file', op, hunks: [], hidden: 'sensitive' };
  const out = { file: files.at(-1).value, op, hunks: [] };
  const raw = patch();
  const hunks = raw === LIMIT ? LIMIT : hunksOf(raw);
  const clipped = () => ({ ...out, ...(!out.hunks.length && { hidden: 'limit' }), truncated: true });
  if (hunks === LIMIT) return clipped();
  if (!hunks?.length) return { ...out, hidden: 'unavailable' };
  let bytes = size({ ...out, truncated: true }), count = 0;
  for (const h of hunks) {
    const part = { ...h, lines: [] };
    bytes += size(part) + Number(out.hunks.length > 0);
    let changed = false;
    for (const line of h.lines) {
      bytes += size(line) + Number(part.lines.length > 0);
      if (++count > MAX_LINES || bytes > MAX_BYTES) return clipped();
      part.lines.push(line);
      if (!changed && line[0] !== ' ') { changed = true; out.hunks.push(part); }
    }
  }
  return out;
}

function* claude({ name, input }, result) {
  if (!object(input) || !object(result) || result.userModified !== undefined && result.userModified !== false ||
      !matches(pathKey(input.file_path), pathKey(result.filePath))) return;
  const paths = [input.file_path, result.filePath];
  if (name === 'Edit') {
    if (typeof input.old_string !== 'string' || typeof input.new_string !== 'string' || result.type != null && result.type !== 'update' ||
        result.oldString !== undefined && result.oldString !== input.old_string ||
        result.newString !== undefined && result.newString !== input.new_string ||
        result.replaceAll !== undefined && result.replaceAll !== (input.replace_all ?? false)) return;
    yield change('update', paths, () => result.structuredPatch);
  } else if (name === 'Write' && typeof input.content === 'string' && input.content === result.content) {
    if (result.type === 'create') yield change('add', paths, () => addition(result.content));
    if (result.type === 'update') yield change('update', paths, () => result.structuredPatch);
  }
}

function patchFiles(text) {
  const lines = split(text);
  if (lines === LIMIT) return LIMIT;
  if (!lines || lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch') return;
  const files = [];
  let file;
  for (const line of lines) {
    const header = /^\*\*\* (Update|Delete|Add) File: (.+)$/.exec(line);
    if (header) {
      if (files.length >= MAX_PATCH_FILES) return LIMIT;
      file = { type: header[1].toLowerCase(), path: header[2], key: pathKey(header[2]) };
      if (file.type === 'add') file.added = [];
      files.push(file);
    } else if (file?.type === 'add') {
      if (!line.startsWith('+')) return;
      file.added.push(line.slice(1));
    } else if (line.startsWith('*** Move to: ') && file?.type === 'update' && !file.move && !file.body) {
      file.move = line.slice('*** Move to: '.length);
      if (!file.move) return;
    } else {
      if (file?.type !== 'update' || line && !/^(?:[ +\-]|@@|\*\*\* End of File$)/.test(line)) return;
      file.body = true;
    }
  }
  return files;
}

function* codex({ input }, { changes }) {
  if (!object(changes)) return;
  const files = patchFiles(input);
  if (files === LIMIT) { yield LIMIT; return; }
  if (!files?.length) return;
  const keys = Object.keys(changes);
  if (keys.length !== files.length) return;
  const paths = keys.map(path => ({ path, key: pathKey(path) }));
  const used = new Set();
  for (const file of files) {
    const found = paths.filter(p => matches(file.key, p.key));
    if (found.length !== 1 || used.has(found[0])) return;
    used.add(found[0]);
    file.actual = found[0].path;
    const data = changes[file.actual];
    if (data?.type !== file.type || (file.move || data.move_path != null) && !matches(pathKey(file.move), pathKey(data.move_path))) return;
    if (file.added) {
      const expected = file.added.join('\n'), content = typeof data.content === 'string' && data.content.replace(/\r\n/g, '\n');
      if (content !== expected && content !== expected + '\n') return;
    }
  }
  for (const file of files) {
    const data = changes[file.actual], paths = [file.path, file.actual];
    if (file.move) paths.push(file.move, data.move_path);
    yield change(file.move ? 'move' : file.type, paths, () => file.type === 'add' ? addition(data.content) :
      file.type === 'update' ? unified(data.unified_diff) : undefined);
  }
}

export function changeBudget() {
  let bytes = 2, count = 0, full = false;
  return {
    truncated: false,
    *take({ input, receipt }) {
      if (full || count >= MAX_FILES) { this.truncated = true; return; }
      for (const change of input.name === 'apply_patch' ? codex(input, receipt) : claude(input, receipt)) {
        if (change === LIMIT) { this.truncated = true; return; }
        bytes += size(change) + Number(count > 0);
        if (count >= MAX_FILES || bytes > MAX_TOTAL) { this.truncated = full = true; return; }
        if (change.truncated) this.truncated = true;
        count++;
        yield change;
      }
    },
  };
}
