// Entry model, recording scope, Studio and the accidental-recording rule, in real Chromium with the unpacked
// extension. The toolbar icon is invoked with CDP Extensions.triggerAction (the same path as a
// click on the icon); the real popup is driven over its own CDP target.
//   node tests/e2e/studio.mjs [outDir]
import { workerURL } from './worker-url.mjs';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';
import { openPopup as openPopupAt, measure } from './popup-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-studio'));
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : '')); };

// pages with steady DOM activity and a button (a click is a step, so no recording here counts as accidental)
const PAGE = (name) => '<!doctype html><html><head><title>Page ' + name + '</title></head><body><h1>' + name + '</h1><div id="n">0</div><button id="b">Do ' + name + '</button>' +
  '<script>let n=0;setInterval(()=>{document.getElementById("n").textContent=String(++n)},250);document.getElementById("b").onclick=()=>{document.body.append("clicked "+Date.now())}</script></body></html>';
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(PAGE(new URL(req.url, 'http://x').pathname.split('/').pop() || 'root')); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + server.address().port;

async function launch(extraArgs = []) {
  const port = 9300 + Math.floor(Math.random() * 600);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-studio-'));
  const proc = spawn(chromium.executablePath(), ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + dir,
    '--disable-extensions-except=' + ext, '--load-extension=' + ext, '--enable-unsafe-extension-debugging',
    '--window-size=1920,1080', '--screen-info={0,0 1920x1080}', '--no-first-run', ...extraArgs, 'about:blank'], { stdio: 'ignore' });
  let browser;
  for (let i = 0; i < 60 && !browser; i++) { await sleep(250); browser = await chromium.connectOverCDP('http://127.0.0.1:' + port).catch(() => null); }
  const ctx = browser.contexts()[0];
  const sw = ctx.serviceWorkers().find((w) => w.url() === workerURL) || await ctx.waitForEvent('serviceworker', { predicate: (w) => w.url() === workerURL });
  const extId = new URL(sw.url()).host;
  const welcomeUrl = `chrome-extension://${extId}/library.html?welcome=1`;
  const welcome = ctx.pages().find(p => p.url() === welcomeUrl)
    || await ctx.waitForEvent('page', { predicate: p => p.url() === welcomeUrl, timeout: 15000 });
  await welcome.waitForLoadState('load');
  const bc = await browser.newBrowserCDPSession();
  const close = async () => { await browser.close().catch(() => {}); proc.kill(); try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch (e) { /* profile still in use */ } };
  return { port, browser, ctx, sw, extId, bc, close };
}

const openPopup = (B, prefix) => openPopupAt(B, prefix, out);

