// Fits an on-disk overhead model for Chromium's SQLite IndexedDB backend from the settled
// measurements in perf/results: used bytes (file - free pages) - payload (keys + values)
//   = a * chunk records + b * (steps + tabs + blobs) + d
// (tabs alone barely vary across runs, so they share the per-record cost of the other small records)
// Prints the coefficients and the residuals per run. Usage: node perf/model.mjs [--schema v2|v0.1] [--ui]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, 'results');

export function points(schema, ui = false) {
  const pts = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    for (const [tag, st] of [['', r.storageSettled], [' before compaction', r.storageSettledBefore]]) {
      const q = st && st.databases && st.sqlite;
      if (!q || !q.stores.sessions || !q.stores.sessions.records) continue;
      const isV2 = !!(q.stores.chunks2 && q.stores.chunks2.records);
      if ((schema === 'v2') !== isV2) continue;
      const S = (n) => q.stores[n] || { records: 0, valueBytes: 0, keyBytes: 0 };
      // payload: keys + values as SQLite stores them; with --ui, the recorder's own count instead
      // (gzip chunk bytes + gzip blob bytes, what session.bytesStored tracks), so the UI can apply it.
      let payload = Object.values(q.stores).reduce((s, x) => s + x.valueBytes + x.keyBytes, 0);
      if (ui) {
        if (tag) payload = r.statsAtStop && r.statsAtStop.bytesStored;
        else if (r.analysis) payload = r.analysis.tabs.reduce((s, t) => s + t.bytesStored, 0) + (r.analysis.blobs ? r.analysis.blobs.bytesStored : 0);
        else continue;
        if (!payload) continue;
      }
      const used = q.fileBytes - q.freeBytes;
      pts.push({ run: f.replace('.json', '') + tag, chunks: S(isV2 ? 'chunks2' : 'chunks').records, steps: S('steps').records, tabs: S('tabs').records, other: S('steps').records + S('tabs').records + S('blobs').records, payload, used, y: used - payload });
    }
  }
  return pts;
}

function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const k = M[r][c] / M[c][c];
      for (let j = c; j <= n; j++) M[r][j] -= k * M[c][j];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

export function fit(pts) {
  const X = pts.map((p) => [p.chunks, p.other, 1]);
  const K = [0, 1, 2];
  const XtX = K.map((i) => K.map((j) => X.reduce((s, x) => s + x[i] * x[j], 0)));
  const Xty = K.map((i) => X.reduce((s, x, k) => s + x[i] * pts[k].y, 0));
  const [a, b, d] = solve(XtX, Xty);
  return { perChunkRecord: Math.round(a), perOtherRecord: Math.round(b), fixed: Math.round(d), n: pts.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const schema = process.argv.includes('--schema') ? process.argv[process.argv.indexOf('--schema') + 1] : 'v2';
  const ui = process.argv.includes('--ui');
  const pts = points(schema, ui);
  const m = fit(pts);
  console.log(JSON.stringify(m));
  for (const p of pts) {
    const est = p.payload + m.perChunkRecord * p.chunks + m.perOtherRecord * p.other + m.fixed;
    console.log(`${p.run.padEnd(34)} chunks ${String(p.chunks).padStart(5)} steps ${String(p.steps).padStart(4)} tabs ${String(p.tabs).padStart(3)} payload ${(p.payload / 1e6).toFixed(2)} used ${(p.used / 1e6).toFixed(2)} model ${(est / 1e6).toFixed(2)} MB (${(((est - p.used) / p.used) * 100).toFixed(1)}%)`);
  }
}
