// The last thing that was saved can be seen. A page that rests holds its changes for some seconds: each is written with
// the time it happened, not with the time it left the page, so a reply that was on the page before Stop is not placed at
// Stop. When the last change of a recording lies just before or just after its end, it stays up for two seconds: in
// Studio and in the video of its tab.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { ffprobe } from './export-lib.mjs';

const ext = path.resolve(process.env.ABX_EXT || 'extension');
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-closing-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (req.url === '/frame') return res.end('<!doctype html><p id="inner">Frame</p>');
  res.end('<!doctype html><meta charset="utf-8"><title>Chat</title><style>body{margin:0;height:100vh;background:#1f4fd1;color:#fff;font:30px sans-serif}body.done{background:#0d7a3a}</style><p id="reply">Waiting</p><p id="other">0</p><iframe src="/frame"></iframe><x-part></x-part><script>document.querySelector("x-part").attachShadow({ mode: "open" }).innerHTML = "<p>Part</p>"</script>');
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const url = 'http://127.0.0.1:' + server.address().port + '/chat';
const downloads = path.join(dir, 'downloads');
await mkdir(downloads);
let sw;
// The first tab's own video, as the export window of Studio makes it.
async function cleanVideo(studio, name) {
  await studio.click('#export');
  await studio.waitForSelector('#insExport[data-open]');
  await studio.click('[data-kind="video"]');
  await studio.click('[data-presentation="clean"]');
  await studio.evaluate(() => { window.__abxLastExport = null; });
  await studio.click('#insExport [data-go]');
  await studio.waitForFunction(() => window.__abxLastExport?.status === 'background', null, { timeout: 30000 });
  const job = await studio.evaluate(() => window.__abxLastExport.job);
  let done;
  for (const t0 = Date.now(); ;) {
    done = ((await sw.evaluate(() => chrome.storage.local.get('abxExportJobs'))).abxExportJobs || []).find(j => j.id === job);
    if (done && !['queued', 'running', 'delivering'].includes(done.status)) break;
    assert.ok(Date.now() - t0 < 300000, 'the export timed out: ' + JSON.stringify(done));
    await sleep(500);
  }
  assert.equal(done.status, 'done', JSON.stringify(done));
  const zip = await sw.evaluate(async () => (await chrome.downloads.search({ orderBy: ['-startTime'], limit: 1 }))[0]?.filename);
  const out = path.join(dir, name);
  execFileSync('unzip', ['-q', zip, '-d', out]);
  const index = JSON.parse(await readFile(path.join(out, 'index.json'), 'utf8')), lane = index.lanes[0];
  return { lane, file: path.join(out, lane.file) };
}
const isGreen = (file, at) => {
  const b = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'crop=2:2:900:700', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
  return b[1] > b[2] && b[1] > 90;
};
const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true, downloadsPath: downloads,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1366,800'] });
try {
  sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const control = await ctx.newPage();
  await control.goto(origin + 'settings.html');
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'balanced', openViewerOnStop: false } }));
  const page = await ctx.newPage();
  await page.goto(url);
  const windowId = await control.evaluate(async () => (await chrome.windows.getCurrent()).id);
  const { sessionId } = await control.evaluate(w => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'window', windowId: w } }), windowId);
  await control.bringToFront(); // the chat is a tab in the background, as an agent's is
  await sleep(8000);
  const said = {};
  // a frame and a component that change after the page did: never written as earlier than they were
  const inside = {};
  for (const k of ['one', 'two']) {
    await page.evaluate((t) => { document.querySelector('#other').textContent = t; }, 'page ' + k);
    await sleep(1200);
    Object.assign(inside, await page.evaluate((t) => {
      document.querySelector('iframe').contentDocument.querySelector('#inner').textContent = 'frame ' + t;
      const at = { ['frame ' + t]: Date.now() };
      document.querySelector('x-part').shadowRoot.querySelector('p').textContent = 'part ' + t;
      return at;
    }, k));
    inside['part ' + k] = inside['frame ' + k];
    await sleep(4500);
  }
  for (const [text, wait] of [['First', 5300], ['Second', 6100], ['Closing reply', 2700]]) {
    said[text] = await page.evaluate((t) => { document.querySelector('#reply').textContent = t; if (t === 'Closing reply') document.body.className = 'done'; return Date.now(); }, text);
    await sleep(wait);
  }
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', openViewer: false }));
  await sleep(2000);
  const saved = await control.evaluate(async (id) => {
    const { openDB, dumpSession } = await import('./db.js');
    const db = await openDB();
    try {
      const dump = await dumpSession(db, id);
      return { endedAt: dump.session.endedAt, times: dump.chunks.filter(c => JSON.stringify(c.events).includes('Waiting') || c.tabId === dump.chunks.find(x => JSON.stringify(x.events).includes('Waiting'))?.tabId).sort((a, b) => a.seq - b.seq).flatMap(c => c.events).map(e => e.timestamp),
        changes: dump.chunks.flatMap(c => c.events).filter(e => e.type === 3 && e.data.source === 0).map(e => ({ at: e.timestamp, text: JSON.stringify(e.data) })) };
    } finally { db.close(); }
  }, sessionId);
  for (const [text, at] of Object.entries(said)) {
    const change = saved.changes.find(c => c.text.includes(text));
    assert.ok(change, text + ' is in the recording');
    console.log(text, 'written', change.at - at, 'ms after it happened,', saved.endedAt - change.at, 'ms before the end');
    assert.ok(Math.abs(change.at - at) < 300, text + ' has the time it happened');
  }
  for (const [text, at] of Object.entries(inside)) {
    const change = saved.changes.find(c => c.text.includes(text));
    assert.ok(change, text + ' is in the recording');
    assert.ok(change.at >= at - 50, text + ' is not written earlier than it was: ' + (change.at - at));
  }
  // the recorder's own tick takes its time a moment before the held changes it lets out
  assert.ok(saved.times.every((t, i) => !i || t >= saved.times[i - 1] - 10), 'the events stay in order');
  console.log('PASS a resting page\'s changes keep their time');

  // the same recording with its last change 36 ms before its end, and 4 ms after it as an earlier version could leave it
  for (const offset of [-36, 4]) {
  const older = await control.evaluate(async ({ id, offset }) => {
    const { openDB, dumpSession, importDump } = await import('./db.js');
    const db = await openDB();
    try {
      const dump = await dumpSession(db, id);
      const last = dump.chunks.flatMap(c => c.events).filter(e => e.type === 3 && e.data.source === 0 && JSON.stringify(e.data).includes('Closing reply')).at(-1).timestamp;
      const end = dump.session.endedAt;
      for (const c of dump.chunks) {
        c.events = c.events.filter(e => e.timestamp <= last).map(e => (e.timestamp === last ? { ...e, timestamp: end + offset } : e));
        c.t1 = c.events.at(-1)?.timestamp ?? c.t0;
      }
      dump.chunks = dump.chunks.filter(c => c.events.length);
      return { id: await importDump(db, dump), end };
    } finally { db.close(); }
  }, { id: sessionId, offset });
  const studio = await ctx.newPage();
  await studio.setViewportSize({ width: 1366, height: 800 });
  await studio.goto(origin + 'viewer.html?session=' + older.id);
  await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const shown = await studio.evaluate(async (url) => {
    const s = window.__abx, tab = s.model.tabs.find(t => t.firstUrl === url);
    s.T = s.model.end - 100;
    s.stage.setPinned(tab.tabId);
    s.stage.seek(s.T, { exact: true });
    await new Promise(r => setTimeout(r, 2000));
    return { text: s.stage.tiles.get(tab.tabId)?.r?.iframe?.contentDocument?.querySelector('#reply')?.textContent, after: s.model.end - s.model.session.endedAt };
  }, url);
  assert.equal(shown.text, 'Closing reply', 'Studio shows it shortly before the end: ' + JSON.stringify(shown));
  assert.ok(shown.after >= 1500 && shown.after <= 2500);
  console.log('PASS Studio shows a change saved ' + offset + ' ms from the end');

  // The two seconds are only played. Keeping nothing but them would delete the recording: Studio does not take such a
  // selection, and the worker refuses it.
  const cut = await studio.evaluate(async (id) => {
    const { model, tl } = window.__abx, end = model.recordedTo;
    tl.setSelection({ from: end + 300, to: end + 1300 });
    const none = tl.sel;
    tl.setSelection({ from: end - 2000, to: model.end });
    const { to } = tl.sel;
    tl.setSelection(null);
    const answer = await chrome.runtime.sendMessage({ cmd: 'session.trim', id, range: { from: model.session.endedAt + 300, to: model.session.endedAt + 1300 } });
    const { openDB, loadSession } = await import('./db.js');
    const db = await openDB();
    try { const { session, chunks } = await loadSession(db, id); return { none, over: to - end, error: answer?.error, trim: session.trim, chunks: chunks.length }; } finally { db.close(); }
  }, older.id);
  assert.deepEqual([cut.none, cut.over, cut.trim], [null, 0, undefined], JSON.stringify(cut));
  assert.match(cut.error, /nothing was trimmed/);
  assert.ok(cut.chunks > 0, 'the recording is still there');
  const { file, lane } = await cleanVideo(studio, 'files' + offset);
  const length = ffprobe(file).duration;
  const green = (at) => isGreen(file, at);
  assert.ok(!green(length - 3) && green(length - 1.6) && green(length - .3), 'the video shows it for its last moment: ' + JSON.stringify(lane));
  console.log('PASS the tab\'s video shows it for ' + Math.round(shown.after / 100) / 10 + ' s');
  await studio.close();
  }
  // an old recording, whose pages are in the store earlier versions wrote, is trimmed as before
  const old = await control.evaluate(async (id) => {
    const { openDB, dumpSession, importDump, loadSession } = await import('./db.js');
    const db = await openDB();
    try {
      const dump = await dumpSession(db, id), copy = await importDump(db, dump), { startedAt, endedAt } = dump.session;
      const tx = db.transaction(['chunks', 'chunks2', 'replayPages', 'steps'], 'readwrite');
      for (const store of ['chunks2', 'replayPages']) for (const key of await new Promise(r => { const q = tx.objectStore(store).index('session').getAllKeys(copy); q.onsuccess = () => r(q.result); })) tx.objectStore(store).delete(key);
      for (const { tabId, pageId, t0, t1, events } of dump.chunks) tx.objectStore('chunks').add({ sessionId: copy, tabId, pageId, t0, t1, events });
      tx.objectStore('steps').add({ sessionId: copy, tabId: dump.chunks[0].tabId, ts: endedAt - 4000, kind: 'click', label: 'Clicked "Go"' });
      await new Promise((r, no) => { tx.oncomplete = r; tx.onerror = tx.onabort = () => no(tx.error); });
      const answer = await chrome.runtime.sendMessage({ cmd: 'session.trim', id: copy, range: { from: endedAt - 6000, to: endedAt + 1900 } });
      const { session, chunks } = await loadSession(db, copy);
      return { answer, trim: session.trim && [session.trim.from - endedAt, session.trim.to - endedAt], chunks: chunks.length, startedAt };
    } finally { db.close(); }
  }, sessionId);
  assert.deepEqual([old.answer?.error, old.trim], [undefined, [-6000, 0]], JSON.stringify(old));
  assert.ok(old.chunks > 0);
  console.log('PASS an old recording is trimmed, to its stored end');
  // A part in which nothing was clicked is kept like any other: one from the middle, and the quiet end. What the page
  // showed then was drawn before the cut, and is there from the first moment.
  for (const [name, from, to, text] of [['middle', said.Second + 1000, said.Second + 5000, 'Second'], ['end', saved.endedAt - 2000, saved.endedAt, 'Closing reply']]) {
    const quiet = await control.evaluate(async ({ id, from, to }) => {
      const { openDB, dumpSession, importDump, loadSession } = await import('./db.js');
      const db = await openDB();
      try {
        const dump = await dumpSession(db, id);
        dump.steps.push({ tabId: dump.chunks[0].tabId, ts: dump.session.startedAt + 500, kind: 'click', label: 'Clicked "Go"' });
        const copy = await importDump(db, dump), before = await loadSession(db, copy);
        const answer = await chrome.runtime.sendMessage({ cmd: 'session.trim', id: copy, range: { from, to } });
        const { session, steps } = await loadSession(db, copy);
        return { id: copy, had: before.steps.length, inside: before.steps.filter(s => s.ts >= from && s.ts <= to).length, error: answer?.error, trim: session.trim, steps: steps.length };
      } finally { db.close(); }
    }, { id: sessionId, from, to });
    assert.deepEqual([quiet.had > 0, quiet.inside, quiet.error, quiet.trim, quiet.steps], [true, 0, undefined, { from, to }, 0], name + ': ' + JSON.stringify(quiet));
    const studio = await ctx.newPage();
    await studio.setViewportSize({ width: 1366, height: 800 });
    await studio.goto(origin + 'viewer.html?session=' + quiet.id);
    for (const again of [false, true]) {
      if (again) await studio.reload();
      await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
      const at = await studio.evaluate(async (url) => {
        const s = window.__abx, tab = s.model.tabs.find(t => t.firstUrl === url), read = async (T) => {
          s.T = T;
          s.stage.setPinned(tab.tabId);
          s.stage.seek(T, { exact: true });
          await new Promise(r => setTimeout(r, 1500));
          return s.stage.tiles.get(tab.tabId)?.r?.iframe?.contentDocument?.querySelector('#reply')?.textContent;
        };
        return { start: await read(s.model.start), end: await read(s.model.end - 50), length: s.model.end - s.model.start };
      }, url);
      assert.deepEqual([at.start, at.end], [text, text], name + ': ' + JSON.stringify(at));
    }
    const { file, lane } = await cleanVideo(studio, 'quiet-' + name), length = ffprobe(file).duration;
    assert.ok(Math.abs(length - (to - from) / 1000) < .3, name + ': ' + length + ' s ' + JSON.stringify(lane));
    const first = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', 'crop=2:2:900:700', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
    const page = name === 'end' ? [13, 122, 58] : [31, 79, 209];
    assert.ok(page.every((v, i) => Math.abs(v - first[i]) < 25), name + ': the first frame shows the page: ' + [...first.subarray(0, 3)]);
    console.log('PASS a trim keeps the quiet ' + name + ', and its video shows the page from the first frame');
    await studio.close();
  }
  console.log('closing reply seen: all checks passed');
} finally {
  await ctx.close();
  server.close();
  await rm(dir, { recursive: true, force: true });
}
