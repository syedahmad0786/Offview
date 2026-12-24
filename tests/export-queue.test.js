// Background exports in the worker (extension/core/export-queue.js): a person's video started in Studio renders in an
// offscreen document, never opens or focuses a window, and is reported saved only when the file is confirmed on disk
// at the rendered size, through the bridge's export folder or the browser's downloads.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installExportQueue, bridgeName, safeName, OWED_KEY } from '../extension/core/export-queue.js';
import { STATE_KEY, jobLine } from '../extension/core/export-jobs.js';
import { createMediaStore, exportsRoot, EXPORT_NAME } from '../agent/media-store.mjs';

const ORIGIN = 'chrome-extension://abc/';
const ID = 'a'.repeat(32), ID2 = 'b'.repeat(32);

function fakeBrowser({ packages = [ID, ID2], download = { state: 'complete', exists: true } } = {}) {
  const store = {}, sent = [], dl = [], listeners = [], calls = [];
  let docs = [];
  const b = {
    calls, sent, dl, store, get docs() { return docs; }, set docs(v) { docs = v; },
    runtime: {
      id: 'abc',
      getURL: p => ORIGIN + p,
      getContexts: async () => docs.map(u => ({ documentUrl: ORIGIN + u })),
      sendMessage: async m => {
        sent.push(m);
        if (m.exportFrames === 'open') return { ok: true };
        if (m.exportFrames === 'list') return { ok: true, ids: b.live || [] };
        if (m.exportFrames === 'close') return { ok: true, left: 0 };
        return null;
      },
    },
    storage: { local: {
      get: async k => ({ [k]: structuredClone(store[k]) }),
      set: async o => { Object.assign(store, structuredClone(o)); },
    } },
    offscreen: {
      createDocument: async o => { calls.push(['create', o.url]); docs = [o.url]; },
      closeDocument: async () => { calls.push(['close']); docs = []; },
    },
    downloads: {
      download: async o => { calls.push(['download', o]); const id = dl.length + 1; dl.push({ id, ...o }); setTimeout(() => listeners.forEach(l => l({ id, state: { current: 'complete' } })), 5); return id; },
      search: async ({ id }) => {
        const d = dl.find(x => x.id === id);
        return d ? [{ id, filename: '/home/u/Downloads/' + d.filename, bytesReceived: b.size ?? 1000, fileSize: b.size ?? 1000, ...download }] : [];
      },
      onChanged: { addListener: l => listeners.push(l), removeListener: l => listeners.splice(listeners.indexOf(l), 1) },
    },
    windows: new Proxy({}, { get: () => () => { throw new Error('a background export must not touch windows'); } }),
    tabs: new Proxy({}, { get: () => () => { throw new Error('a background export must not touch tabs'); } }),
  };
  return b;
}

// The job package store is IndexedDB in the browser; here an in-memory stand-in with the same ids.
function withPackages(ids, createdAt = Date.now()) {
  const keys = new Set(ids);
  globalThis.indexedDB = {
    open() {
      const req = {};
      queueMicrotask(() => {
        req.result = { close() {}, transaction() {
          const t = {};
          const store = {
            getAllKeys() { const r = {}; queueMicrotask(() => { r.result = [...keys]; t.oncomplete(); }); return r; },
            delete(id) { keys.delete(id); const r = {}; queueMicrotask(() => t.oncomplete()); return r; },
            get(id) { const r = {}; queueMicrotask(() => { r.result = keys.has(id) ? { createdAt } : undefined; t.oncomplete(); }); return r; },
          };
          t.objectStore = () => store;
          return t;
        } };
        req.onsuccess();
      });
      return req;
    },
  };
  return keys;
}

