// "Back up finished recordings to a folder" end to end in real Chromium with the real native host: the switch in
// Settings, a sealed recording copied byte for byte, a trim replacing the copy, delete removing it (bridge connected,
// and bridge away then back), and both browser stores lost after a hard kill, then restored from the folder.
// Run: node tests/e2e/crash-safe-backup.mjs [--shots DIR] [--big MB]   (needs: npm i && npx playwright install chromium)
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const argv = process.argv.slice(2);
const shots = argv.includes('--shots') ? path.resolve(argv[argv.indexOf('--shots') + 1]) : null;
const BIG_MB = argv.includes('--big') ? Number(argv[argv.indexOf('--big') + 1]) : 50;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-backup-'));
const profile = path.join(tmp, 'profile');
const agentDir = path.join(tmp, 'agent');
const folder = path.join(agentDir, 'recording-backups');
fs.mkdirSync(profile);
const env = Object.assign({}, process.env, { OFFVIEW_AGENT_DIR: agentDir });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (req.url.startsWith('/big')) {
    // incompressible text, so the stored bytes grow fast: a recording of BIG_MB stored MB in well under a minute
    res.end('<!doctype html><title>Big fixture</title><div id="log"></div><script>const a = new Uint8Array(48 * 1024);' +
      'setInterval(() => { crypto.getRandomValues(a); let s = ""; for (let i = 0; i < a.length; i += 8192) s += btoa(String.fromCharCode(...a.subarray(i, i + 8192)));' +
      'const d = document.createElement("p"); d.textContent = s; log.append(d); if (log.children.length > 8) log.firstChild.remove(); }, 40);</script>');
    return;
  }
  res.end('<!doctype html><title>Backup fixture</title><p id="note">Fixture loaded</p><input id="field"><button id="go">Go</button><ol id="log"></ol>' +
    '<script>let n = 0; setInterval(() => { const li = document.createElement("li"); li.textContent = "tick " + (++n) + " " + "x".repeat(200); log.append(li); if (log.children.length > 40) log.firstChild.remove(); }, 100);</script>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;

let browser, worker, control;
async function boot() {
  for (const lock of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) await fsp.rm(path.join(profile, lock), { force: true });
  browser = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, viewport: { width: 1280, height: 900 }, env,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
  });
  worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  await sleep(800);
  for (const p of browser.pages()) if (p.url().includes('library.html')) await p.close().catch(() => {});
  control = await browser.newPage();
  await control.goto(new URL('/settings.html#agent', worker.url()).href);
  await control.waitForSelector('#backup-on', { state: 'attached' }); // in Agent control's Advanced fold
}
function hardKill() { try { execFileSync('pkill', ['-9', '-f', profile]); } catch (e) { /* none left */ } }
const send = (msg) => control.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const local = (key) => control.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
const bridgeState = () => control.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state || null);
async function waitFor(fn, label, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await fn();
    if (r) return r;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
    await sleep(100);
  }
}
const data = (id) => control.evaluate(async (sid) => {
  const { openDB, get, getAllBySession, loadSession } = await import('/db.js');
  const db = await openDB();
  try {
    const session = await get(db, 'sessions', sid);
    let dump = null, error = null;
    try { dump = session ? await loadSession(db, sid) : null; } catch (e) { error = String(e.message); }
    const events = dump ? dump.chunks.flatMap((c) => c.events) : [];
    const chunks = await getAllBySession(db, 'chunks2', sid);
    return { session, error, events: events.length, chunks: chunks.length, text: JSON.stringify(dump?.chunks || '').slice(0, 2e6) };
  } finally { db.close(); }
}, id);
const dirOf = (id) => control.evaluate(async (sid) => (await import('/safe/files.js')).safeName(sid), id);
// the sealed file in the Origin Private File System: name, size and SHA-256
const opfs = (dir) => control.evaluate(async (name) => {
  const root = await navigator.storage.getDirectory();
  const rec = await (await root.getDirectoryHandle('recordings-v1')).getDirectoryHandle(name).catch(() => null);
  if (!rec) return null;
  const out = {};
  for await (const [f, h] of rec.entries()) {
    const file = await h.getFile();
    const hex = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())), (n) => n.toString(16).padStart(2, '0')).join('');
    out[f] = { size: file.size, sha: hex };
  }
  return out;
}, dir);
const folderOf = (dir) => {
  const p = path.join(folder, dir);
  if (!fs.existsSync(p)) return null;
  const out = {};
  for (const f of fs.readdirSync(p)) { const b = fs.readFileSync(path.join(p, f)); out[f] = { size: b.length, sha: sha(b) }; }
  return out;
};
const sealedOf = async (id) => (await local('abxSafeCatalog'))?.[id]?.file || null;
async function setAgent(on) {
  const now = await control.evaluate(() => document.getElementById('agent-on').checked);
  if (now !== on) await control.click('label[for="agent-on"]');
  if (on) await waitFor(async () => (await bridgeState()) === 'connected', 'the bridge to connect');
  else await waitFor(async () => (await bridgeState()) === 'off', 'the bridge to stop');
}
async function record(route, ms = 2500) {
  const page = await browser.newPage();
  await page.goto(base + route);
  const tab = await control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url), page.url());
  const r = await send({ cmd: 'start', scope: { mode: 'tab', tabIds: [tab.id] } });
  assert.equal(r.recording, true, JSON.stringify(r));
  await waitFor(async () => (await data(r.sessionId)).chunks, 'first snapshot');
  await page.click('#go', { timeout: 1000 }).catch(() => {});
  await sleep(ms);
  return { page, id: r.sessionId };
}
async function finish(rec, label) {
  await send({ cmd: 'stop' });
  await rec.page.close();
  const file = await waitFor(() => sealedOf(rec.id), label + ' to be sealed', 90000);
  return { ...rec, file, dir: await dirOf(rec.id) };
}
const reconcileNow = () => control.evaluate(() => chrome.alarms.create('abx-cleanup', { when: Date.now() + 10 }));
const results = [];
const pass = (name, detail = '') => { results.push(name); log('PASS ' + name + (detail ? ' :: ' + detail : '')); };