// ABX_ONLY_DSF=1 runs only the device-scale-factor popup checks at the end
const ONLY_DSF = !!process.env.ABX_ONLY_DSF;
// ================= main browser =================
if (!ONLY_DSF) {
const B = await launch();
const { ctx, sw, extId } = B;
const EXT = 'chrome-extension://' + extId + '/';
const ctl = await ctx.newPage();
await ctl.goto(EXT + 'settings.html');
const send = (msg) => ctl.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const state = () => sw.evaluate(async () => (await chrome.storage.local.get('afrState')).afrState || {});
const setSettings = (o) => ctl.evaluate(async (o) => { const k = 'abxSettings'; const cur = (await chrome.storage.local.get(k))[k] || {}; await chrome.storage.local.set({ [k]: Object.assign(cur, o) }); }, o);
const rawSettings = () => ctl.evaluate(async () => (await chrome.storage.local.get('abxSettings')).abxSettings || {});
const diagEntries = async () => (await send({ cmd: 'diag.export' })).entries || [];
// one read of a session's records from an extension page (extension CSP: no eval, so one fixed function)
const rec_ = (sid) => ctl.evaluate(async (sid) => {
  const db = await import('./db.js'); const d = await db.openDB();
  const s = await db.get(d, 'sessions', sid);
  const [chunks, steps, tabs] = await Promise.all(['chunks2', 'steps', 'tabs'].map((k) => db.getAllBySession(d, k, sid)));
  return { session: s ? { discardedAt: s.discardedAt || null, ms: s.endedAt - s.startedAt } : null,
    chunks: chunks.map((c) => ({ tabId: c.tabId, pageId: c.pageId, t0: c.t0, t1: c.t1 })), steps: steps.map((x) => ({ kind: x.kind, label: x.label })), tabs: tabs.length };
}, sid);
const chunksOf = async (sid) => (await rec_(sid)).chunks;
const perTab = (chunks) => { const m = {}; for (const c of chunks) m[c.tabId] = (m[c.tabId] || 0) + 1; return m; };
await setSettings({ openViewerOnStop: false });
await sleep(300);

// windows: A (this one) with a1, a2; B with b1, b2
const a1 = await ctx.newPage(); await a1.goto(BASE + '/p/a1');
const a2 = await ctx.newPage(); await a2.goto(BASE + '/p/a2');
const winB = await sw.evaluate((u) => chrome.windows.create({ url: [u + '/p/b1', u + '/p/b2'], focused: false, width: 1200, height: 900 }).then((w) => w.id), BASE);
await sleep(1500);
const tabIds = async () => sw.evaluate(async (base) => Object.fromEntries((await chrome.tabs.query({})).filter((t) => t.url.startsWith(base)).map((t) => [new URL(t.url).pathname.split('/').pop(), { id: t.id, windowId: t.windowId }])), BASE);
let T = await tabIds();
const pageFor = (name) => ctx.pages().find((p) => p.url().endsWith('/p/' + name));
const clickAll = async (names) => { for (const n of names) { const p = pageFor(n); if (p) await p.click('#b', { timeout: 3000 }).catch(() => {}); } };
check('setup: 4 tabs over 2 windows', T.a1 && T.a2 && T.b1 && T.b2 && T.a1.windowId === T.a2.windowId && T.b1.windowId === winB && T.a1.windowId !== winB, JSON.stringify(T));

// ---------- 1. toolbar icon opens the popup, never records ----------
const popupDefault = await sw.evaluate(() => chrome.action.getPopup({}));
check('toolbar: fresh profile has popup.html as the action popup', popupDefault === EXT + 'popup.html', popupDefault);
await a1.bringToFront();
let pop = await openPopup(B, BASE + '/p/a1');
await sleep(1500);
const st1 = await state();
const popUi = pop && await pop.ev(() => ({ record: document.querySelector('#toggle').innerText.trim(), studio: document.querySelector('#studio').innerText.trim(), scopes: [...document.querySelectorAll('[data-scope]')].map((b) => b.dataset.scope + ':' + b.getAttribute('aria-checked')) }));
check('toolbar: invoking the action opened the popup and started nothing', !!pop && !st1.recording && !st1.sessionId, JSON.stringify({ popUi, recording: !!st1.recording }));
const m1 = pop && await pop.ev(measure);
check('popup (real, 1x): sized to content, no scrollbar, footer flush', m1 && m1.sh <= m1.h && m1.sw <= m1.w && m1.mainOver <= 1 && m1.gapBelow === 0 && m1.gapRight === 0, JSON.stringify(m1));
if (pop) await pop.shot('real-popup-idle-1x.png');
const libraryPage = ctx.waitForEvent('page');
await pop.ev(() => document.querySelector('#studio').click());
const library = await libraryPage;
await library.waitForURL(EXT + 'library.html');
const afterStudio = await state();
check('popup: Open Studio opens the library without starting a recording', !afterStudio.recording && !afterStudio.sessionId, library.url());
await pop.close();
await library.close();

// Simulate the old option and the action override already written by the previous worker.
const oldPreferences = await rawSettings();
const retained = { openViewerOnStop: false, recordScope: 'window', quality: 'lite', strictPrivacy: true };
await setSettings({ ...retained, clickToRecord: true, toolbarClick: 'toggle' });
const worker = await ctx.newCDPSession(ctl);
const stopped = new Promise((resolve) => worker.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
  if (versions.some((v) => v.scriptURL === workerURL && v.runningStatus === 'stopped')) resolve();
}));
await worker.send('ServiceWorker.enable');
check('toolbar upgrade fixture: old runtime popup override is empty', await sw.evaluate(async () => {
  await chrome.action.setPopup({ popup: '' });
  return await chrome.action.getPopup({}) === '';
}));
await worker.send('ServiceWorker.stopAllWorkers');
let stopTimer;
try {
  await Promise.race([stopped, new Promise((_, reject) => { stopTimer = setTimeout(() => reject(new Error('Extension worker did not stop')), 5000); })]);
} finally {
  clearTimeout(stopTimer);
}
await send({ cmd: 'stats' });
await worker.detach();
const migratedPopup = await ctl.evaluate(() => chrome.action.getPopup({}));
const saved = await rawSettings();
check('toolbar upgrade: worker reload restores popup.html after legacy opt-in', migratedPopup === EXT + 'popup.html', JSON.stringify(migratedPopup));
check('toolbar upgrade: unrelated persisted preferences are untouched', Object.entries(retained).every(([k, v]) => saved[k] === v), JSON.stringify(saved));
if (migratedPopup !== EXT + 'popup.html') {
  await B.close();
  server.close();
  process.exit(1);
}
await a1.bringToFront();
pop = await openPopup(B, BASE + '/p/a1');
const upgradedIdle = await state();
check('toolbar upgrade, idle: action opens the popup without starting', !!pop && !upgradedIdle.recording && !upgradedIdle.sessionId);