const viewer = { id: 'abc', url: ORIGIN + 'viewer.html?session=s1', tab: { id: 7 } };
const library = { id: 'abc', url: ORIGIN + 'library.html', tab: { id: 8 } };
const frame = id => ({ id: 'abc', url: ORIGIN + 'export.html?surface=offscreen&job=' + id });
const tick = (ms = 20) => new Promise(r => setTimeout(r, ms));
const job = (b, id = ID) => b.store[STATE_KEY].find(j => j.id === id);

test('an export waits for a background page the browser does not list yet', async () => {
  withPackages([ID]);
  const b = fakeBrowser();
  const create = b.offscreen.createDocument;
  let refused = 0;
  b.offscreen.createDocument = async o => {
    if (refused++ < 2) throw new Error('Only a single offscreen document may be created.');
    return create(o);
  };
  const q = installExportQueue({ browser: b });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID, sessionId: 's1', title: 'Video' }, viewer);
  await tick(400);
  assert.equal(job(b).status, 'running');
  assert.equal(refused, 3);
});

test('Studio hands the export to an offscreen document; no window or tab is opened or focused', async () => {
  const keys = withPackages([ID]);
  const b = fakeBrowser();
  const q = installExportQueue({ browser: b });
  await q.init();
  assert.deepEqual(await q.onMessage({ exportJob: 'start', id: ID, sessionId: 's1', title: 'Video' }, viewer), { ok: true });
  await tick();
  assert.deepEqual(b.calls[0], ['create', 'export-host.html']);
  assert.ok(b.sent.some(m => m.exportFrames === 'open' && m.id === ID));
  assert.equal(job(b).status, 'running');
  assert.equal(q.running, ID);
  // progress from the job's own frame only
  assert.deepEqual(await q.onMessage({ exportJob: 'progress', id: ID, frac: 0.5, text: 'Rendering', frames: 9 }, frame(ID)), { ok: true });
  assert.deepEqual(await q.onMessage({ exportJob: 'progress', id: ID, frac: 0.9 }, frame(ID2)), { ok: false });
  assert.deepEqual(await q.onMessage({ exportJob: 'progress', id: ID, frac: 0.9 }, viewer), { ok: false });
  assert.equal(job(b).frac, 0.5);
  b.size = 1000;
  const saved = await q.onMessage({ exportJob: 'download', id: ID, url: 'blob:chrome-extension://abc/x', name: 'Rec/../a.mp4', bytes: 1000 }, frame(ID));
  assert.equal(saved.ok, true);
  assert.equal(b.dl[0].saveAs, false);
  assert.equal(b.dl[0].filename, 'Rec-..-a.mp4');
  await q.onMessage({ exportJob: 'done', id: ID, result: { status: 'done', bytes: 1000, frames: 30, delivery: 'download-verified', where: saved.where } }, frame(ID));
  assert.equal(job(b).status, 'done');
  assert.equal(job(b).where, '/home/u/Downloads/Rec-..-a.mp4');
  assert.equal(job(b).downloadId, b.dl[0].id, 'the job keeps the browser\'s number for the file, so a page can show it in its folder');
  assert.equal(keys.has(ID), false, 'a delivered job keeps no package');
  assert.deepEqual(b.calls.at(-1), ['close']);
  assert.equal(q.running, null);
});

test('an export for an agent\'s job is that job\'s from its start, however soon it is over', async () => {
  withPackages([ID]);
  const b = fakeBrowser(), q = installExportQueue({ browser: b });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID, sessionId: 's1', title: 'Video', agentJob: true }, viewer);
  await tick();
  b.size = 1000;
  assert.equal((await q.onMessage({ exportJob: 'download', id: ID, url: 'blob:chrome-extension://abc/x', name: 'a.mp4', bytes: 1000 }, frame(ID))).ok, false);
  assert.equal(b.dl.length, 0, 'nothing goes to the person\'s downloads');
});

