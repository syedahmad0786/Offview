// Heavy viewer regression check (slow: about 4 min to record the fixture once, then about 7 min per run).
// Not part of npm run test:e2e; run with npm run test:perf. Records the 40-tab heavy fixture with the real extension
// if <work> has none (perf/heavy.mjs), measures the viewer at device scale factor 2 and asserts the budgets below.
//   node tests/e2e/perf-heavy.mjs [--work dir] [--rerecord]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const work = path.resolve(arg('--work') || path.join(root, 'perf', '.heavy'));
const out = path.join(root, 'perf', 'results', 'heavy-check.json');

// Budgets (heavy fixture, DPR 2, 1920x1080 CSS px). perf/results/heavy-check.json gets the measured values.
export const BUDGET = {
  firstFrameMs: 2000,        // first replayed frame after opening the viewer
  directorFps: 30,           // Director playing at 1x
  directorWorstMs: 250,      // no Director frame longer than this at 1x
  gridFps: 30,
  seekWorstMs: 400,          // worst frame after a timeline seek
  steadyMB: 600,             // extension process, median while playing
  peakMB: 1024,              // extension process, any phase including a video export
  closedOverBaselineMB: 150, // extension process after the viewer is closed (forced GC), above the no-viewer baseline
};

if (process.argv.includes('--rerecord')) fs.rmSync(work, { recursive: true, force: true });
const r = spawnSync(process.execPath, [path.join(root, 'perf', 'heavy.mjs'), 'all', '--work', work, '--label', 'check', '--out', out], { stdio: 'inherit' });
if (r.status !== 0) { console.error('perf/heavy.mjs failed (exit ' + r.status + ')'); process.exit(1); }
const res = JSON.parse(fs.readFileSync(out, 'utf8'));
const P = res.phases;
const closed = (P.closed || []).map((c) => (c.afterGc && c.afterGc.extEndMB) ?? c.extEndMB);
const checks = [
  ['first frame after open', P.open.firstFrameMs, '<=', BUDGET.firstFrameMs, 'ms'],
  ['Director fps at 1x', P.director.fps, '>=', BUDGET.directorFps, 'fps'],
  ['Director worst frame at 1x', P.director.worstMs, '<=', BUDGET.directorWorstMs, 'ms'],
  ['Grid fps at 1x', P.grid.fps, '>=', BUDGET.gridFps, 'fps'],
  ['worst frame after a seek', P.seek.worstMs, '<=', BUDGET.seekWorstMs, 'ms'],
  ['extension process while playing (median)', Math.max(P.director.mem.extMedianMB, P.grid.mem.extMedianMB), '<=', BUDGET.steadyMB, 'MB'],
  ['extension process peak (open, play, seek, export)', res.memory.peakMB, '<=', BUDGET.peakMB, 'MB'],
  ['extension process after closing the viewer, over baseline', Math.max(...closed) - res.memory.baselineMB, '<=', BUDGET.closedOverBaselineMB, 'MB'],
  ['export finished', P.export && P.export.done ? 1 : 0, '>=', 1, ''],
];
let failed = 0;
for (const [name, v, op, lim, unit] of checks) {
  const ok = v != null && (op === '<=' ? v <= lim : v >= lim);
  if (!ok) failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + ': ' + v + ' ' + unit + ' (budget ' + op + ' ' + lim + ')');
}
console.log(checks.length - failed + '/' + checks.length + ' perf checks passed');
process.exit(failed ? 1 : 0);