// ---------- 2. This tab, through the real popup ----------
await pop.ev(() => document.querySelector('[data-scope="tab"]').click());
await sleep(200);
await pop.ev(() => document.querySelector('#toggle').click());
await sleep(1500);
let st = await state();
check('popup This tab: Record starts a recording of the active tab only', st.recording && st.scope && st.scope.mode === 'tab' && JSON.stringify(st.scope.tabIds) === JSON.stringify([T.a1.id]), JSON.stringify(st.scope));
const regTab = await sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length);
await pop.close();
await clickAll(['a1', 'a2', 'b1', 'b2']);
await sleep(2500);
// a real popup closes when the page gets focus, so Stop is a new icon click + Stop, as for a person
await a1.bringToFront();
pop = await openPopup(B, BASE + '/p/a1');
const stopLabel = await pop.ev(() => document.querySelector('#toggle').innerText.trim());
const stillRecording = await state();
check('toolbar upgrade, recording: action opens the popup without stopping or replacing the session', stopLabel === 'Stop' && stillRecording.recording && stillRecording.sessionId === st.sessionId, JSON.stringify({ stopLabel, sessionId: stillRecording.sessionId }));
await pop.ev(() => document.querySelector('#toggle').click());
await sleep(3500);
await pop.close();
check('popup while recording: the primary button is Stop and stops', stopLabel === 'Stop' && !(await state()).recording, stopLabel);
const sTab = st.sessionId;
let ch = perTab(await chunksOf(sTab));
check('This tab: only a1 produced chunks; nothing registered for other pages', Object.keys(ch).join() === String(T.a1.id) && regTab === 0, JSON.stringify({ chunks: ch, registered: regTab }));
await ctl.evaluate((prefs) => chrome.storage.local.set({ abxSettings: prefs }), oldPreferences);

// ---------- 3. This window (B); tabs opened later join only in that window ----------
st = await send({ cmd: 'start', scope: { mode: 'window', windowId: winB }, via: 'popup' });
await sleep(1200);
await sw.evaluate(({ u, w }) => chrome.tabs.create({ windowId: w, url: u + '/p/b3', active: false }), { u: BASE, w: winB });
await sw.evaluate((u) => chrome.tabs.create({ url: u + '/p/a3', active: false }), BASE);
await sleep(2500);
await clickAll(['a1', 'a2', 'b1', 'b2', 'b3', 'a3']);
await sleep(2500);
await send({ cmd: 'stop', via: 'popup' });
T = await tabIds();
ch = perTab(await chunksOf(st.sessionId));
const want3 = [T.b1.id, T.b2.id, T.b3.id].sort((x, y) => x - y).join();
check('This window: chunks only from b1, b2 and the new b3; not from window A or the new a3', Object.keys(ch).map(Number).sort((x, y) => x - y).join() === want3, JSON.stringify({ chunks: ch, want: want3 }));