test('a download is confirmed only when complete, existing and exactly the rendered size', async () => {
  withPackages([ID]);
  for (const [download, size, ok] of [[{ state: 'complete', exists: true }, 1000, true], [{ state: 'complete', exists: false }, 1000, false],
    [{ state: 'complete', exists: true }, 999, false], [{ state: 'interrupted', exists: false, error: 'FILE_NO_SPACE' }, 0, false]]) {
    const b = fakeBrowser({ download });
    b.size = size;
    const q = installExportQueue({ browser: b });
    await q.init();
    await q.onMessage({ exportJob: 'start', id: ID, sessionId: 's1' }, viewer);
    await tick();
    const r = await q.onMessage({ exportJob: 'download', id: ID, url: 'blob:chrome-extension://abc/x', name: 'v.mp4', bytes: 1000 }, frame(ID));
    assert.equal(r.ok, ok, JSON.stringify({ download, size, r }));
  }
  const b = fakeBrowser();
  const q = installExportQueue({ browser: b });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID }, viewer);
  await tick();
  assert.equal((await q.onMessage({ exportJob: 'download', id: ID, url: 'https://evil.test/x', name: 'v.mp4', bytes: 1 }, frame(ID))).ok, false);
});

test('with the bridge connected the file goes to its export folder and must close at the rendered size', async () => {
  withPackages([ID]);
  const opened = [];
  let closeBytes = 12;
  const files = { connected: () => true, async open(recording, name, size, target) {
    opened.push({ recording, name, size, target });
    let got = 0;
    return { async chunk(data, n) { got += n; }, async close() { return { path: '/home/u/Offview exports/videos/s1/' + name, bytes: closeBytes ?? got }; }, async abort() {} };
  } };
  const b = fakeBrowser();
  const q = installExportQueue({ browser: b, files: () => files });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID, sessionId: 's1' }, viewer);
  await tick();
  assert.deepEqual(await q.onMessage({ exportJob: 'bridge-open', id: ID, name: 'My video-16x9.mp4', bytes: 12 }, frame(ID)), { ok: true });
  assert.deepEqual(opened[0], { recording: 's1', name: 'My-video-16x9-aaaaaaaa.mp4', size: 12, target: 'exports' });
  assert.equal((await q.onMessage({ exportJob: 'bridge-chunk', id: ID, data: Buffer.alloc(12).toString('base64') }, frame(ID))).ok, true);
  const r = await q.onMessage({ exportJob: 'bridge-close', id: ID, bytes: 12 }, frame(ID));
  assert.deepEqual(r, { ok: true, via: 'bridge', where: '/home/u/Offview exports/videos/s1/My-video-16x9-aaaaaaaa.mp4', bytes: 12 });
  closeBytes = 11;
  await q.onMessage({ exportJob: 'bridge-open', id: ID, name: 'v.mp4', bytes: 12 }, frame(ID));
  assert.equal((await q.onMessage({ exportJob: 'bridge-close', id: ID, bytes: 12 }, frame(ID))).ok, false);
  assert.equal(b.dl.length, 0);
  // without the bridge the frame is told to use the browser
  const off = installExportQueue({ browser: fakeBrowser(), files: () => ({ connected: () => false }) });
  await off.init();
  await off.onMessage({ exportJob: 'start', id: ID }, viewer);
  await tick();
  assert.deepEqual(await off.onMessage({ exportJob: 'bridge-open', id: ID, name: 'v.mp4', bytes: 1 }, frame(ID)), { ok: false });
});

