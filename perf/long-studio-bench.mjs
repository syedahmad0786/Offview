import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { launch, processTree } from './lib/browser.mjs';
import { inspectIdb } from './lib/idbdisk.mjs';
import { BATCH_MS, TARGET, fixtureText } from './long-fixture.mjs';

const [baseline, current, file] = process.argv.slice(2);
if (!baseline || !current || !file) throw new Error('Usage: node perf/long-studio-bench.mjs <baseline extension or -> <current extension> <result.json>');
const root = mkdtempSync(join(tmpdir(), 'abx-studio-bench-'));
const fixturePath = join(dirname(fileURLToPath(import.meta.url)), 'long-fixture.mjs');
const tabCount = Number(process.env.ABX_LONG_TABS || 8);
const trials = Number(process.env.ABX_LONG_TRIALS || 3);
const compact = process.env.ABX_LONG_COMPACT === '1';
const duration = 8;

async function until(fn, label, timeout = 90000) {
  const end = performance.now() + timeout;
  while (performance.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function seed(ext, profile) {
  const b = await launch({ ext, userDataDir: profile, headless: true });
  try {
    const { targetId } = await b.cdp.send('Target.createTarget', { url: `chrome-extension://${b.extId}/manifest.json` });
    const page = await b.attach(targetId);
    await until(() => page.eval(() => !!globalThis.chrome?.runtime?.id).catch(() => false), 'extension manifest');
    const result = await page.eval(async ({ tabs, hours }) => {
      const { makeLongFixture } = await import('/__bench-fixture.mjs');
      const { openDB, importDump, get } = await import('/db.js');
      const dump = makeLongFixture({ tabs, hours });
      const db = await openDB();
      try {
        const id = await importDump(db, dump);
        const s = await get(db, 'sessions', id);
        return { id, chunks: s.chunkCount, steps: s.stepCount, gzipBytes: s.bytesStored };
      } finally { db.close(); }
    }, { tabs: tabCount, hours: duration }, 180000);
    return { ...result, extensionId: b.extId, chromium: b.version.product };
  } finally { await b.close(); }
}

async function memory(b, page) {
  await page.send('HeapProfiler.collectGarbage');
  const heap = await page.send('Runtime.getHeapUsage');
  const tree = processTree(b.pid);
  return {
    viewerJsBytes: heap.usedSize,
    viewerBackingBytes: heap.backingStorageSize || 0,
    rendererPssBytes: tree.filter((p) => p.type === 'renderer' || p.type === 'extension').reduce((n, p) => n + p.pss, 0),
    browserPssBytes: tree.reduce((n, p) => n + p.pss, 0),
  };
}

async function pack(ext, profile) {
  const b = await launch({ ext, userDataDir: profile, headless: true });
  try {
    const { targetId } = await b.cdp.send('Target.createTarget', { url: `chrome-extension://${b.extId}/manifest.json` });
    const page = await b.attach(targetId);
    await until(() => page.eval(() => !!globalThis.chrome?.runtime?.id).catch(() => false), 'extension manifest');
    const reply = await page.eval(() => chrome.runtime.sendMessage({ cmd: 'compact', force: true }), null, 180000);
    assert.equal(reply.ok, true, JSON.stringify(reply));
  } finally { await b.close(); }
}

function monitorReads() {
  window.__benchReads = [];
  window.__benchWindowLoads = [];
  const runtime = globalThis.chrome?.runtime;
  if (runtime?.sendMessage) {
    const send = runtime.sendMessage.bind(runtime);
    runtime.sendMessage = (...args) => {
      if (args[0]?.cmd === 'diag.log') {
        for (const e of args[0].entries) if (e.type === 'viewer.window') window.__benchWindowLoads.push({ from: e.from, ms: e.ms, reads: e.reads });
      }
      return send(...args);
    };
  }
  const read = (p) => {
    const original = p.getAll;
    p.getAll = function (query, ...rest) {
      const req = original.call(this, query, ...rest);
      if ((this.objectStore?.name || this.name) === 'chunks2') req.addEventListener('success', () => {
        window.__benchReads.push({ index: this.name, rows: req.result.length });
      });
      return req;
    };
  };
  read(IDBIndex.prototype);
  read(IDBObjectStore.prototype);
}

async function measure(ext, profile, id) {
  const b = await launch({ ext, userDataDir: profile, headless: true });
  const origin = `chrome-extension://${b.extId}`;
  try {
    await sleep(1500);
    for (const t of await b.targets()) if (t.type === 'page' && t.url.startsWith(origin)) await b.cdp.send('Target.closeTarget', { targetId: t.targetId });
    async function open(offset) {
      const { targetId } = await b.cdp.send('Target.createTarget', { url: 'about:blank' });
      const page = await b.attach(targetId);
      await page.send('Page.enable');
      await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${monitorReads.toString()})()` });
      const url = `${origin}/viewer.html?session=${encodeURIComponent(id)}&t=${offset}`;
      const start = performance.now();
      await page.send('Page.navigate', { url });
      await until(() => page.eval((expected) => location.href === expected, url).catch(() => false), 'viewer navigation');
      await b.cdp.send('Target.activateTarget', { targetId });
      await page.send('Page.bringToFront');
      return { page, targetId, start };
    }
    const first = await open(0);
    const frame = (page, offset) => page.eval((expected) => {
      const tile = document.querySelector('.tile[data-tab="1"]:not(.is-card)');
      return document.visibilityState === 'visible' &&
        tile?.querySelector('iframe')?.contentDocument?.querySelector('h1')?.textContent === expected;
    }, fixtureText(1, offset)).catch(() => false);
    await until(() => frame(first.page, 0), 'opening frame');
    const firstFrameMs = performance.now() - first.start;
    await until(() => first.page.eval((count) => document.querySelectorAll('.tile').length === count &&
      !document.body.classList.contains('loading-tabs') && !document.querySelector('#stage')?.hasAttribute('aria-busy'), tabCount).catch(() => false), 'all tabs');
    const allTabsMs = performance.now() - first.start;
    await sleep(500);
    const openMemory = await memory(b, first.page);
    const openReads = await first.page.eval(() => window.__benchReads.reduce((n, r) => n + r.rows, 0));
    const initialRows = await first.page.eval(() => document.querySelectorAll('#log li[data-i]').length);
    const text = `Card ${Math.floor(TARGET / BATCH_MS)} on board 1`;
    await first.page.eval((query) => {
      const search = document.querySelector('#stepSearch');
      search.value = query;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      window.__benchReads.length = 0;
    }, text);
    const seekStart = performance.now();
    await first.page.eval(() => document.querySelector('#log li[data-i]').click());
    await until(() => frame(first.page, TARGET), 'warm hour-seven frame');
    const seekMs = performance.now() - seekStart;
    const seekReads = await first.page.eval(() => window.__benchReads.reduce((n, r) => n + r.rows, 0));
    await sleep(500);
    const seekMemory = await memory(b, first.page);
    await b.cdp.send('Target.closeTarget', { targetId: first.targetId });
    const direct = await open(TARGET);
    await until(() => frame(direct.page, TARGET), 'direct hour-seven frame');
    const directMs = performance.now() - direct.start;
    const directWindow = await direct.page.eval(() => {
      window.dispatchEvent(new Event('pagehide', { cancelable: false }));
      return window.__benchWindowLoads[0] || null;
    });
    return { firstFrameMs, allTabsMs, seekMs, directMs, openReads, seekReads, initialRows, openMemory, seekMemory, directWindow };
  } finally { await b.close(); }
}

try {
  const result = { fixture: { hours: duration, tabs: tabCount, trials }, builds: {} };
  for (const [name, extension] of [['baseline', baseline], ['current', current]].filter(([, ext]) => ext !== '-')) {
    const ext = join(root, name, 'extension'), profile = join(root, name, 'profile');
    cpSync(resolve(extension), ext, { recursive: true });
    cpSync(fixturePath, join(ext, '__bench-fixture.mjs'));
    const imported = await seed(ext, profile);
    const disk = await inspectIdb(profile, imported.extensionId);
    const timings = [];
    for (let i = 0; i < trials; i++) {
      const sample = await measure(ext, profile, imported.id);
      timings.push(sample);
      console.log(JSON.stringify({ build: name, trial: i + 1, ...sample }));
    }
    result.builds[name] = { imported, disk, timings };
    if (compact) {
      await pack(ext, profile);
      result.builds[name].compactedDisk = await inspectIdb(profile, imported.extensionId);
    }
    writeFileSync(file, JSON.stringify(result, null, 2));
  }
  if (result.builds.baseline) for (const key of ['chunks', 'steps', 'gzipBytes']) assert.equal(result.builds.baseline.imported[key], result.builds.current.imported[key]);
} finally { rmSync(root, { recursive: true, force: true }); }