// ---------- 4. Choose tabs (a1 + b1) through the real popup; navigation keeps recording; new tabs stay out ----------
await a1.bringToFront();
pop = await openPopup(B, BASE + '/p/a1');
await pop.ev(() => { document.querySelector('[data-scope="tabs"]').click(); });
await sleep(300);
const pick = await pop.ev((ids) => {
  for (const i of document.querySelectorAll('#picker input[data-tab]')) { const want = ids.includes(Number(i.dataset.tab)); if (i.checked !== want && !i.disabled) i.click(); }
  return { open: !document.querySelector('#picker').classList.contains('hidden'), rows: document.querySelectorAll('#picker .pp-tab').length, groups: [...document.querySelectorAll('.pp-win-h')].map((e) => e.textContent), checked: [...document.querySelectorAll('#picker input:checked')].map((i) => Number(i.dataset.tab)) };
}, [T.a1.id, T.b1.id]);
const mPick = await pop.ev(measure);
await pop.shot('real-popup-choose-1x.png');
check('popup Choose tabs: checklist grouped by window, two ticked, fits without a scrollbar', pick.open && pick.groups.length === 2 && pick.checked.length === 2 && mPick.sh <= mPick.h && mPick.mainOver <= 1, JSON.stringify({ pick, mPick }));
await pop.ev(() => document.querySelector('#toggle').click());
await sleep(1500);
st = await state();
check('Choose tabs: started with exactly the ticked tabs', st.recording && st.scope.mode === 'tabs' && st.scope.tabIds.slice().sort().join() === [T.a1.id, T.b1.id].sort().join(), JSON.stringify(st.scope));
await pop.close();
await a1.goto(BASE + '/p/a1next');
await sw.evaluate((u) => chrome.tabs.create({ url: u + '/p/a4', active: false }), BASE);
await sleep(2500);
await clickAll(['a1next', 'a2', 'b1', 'b2', 'a4']);
await sleep(2500);
await send({ cmd: 'stop', via: 'popup' });
const cks = await chunksOf(st.sessionId);
ch = perTab(cks);
const a1Pages = new Set(cks.filter((c) => c.tabId === T.a1.id).map((c) => c.pageId)).size;
check('Choose tabs: chunks only from a1 and b1; a1 kept recording after navigating (2 pages); new a4 stayed out', Object.keys(ch).map(Number).sort().join() === [T.a1.id, T.b1.id].sort().join() && a1Pages >= 2, JSON.stringify({ chunks: ch, a1Pages }));

// ---------- 5. add and remove the current tab while recording ----------
st = await send({ cmd: 'start', scope: { mode: 'tab', tabIds: [T.a2.id] }, via: 'popup' });
await sleep(1500);
const b2page = pageFor('b2');
await b2page.bringToFront();
await sw.evaluate((w) => chrome.windows.update(w, { focused: true }), winB);
await sleep(300);
pop = await openPopup(B, BASE + '/p/b2');
const before = await pop.ev(() => ({ tab: Number(document.querySelector('.pp-tabrow').dataset.tab), label: (document.querySelector('#tab-scope') || {}).innerText, note: document.querySelector('.pp-tabrow small') && document.querySelector('.pp-tabrow small').textContent }));
// the popup's current tab is the active tab of the last focused window (b2 when headless focus follows; else a1)
const addedId = before.tab;
const addedName = Object.keys(T).find((k) => T[k].id === addedId);
const mRec = await pop.ev(measure);
await pop.shot('real-popup-recording-1x.png');
await pop.ev(() => document.querySelector('#tab-scope').click());
await sleep(1200);
const after = await pop.ev(() => ({ label: (document.querySelector('#tab-scope') || {}).innerText, note: document.querySelector('.pp-tabrow small').textContent }));
await pop.close();
check('popup while recording: Add tab puts the current tab in, the row then offers Remove', /Add/.test(before.label) && /Not in/.test(before.note) && /Remove/.test(after.label) && /In this/.test(after.note) && mRec.sh <= mRec.h && mRec.mainOver <= 1, JSON.stringify({ before, after, mRec }));
await clickAll(['a2', addedName]);
await sleep(2500);
const rm = await send({ cmd: 'scope.remove', tabId: T.a2.id, via: 'popup' });
const removedAt = Date.now();
await sleep(800);
await a2.goto(BASE + '/p/a2after');
await sleep(2500);
await clickAll(['a2after', addedName]);
await sleep(2000);
await send({ cmd: 'stop', via: 'popup' });
const ck5 = await chunksOf(st.sessionId);
ch = perTab(ck5);
const lateA2 = ck5.filter((c) => c.tabId === T.a2.id && c.t0 > removedAt + 1500).length;
const steps5 = (await rec_(st.sessionId)).steps.filter((x) => x.kind === 'scope').map((x) => x.label);
check('add/remove: the added current tab (' + addedName + ') recorded after Add; a2 recorded before Remove and nothing after (not even after it navigated); nothing else', ch[addedId] > 0 && ch[T.a2.id] > 0 && lateA2 === 0 && rm.changed && !rm.inScope && Object.keys(ch).length === 2, JSON.stringify({ chunks: ch, addedId, lateA2, steps5 }));