test('cancel and retry from Library; a late cancel timer does not end the retried run', async () => {
  withPackages([ID]);
  const b = fakeBrowser();
  const q = installExportQueue({ browser: b });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID, sessionId: 's1' }, viewer);
  await tick();
  assert.deepEqual(await q.onMessage({ exportJob: 'cancel', id: ID }, library), { ok: true });
  assert.ok(b.sent.some(m => m.exportFrame === 'cancel' && m.id === ID));
  await q.onMessage({ exportJob: 'done', id: ID, result: { status: 'cancelled' } }, frame(ID));
  assert.equal(job(b).status, 'cancelled');
  assert.deepEqual(await q.onMessage({ exportJob: 'retry', id: ID }, library), { ok: true });
  await tick();
  assert.equal(job(b).status, 'running');
  assert.equal(job(b).attempts, 2);
  await tick(5100);
  assert.equal(job(b).status, 'running', 'the first run’s fallback timer must not cancel the retry');
  assert.deepEqual(await q.onMessage({ exportJob: 'retry', id: ID }, library), { ok: false }, 'no retry while running');
  assert.deepEqual(await q.onMessage({ exportJob: 'dismiss', id: ID }, library), { ok: false }, 'no dismiss while running');
  await q.onMessage({ exportJob: 'done', id: ID, result: { status: 'failed', message: 'x' } }, frame(ID));
  assert.deepEqual(await q.onMessage({ exportJob: 'dismiss', id: ID }, library), { ok: true });
  assert.equal(b.store[STATE_KEY].length, 0);
});

test('only Studio starts a job, and only for a saved package; web pages and frames cannot', async () => {
  withPackages([ID]);
  const b = fakeBrowser();
  const q = installExportQueue({ browser: b });
  await q.init();
  assert.equal((await q.onMessage({ exportJob: 'start', id: ID }, library)).ok, false);
  assert.equal((await q.onMessage({ exportJob: 'start', id: ID }, { id: 'other', url: ORIGIN + 'viewer.html', tab: { id: 1 } })).ok, false);
  assert.equal((await q.onMessage({ exportJob: 'start', id: ID2 }, viewer)).ok, false);
  assert.equal((await q.onMessage({ exportJob: 'start', id: 'nope' }, viewer)).ok, false);
  assert.equal(b.calls.length, 0);
});

test('a job running when the browser closed is offered for retry; one whose frame still runs continues', async () => {
  const keys = withPackages([ID, ID2, 'c'.repeat(32)], Date.now() - 2 * 60 * 60 * 1000);
  const b = fakeBrowser();
  b.store[STATE_KEY] = [{ id: ID, status: 'running', frac: 0.4 }, { id: ID2, status: 'delivering' }];
  b.docs = ['export-host.html'];
  b.live = [ID2];
  const q = installExportQueue({ browser: b });
  await q.init();
  assert.equal(job(b, ID).status, 'failed');
  assert.match(job(b, ID).message, /Retry/);
  assert.equal(job(b, ID2).status, 'delivering');
  assert.equal(q.running, ID2);
  assert.deepEqual([...keys].sort(), [ID, ID2], 'an old package without a job is removed; a retryable one stays');
  const fresh = withPackages([ID]);
  await installExportQueue({ browser: fakeBrowser() }).init();
  assert.ok(fresh.has(ID), 'a package Studio just wrote survives a worker restart before its start message');
});

test('an idle agent media page yields the offscreen slot; screen sharing hosts the frame', async () => {
  withPackages([ID]);
  const b = fakeBrowser();
  b.docs = ['media.html'];
  let released = 0;
  const q = installExportQueue({ browser: b, releaseMedia: async () => { released++; b.docs = []; return true; } });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID }, viewer);
  await tick(50);
  assert.equal(released, 1);
  assert.deepEqual(b.calls[0], ['create', 'export-host.html']);
  const s = fakeBrowser();
  s.docs = ['screen/share.html'];
  const q2 = installExportQueue({ browser: s });
  await q2.init();
  await q2.onMessage({ exportJob: 'start', id: ID }, viewer);
  await tick();
  assert.equal(s.calls.length, 0, 'the sharing page is kept');
  assert.ok(s.sent.some(m => m.exportFrames === 'open'));
});

