// Crash-safe recordings, what a live recording writes to IndexedDB (a measurement, not a pass/fail suite).
//   node tests/e2e/crash-safe-idb-cost.mjs      ABX_IDB=leveldb for the LevelDB backend, ABX_EXT=<dir>/extension
//   for another tree, ABX_SECONDS=<n> for the length of the recording (default 60)
//   ABX_ROUNDS=<n>: instead, n recordings one after another with the folder listed after each, to see when
//   LevelDB turns its log into a table, then the folder after every recording is deleted
// Four long pages recorded together and scrolled in turn, the way an agent task goes. Every write the worker makes
// to any of its IndexedDB databases is counted by store (rows, bytes of the values, bytes of them that are binary),
// and the files of the profile's IndexedDB folder are listed while live, once sealed, and after browser starts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { print, summarize } from './leveldb-log.mjs';

const SECONDS = Number(process.env.ABX_SECONDS) || 60;
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-idb-cost-'));
const ext = path.join(tmp, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
const swPath = path.join(ext, 'sw.js');
await fs.writeFile(swPath, `
globalThis.__abxIdb = {};
{
  const walk = (v, seen) => {
    if (v == null || typeof v === 'boolean') return [1, 0];
    if (typeof v === 'string') return [v.length + 2, 0];
    if (typeof v === 'number') return [8, 0];
    if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return [v.byteLength + 4, v.byteLength];
    if (typeof Blob !== 'undefined' && v instanceof Blob) return [v.size, v.size];
    if (typeof v !== 'object' || seen.has(v)) return [0, 0];
    seen.add(v);
    let n = 2, b = 0;
    const add = (x) => { const [a, c] = walk(x, seen); n += a; b += c; };
    if (Array.isArray(v) || v instanceof Set) for (const x of v) add(x);
    else if (v instanceof Map) for (const [k, x] of v) { add(k); add(x); }
    else for (const k in v) { n += k.length + 2; add(v[k]); }
    return [n, b];
  };
  const tally = (store, op, v) => {
    const s = (globalThis.__abxIdb[store.transaction.db.name + '/' + store.name] ||= { put: 0, add: 0, delete: 0, clear: 0, bytes: 0, binary: 0, largest: 0, fields: {} });
    s[op]++;
    if (op === 'delete' || op === 'clear') return;
    const [n, b] = walk(v, new Set());
    s.bytes += n; s.binary += b; s.largest = Math.max(s.largest, n);
    if (v && typeof v === 'object' && !Array.isArray(v)) for (const k in v) s.fields[k] = (s.fields[k] || 0) + walk(v[k], new Set())[0];
  };
  for (const op of ['put', 'add', 'delete', 'clear']) {
    const orig = IDBObjectStore.prototype[op];
    IDBObjectStore.prototype[op] = function (v, ...rest) { tally(this, op, v); return orig.call(this, v, ...rest); };
  }
  const storeOf = (c) => c.source.objectStore || c.source;
  const update = IDBCursor.prototype.update, del = IDBCursor.prototype.delete;
  IDBCursor.prototype.update = function (v) { tally(storeOf(this), 'put', v); return update.call(this, v); };
  IDBCursor.prototype.delete = function () { tally(storeOf(this), 'delete'); return del.call(this); };
}
` + await fs.readFile(swPath, 'utf8'));
process.env.ABX_EXT = ext;
const { createRig, sleep, waitFor } = await import('./crash-safe-lib.mjs');

// four long articles, each with its own stylesheet, a table and a few hundred paragraphs
const words = 'tide ocean current moon gravity coast harbour estuary spring neap range datum gauge surge basin shelf'.split(' ');
const para = (seed, n) => Array.from({ length: n }, (_, i) => words[(seed * 7 + i * 13 + (i * i) % 11) % words.length]).join(' ');
const article = (k) => '<!doctype html><title>Article ' + k + '</title><link rel="stylesheet" href="/style' + k + '.css">' +
  '<header class="top"><h1>Article ' + k + ' on tides</h1><nav>' + Array.from({ length: 30 }, (_, i) => '<a href="#s' + i + '">Section ' + i + '</a>').join('') + '</nav></header><main>' +
  Array.from({ length: 60 }, (_, i) => '<section id="s' + i + '"><h2>Section ' + i + '</h2>' +
    Array.from({ length: 5 }, (_, j) => '<p class="p' + (j % 4) + '">' + para(k * 100 + i * 5 + j, 70) + '</p>').join('') +
    (i % 6 === 0 ? '<table>' + Array.from({ length: 12 }, (_, r) => '<tr>' + Array.from({ length: 6 }, (_, c) => '<td>' + (k * r * c + i) + '</td>').join('') + '</tr>').join('') + '</table>' : '') +
    '</section>').join('') + '</main>';
const sheet = (k) => Array.from({ length: 900 }, (_, i) => '.c' + k + '-' + i + ', .p' + (i % 4) + ':nth-child(' + (i + 1) + ') { margin: ' + (i % 9) + 'px ' + (k + i % 5) + 'px; color: hsl(' + ((i * 37 + k * 50) % 360) + ' 30% 25%); line-height: 1.' + (4 + i % 4) + '; }').join('\n');
const server = http.createServer((req, res) => {
  const css = /^\/style(\d)\.css/.exec(req.url), page = /^\/article(\d)/.exec(req.url);
  if (css) { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(sheet(Number(css[1]))); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(page ? article(Number(page[1])) : '<!doctype html><title>none</title>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;

const rig = await createRig();
const idbDir = path.join(rig.profile, 'Default', 'IndexedDB');
const KB = (n) => (n / 1024).toFixed(1) + ' KB';
let before = new Map(), logBefore = new Map();
// what was added to the write-ahead log since the last listing, by store and kind of entry (LevelDB only)
async function logAdded(now, id) {
  const files = [...now.keys()].filter((f) => /\.log$/.test(f));
  if (files.length !== 1) return;
  const s = summarize(await fs.readFile(path.join(idbDir, files[0])), id);
  const key = (r) => r.db + '\t' + r.store + '\t' + r.kind;
  const rows = s.rows.map((r) => { const b = logBefore.get(key(r)) || { puts: 0, deletes: 0, keyBytes: 0, valueBytes: 0 }; return { ...r, puts: r.puts - b.puts, deletes: r.deletes - b.deletes, keyBytes: r.keyBytes - b.keyBytes, valueBytes: r.valueBytes - b.valueBytes }; })
    .filter((r) => r.puts || r.deletes).sort((x, y) => y.keyBytes + y.valueBytes - x.keyBytes - x.valueBytes);
  const was = logBefore.get('') || { total: 0, transactionLog: 0, fileBytes: 0 };
  if (id) {
    console.log('  added to ' + files[0] + ' since the last listing:');
    print({ rows, total: s.total - was.total, transactionLog: s.transactionLog - was.transactionLog, fileBytes: s.fileBytes - was.fileBytes });
    console.log('  entries in the whole log that name this recording: ' + s.ofRecording + ' B');
  }
  logBefore = new Map(s.rows.map((r) => [key(r), r]));
  logBefore.set('', s);
}
// every file under the IndexedDB folder with its size, and what changed since the last listing
async function listing(label, id) {
  const now = new Map();
  const walk = async (dir) => { for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) { const p = path.join(dir, e.name); if (e.isDirectory()) await walk(p); else now.set(path.relative(idbDir, p), (await fs.stat(p).catch(() => ({ size: 0 }))).size); } };
  await walk(idbDir);
  const total = [...now.values()].reduce((a, b) => a + b, 0), was = [...before.values()].reduce((a, b) => a + b, 0);
  console.log('\n' + label + ': IndexedDB folder ' + total + ' B (' + (total - was >= 0 ? '+' : '') + (total - was) + ' B since the last listing)');
  const kinds = {};
  for (const [f, n] of now) { const kind = (/\.(log|ldb|blob)$/.exec(f)?.[1]) || (/MANIFEST/.test(f) ? 'MANIFEST' : /\/LOG(\.old)?$/.test(f) ? 'LOG (text)' : path.basename(f)); (kinds[kind] ||= []).push(n); }
  console.log('  ' + Object.entries(kinds).map(([k, v]) => k + ' ' + v.length + ' file' + (v.length === 1 ? '' : 's') + ' ' + v.reduce((a, b) => a + b, 0) + ' B').join(', '));
  await logAdded(now, id);
  before = now;
  return total;
}
const tallies = async (label) => {
  const t = await rig.worker.evaluate(() => { const t = globalThis.__abxIdb; globalThis.__abxIdb = {}; return t; });
  console.log('\nwrites by the worker, ' + label + ':');
  let bytes = 0, binary = 0;
  for (const [store, s] of Object.entries(t).sort((a, b) => b[1].bytes - a[1].bytes)) {
    bytes += s.bytes; binary += s.binary;
    const top = Object.entries(s.fields).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => k + ' ' + KB(n)).join(', ');
    console.log('  ' + store.padEnd(34) + String(s.put + s.add).padStart(5) + ' rows written ' + KB(s.bytes).padStart(10) + '  binary ' + String(s.binary).padStart(7) + ' B  largest ' + String(s.largest).padStart(6) + ' B  deleted ' + s.delete + (top ? '   [' + top + ']' : ''));
  }
  console.log('  together ' + KB(bytes) + ', of it binary ' + binary + ' B');
  return { bytes, binary };
};
// what the recording's rows hold at this moment
const rows = (id) => rig.control.evaluate(async (sid) => {
  const m = await import('/db.js');
  const db = await m.openDB();
  const size = (v) => v == null ? 1 : typeof v === 'string' ? v.length + 2 : typeof v === 'number' ? 8 : v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? v.byteLength : typeof v === 'object' ? Object.entries(v).reduce((a, [k, x]) => a + k.length + size(x), 2) : 1;
  const bin = (v) => v == null || typeof v !== 'object' ? 0 : v instanceof ArrayBuffer || ArrayBuffer.isView(v) ? v.byteLength : Object.values(v).reduce((a, x) => a + bin(x), 0);
  try {
    const out = {};
    for (const store of ['sessions', 'chunks', 'chunks2', 'blobs', 'steps', 'tabs', 'replayPages']) {
      const list = store === 'sessions' ? [await m.get(db, 'sessions', sid)].filter(Boolean) : await m.getAllBySession(db, store, sid);
      out[store] = { rows: list.length, bytes: list.reduce((a, r) => a + size(r), 0), binary: list.reduce((a, r) => a + bin(r), 0), inFile: list.filter((r) => Array.isArray(r.f)).length };
    }
    out.payloads = { rows: (await m.getAll(db, 'payloads')).length };
    out.counted = await m.recount(db, sid);
    return out;
  } finally { db.close(); }
}, id);
const showRows = (label, r) => console.log('\nrows of the recording, ' + label + ':\n' + Object.entries(r).filter(([k]) => k !== 'counted').map(([k, v]) => '  ' + k.padEnd(12) + String(v.rows).padStart(5) + ' rows' + (v.bytes != null ? KB(v.bytes).padStart(10) + '  binary ' + v.binary + ' B  pointing into a file ' + v.inFile : '')).join('\n') + '\n  bytesStored ' + r.counted.bytesStored);

try {
  console.log('backend ' + (process.env.ABX_IDB || 'default') + ', ' + SECONDS + ' s, four tabs');
  const pages = [];
  for (let k = 1; k <= 4; k++) { const p = await rig.browser.newPage(); await p.goto(base + '/article' + k); pages.push(p); }
  const tabs = await rig.control.evaluate(async (b) => (await chrome.tabs.query({})).filter((t) => t.url.startsWith(b)).map((t) => t.id), base);
  assert.equal(tabs.length, 4);
  await sleep(3000);
  await tallies('before the recording (not counted below)');
  await listing('before the recording');
  const record = async () => {
    const start = await rig.send({ cmd: 'start', scope: { mode: 'tabs', tabIds: tabs } });
    assert.equal(start.recording, true, JSON.stringify(start));
    const t0 = Date.now();
    for (let i = 0; Date.now() - t0 < SECONDS * 1000; i++) {
      const p = pages[i % 4];
      await p.bringToFront();
      for (let j = 0; j < 4 && Date.now() - t0 < SECONDS * 1000; j++) { await p.mouse.wheel(0, 700); await sleep(900); }
      if (i % 4 === 1) await p.click('nav a:nth-child(' + (2 + i % 20) + ')').catch(() => {});
    }
    return start.sessionId;
  };
  const rounds = async () => {
    const ids = [];
    for (let n = 1; n <= Number(process.env.ABX_ROUNDS); n++) {
      const id = await record();
      await rig.send({ cmd: 'stop' });
      await waitFor(async () => (await rig.catalog(id))?.file, 'recording ' + n + ' to be sealed', 120000);
      ids.push(id);
      await listing('after recording ' + n + ' (' + (await rows(id)).counted.bytesStored + ' B stored)');
    }
    for (const id of ids) await rig.send({ cmd: 'session.delete', id });
    await sleep(3000);
    await listing('after deleting all ' + ids.length);
    await rig.restart();
    await sleep(6000);
    await listing('after one browser start');
    const dir = (await fs.readdir(idbDir)).find((n) => n.endsWith('.indexeddb.leveldb'));
    console.log('\nLevelDB\'s own LOG:\n' + (await fs.readFile(path.join(idbDir, dir, 'LOG.old'), 'utf8').catch(() => '')) + (await fs.readFile(path.join(idbDir, dir, 'LOG'), 'utf8').catch(() => '')));
  };
  const once = async () => {
    const id = await record();
    const liveRows = await rows(id);
    const live = await tallies('while recording');
    const liveDisk = await listing('live, ' + SECONDS + ' s in', id);
    showRows('live', liveRows);
    const files = Object.values((await rig.files())[await rig.dirOf(id)] || {});
    console.log('  its files: ' + files.length + ', ' + files.reduce((a, b) => a + b, 0) + ' B');
    await rig.send({ cmd: 'stop' });
    await waitFor(async () => (await rig.catalog(id))?.file, 'the recording to be sealed', 120000);
    await sleep(2000);
    await tallies('from stop to sealed');
    await listing('sealed', id);
    const sealedRows = await rows(id);
    showRows('sealed', sealedRows);
    console.log('  catalog ' + JSON.stringify((({ file, moved, inFiles, bytes }) => ({ file, moved, inFiles, bytes }))(await rig.catalog(id))));
    await sleep(30000);
    await tallies('the 30 s after sealing');
    await listing('30 s after sealing');
    for (const p of pages) await p.close();
    for (const n of ['one', 'two']) {
      await rig.restart();
      await sleep(6000);
      await listing('after ' + n + ' browser start' + (n === 'one' ? '' : 's'));
    }
    const again = await rig.data(id);
    console.log('\nplays: ' + (again.error === null) + ', ' + again.events + ' events, IndexedDB holds ' + again.inDb + ' B of its bytes, payload rows ' + again.audit.payloads);
    console.log('live growth of the folder ' + liveDisk + ' B total at the live listing; values written while recording ' + live.bytes + ' B, binary ' + live.binary + ' B');
  };
  await (process.env.ABX_ROUNDS ? rounds() : once());
} finally {
  await rig.close();
  server.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