// ---------- 6. All tabs with a tab removed: no page-wide registration, the rest still recorded after navigating ----------
st = await send({ cmd: 'start', scope: { mode: 'all' }, via: 'popup' });
await sleep(1500);
const reg1 = await sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length);
await send({ cmd: 'scope.remove', tabId: T.b1.id, via: 'popup' });
const rmAt = Date.now();
const reg2 = await sw.evaluate(async () => (await chrome.scripting.getRegisteredContentScripts()).length);
await pageFor('b2').goto(BASE + '/p/b2next');
await sleep(2500);
await clickAll(['b2next', 'b1', 'a1next']);
await sleep(2000);
await send({ cmd: 'stop', via: 'popup' });
const ck6 = await chunksOf(st.sessionId);
T = await tabIds();
const b2pages = new Set(ck6.filter((c) => c.tabId === T.b2next.id).map((c) => c.pageId)).size;
const lateB1 = ck6.filter((c) => c.tabId === T.b1.id && c.t0 > rmAt + 1500).length;
check('All tabs minus one: registration dropped (1 -> 0), b2 recorded across a navigation, b1 nothing after removal', reg1 === 1 && reg2 === 0 && b2pages >= 2 && lateB1 === 0, JSON.stringify({ reg1, reg2, b2pages, lateB1 }));
const bigSession = st.sessionId;

// ---------- 7. recent recordings: newest first, the just-stopped one included ----------
const rec = await send({ cmd: 'recent', limit: 3 });
const stNow = await state();
const starts = rec.recent.map((s) => s.startedAt);
check('recent: three newest, newest first, first = the recording afrState still names', rec.recent.length === 3 && starts.every((x, i) => i === 0 || starts[i - 1] >= x) && rec.recent[0].id === stNow.sessionId, JSON.stringify({ ids: rec.recent.map((s) => s.id), stateId: stNow.sessionId }));
await a1.bringToFront();
pop = await openPopup(B, BASE + '/p/a1next');
const rows = await pop.ev(() => [...document.querySelectorAll('#recent [data-id]')].map((b) => b.dataset.id));
check('popup recent list shows the same three, newest first', JSON.stringify(rows) === JSON.stringify(rec.recent.map((s) => s.id)), JSON.stringify(rows));

// ---------- 8. Open Studio starts nothing ----------
const startsBefore = (await diagEntries()).filter((e) => e.type === 'recording.start').length;
await pop.ev(() => document.querySelector('#studio').click());
await sleep(1500);
const lib = ctx.pages().find((p) => p.url() === EXT + 'library.html');
const startsAfter = (await diagEntries()).filter((e) => e.type === 'recording.start').length;
check('Open Studio opens the library (Recordings) and starts nothing', !!lib && !(await state()).recording && startsAfter === startsBefore, JSON.stringify({ lib: !!lib, startsBefore, startsAfter }));
if (lib) { await lib.setViewportSize({ width: 1440, height: 900 }); await lib.waitForTimeout(600); await lib.screenshot({ path: path.join(out, 'real-studio-library.png') }); }