test('names: downloads lose path characters, bridge names follow the export folder grammar', () => {
  assert.equal(safeName('a/b\\c:d.mp4'), 'a-b-c-d.mp4');
  assert.equal(safeName('../x.mp4'), 'x.mp4');
  assert.equal(bridgeName('Weekly review · 16x9.mp4', ID), 'Weekly-review-16x9-aaaaaaaa.mp4');
  assert.equal(bridgeName('scenes.zip', ID), 'scenes-aaaaaaaa.zip');
  assert.match(bridgeName('Weekly review · 16x9.mp4', ID), EXPORT_NAME);
  assert.equal(jobLine({ status: 'running', frac: 0.25 }), 'Rendering · 25%');
});

test('the bridge export folder keeps every video (no rotation) and refuses other names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-exports-'));
  try {
    assert.equal(exportsRoot({ OFFVIEW_EXPORT_DIR: dir }), path.join(dir, 'videos'));
    const store = createMediaStore({ root: path.join(dir, 'videos'), names: EXPORT_NAME, maxTotalBytes: Infinity });
    const acks = [];
    const send = m => acks.push(m);
    for (let i = 0; i < 2; i++) {
      const xfer = crypto.randomUUID();
      store.onBrowser({ xfer, op: 'open', recording: 's1', name: `v${i}.mp4`, size: 3 }, send);
      store.onBrowser({ xfer, op: 'chunk', seq: 0, data: Buffer.from('abc').toString('base64') }, send);
      store.onBrowser({ xfer, op: 'close', bytes: 3 }, send);
    }
    assert.ok(acks.every(a => a.ok), JSON.stringify(acks));
    assert.deepEqual(fs.readdirSync(path.join(dir, 'videos', 's1')).sort(), ['v0.mp4', 'v1.mp4']);
    store.onBrowser({ xfer: crypto.randomUUID(), op: 'open', recording: 's1', name: 'x.json' }, send);
    assert.equal(acks.at(-1).ok, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Studio no longer tells the person to keep its tab visible or the export window open', () => {
  const src = fs.readFileSync(new URL('../extension/viewer-export.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /Keep this Studio tab visible/);
  assert.doesNotMatch(src, /Leave this export window open/);
  const manifest = JSON.parse(fs.readFileSync(new URL('../extension/manifest.json', import.meta.url), 'utf8'));
  assert.ok(manifest.permissions.includes('downloads'));
  const privacy = fs.readFileSync(new URL('../PRIVACY.md', import.meta.url), 'utf8');
  assert.match(privacy, /\| `downloads` \|/);
});

test('progress reports measured throughput over the last minute and an honest time left', async () => {
  const { measuredRate, rateText } = await import('../extension/core/export-offscreen.js');
  // A real case: a burst of fast frames first, then about 37 frames a minute for a long time.
  const samples = [];
  let t = 0, frames = 0, m;
  for (; t <= 10000; t += 1000) { frames += 30; m = measuredRate(samples, frames, frames / 266400, t); }
  for (; t <= 10000 + 5 * 60000; t += 1000) { if (t % 60000 < 37000 && t % 1000 === 0) frames += 1; m = measuredRate(samples, frames, frames / 266400, t); }
  assert.ok(m.rate * 60 > 30 && m.rate * 60 < 45, String(m.rate * 60));
  assert.match(rateText(frames, m), /^Frame \d+ of 266400 · 3\d frames\/min · about [\d.]+ h left$/);
  assert.equal(measuredRate([], 10, 0.1, 0), null, 'no rate before five seconds of samples');
  const stalled = [];
  measuredRate(stalled, 50, 0.5, 0);
  assert.match(rateText(50, measuredRate(stalled, 50, 0.5, 10000)), /0 frames\/min · stalled$/);
});

test('a time left is shown only when it holds: not while quick first frames give way to slow pages', async () => {
  const { measuredRate, rateText } = await import('../extension/core/export-offscreen.js');
  // the first walk: a 55 s video whose title is drawn at 12 frames/s, and its pages at 3
  const samples = [], shown = [];
  let frames = 0, total = 825, end = null;
  for (let t = 0; frames < total; t += 1000) {
    frames = Math.min(total, frames + (t < 12000 ? 12 : 3));
    const m = measuredRate(samples, frames, frames / total, t);
    if (m) shown.push({ t, left: /left/.test(rateText(frames, m)), leftS: m.leftS });
    end = t;
  }
  assert.ok(shown.some(s => s.t < 12000 && s.leftS < 90), 'the first guess would have been under 2 minutes');
  assert.ok(shown.filter(s => s.t < 40000).every(s => !s.left), 'and it is not shown');
  const times = shown.filter(s => s.left);
  assert.ok(times.length > shown.length / 3, 'a time comes once the pace holds');
  for (const s of times) assert.ok(Math.abs(s.leftS - (end - s.t) / 1000) <= Math.max(20, s.leftS * 0.25), JSON.stringify([s, end]));
  assert.match(rateText(300, { rate: 3, total: 900, leftS: 200, steady: false }), /^Frame 300 of 900 · 3\.0 frames\/s$/);
});

test('a job cancelled while it waits for the offscreen slot never opens a document or frame later', async () => {
  withPackages([ID]);
  const b = fakeBrowser();
  b.docs = ['media.html'];
  let busy = true;
  const q = installExportQueue({ browser: b, releaseMedia: async () => { if (busy) return false; b.docs = []; return true; } });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID }, viewer);
  await tick(50);
  assert.deepEqual(await q.onMessage({ exportJob: 'cancel', id: ID }, library), { ok: true });
  assert.equal(job(b).status, 'cancelled', 'a job with no frame yet ends at once');
  busy = false;
  await tick(1200);
  assert.deepEqual(b.calls.filter(c => c[0] === 'create'), []);
  assert.ok(!b.sent.some(m => m.exportFrames === 'open'));
  assert.equal(q.running, null);
});