try {
  // 0. off by default, and Settings says when the bridge is not installed
  await boot();
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  assert.equal(await control.evaluate(() => document.getElementById('backup-on').checked), false);
  assert.equal(await local('abxBackup'), undefined);
  await setAgent(true).catch(() => {});
  await waitFor(async () => (await bridgeState()) === 'not_installed', 'the not-installed state');
  if (!await control.evaluate(() => document.querySelector('#agent .st-advanced')?.open ?? true)) await control.click('#agent .st-advanced > summary');
  await control.click('label[for="backup-on"]');
  const notInstalled = await waitFor(async () => {
    const t = await control.textContent('#backup-state');
    return /Not installed\./.test(await control.textContent('#agent-bridge')) && t.includes('Backups need the local bridge. Follow the installation instructions above.') && t;
  }, 'the not-installed sentence');
  if (shots) { fs.mkdirSync(shots, { recursive: true }); await (await control.$('#agent')).screenshot({ path: path.join(shots, 'backup-not-installed.png') }); }
  pass('off by default; Settings shows the bridge is not installed', notInstalled);
  const desc = await control.textContent('label[for="backup-on"]');
  assert.match(desc, /about as much extra disk space as the recordings themselves/);

  // only Settings may write the switch
  const lib = await browser.newPage();
  await lib.goto(new URL('/library.html', worker.url()).href);
  const refused = await lib.evaluate(() => chrome.runtime.sendMessage({ cmd: 'backup.set', enabled: false }));
  await lib.close();
  assert.match(refused.error || '', /Only Offview Settings/);
  assert.deepEqual(await local('abxBackup'), { enabled: true });
  pass('the switch is written only from Settings', refused.error);

  const ins = spawnSync(process.execPath, [path.join(root, 'agent/install.mjs'), '--profile-dir', profile], { env, encoding: 'utf8' });
  assert.equal(ins.status, 0, ins.stderr);
  await setAgent(false);
  await setAgent(true);

  // 1. a finished recording is copied byte for byte
  const a = await finish(await (async () => {
    const r = await record('/a');
    await r.page.click('#go');
    await r.page.fill('#field', 'typed-secret-value');
    await r.page.locator('#note').evaluate((el) => { el.textContent = 'finished recording marker'; });
    await sleep(2500);
    return r;
  })(), 'recording A');
  const copyA = await waitFor(() => folderOf(a.dir)?.[a.file], 'the backup of A', 30000);
  const hereA = (await opfs(a.dir))[a.file];
  assert.deepEqual(copyA, hereA, 'the backup is the sealed file byte for byte');
  assert.ok(fs.readdirSync(path.join(folder, a.dir)).every((f) => /^(s-[a-z0-9]{6,24}\.abx|m\.abx)$/.test(f)));
  const raw = fs.readFileSync(path.join(folder, a.dir, a.file));
  assert.equal(raw.includes('typed-secret-value'), false, 'no typed text');
  assert.equal(raw.includes(a.id), true, 'sanity: the file holds the recording');
  const echo = await control.evaluate(async (sid) => { const { openDB, get } = await import('/db.js'); const d = await openDB(); try { return JSON.stringify(await get(d, 'abxEchoKeys', sid) || null); } finally { d.close(); } }, a.id);
  assert.equal(fs.statSync(path.join(folder, a.dir, a.file)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(folder, a.dir)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
  pass('sealed file copied byte for byte, private (0600 in 0700)', a.file + ' ' + hereA.size + ' B sha ' + hereA.sha.slice(0, 12) + ' echo key present: ' + (echo !== 'null'));

  // 2. m.abx follows an edit (Keep), and the trim replaces the copy
  await send({ cmd: 'session.keep', id: a.id, keep: true });
  await reconcileNow();
  const meta = await waitFor(async () => { const h = (await opfs(a.dir))['m.abx']; const c = folderOf(a.dir)?.['m.abx']; return h && c && h.sha === c.sha && c; }, 'm.abx in the folder', 20000);
  pass('m.abx (the edited row) copied byte for byte', meta.size + ' B');
  const before = await data(a.id);
  const trim = await send({ cmd: 'session.trim', id: a.id, range: { from: before.session.startedAt + 500, to: before.session.endedAt } });
  assert.ok(!trim.error, JSON.stringify(trim));
  const trimmed = await waitFor(async () => { const f = await sealedOf(a.id); return f && f !== a.file && f; }, 'the re-seal after the trim', 60000);
  const afterTrim = await waitFor(async () => { const c = folderOf(a.dir); return c && c[trimmed] && !c[a.file] && c; }, 'the old backup file to go', 30000);
  assert.deepEqual(afterTrim[trimmed], (await opfs(a.dir))[trimmed]);
  assert.equal(Object.keys(afterTrim).filter((f) => f.startsWith('s-')).length, 1);
  pass('trim: the new sealed file replaces the old copy', a.file + ' -> ' + trimmed);
  a.file = trimmed;

  // 3. delete with the bridge connected removes the copy
  const c = await finish(await record('/c'), 'recording C');
  await waitFor(() => folderOf(c.dir)?.[c.file], 'the backup of C', 30000);
  const del = await send({ cmd: 'session.delete', id: c.id });
  assert.ok(!del.error, JSON.stringify(del));
  await waitFor(() => !fs.existsSync(path.join(folder, c.dir)), 'the copy of C to be removed', 15000);
  pass('delete with the bridge connected removes the folder copy');

  // 4. delete while the bridge is away, then reconnect: removed
  const d = await finish(await record('/d'), 'recording D');
  const e = await finish(await record('/e'), 'recording E');
  await waitFor(() => folderOf(d.dir)?.[d.file] && folderOf(e.dir)?.[e.file], 'the backups of D and E', 30000);
  await setAgent(false);
  await send({ cmd: 'session.delete', id: d.id });
  await send({ cmd: 'session.delete', id: e.id });
  const owed = await local('abxBackupOwed');
  assert.ok(owed.removes[d.dir] && owed.removes[e.dir], JSON.stringify(owed));
  assert.ok(fs.existsSync(path.join(folder, d.dir)), 'the copy is still there while the bridge is away');
  await setAgent(true);
  await waitFor(() => !fs.existsSync(path.join(folder, d.dir)) && !fs.existsSync(path.join(folder, e.dir)), 'the owed removes', 15000);
  // the folder's copy goes first and the note that it was owed a moment later
  await waitFor(async () => !Object.keys((await local('abxBackupOwed')).removes).length, 'the owed removes to be settled', 5000);
  pass('delete while the bridge is away is honoured on reconnect');

  // 5. a big recording: seconds and MB/s to back up, and the extra bytes on disk
  const big = await record('/big');
  const bigStart = Date.now();
  let stored = 0;
  while (Date.now() - bigStart < 240000) {
    await sleep(3000);
    stored = await control.evaluate(async (sid) => {
      const { openDB, recount } = await import('/db.js');
      const d = await openDB();
      try { return (await recount(d, sid)).bytesStored; } finally { d.close(); }
    }, big.id);
    if (stored >= BIG_MB * 1024 * 1024) break;
  }
  const B = await finish(big, 'the big recording');
  const bigHere = (await opfs(B.dir))[B.file];
  const st = await waitFor(async () => { const x = (await local('abxBackupState'))?.dirs?.[B.dir]; return x?.file === B.file && x; }, 'the big backup', 300000);
  const secs = st.ms / 1000;
  assert.equal(folderOf(B.dir)[B.file].sha, bigHere.sha);
  const du = execFileSync('du', ['-sk', folder], { encoding: 'utf8' }).split('\t')[0];
  const opfsDir = path.join(profile, 'Default', 'File System');
  const duOpfs = execFileSync('du', ['-sk', opfsDir], { encoding: 'utf8' }).split('\t')[0];
  const opfsFiles = execFileSync('find', [opfsDir, '-type', 'f', '-size', '+1000k', '-printf', '%s %P; '], { encoding: 'utf8' });
  const opfsNames = JSON.stringify(Object.fromEntries(Object.entries(await opfs(B.dir)).map(([name, f]) => [name, f.size])));
  const bigEvents = (await data(B.id)).events;
  pass('big recording backed up', 'stored ' + (stored / 1048576).toFixed(1) + ' MB, sealed file ' + (bigHere.size / 1048576).toFixed(1) + ' MB copied and verified in ' + secs.toFixed(1) + ' s (' + (bigHere.size / 1048576 / secs).toFixed(1) + ' MB/s); backup folder on disk ' + du + ' KiB, OPFS on disk ' + duOpfs + ' KiB (' + opfsFiles + ') recording directory ' + opfsNames);

  // Settings shows the folder and what is backed up
  await control.reload();
  const shown = await waitFor(async () => { const t = await control.textContent('#backup-state'); return t.includes(folder) && /Backed up: 2 recordings/.test(t) && t; }, 'the folder line in Settings', 20000);
  if (shots) await (await control.$('#agent')).screenshot({ path: path.join(shots, 'backup-on.png') });
  pass('Settings shows the folder, count and bytes', shown);

  // 6. a delete while the bridge is away, then a hard kill and both browser stores lost
  const f = await finish(await record('/f'), 'recording F');
  await waitFor(() => folderOf(f.dir)?.[f.file], 'the backup of F', 30000);
  const aBefore = await data(a.id);
  // G has three pages and its backup is in the folder
  const gRec = await record('/g');
  for (const next of ['/g2', '/g3']) { await gRec.page.goto(base + next); await gRec.page.click('#go'); await sleep(2000); }
  const g = await finish(gRec, 'recording G');
  await waitFor(() => folderOf(g.dir)?.[g.file], 'the backup of G', 30000);
  const gBefore = await data(g.id);
  assert.ok(gBefore.text.includes('/g3'));
  await setAgent(false);
  await send({ cmd: 'session.delete', id: f.id });
  assert.ok((await local('abxBackupOwed')).removes[f.dir], 'the removal is owed by the time the delete is answered');
  // G is trimmed to its first page while the bridge is away, and sealed again here: the folder keeps the file from
  // before the trim until the bridge is back
  const gRange = await control.evaluate(async (sid) => {
    const { openDB, get, getAllBySession } = await import('/db.js');
    const db = await openDB();
    try {
      const first = (await getAllBySession(db, 'replayPages', sid)).sort((x, y) => x.t0 - y.t0)[0];
      return { from: (await get(db, 'sessions', sid)).startedAt, to: first.t1 };
    } finally { db.close(); }
  }, g.id);
  const gTrim = await send({ cmd: 'session.trim', id: g.id, range: gRange });
  assert.ok(!gTrim?.error && gTrim.droppedChunks >= 1, JSON.stringify(gTrim));
  const gFile2 = await waitFor(async () => { const now = await sealedOf(g.id); return now && now !== g.file && now; }, 'the trimmed G to be sealed again', 30000);
  const gTrimmed = await data(g.id);
  assert.ok(gTrimmed.events > 0 && gTrimmed.events < gBefore.events && !gTrimmed.text.includes('/g3'));
  assert.deepEqual(Object.keys(folderOf(g.dir)).filter((n) => n.startsWith('s-')), [g.file], 'the folder still holds the file from before the trim');
  await waitFor(async () => (await local('abxBackupOwed')).trims?.[g.dir]?.[0]?.file === gFile2, 'the trim to be noted as held by the new file');
  hardKill();
  await sleep(500);
  for (const p of ['IndexedDB', 'File System']) await fsp.rm(path.join(profile, 'Default', p), { recursive: true, force: true });
  assert.ok(fs.existsSync(path.join(folder, f.dir)), 'F is still in the folder');
  await boot();
  const lostReport = await waitFor(() => local('abxSafeReport'), 'the loss report', 30000);
  assert.equal(lostReport.recovered.length, 0, 'nothing left in the browser to restore from');
  assert.deepEqual(await local('abxBackup'), { enabled: true }, 'the switch survives');
  assert.equal(await control.evaluate(() => document.getElementById('agent-on').checked), false, 'Agent control was in the lost store');
  const restoreStart = Date.now();
  await setAgent(true);
  const report = await waitFor(async () => { const r = await local('abxSafeReport'); return r?.recovered?.length >= 3 && r; }, 'the restore from the folder', 120000);
  const restoredIn = (Date.now() - restoreStart) / 1000;
  const ids = report.recovered.map((r) => r.id).sort();
  assert.deepEqual(ids, [a.id, B.id, g.id].sort());
  assert.ok(report.recovered.every((r) => r.fromBackup));
  assert.equal(fs.existsSync(path.join(folder, f.dir)), false, 'the recording deleted while away is removed, not restored');
  assert.equal(await data(f.id).then((x) => !!x.session), false);
  const aBack = await data(a.id);
  assert.equal(aBack.error, null);
  assert.equal(aBack.events, aBefore.events);
  assert.equal(aBack.session.keep, true, 'the row as last edited (m.abx)');
  assert.ok(aBack.text.includes('finished recording marker'));
  const bBack = await data(B.id);
  assert.equal(bBack.error, null);
  assert.equal(bBack.events, bigEvents);
  assert.deepEqual(report.lost.map((l) => l.startedAt).filter((t) => t === aBefore.session.startedAt), []);
  const viewer = await browser.newPage();
  const errors = [];
  viewer.on('pageerror', (err) => errors.push(err.message));
  await viewer.goto(new URL('/viewer.html?session=' + encodeURIComponent(a.id), worker.url()).href);
  await sleep(3000);
  assert.deepEqual(errors, []);
  pass('both stores lost: restored from the folder, deleted F not restored', 'restored ' + (bigHere.size / 1048576).toFixed(1) + ' MB + A within ' + restoredIn.toFixed(1) + ' s of reconnecting; A ' + aBack.events + '/' + aBefore.events + ' events, big ' + bBack.events + '/' + bigEvents + ' events, viewer opened without errors');

  // 7. G came back from the file of before its trim, with the trim made again: what was cut out stays out
  const gBack = await waitFor(async () => { const x = await data(g.id); return x.session?.trim && !x.session.pendingScreenTrim ? x : null; }, 'the trim of G to be made again', 30000);
  assert.equal(gBack.error, null);
  assert.deepEqual(gBack.session.trim, gRange);
  assert.equal(gBack.text.includes('/g3'), false, 'the trimmed pages did not come back from the backup');
  assert.equal(gBack.events, gTrimmed.events);
  const gFile3 = await waitFor(async () => { const now = await sealedOf(g.id); const there = folderOf(g.dir) || {}; return now && now !== g.file && there[now] && !there[g.file] && now; }, 'the trimmed file to replace the older one in the folder', 60000);
  await waitFor(async () => !(await local('abxBackupOwed')).trims?.[g.dir], 'the trim to be settled with the folder');
  pass('trim while the bridge was away, then both stores lost: restored from the older file with the trim made again', gBack.events + ' of ' + gBefore.events + ' events, ' + g.file + ' -> ' + gFile3);
  log('crash-safe-backup: ok (' + results.length + ' checks)');
} finally {
  await browser?.close().catch(() => {});
  hardKill();
  server.close();
  if (!process.env.KEEP) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
}