// ---------- 9. a recording always opens in Director (stale Grid preference) ----------
await ctl.evaluate(() => chrome.storage.local.set({ abxViewer: { mode: 'grid', speed: 1 } }));
const v = await ctx.newPage();
await v.setViewportSize({ width: 1600, height: 900 });
await v.goto(EXT + 'viewer.html?session=' + bigSession);
await v.waitForFunction(() => window.__abx && window.__abx.stage && window.__abx.model, null, { timeout: 30000 });
await v.waitForTimeout(600);
const modeOf = () => v.evaluate(() => ({ state: window.__abx.mode, stage: window.__abx.stage.mode, director: document.querySelector('#mDirector').getAttribute('aria-pressed'), grid: document.querySelector('#mGrid').getAttribute('aria-pressed'), tabs: window.__abx.model.tabs.length }));
const m0 = await modeOf();
check('viewer: opens in Director although the stored preference says Grid', m0.state === 'director' && m0.stage === 'director' && m0.director === 'true' && m0.grid === 'false', JSON.stringify(m0));
await v.screenshot({ path: path.join(out, 'real-viewer-header.png'), clip: { x: 0, y: 0, width: 1600, height: 120 } });
await v.keyboard.press('g'); await v.waitForTimeout(300);
const mg = await modeOf();
await v.keyboard.press('d'); await v.waitForTimeout(300);
const md = await modeOf();
await v.click('#mGrid'); await v.waitForTimeout(300);
const mc = await modeOf();
await v.locator('#mGrid').blur();
await v.keyboard.press('1'); await v.waitForTimeout(300);
const mp = await modeOf();
const sync = (m, want) => m.state === want && m.stage === want && m.director === String(want === 'director') && m.grid === String(want === 'grid');
check('viewer: the Director/Grid switch matches the stage after G, D, a click and pinning tab 1 (key 1) from Grid', sync(mg, 'grid') && sync(md, 'director') && sync(mc, 'grid') && sync(mp, 'director'), JSON.stringify({ mg, md, mc, mp }));
await v.click('#mGrid'); await v.waitForTimeout(200);
await v.reload();
await v.waitForFunction(() => window.__abx && window.__abx.stage && window.__abx.model, null, { timeout: 30000 });
await v.waitForTimeout(400);
const mr = await modeOf();
const v2 = await ctx.newPage();
await v2.goto(EXT + 'viewer.html?session=' + sTab);
await v2.waitForFunction(() => window.__abx && window.__abx.stage && window.__abx.model, null, { timeout: 30000 });
const m2 = await v2.evaluate(() => ({ state: window.__abx.mode, stage: window.__abx.stage.mode }));
check('viewer: an explicit Grid holds for that recording in that tab; another recording opens in Director', sync(mr, 'grid') && m2.state === 'director' && m2.stage === 'director', JSON.stringify({ mr, m2 }));
await v2.close();
// the title uses the free space in the header ("httpbin, Wikipedia +33 · 9 Dec, 16:..." was cut with room to spare)
const vs = await ctx.newCDPSession(v);
const titles = [];
for (const [w, h, dsf] of [[2040, 1220, 1.65], [2244, 1342, 1.5], [1440, 900, 1]]) {
  await vs.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dsf, mobile: false });
  await v.waitForTimeout(300);
  titles.push(await v.evaluate(([w, dsf]) => {
    const n = document.querySelector('#name');
    n.value = 'httpbin, Wikipedia +33 · 9 Dec, 16:23';
    n.dispatchEvent(new Event('input'));
    const head = document.querySelector('.shell').getBoundingClientRect();
    const acts = document.querySelector('.shell-actions').getBoundingClientRect();
    return { w, dsf, full: n.scrollWidth <= n.clientWidth + 1, nameW: Math.round(n.getBoundingClientRect().width), gapToActions: Math.round(acts.left - document.querySelector('.vb-meta').getBoundingClientRect().right), headH: head.height };
  }, [w, dsf]));
  if (w === 2040) await v.screenshot({ path: path.join(out, 'real-viewer-header-2040x1220-1.65x.png'), clip: { x: 0, y: 0, width: w, height: 64 } });
}
await vs.send('Emulation.clearDeviceMetricsOverride');
check('viewer header: a long auto-name shows in full at 2040x1220@1.65, 2244x1342@1.5 and 1440x900', titles.every((t) => t.full && t.headH === 60), JSON.stringify(titles));
await v.close();

