// Crash-safe recordings, what they cost (a measurement, not a pass/fail suite): bytes on disk and write time.
//   node tests/e2e/crash-safe-cost.mjs [dump.json ...]     ABX_IDB=leveldb for the LevelDB backend
// Part 1 imports each dump (a portable recording) and reports the disk used by the profile's IndexedDB and File
// System folders before the seal, with both copies, and after the bytes moved into the sealed file.
// Part 2 records ten busy tabs for 30 s and reports the journal's flushes.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const dumps = process.argv.slice(2);
const rig = await createRig();
const du = (dir) => { try { return Number(execFileSync('du', ['-sb', path.join(rig.profile, 'Default', dir)]).toString().split('\t')[0]); } catch (e) { return 0; } };
const disk = () => ({ indexedDB: du('IndexedDB'), fileSystem: du('File System') });
const MB = (n) => (n / 1048576).toFixed(2) + ' MB';
const show = (label, d, more = '') => console.log(label.padEnd(34) + ' IndexedDB ' + MB(d.indexedDB).padStart(10) + '   File System ' + MB(d.fileSystem).padStart(10) + '   together ' + MB(d.indexedDB + d.fileSystem).padStart(10) + (more ? '   ' + more : ''));
const stats = () => rig.send({ cmd: 'safe.stats' });
try {
  for (const file of dumps) {
    console.log('\n== ' + path.basename(file) + ' (' + MB((await fs.stat(file)).size) + ' of JSON)');
    const text = await fs.readFile(file, 'utf8');
    const base = disk();
    const id = await rig.control.evaluate(async (json) => {
      const { openDB, importDump } = await import('/db.js');
      const db = await openDB();
      try { return await importDump(db, JSON.parse(json)); } finally { db.close(); }
    }, text);
    const imported = await rig.data(id);
    await rig.restart();
    show('imported (as today)', disk(), 'stored ' + MB(imported.session.bytesStored) + ', ' + imported.rows.chunks2.length + ' chunk rows, ' + imported.rows.blobs.length + ' blobs, ' + imported.rows.steps.length + ' steps');
    const s0 = await stats();
    const entry = await waitFor(async () => { const e = await rig.catalog(id); return e?.file ? e : null; }, 'seal', 900000);
    const s1 = await stats();
    await rig.restart();
    await waitFor(async () => (await rig.catalog(id))?.file, 'catalog', 30000);
    show('sealed, both copies', disk(), 'file ' + MB(entry.bytes) + ', sealed in ' + (s1.sealMs - s0.sealMs) + ' ms (' + (entry.bytes / 1048576 / Math.max(1, s1.sealMs - s0.sealMs) * 1000).toFixed(0) + ' MB/s)');
    await waitFor(async () => (await rig.catalog(id))?.moved, 'move', 900000);
    const s2 = await stats();
    await sleep(3000);
    show('moved, right after', disk(), 'move took ' + s2.moveMs + ' ms for ' + MB(s2.movedBytes));
    await rig.restart();
    await sleep(5000);
    await rig.restart();
    show('moved, two starts later', disk());
    const t0 = Date.now();
    const after = await rig.data(id);
    console.log('  loads from the file in ' + (Date.now() - t0) + ' ms, ' + after.events + ' events (' + (after.events === imported.events ? 'all' : 'NOT all: ' + imported.events) + '), error ' + after.error);
    void base;
  }

  console.log('\n== live: ten busy tabs for 30 s');
  const pages = [];
  for (let i = 0; i < 10; i++) { const p = await rig.browser.newPage(); await p.goto(rig.base + '/busy' + i); pages.push(p); }
  const tabs = await rig.control.evaluate(async (base) => (await chrome.tabs.query({})).filter((t) => t.url.startsWith(base)).map((t) => t.id), rig.base);
  const before = await stats();
  const r = await rig.send({ cmd: 'start', scope: { mode: 'tabs', tabIds: tabs } });
  await sleep(30000);
  const live = await stats();
  const row = await rig.data(r.sessionId);
  const files = (await rig.files())[await rig.dirOf(r.sessionId)] || {};
  const journal = Object.values(files).reduce((a, b) => a + b, 0);
  const n = live.flushes - before.flushes;
  console.log('  ' + n + ' flushes in 30 s, mean ' + ((live.flushMs - before.flushMs) / Math.max(1, n)).toFixed(1) + ' ms, worst ' + live.flushMaxMs + ' ms, ' + MB(live.flushBytes - before.flushBytes) + ' written');
  console.log('  journal on disk ' + MB(journal) + ' in ' + Object.keys(files).length + ' files for ' + MB(row.inDb) + ' of chunk and blob bytes in IndexedDB (' + row.rows.chunks2.length + ' chunk rows, ' + row.rows.steps.length + ' steps, ' + row.rows.tabs.length + ' tabs)');
  await rig.send({ cmd: 'stop' });
} finally {
  await rig.close();
}