test('Cancel is refused once the file is being saved', async () => {
  withPackages([ID]);
  const b = fakeBrowser();
  const q = installExportQueue({ browser: b });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID }, viewer);
  await tick();
  await q.onMessage({ exportJob: 'progress', id: ID, status: 'delivering', text: 'Saving the file…' }, frame(ID));
  const r = await q.onMessage({ exportJob: 'cancel', id: ID }, library);
  assert.equal(r.ok, false);
  assert.ok(!b.sent.some(m => m.exportFrame === 'cancel'));
  assert.equal(job(b).status, 'delivering');
});

test('deleting a recording stops its export and removes its jobs and packages', async () => {
  const keys = withPackages([ID, ID2]);
  const b = fakeBrowser();
  const q = installExportQueue({ browser: b });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID, sessionId: 's1' }, viewer);
  await q.onMessage({ exportJob: 'start', id: ID2, sessionId: 's2' }, viewer);
  await tick();
  await q.forget('s1');
  assert.ok(b.sent.some(m => m.exportFrame === 'cancel' && m.id === ID));
  assert.deepEqual(b.store[STATE_KEY].map(j => j.id), [ID2]);
  assert.deepEqual([...keys], [ID2]);
  await tick();
  assert.equal(q.running, ID2, 'the next job starts');
});

test('history keeps every active job and the last twenty that ended', async () => {
  const ids = Array.from({ length: 30 }, (_, i) => i.toString(16).padStart(32, '0'));
  withPackages(ids);
  const b = fakeBrowser();
  b.store[STATE_KEY] = ids.slice(1, 26).map(id => ({ id, status: 'failed', endedAt: 1 }));
  const q = installExportQueue({ browser: b });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ids[0], sessionId: 's1' }, viewer);
  for (const id of ids.slice(26)) await q.onMessage({ exportJob: 'start', id, sessionId: 's1' }, viewer);
  await tick();
  const kept = b.store[STATE_KEY];
  assert.ok(kept.some(j => j.id === ids[0] && j.status === 'running'));
  assert.equal(kept.filter(j => j.status === 'queued').length, 4);
  assert.equal(kept.filter(j => j.status === 'failed').length, 20);
});