// ---------- 10. an explicit short recording is discarded (data freed) with Undo ----------
await setSettings({ openViewerOnStop: true });
await sleep(500);
const viewersBefore = ctx.pages().filter((p) => p.url().includes('viewer.html')).length;
const accidentalScope = { mode: 'tabs', tabIds: [(await tabIds()).a1next.id] };
const on1 = await send({ cmd: 'start', scope: accidentalScope, via: 'popup' });
await sleep(1000);
const off1 = await send({ cmd: 'stop', via: 'popup' });
check('explicit controls: Start and Stop transition the current recording', on1.recording === true && off1.recording === false && off1.sessionId === on1.sessionId, JSON.stringify({ on: !!on1.recording, off: !!off1.recording }));
const strayId = on1.sessionId;
const strayR = await rec_(strayId);
const stray = { discardedAt: strayR.session && strayR.session.discardedAt, chunks: strayR.chunks.length, ms: strayR.session && strayR.session.ms };
const recentNow = await send({ cmd: 'recent', limit: 3 });
const viewersAfter = ctx.pages().filter((p) => p.url().includes('viewer.html')).length;
check('accidental: a ' + stray.ms + ' ms recording with no actions is discarded (hidden, no viewer opened, Undo offered)', !!stray.discardedAt && off1.discarded && off1.discarded.id === strayId && !recentNow.recent.some((s) => s.id === strayId) && viewersAfter === viewersBefore, JSON.stringify({ stray, discarded: off1.discarded, viewersBefore, viewersAfter }));
await sleep(11500);
const goneR = await rec_(strayId);
const gone = { session: !!goneR.session, chunks: goneR.chunks.length, tabs: goneR.tabs };
check('accidental: after the undo window its session, chunks and tabs are deleted (had ' + stray.chunks + ' chunks)', !gone.session && gone.chunks === 0 && gone.tabs === 0 && stray.chunks > 0, JSON.stringify(gone));
// Undo
const on2 = await send({ cmd: 'start', scope: accidentalScope, via: 'popup' });
await sleep(800);
await send({ cmd: 'stop', via: 'popup' });
const undo = await send({ cmd: 'session.undoDiscard', id: on2.sessionId });
await sleep(11500);
const keptR = await rec_(on2.sessionId);
const kept = { session: !!keptR.session, discardedAt: keptR.session && keptR.session.discardedAt };
check('accidental: Undo keeps the recording past the undo window', undo && undo.ok && kept.session && !kept.discardedAt, JSON.stringify({ undo, kept }));
await setSettings({ openViewerOnStop: false });

// ---------- 11. diagnostics say how each start and stop was triggered ----------
const ents = await diagEntries();
const vias = (type) => ents.filter((e) => e.type === type).map((e) => e.via);
const startVia = vias('recording.start'), stopVia = vias('recording.stop');
check('diagnostics: recording.start/stop carry via, including popup; toolbar emitted no recording events', startVia.includes('popup') && stopVia.includes('popup') && startVia.every((via) => via && via !== 'icon') && stopVia.every((via) => via && via !== 'icon') && ents.some((e) => e.type === 'recording.discarded'), JSON.stringify({ startVia, stopVia }));

await B.close();
}

// ================= the real popup at other device scale factors =================
// 1.25x on a 1920x1080 screen; 1.5x, 1.65x and 2x on a 3840x2160 (4K) screen, as on a common laptop (150 % Windows scaling)
for (const dsf of [1, 1.25, 1.5, 1.65, 2]) {
  const X = await launch(['--force-device-scale-factor=' + dsf].concat(dsf >= 1.5 ? ['--screen-info={0,0 3840x2160}', '--window-size=3840,2160'] : []));
  const p = await X.ctx.newPage(); await p.goto(BASE + '/p/x');
  await p.bringToFront();
  await p.waitForFunction(() => document.hasFocus() && !document.hidden);
  const xp = await openPopup(X, BASE + '/p/x');
  const mi = xp ? await xp.ev(measure) : null;
  if (xp) { await xp.ev(() => document.querySelector('[data-scope="tabs"]').click()); await sleep(500); }
  const mc2 = xp ? await xp.ev(measure) : null;
  if (xp) { await xp.ev(() => document.querySelector('[data-scope="all"]').click()); await sleep(600); }
  const mb = xp ? await xp.ev(measure) : null;
  if (xp && (dsf === 1.5)) { await xp.shot('real-popup-choose-' + dsf + 'x.png'); }
  if (xp) await xp.close();
  check('popup (real) at DSF ' + dsf + ': idle, Choose tabs open and closed again fit without scrollbars, footer flush, popup shrinks back', mi && mc2 && Math.abs(mi.dpr - dsf) < 0.01 && mi.sh <= mi.h && mi.sw <= mi.w && mi.mainOver <= 1 && mc2.sh <= mc2.h && mc2.mainOver <= 1 && mi.gapBelow === 0 && mi.gapRight === 0 && mc2.gapBelow === 0 && mb && mb.h === mi.h && mb.gapBelow === 0, JSON.stringify({ mi, mc2, mb }));
  await X.close();
}

server.close();
fs.writeFileSync(path.join(out, 'studio.json'), JSON.stringify(results, null, 1));
const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
process.exit(failed.length ? 1 : 0);
