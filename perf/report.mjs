// Builds Markdown tables from perf/results/*.json.
//   node perf/report.mjs [--label v0.1] [--out perf/results/SUMMARY-<label>.md]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { summarize } from './lib/summary.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(here, 'results');
const args = process.argv.slice(2);
const label = args.includes('--label') ? args[args.indexOf('--label') + 1] : null;
const outArg = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;

const runs = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
  .filter((r) => !label || r.label === label);
for (const r of runs) r.summary = summarize(r);
const key = (r) => `${r.label}|${r.opts.real ? 'real' : r.opts.tabs}|${r.opts.suffix || ''}`;
const rec = runs.filter((r) => !r.control).sort((a, b) => (a.label + a.opts.tabs).localeCompare(b.label + b.opts.tabs) || a.opts.tabs - b.opts.tabs);
rec.sort((a, b) => a.label.localeCompare(b.label) || (a.opts.real - b.opts.real) || a.opts.tabs - b.opts.tabs || (a.opts.suffix || '').localeCompare(b.opts.suffix || ''));
const ctrl = new Map(runs.filter((r) => r.control).map((r) => [key(r), r]));
const f1 = (x) => (x === null || x === undefined || Number.isNaN(x) ? 'n/a' : (Math.round(x * 10) / 10).toString());
const f2 = (x) => (x === null || x === undefined || Number.isNaN(x) ? 'n/a' : (Math.round(x * 100) / 100).toString());
const runName = (r) => `${r.label} ${r.opts.real ? 'real sites' : r.opts.tabs + ' tabs'}${r.opts.suffix ? ' (' + r.opts.suffix + ')' : ''}`;
const table = (head, rows) => [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');

const out = [];
out.push(`### Capture and storage\n`);
out.push(table(['Run', 'Min', 'Tabs opened', 'Registered', 'Captured', 'Full snapshot', 'Events', 'Events/s per tab (median / max)', 'JSON MB', 'Stored MB (sum of chunks)', 'MB/min', 'storage.estimate delta MB', 'On disk after close MB', 'On disk MB/min'],
  rec.map((r) => { const s = r.summary; return [runName(r), f1(s.minutes), s.tabsOpened, s.capture.registeredTabs, s.capture.capturedTabs, s.capture.withFullSnapshot, s.capture.events, `${f1(s.capture.eventsPerSecMedianTab)} / ${f1(s.capture.eventsPerSecMaxTab)}`, f2(s.storage.jsonMB), f2(s.storage.storedMB), f2(s.storage.storedMBPerMin), f2(s.storage.estimateDeltaMB), f2(s.storage.settledDiskMB), f2(s.storage.settledDiskMBPerMin)]; })));
out.push(`\n### Per page type (averages per tab)\n`);
const typeRows = [];
for (const r of rec) for (const [t, b] of Object.entries(r.summary.byType)) typeRows.push([runName(r), t, b.tabs, b.firstFullKB ?? 'n/a', b.fullSnapshots, f2(b.storedMB), f2(b.storedMBPerMinPerTab), f1(b.eventsPerSecPerTab)]);
out.push(table(['Run', 'Page type', 'Tabs', 'First full snapshot kB', 'Full snapshots (all tabs)', 'Stored MB (all tabs)', 'MB/min per tab', 'Events/s per tab'], typeRows));
out.push(`\n### CPU (seconds of CPU time over the recording window; control = same script, extension loaded, not recording)\n`);
out.push(table(['Run', 'Window s', 'Renderers rec / ctrl', 'Recorder overhead per tab (% of one core)', 'Extension processes rec / ctrl', 'Browser rec / ctrl', 'GPU rec / ctrl', 'Total rec / ctrl'],
  rec.map((r) => {
    const c = ctrl.get(key(r));
    const a = r.summary.cpu; const b = c ? c.summary.cpu : null;
    const per = b ? ((a.rendererSec / a.windowSec - b.rendererSec / b.windowSec) / r.summary.tabsOpened) * 100 : null;
    const pair = (x, y) => `${f1(x)} / ${b ? f1(y) : 'n/a'}`;
    return [runName(r), f1(a.windowSec), pair(a.rendererSec, b && b.rendererSec), f2(per), pair(a.extensionSec, b && b.extensionSec), pair(a.browserSec, b && b.browserSec), pair(a.gpuSec, b && b.gpuSec), pair(a.totalSec, b && b.totalSec)];
  })));
out.push(`\n### Memory (PSS of the Chromium process tree at the end of the window)\n`);
out.push(table(['Run', 'Total PSS MB rec / ctrl', 'Peak PSS MB rec', 'Renderers PSS MB rec / ctrl', 'Extension processes PSS MB rec', 'SW JS heap MB (mid / end)'],
  rec.map((r) => { const c = ctrl.get(key(r)); const m = r.summary.memMB; const mc = c ? c.summary.memMB : null; return [runName(r), `${f1(m.pssEnd)} / ${mc ? f1(mc.pssEnd) : 'n/a'}`, f1(m.pssPeak), `${f1(m.rendererPssEnd)} / ${mc ? f1(mc.rendererPssEnd) : 'n/a'}`, f1(m.extensionPssEnd), r.summary.swHeapMB.map(f1).join(' / ')]; })));
out.push(`\n### Dropped data, frozen and discarded tabs\n`);
out.push(table(['Run', 'Tabs without data', 'Tabs without full snapshot', 'Tabs with gaps > gap threshold', 'Max gap s', 'Seq holes', 'Frozen/discarded tabs captured after resume/reload', 'Median start latency ms'],
  rec.map((r) => { const d = r.summary.drops; const l = r.summary.lifecycle; return [runName(r), d.tabsWithoutData.join(', ') || 'none', d.tabsWithoutFullSnapshot.join(', ') || 'none', d.tabsWithGaps.join(', ') || 'none', f1(d.maxGapSec), r.summary.capture.schema === 'v2' ? d.seqHoles : 'n/a (v0.1 has no seq)', l.length ? l.map((x) => x.capturedAfter === null ? `${x.tab} ${x.action}: registered ${x.registered ? 'yes' : 'no'}${x.status ? ' (' + x.status + ')' : ''}, ${x.eventsAfter} ev` : `${x.tab} ${x.action}: ${x.capturedAfter ? 'yes' : 'NO'} (${x.eventsAfter} ev, ${x.fullSnapshots} full)`).join('; ') : 'n/a', d.startLatencyMedianMs ?? 'n/a']; })));
const dk = rec.filter((r) => r.summary.storage && r.summary.storage.disk && r.summary.storage.disk.backend === 'sqlite');
if (dk.length) {
  out.push(`\n### On disk (Chromium's SQLite IndexedDB file after the browser closed)\n`);
  const rows = [];
  for (const r of dk) {
    const s = r.summary.storage;
    const row = (label, d) => [runName(r) + label, f2(d.fileMB), f2(d.freeMB), f2(d.usedMB), f2(d.payloadMB), Object.entries(d.valuesMB).filter(([, v]) => v >= 0.01).map(([k, v]) => `${k} ${f2(v)}`).join(', '), d.records, d.chunkRecords, d.indexEntries, f2(d.recordsTableMB), f2(d.indexTableMB), d.overheadPerRecordB, d.bytesPerIndexEntryB, Object.entries(d.compressedByBrowser).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'];
    if (s.diskBeforeCompaction && s.diskBeforeCompaction.valuesMB) rows.push(row(' before compaction', s.diskBeforeCompaction));
    rows.push(row(s.diskBeforeCompaction ? ' after compaction' : '', s.disk));
  }
  out.push(table(['Run', 'Recorder DB file MB', 'Free pages MB', 'Used MB (file - free)', 'Keys+values MB', 'Values by store MB', 'Records', 'Chunk records', 'Index entries', 'records + records_by_key MB', 'index tables MB', 'Overhead per record B', 'Bytes per index entry', 'Records the browser compressed'], rows));
  const bl = rec.filter((r) => r.analysis && r.analysis.blobs && r.analysis.blobs.refs);
  if (bl.length) {
    out.push(`\n### Blob dedupe (large strings stored once per session)\n`);
    out.push(table(['Run', 'Distinct blobs', 'References in chunks', 'Stored once MB (gzip)', 'If every reference stored its own copy MB (gzip)', 'Saved MB'], bl.map((r) => { const b = r.analysis.blobs; return [runName(r), b.count, b.refs, f2(b.bytesStored / 1e6), f2(b.inlinedStored / 1e6), f2((b.inlinedStored - b.bytesStored) / 1e6)]; })));
  }
}
const sw = rec.filter((r) => r.summary.swKill);
if (sw.length) {
  out.push(`\n### Service worker kill\n`);
  out.push(table(['Run', 'Killed at s', 'Fresh worker afterwards', 'Still recording after', 'Tabs with gaps', 'Max gap s'], sw.map((r) => [runName(r), f1(r.summary.swKill.at / 1000), r.summary.swKill.restarted ? 'yes' : 'no', String(r.summary.swKill.recordingAfter), r.summary.drops.tabsWithGaps.join(', ') || 'none', f1(r.summary.drops.maxGapSec)])));
}
const vw = rec.filter((r) => r.summary.viewer);
if (vw.length) {
  out.push(`\n### Viewer playback fps (rAF probe, ${vw[0].opts.fpsSeconds} s of playback per mode, 60 Hz display)\n`);
  const rows = [];
  for (const r of vw) for (const [m, v] of Object.entries(r.summary.viewer)) rows.push([runName(r), m, v.blurOn === null || v.blurOn === undefined ? 'n/a' : v.blurOn ? 'on' : 'off', v.iframes, v.loadMs, f1(v.medianFps), f1(v.avgFps), f1(v.p95FrameMs), f1(v.droppedPct), f1(v.idleMedianFps)]);
  out.push(table(['Run', 'Mode', 'Replay blur', 'Replay iframes', 'Load ms', 'Median fps', 'Average fps', 'p95 frame ms', 'Dropped frames %', 'Paused fps (median)'], rows));
}
if (!label) {
  // Before / after: same harness, same pages, v0.1 vs v1 (the plain runs, no suffix).
  const get = (l, t, suf = '', control = false) => runs.find((r) => r.label === l && !r.opts.real && r.opts.tabs === t && (r.opts.suffix || '') === suf && !!r.control === control);
  const pct = (a, b) => (a && b !== null && b !== undefined ? `${Math.round(((b - a) / a) * 100)}%` : 'n/a');
  const rows = [];
  for (const t of [6, 12, 25]) {
    const a = get('v0.1', t), b = get('v1', t);
    if (!a || !b) continue;
    const A = a.summary, B = b.summary;
    rows.push([`${t} tabs`, `${f2(A.storage.jsonMB)} / ${f2(B.storage.jsonMB)}`, `${f2(A.storage.storedMB)} / ${f2(B.storage.storedMB)} (${pct(A.storage.storedMB, B.storage.storedMB)})`, `${f2(A.storage.settledDiskMB)} / ${f2(B.storage.settledDiskMB)} (${pct(A.storage.settledDiskMB, B.storage.settledDiskMB)})`]);
  }
  if (rows.length) {
    out.push(`\n### Before / after: storage (v0.1 / v1 at Balanced, 3 min, same pages and script)\n`);
    out.push(table(['Run', 'Events as JSON MB', 'Payload MB (v0.1 JSON chunks / v1 gzip chunks + blobs)', 'On disk after close MB'], rows));
  }
  const cpuRows = [];
  for (const t of [6, 12, 25]) {
    const row = [`${t} tabs`];
    let ok = true;
    for (const l of ['v0.1', 'v1']) {
      const r = get(l, t), c = get(l, t, '', true);
      if (!r || !c) { ok = false; break; }
      const per = ((r.summary.cpu.rendererSec / r.summary.cpu.windowSec - c.summary.cpu.rendererSec / c.summary.cpu.windowSec) / t) * 100;
      const tree = ((r.summary.cpu.totalSec - c.summary.cpu.totalSec) / r.summary.cpu.windowSec) * 100;
      row.push(f2(per), f1(tree), f1(r.summary.memMB.pssEnd - c.summary.memMB.pssEnd));
    }
    if (ok) cpuRows.push(row);
  }
  if (cpuRows.length) {
    out.push(`\n### Before / after: recorder cost (recording run minus its control run)\n`);
    out.push(table(['Run', 'v0.1 renderer % core per tab', 'v0.1 whole tree % core', 'v0.1 extra PSS MB', 'v1 renderer % core per tab', 'v1 whole tree % core', 'v1 extra PSS MB'], cpuRows));
  }
  const idleRows = [];
  for (const t of [6, 12, 25]) {
    const a = get('v0.1', t, '', true), b = get('v1', t, '', true);
    if (!a || !b) continue;
    idleRows.push([`${t} tabs`, `${f1(a.summary.cpu.rendererSec)} / ${f1(b.summary.cpu.rendererSec)}`, `${f1(a.summary.cpu.extensionSec)} / ${f1(b.summary.cpu.extensionSec)}`, `${f1(a.summary.cpu.totalSec)} / ${f1(b.summary.cpu.totalSec)}`, `${f1(a.summary.memMB.rendererPssEnd)} / ${f1(b.summary.memMB.rendererPssEnd)}`, `${f1(a.summary.memMB.pssEnd)} / ${f1(b.summary.memMB.pssEnd)}`]);
  }
  if (idleRows.length) {
    out.push(`\n### Idle cost: extension loaded, not recording (v0.1 / v1 control runs)\n`);
    out.push(table(['Run', 'Renderer CPU s', 'Extension process CPU s', 'Whole tree CPU s', 'Renderer PSS MB', 'Total PSS MB'], idleRows));
  }
  const fpsRows = [];
  for (const t of [6, 12, 25]) {
    const a = get('v0.1', t), b = get('v1', t);
    if (!a || !b || !a.summary.viewer || !b.summary.viewer) continue;
    for (const m of ['director', 'grid']) {
      const va = a.summary.viewer[m], vb = b.summary.viewer[m], vo = b.summary.viewer[m + '-bluroff'];
      if (!va || !vb) continue;
      fpsRows.push([`${t} tabs`, m, `${f1(va.avgFps)} / ${f1(va.p95FrameMs)} / ${f1(va.droppedPct)}%`, `${f1(vb.avgFps)} / ${f1(vb.p95FrameMs)} / ${f1(vb.droppedPct)}%`, vo ? `${f1(vo.avgFps)} / ${f1(vo.p95FrameMs)} / ${f1(vo.droppedPct)}%` : 'n/a', `${va.iframes} / ${vb.iframes}`]);
    }
  }
  if (fpsRows.length) {
    out.push(`\n### Before / after: viewer playback (average fps / p95 frame ms / dropped frames)\n`);
    out.push(table(['Run', 'Mode', 'v0.1', 'v1, blur on (default)', 'v1, blur off', 'Replay iframes v0.1 / v1'], fpsRows));
  }
}
const md = out.join('\n') + '\n';
const outFile = outArg || path.join(dir, `SUMMARY${label ? '-' + label : ''}.md`);
fs.writeFileSync(outFile, md);
console.log(md);