test('a package that cannot be removed keeps the recording’s jobs, so the owed delete retries them', async () => {
  const keys = withPackages([ID]);
  const b = fakeBrowser();
  const q = installExportQueue({ browser: b });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID, sessionId: 's1' }, viewer);
  await tick();
  const open = globalThis.indexedDB.open;
  globalThis.indexedDB = { open() { const req = {}; queueMicrotask(() => { req.error = new Error('disk'); req.onerror(); }); return req; } };
  await assert.rejects(q.forget('s1'));
  assert.ok(b.store[STATE_KEY].some(j => j.id === ID), 'the job record stays for the retry');
  globalThis.indexedDB = { open };
  await q.forget('s1');
  assert.equal(keys.has(ID), false);
  assert.deepEqual(b.store[STATE_KEY], []);
});

// Kept copies for the Cloud upload review live in the extension's file system; here an in-memory folder.
function withReceipts(names, { fail = false } = {}) {
  const files = new Set(names.map(id => id + '.mp4'));
  const dir = {
    async *keys() { yield* [...files]; },
    async removeEntry(name) {
      if (dir.fail) throw Object.assign(new Error('busy'), { name: 'NoModificationAllowedError' });
      if (!files.delete(name)) throw Object.assign(new Error('none'), { name: 'NotFoundError' });
    },
    fail,
  };
  Object.defineProperty(globalThis.navigator, 'storage', { configurable: true, value: { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) } });
  return { files, dir };
}
const brokenPackages = () => { globalThis.indexedDB = { open() { const req = {}; queueMicrotask(() => { req.error = new Error('disk'); req.onerror(); }); return req; } }; };

test('P2: discarding a job whose files cannot be removed keeps the cleanup owed and finishes it at the next start', async () => {
  const keys = withPackages([ID]);
  const { files, dir } = withReceipts([ID]);
  const b = fakeBrowser();
  b.store[STATE_KEY] = [{ id: ID, sessionId: 's1', status: 'done', endedAt: 1, receipt: { recording: 's1' } }];
  const q = installExportQueue({ browser: b });
  await q.init();
  const open = globalThis.indexedDB.open;
  brokenPackages();
  dir.fail = true;
  const r = await q.onMessage({ exportJob: 'dismiss', id: ID }, library);
  assert.equal(r.ok, true);
  assert.equal(r.pending, true, 'the person is told the removal is still owed');
  assert.deepEqual(b.store[STATE_KEY], [], 'the job is gone from the list');
  assert.deepEqual(b.store[OWED_KEY], [ID], 'the cleanup is persisted before the job record goes');
  globalThis.indexedDB = { open };
  dir.fail = false;
  const restarted = installExportQueue({ browser: b });
  await restarted.init();
  assert.equal(keys.has(ID), false, 'the package is removed even though it is younger than an hour');
  assert.equal(files.has(ID + '.mp4'), false, 'the kept copy is removed');
  assert.deepEqual(b.store[OWED_KEY], []);
  delete globalThis.navigator.storage;
});

test('P2: a kept copy without a job is swept at start; copies of listed jobs stay', async () => {
  withPackages([]);
  const { files } = withReceipts([ID, ID2]);
  const b = fakeBrowser();
  b.store[STATE_KEY] = [{ id: ID2, status: 'done', endedAt: 1, receipt: {} }];
  await installExportQueue({ browser: b }).init();
  assert.deepEqual([...files], [ID2 + '.mp4']);
  delete globalThis.navigator.storage;
});

test('P2: history eviction owes the evicted jobs\' files and removes them', async () => {
  const ids = Array.from({ length: 22 }, (_, i) => (i + 1).toString(16).padStart(32, '0'));
  const keys = withPackages(ids);
  const { files } = withReceipts(ids.slice(0, 2));
  const b = fakeBrowser();
  b.store[STATE_KEY] = ids.slice(0, 21).map(id => ({ id, status: 'failed', endedAt: 1 }));
  const q = installExportQueue({ browser: b });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ids[21], sessionId: 's1' }, viewer);
  await q.onMessage({ exportJob: 'cancel', id: ids[21] }, library);
  await tick(50);
  assert.equal(b.store[STATE_KEY].length, 20);
  assert.equal(keys.has(ids[0]) || keys.has(ids[1]), false, 'evicted packages are removed');
  assert.equal(files.size, 0, 'evicted kept copies are removed');
  assert.deepEqual(b.store[OWED_KEY], []);
  delete globalThis.navigator.storage;
});

test('P2: lines tell cancel, retry and discard apart and never call a partial export Saved', () => {
  assert.match(jobLine({ status: 'cancelled' }), /Nothing was saved\. Retry renders it again; discard removes its data\./);
  assert.equal(jobLine({ status: 'done', partial: true, where: 'a.mp4' }), 'Partly saved: stopped before the end · a.mp4');
  assert.doesNotMatch(jobLine({ status: 'done', partial: true }), /^Saved/);
  assert.equal(jobLine({ status: 'done', where: 'a.mp4' }), 'Saved · a.mp4');
});

test('P2: a Retry while Discard is persisting its cleanup cannot restart the job', async () => {
  withPackages([ID]);
  const b = fakeBrowser();
  b.store[STATE_KEY] = [{ id: ID, sessionId: 's1', status: 'failed', endedAt: 1 }];
  const q = installExportQueue({ browser: b });
  await q.init();
  const set = b.storage.local.set;
  let release;
  b.storage.local.set = async o => { if (OWED_KEY in o && !release) await new Promise(r => { release = r; }); return set(o); };
  const discard = q.onMessage({ exportJob: 'dismiss', id: ID }, library);
  await tick();
  const retry = await q.onMessage({ exportJob: 'retry', id: ID }, viewer);
  release();
  assert.equal(retry.ok, false);
  assert.equal((await discard).ok, true);
  assert.deepEqual(b.store[STATE_KEY], []);
  assert.equal(q.running, null, 'nothing is left running for a job that is gone');
});

test('an agent job drops what is kept for a Retry, once the render has ended', async () => {
  const keys = withPackages([ID]);
  const b = fakeBrowser();
  const files = { connected: () => true };
  const q = installExportQueue({ browser: b, files: () => files });
  await q.init();
  await q.onMessage({ exportJob: 'start', id: ID, sessionId: 's1' }, viewer);
  await tick();
  const targets = [];
  q.claim(ID);
  const transfer = { chunk: async () => {}, close: async () => ({ path: '/w/a.zip', bytes: 3 }), abort: async () => {} };
  files.open = async (recording, name, bytes, target) => { targets.push(target); return transfer; };
  await q.onMessage({ exportJob: 'bridge-open', id: ID, name: 'a.zip', bytes: 3 }, frame(ID));
  assert.deepEqual(targets, ['job']);
  assert.equal((await q.onMessage({ exportJob: 'download', id: ID, url: 'blob:chrome-extension://abc/x', name: 'a.zip', bytes: 3 }, frame(ID))).ok, false);
  assert.deepEqual(b.dl, [], 'nothing goes to the downloads folder');
  const gone = q.dismiss(ID);
  await tick();
  assert.equal(keys.has(ID), true, 'a running render keeps its data');
  await q.onMessage({ exportJob: 'done', id: ID, result: { status: 'cancelled' } }, frame(ID));
  assert.equal((await gone).ok, true);
  assert.equal(keys.has(ID), false);
  assert.deepEqual(b.store[STATE_KEY], []);
  assert.equal((await q.dismiss(ID2)).ok, false);
});
