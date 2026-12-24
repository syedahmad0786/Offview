// End-to-end recorder test in real Chromium with the unpacked extension.
// Serves local pages, records 5 tabs, drives clicks/typing/SPA/hash routes, freezes and resumes a tab,
// discards and reloads a tab, kills the service worker mid-recording, then verifies the stored session
// through db.js loadSession in an extension page and replays every tab with lib/afr-replay.js.
// Run: node tests/e2e/recorder.mjs   (needs: npm i && npx playwright install chromium)
// Playwright only provides the Chromium binary: the browser is driven over raw CDP because Playwright's
// own page attachment keeps every tab "visible", which makes Page.setWebLifecycleState('frozen') a no-op.
import { workerURL } from './worker-url.mjs';
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : '')); };

// ---------- local pages ----------
const bigCss = Array.from({ length: 160 }, (_, i) => '.c' + i + '{color:#' + (100 + i) + ';margin:' + i + 'px;padding:' + (i % 7) + 'px}').join('\n');
const inlineCss = Array.from({ length: 120 }, (_, i) => '.i' + i + '{border:' + (i % 5) + 'px solid #' + (200 + i) + '}').join('\n');
const APP = '<!doctype html><html><head><title>Test app</title><link rel="stylesheet" href="/style.css"><style>' + inlineCss + '</style></head><body>' +
  '<nav aria-label="Main menu"><a href="#contacts" id="lnk">Contacts</a> <a href="#inbox">Inbox</a></nav>' +
  '<main><h1>Dashboard</h1><p id="owner">Owner: sara.ahmed@northwind.io, +92 300 1234567</p>' +
  '<div id="switcher"><span>Click here to switch</span><div>AI Suite</div><div>New</div><div>Ask AI</div><div>Launchpad</div><div>Agency Dashboard</div><div>Contacts Conversations Calendars</div></div>' +
  '<button id="send">Send</button> <button id="archive" aria-label="Archive"><svg width="10" height="10"></svg></button>' +
  '<p><label for="subject">Subject</label> <input id="subject" type="text"></p>' +
  '<div id="editor" contenteditable="true" aria-label="Message body" style="min-height:40px;border:1px solid #ccc"><p>Draft:</p></div>' +
  '<p><label>Password <input id="pw" type="password"></label></p>' +
  '<p><label for="country">Country</label> <select id="country"><option>Pakistan</option><option>Mars Colony</option></select></p>' +
  '<p><label><input id="remember" type="checkbox"> Remember me</label></p>' +
  '<div id="out">-</div></main>' +
  '<script>document.getElementById("send").onclick=()=>{document.getElementById("out").textContent="sent "+Date.now()}</script>' +
  '</body></html>';
const IDLE = '<!doctype html><html><head><title>Idle page</title></head><body><h1>Ticker</h1><div id="counter">0</div><button id="stop">Stop counter</button>' +
  '<script>let n=0;const t=setInterval(()=>{document.getElementById("counter").textContent=String(++n)},100);' +
  'document.getElementById("stop").onclick=()=>{clearInterval(t);document.getElementById("counter").textContent="final-"+n;}</script></body></html>';
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/style.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(bigCss); }
  if (u.pathname.startsWith('/idle')) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(IDLE); }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(APP);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = 'http://localhost:' + server.address().port;

// ---------- minimal CDP driver ----------
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-e2e-'));
const proc = spawn(chromium.executablePath(), [
  '--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + userDataDir, '--no-first-run', '--no-default-browser-check',
  '--window-size=1200,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext, 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((res, rej) => {
  let buf = '';
  proc.stderr.on('data', (d) => { buf += d; const m = buf.match(/ws:\/\/\S+/); if (m) res(m[0]); });
  setTimeout(() => rej(new Error('no DevTools endpoint: ' + buf.slice(0, 400))), 20000);
});
const ws = new WebSocket(wsUrl);
await new Promise((r) => { ws.onopen = r; });
let msgId = 0;
const pending = new Map();
const listeners = [];
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) { const p = pending.get(d.id); pending.delete(d.id); d.error ? p.rej(new Error(d.error.message)) : p.res(d.result); }
  else if (d.method) for (const l of listeners) l(d);
};
const cdp = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = ++msgId;
  pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});
const targets = async () => (await cdp('Target.getTargets')).targetInfos;
async function evalIn(sessionId, fn, arg) {
  const expression = typeof fn === 'function' ? '(' + fn.toString() + ')(' + JSON.stringify(arg === undefined ? null : arg) + ')' : fn;
  const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
  if (r.exceptionDetails) throw new Error('evaluate: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
  return r.result.value;
}
const KEYS = { Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }, Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 } };
class Tab {
  constructor(targetId, sessionId) { this.targetId = targetId; this.sessionId = sessionId; }
  static async attach(targetId) { const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true }); return new Tab(targetId, sessionId); }
  static async open(url) {
    const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' });
    const t = await Tab.attach(targetId);
    if (url) await t.goto(url);
    return t;
  }
  send(method, params) { return cdp(method, params, this.sessionId); }
  evaluate(fn, arg) { return evalIn(this.sessionId, fn, arg); }
  async goto(url) {
    await this.send('Page.navigate', { url });
    for (let i = 0; i < 100; i++) {
      await sleep(100);
      const st = await this.evaluate(() => [document.readyState, location.href]).catch(() => null);
      if (st && st[0] === 'complete' && st[1] !== 'about:blank') return;
    }
    throw new Error('load timeout ' + url);
  }
  bringToFront() { return this.send('Page.bringToFront'); }
  async click(sel) {
    const p = await this.evaluate((s) => { const e = document.querySelector(s); e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }, sel);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  }
  get mouse() { return { move: (x, y) => this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }) }; }
  get keyboard() {
    return {
      type: async (text, o = {}) => {
        for (const ch of text) {
          await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch });
          await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
          if (o.delay) await sleep(o.delay);
        }
      },
      press: async (k) => {
        await this.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyDown' }, KEYS[k]));
        await this.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, KEYS[k], { text: undefined }));
      },
    };
  }
  async fill(sel, text) { await this.click(sel); await this.keyboard.type(text); }
  selectOption(sel, label) {
    return this.evaluate(([s, l]) => { const e = document.querySelector(s); for (const o of e.options) if (o.text === l) e.value = o.value; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }, [sel, label]);
  }
  check(sel) { return this.click(sel); }
  textContent(sel) { return this.evaluate((s) => document.querySelector(s).textContent, sel); }
}

let swTarget = null;
for (let i = 0; i < 100 && !swTarget; i++) {
  swTarget = (await targets()).find((t) => t.type === 'service_worker' && t.url === workerURL);
  if (!swTarget) await sleep(100);
}
const extId = new URL(swTarget.url).host;
const EXT = 'chrome-extension://' + extId + '/';
const swEval = async (fn, arg) => {
  const t = (await targets()).find((x) => x.type === 'service_worker' && x.url === workerURL);
  const { sessionId } = await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  try { return await evalIn(sessionId, fn, arg); } finally { cdp('Target.detachFromTarget', { sessionId }).catch(() => {}); }
};
const pageErrors = [];
// ABX_SHOTS=<dir> saves screenshots of the viewer replaying what was recorded
async function shot(tab, name) {
  if (!process.env.ABX_SHOTS) return;
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }).catch(() => {});
  await sleep(1500);
  const { data } = await tab.send('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(process.env.ABX_SHOTS, { recursive: true });
  fs.writeFileSync(path.join(process.env.ABX_SHOTS, name), Buffer.from(data, 'base64'));
}

await sleep(800);
check('first run opens library.html?welcome=1', (await targets()).some((t) => t.url === EXT + 'library.html?welcome=1'));

const ctl = await Tab.open(EXT + 'popup.html');
const send = (msg) => ctl.evaluate((m) => chrome.runtime.sendMessage(m), msg);
await ctl.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false, quality: 'balanced' } }));

// tabs open before Start get executeScript; tabs opened after get the registered script
const a1 = await Tab.open(BASE + '/app.html');
const a2 = await Tab.open(BASE + '/app.html');
const injectedBefore = await a1.evaluate(() => typeof window.rrwebRecord);

const started = await send({ cmd: 'start' });
check('start returns recording state', started && started.recording === true && started.sessionId, JSON.stringify(started).slice(0, 80));
const sessionId = started.sessionId;
const action = await swEval(async () => ({ badge: await chrome.action.getBadgeText({}), title: await chrome.action.getTitle({}) }));
check('badge REC and title while recording', action.badge === 'REC' && /recording/i.test(action.title), JSON.stringify(action));
const regs = await swEval(() => chrome.scripting.getRegisteredContentScripts());
check('content script registered only while recording', regs.length === 1 && regs[0].id === 'abx', JSON.stringify(regs.map((r) => r.js)));

const b = await Tab.open(BASE + '/app.html?tab=b');
const d = await Tab.open(BASE + '/idle.html');
const c = await Tab.open(BASE + '/app.html?tab=c');
await sleep(1500);
const tabIds = await ctl.evaluate(async (base) => (await chrome.tabs.query({ url: base + '/*' })).map((t) => ({ id: t.id, url: t.url })), BASE);
const tabIdOf = (u) => tabIds.find((t) => t.url === u).id;
const idD = tabIdOf(BASE + '/idle.html');
const idC = tabIdOf(BASE + '/app.html?tab=c');
check('page had no capture code before Start', injectedBefore === 'undefined');

// ---------- interactions in a1 ----------
await a1.bringToFront();
await a1.click('#send');
await sleep(150);
await a1.click('#archive');
await sleep(150);
await a1.evaluate(() => document.getElementById('switcher').click()); // a click on a whole container
await sleep(150);
await a1.click('#subject');
await a1.keyboard.type('secret typed text', { delay: 15 });
await a1.keyboard.press('Enter');
await a1.fill('#pw', 'hunter2pass');
await a1.click('#editor p'); await a1.keyboard.press('End'); await a1.keyboard.type(' rich editor words', { delay: 15 });
await a1.keyboard.press('Enter'); await a1.keyboard.type('second line in editor', { delay: 10 });
await a1.selectOption('#country', 'Mars Colony');
await a1.check('#remember');
await sleep(150);
await a1.keyboard.press('Escape');
// SPA: Gmail-style triple pushState of the same URL, then a hash route
await a1.evaluate(() => { for (let i = 0; i < 3; i++) history.pushState({}, '', '/app/inbox'); });
await sleep(300);
await a1.evaluate(() => { location.hash = 'contacts'; });
await sleep(300);
await a1.evaluate(() => history.pushState({}, '', '/app/orders/123456'));
await sleep(1500);

// ---------- idle throttling on d (no interaction for 11 s) ----------
await d.bringToFront();
await d.mouse.move(15, 15);
const idleStart = Date.now();
await sleep(11000);
const idleEnd = Date.now();
await d.click('#stop');
const finalCounter = await d.textContent('#counter');
await sleep(300);

// ---------- kill the service worker mid-recording ----------
const before = await ctl.evaluate(async () => chrome.runtime.sendMessage({ cmd: 'stats' }));
await swEval(() => { globalThis.__abxE2eMarker = 1; return 1; });
let killed = false;
try { await a2.send('ServiceWorker.enable'); await a2.send('ServiceWorker.stopAllWorkers'); killed = 'stopAllWorkers'; } catch (e) { console.log('stopAllWorkers failed', e.message); }
if (!killed) { const t = (await targets()).find((x) => x.type === 'service_worker' && x.url === workerURL); await cdp('Target.closeTarget', { targetId: t.targetId }); killed = 'closeTarget'; }
await sleep(150);
const swGone = !(await targets()).some((x) => x.type === 'service_worker' && x.url === workerURL);
// activity while the SW is down (the tabs reconnect, which starts a fresh SW)
await a2.bringToFront();
for (let i = 0; i < 5; i++) { await a2.click('#send'); await sleep(120); }
await b.click('#archive');
await sleep(2500);
const marker = await swEval(() => globalThis.__abxE2eMarker || null);
check('service worker was killed mid-recording and restarted', killed && marker === null, killed + ', gone right after kill: ' + swGone + ', marker after: ' + marker + ', chunks before kill: ' + before.session.chunkCount);

// ---------- freeze / resume b ----------
await a1.bringToFront();
await b.send('Page.setWebLifecycleState', { state: 'frozen' });
await sleep(1500);
await b.send('Page.setWebLifecycleState', { state: 'active' });
await sleep(1500);
await b.click('#send');

// ---------- discard + reload c ----------
await ctl.evaluate((id) => chrome.tabs.discard(id), idC);
await sleep(1200);
const afterDiscard = await ctl.evaluate(async (base) => (await chrome.tabs.query({ url: base + '/app.html?tab=c' })).map((t) => ({ id: t.id, discarded: t.discarded })), BASE);
await ctl.evaluate((id) => chrome.tabs.reload(id), afterDiscard[0].id);
await sleep(2500);
const cTarget = (await targets()).find((t) => t.type === 'page' && t.url === BASE + '/app.html?tab=c');
if (cTarget) { const cPage = await Tab.attach(cTarget.targetId); await cPage.click('#send').catch((e) => console.log('click c', e.message)); }
await sleep(1500);

const live = await send({ cmd: 'stats' });
check('stats while recording', live.state.recording && live.tabs.total >= 5 && live.bytesStored > 0 && live.eventsPerMin > 0,
  JSON.stringify({ tabs: live.tabs, steps: live.steps, bytesRaw: live.bytesRaw, bytesStored: live.bytesStored, eventsPerMin: live.eventsPerMin }));

// ---------- stop ----------
const stopped = await send({ cmd: 'stop' });
check('stop returns state', stopped && stopped.recording === false);
await sleep(1500);
const dx = await send({ cmd: 'diag.export' });
{
  const ty = (t) => dx.entries.filter((e) => e.type === t);
  check('diagnostics: SW restart during recording, reconnects, frozen/resumed/discarded tabs and chunk writes are logged',
    ty('sw.start').some((e) => e.restartedDuringRecording) && ty('page.hello').some((e) => e.reconnects > 0) && ty('tab.frozen').length > 0 && ty('tab.resumed').length > 0 && ty('tab.discarded').length > 0 && ty('chunks').some((e) => e.written > 0) && ty('recording.stop').length === 1,
    JSON.stringify(Object.fromEntries(['sw.start', 'page.hello', 'port.connect', 'port.disconnect', 'tab.frozen', 'tab.resumed', 'tab.discarded', 'chunks', 'recording.start', 'recording.stop'].map((t) => [t, ty(t).length]))));
  const evc = ty('chunks').reduce((a, e) => a + (e.eventCount || 0), 0);
  check('diagnostics: chunk entries count the events written', evc > 0, 'eventCount sum ' + evc);
  const raw = JSON.stringify(dx);
  check('diagnostics: only origins, no paths, page text or typed text', !/app\.html|Dashboard|secret typed|final-\d/.test(raw) && dx.entries.filter((e) => e.origin).every((e) => !/\/[a-z]/i.test(e.origin.replace(/^[a-z-]+:\/\//, ''))), dx.entries.length + ' entries');
}
const regsAfter = await swEval(() => chrome.scripting.getRegisteredContentScripts());
check('content script unregistered after Stop', regsAfter.length === 0);
const leftover = await a1.evaluate(() => ({ active: window.__abxActive || null }));
check('injected tab is idle after Stop', !leftover.active);
// a stopped page records nothing more (no capture listeners left)
const ctlBefore = await ctl.evaluate(async (id) => {
  const { openDB, countBySession } = await import('./db.js');
  return countBySession(await openDB(), 'chunks2', id);
}, sessionId);
await a1.click('#send'); await a1.mouse.move(10, 10); await a1.mouse.move(200, 200);
await sleep(2000);
const ctlAfter = await ctl.evaluate(async (id) => {
  const { openDB, countBySession } = await import('./db.js');
  return countBySession(await openDB(), 'chunks2', id);
}, sessionId);
check('no data after Stop + drain', ctlAfter === ctlBefore, ctlBefore + ' -> ' + ctlAfter);
const action2 = await swEval(async () => ({ badge: await chrome.action.getBadgeText({}), title: await chrome.action.getTitle({}) }));
check('badge cleared after Stop', action2.badge === '', JSON.stringify(action2));

// ---------- verify the stored session ----------
const report = await ctl.evaluate(async ({ id, base, idD, idleStart, idleEnd, finalCounter }) => {
  const { openDB, loadSession, getAllBySession, get } = await import('./db.js');
  const db = await openDB();
  let progress = [];
  const dump = await loadSession(db, id, { onProgress: (p) => progress.push(p) });
  const session = await get(db, 'sessions', id);
  const blobs = await getAllBySession(db, 'blobs', id);
  const raw2 = await getAllBySession(db, 'chunks2', id);
  const out = { session: { name: session.name, bytesRaw: session.bytesRaw, bytesStored: session.bytesStored, chunkCount: session.chunkCount, stepCount: session.stepCount, tabCount: session.tabCount, capturedTabs: session.capturedTabs, frozenTabs: session.frozenTabs, discardedTabs: session.discardedTabs, hosts: session.hosts.map((h) => h.host + ':' + h.interactions + ':' + (h.favicon ? 'fav' : 'nofav')), activitySum: session.activity.reduce((a, b) => a + b, 0), autoName: session.autoName } };
  out.progressLast = progress[progress.length - 1];
  // gzip bytes in the row, or (crash-safe layout) a pointer to them in the recording's file
  out.allZ = raw2.every((c) => (c.z instanceof Uint8Array || (Array.isArray(c.f) && c.f[2] > 0)) && !c.json);
  out.logicalBytes = 0;
  const pages = new Map();
  for (const c of dump.chunks) {
    if (!pages.has(c.pageId)) pages.set(c.pageId, { tabId: c.tabId, seqs: [], events: [] });
    const p = pages.get(c.pageId);
    p.seqs.push(c.seq);
    for (const e of c.events) p.events.push(e);
    out.logicalBytes += JSON.stringify(c.events).length;
  }
  out.pages = [];
  for (const [pageId, p] of pages) {
    p.seqs.sort((a, b) => a - b);
    const holes = [];
    for (let i = 0; i < p.seqs.length; i++) if (p.seqs[i] !== i) { holes.push(i); break; }
    out.pages.push({ pageId, tabId: p.tabId, chunks: p.seqs.length, maxSeq: p.seqs[p.seqs.length - 1], holes, full: p.events.filter((e) => e.type === 2).length, events: p.events.length });
  }
  const steps = dump.steps;
  out.steps = steps.map((s) => ({ tabId: s.tabId, kind: s.kind, label: s.label, verb: s.verb, target: s.target, ts: s.ts, url: s.url }));
  const all = JSON.stringify(dump);
  out.originals = ['secret typed text', 'rich editor words', 'second line in editor'].every(x => all.includes(x));
  out.leaks = all.includes('hunter2pass') || steps.some(s => /Mars|secret typed text|rich editor words|second line in editor/.test(s.label));
  out.unresolved = all.includes('\\u0000abx:');
  // The session keeps only keyed 64-bit tags of typed words; the key belongs to the separate local store.
  await import(chrome.runtime.getURL('shared/detect.js'));
  const ty = session.typed || {};
  const key = await get(db, 'abxEchoKeys', id);
  const tagsOf = (v) => ['', 'n:', 'r:'].flatMap(only => globalThis.ABX.detect.typedHashes(key, v, { only }));
  const marker = new Set(tagsOf('some other value')); // every set of tags carries the marker of the tag format
  out.typed = {
    shape: Object.keys(ty).sort().join(','), key: /^[A-Za-z0-9_-]{43}$/.test(key || ''), n: (ty.h || []).length, secrets: ty.secrets,
    allTags: (ty.h || []).every((t) => /^[A-Za-z0-9_-]{11}$/.test(t)),
    typedHashed: globalThis.ABX.detect.typedHashes(key, 'secret typed text', { only: 'n:' }).every((t) => (ty.h || []).includes(t)),
    passwordHashed: tagsOf('hunter2pass').some((t) => (ty.h || []).includes(t) && !marker.has(t)),
  };
  // blobs: the shared stylesheet stored once even though several tabs sent it
  out.blobCount = blobs.length;
  out.blobHashes = blobs.map((b) => b.hash);
  const css = raw2.filter((c) => c.tabId !== idD);
  out.cssRefTabs = 0;
  // events of the idle page (d)
  const dEvents = [...pages.values()].filter((p) => p.tabId === idD).flatMap((p) => p.events).sort((a, b) => a.timestamp - b.timestamp);
  const mut = (e) => e.type === 3 && e.data.source === 0;
  const inIdle = dEvents.filter((e) => mut(e) && e.timestamp > idleStart + 6500 && e.timestamp < idleEnd);
  const beforeIdle = dEvents.filter((e) => mut(e) && e.timestamp > idleStart && e.timestamp < idleStart + 4500);
  out.idle = { mutationsFrozenWindow: inIdle.length, frozenWindowMs: idleEnd - idleStart - 6500, mutationsFirst4500ms: beforeIdle.length, ticks: dEvents.filter((e) => e.type === 5 && e.data.tag === 'abx-tick').length };
  const clickIdx = dEvents.findIndex((e) => e.type === 3 && e.data.source === 2 && e.data.type === 2);
  const finalIdx = dEvents.findIndex((e) => mut(e) && JSON.stringify(e.data).includes('final-'));
  const lastMutBeforeClick = dEvents.slice(0, clickIdx).reverse().find(mut);
  out.idle.order = { clickIdx, finalIdx, lastBeforeClick: lastMutBeforeClick ? JSON.stringify(lastMutBeforeClick.data.adds.concat(lastMutBeforeClick.data.texts)).slice(0, 80) : null, lastBeforeClickTs: lastMutBeforeClick && lastMutBeforeClick.timestamp, clickTs: clickIdx >= 0 ? dEvents[clickIdx].timestamp : null };
  out.finalCounter = finalCounter;

  // replay every tab with lib/afr-replay.js
  await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'lib/afr-replay.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
  const warns = [];
  const ow = console.warn;
  console.warn = (...a) => { warns.push(a.map(String).join(' ').slice(0, 160)); };
  out.replay = [];
  for (const [pageId, p] of pages) {
    const evs = p.events.slice().sort((a, b) => a.timestamp - b.timestamp);
    const first = evs.findIndex((e) => e.type === 4);
    if (first < 0) { out.replay.push({ pageId, skipped: 'no meta' }); continue; }
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-5000px;top:0;width:1200px;height:800px';
    document.body.appendChild(host);
    const w0 = warns.length;
    let error = null;
    let counter = null;
    try {
      const r = new rrweb.Replayer(evs.slice(first), { root: host, showWarning: true, mouseTail: false });
      const dur = evs[evs.length - 1].timestamp - evs[first].timestamp;
      r.pause(dur + 1);
      await new Promise((x) => setTimeout(x, 50));
      const doc = r.iframe.contentDocument;
      counter = doc.getElementById('counter') ? doc.getElementById('counter').textContent : null;
      out.replay.push({ pageId, tabId: p.tabId, ok: true, warnings: warns.length - w0, counter, hasMain: !!doc.querySelector('main, h1') });
      r.destroy && r.destroy();
    } catch (e) { error = String(e); out.replay.push({ pageId, tabId: p.tabId, ok: false, error }); }
    host.remove();
  }
  console.warn = ow;
  out.warnSamples = warns.slice(0, 5);
  return out;
}, { id: sessionId, base: BASE, idD, idleStart, idleEnd, finalCounter });

const S = report.session;
const steps = report.steps;
const labels = steps.map((s) => s.label);
console.log('\nSteps:'); for (const s of steps) console.log('  tab ' + s.tabId + ' ' + s.kind.padEnd(9) + s.label);
console.log('\nPages:'); for (const p of report.pages) console.log('  ' + JSON.stringify(p));

check('every captured page has a full snapshot', report.pages.every((p) => p.full >= 1), report.pages.length + ' pages');
check('seq numbers have no holes (nothing lost across the SW kill)', report.pages.every((p) => p.holes.length === 0 && p.chunks === p.maxSeq + 1));
check('every chunk stored as gzip (z, or f pointing into its file)', report.allZ);
check('loadSession onProgress reaches 1', report.progressLast === 1, String(report.progressLast));
check('blob references all resolved', !report.unresolved);
check('typed and editable originals stored, password absent, typing and option text absent from labels', report.originals && !report.leaks);
check('typed values: the session holds 11-character tags and how many of them may be secrets, not the separate local key (the typed field\'s words are among them, the password\'s are not)',
  report.typed.shape === 'h,secrets,v' && Number.isInteger(report.typed.secrets) && report.typed.secrets >= 0 && report.typed.secrets <= report.typed.n && report.typed.key && report.typed.n > 0 && report.typed.allTags && report.typed.typedHashed && !report.typed.passwordHashed, JSON.stringify(report.typed));
for (const want of ['Clicked Send', 'Clicked Archive', 'Clicked in Dashboard', 'Clicked into Subject', 'Typed in Subject', 'Pressed Enter in Subject', 'Changed Country', 'Checked Remember me', 'Pressed Escape']) {
  check('step label: ' + want, labels.includes(want));
}
check('container click is not labelled from its text', !labels.some((l) => /Click here to switch|AI Suite/.test(l)));
const inbox = steps.filter((s) => s.kind === 'spa' && s.url.endsWith('/app/inbox'));
check('nav dedupe: triple pushState gives one spa step', inbox.length === 1, inbox.length + ' steps');
check('hash route gives a spa step', steps.some((s) => s.kind === 'spa' && s.url.endsWith('#contacts')));
check('spa label drops ids', steps.some((s) => s.kind === 'spa' && s.label === 'Went to localhost/app/orders'), labels.filter((l) => l.startsWith('Went to localhost/app/o')).join('|'));
check('nav steps exist for page loads', steps.some((s) => s.kind === 'nav'));
const frozen = steps.find((s) => s.kind === 'frozen');
const resumed = steps.find((s) => s.kind === 'resumed');
check('frozen and resumed steps', frozen && resumed, frozen && resumed ? 'tab ' + frozen.tabId : '');
const bPages = report.pages.filter((p) => resumed && p.tabId === resumed.tabId);
check('new full snapshot after resume', bPages.some((p) => p.full >= 2), JSON.stringify(bPages.map((p) => p.full)));
check('discarded and restored steps', steps.some((s) => s.kind === 'discarded') && steps.some((s) => s.kind === 'restored'));
const cPagesAll = report.pages.filter((p) => p.tabId === idC || (afterDiscard[0] && p.tabId === afterDiscard[0].id));
check('discarded tab captured again after reload (2 pages, same logical tab)', cPagesAll.length >= 2, JSON.stringify(cPagesAll.map((p) => p.tabId)));
check('blobs deduped across tabs of the same page (shared CSS stored once)', report.blobCount <= 3 && report.blobCount >= 1, report.blobCount + ' blobs for ' + report.pages.length + ' pages');
check('gzip: bytesStored << bytesRaw', S.bytesStored < S.bytesRaw / 3, S.bytesRaw + ' -> ' + S.bytesStored);
check('idle throttling coalesces mutations', report.idle.mutationsFrozenWindow <= Math.ceil(report.idle.frozenWindowMs / 4000) + 2 && report.idle.mutationsFirst4500ms > report.idle.mutationsFrozenWindow, JSON.stringify(report.idle));
check('order around the interaction: coalesced mutation, then click, then its mutation', report.idle.order.clickIdx > 0 && report.idle.order.finalIdx > report.idle.order.clickIdx && report.idle.order.lastBeforeClick, JSON.stringify(report.idle.order));
const dReplay = report.replay.find((r) => r.tabId === idD);
check('replayed idle page ends on the live value (nothing lost)', dReplay && dReplay.counter === report.finalCounter, (dReplay && dReplay.counter) + ' vs ' + report.finalCounter);
check('every page replays without errors', report.replay.every((r) => r.ok), JSON.stringify(report.replay.filter((r) => !r.ok)));
check('replayer warnings (missing nodes) = 0', report.replay.reduce((a, r) => a + (r.warnings || 0), 0) === 0, JSON.stringify(report.warnSamples));
check('session summary', S.tabCount >= 5 && S.capturedTabs >= 5 && S.stepCount === steps.length && S.activitySum > 0 && S.hosts.length >= 1, JSON.stringify(S));
check('auto-name from top sites', /^localhost · \d{1,2} [A-Z][a-z]{2}, \d\d:\d\d$/.test(S.name), S.name);

if (process.env.ABX_SHOTS) {
  const v = await Tab.open(EXT + 'viewer.html?session=' + encodeURIComponent(sessionId));
  await sleep(2500);
  await shot(v, 'recorder-e2e-session-viewer.png');
}

// ---------- management messages ----------
const st = await send({ cmd: 'storage' });
check('storage message', st.count >= 1 && st.sessionsBytes > 0 && st.usage > 0, JSON.stringify(st));
const renamed = await send({ cmd: 'session.rename', id: sessionId, name: 'E2E run' });
check('session.rename', renamed && renamed.name === 'E2E run' && renamed.autoName === false);
const kept = await send({ cmd: 'session.keep', id: sessionId, keep: true });
check('session.keep', kept && kept.keep === true);
const bn = await send({ cmd: 'session.blurNodes', id: sessionId, blurNodes: [{ tabId: 1, nodeId: 5, text: 'x' }] });
check('session.blurNodes', bn && bn.blurNodes.length === 1);
const cleanup = await send({ cmd: 'cleanup.run' });
check('cleanup.run (off by default) deletes nothing', cleanup && cleanup.deleted.length === 0, JSON.stringify(cleanup));
const ex = await send({ cmd: 'site.exclude', url: 'https://www.chase.com/login?x=1' });
check('site.exclude', ex.exclusions.includes('chase.com'));
const strict = await send({ cmd: 'site.strict', url: 'https://mail.google.com/mail/u/0/', on: true });
check('site.strict', strict.strictSites.includes('mail.google.com'));
const sessions = await send({ cmd: 'sessions' });
check('sessions newest first', Array.isArray(sessions) && sessions[0].id === sessionId);
const trimIdle = await send({ cmd: 'session.trim', id: sessionId, dropIdleTabs: true });
check('session.trim dropIdleTabs', trimIdle && Array.isArray(trimIdle.droppedTabs) && !trimIdle.droppedTabs.includes(idD), JSON.stringify(trimIdle));
const ownerStored = await ctl.evaluate(async (id) => {
  const { openDB, loadSession } = await import('./db.js');
  return JSON.stringify((await loadSession(await openDB(), id)).chunks).includes('sara.ahmed@northwind.io');
}, sessionId);
check('control: without Strict, page text (the planted email) is stored as is', ownerStored === true);
const trim = await send({ cmd: 'session.trim', id: sessionId, range: { from: idleStart, to: idleEnd } });
const trimmed = await ctl.evaluate(async (id) => {
  const { openDB, loadSession } = await import('./db.js');
  const d = await loadSession(await openDB(), id);
  return { trim: d.session.trim, bytesStored: d.session.bytesStored, pagesWithSnapshot: new Set(d.chunks.filter((c) => c.events.some((e) => e.type === 2)).map((c) => c.pageId)).size, pages: new Set(d.chunks.map((c) => c.pageId)).size, stepsOutside: d.steps.filter((s) => s.ts < d.session.trim.from || s.ts > d.session.trim.to).length };
}, sessionId);
check('session.trim range frees bytes and keeps a snapshot per page', trim.freedBytes > 0 && trimmed.trim && trimmed.pagesWithSnapshot === trimmed.pages && trimmed.stepsOutside === 0, JSON.stringify({ trim, trimmed }));
// ---------- compaction: fewer records, identical events ----------
const snap = (id) => ctl.evaluate(async (id) => {
  const { openDB, loadSession } = await import('./db.js');
  const db = await openDB();
  const d = await loadSession(db, id);
  const byPage = {};
  for (const c of d.chunks) (byPage[c.pageId] = byPage[c.pageId] || []).push(...c.events);
  const keys = await new Promise((r) => { const q = db.transaction('chunks2').objectStore('chunks2').index('session').getAllKeys(IDBKeyRange.only(id)); q.onsuccess = () => r(q.result); });
  return { records: keys.length, events: JSON.stringify(Object.keys(byPage).sort().map((k) => byPage[k])), session: { bytesStored: d.session.bytesStored, compactedAt: d.session.compactedAt || null } };
}, id);
await ctl.evaluate(async (id) => {
  const { CHUNK_GRACE_MS, get, openDB } = await import('./db.js');
  const db = await openDB();
  const { endedAt } = await get(db, 'sessions', id);
  db.close();
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, endedAt + CHUNK_GRACE_MS - Date.now() + 50)));
}, sessionId);
const pre = await snap(sessionId);
await send({ cmd: 'compact', force: true });
const postC = await snap(sessionId);
check('compaction packs records and keeps every event in order', postC.records < pre.records && postC.events === pre.events && !!postC.session.compactedAt,
  JSON.stringify({ recordsBefore: pre.records, recordsAfter: postC.records, storedBefore: pre.session.bytesStored, storedAfter: postC.session.bytesStored, sameEvents: postC.events === pre.events }));
const del = await send({ cmd: 'session.delete', id: sessionId });
check('session.delete', del && del.freedBytes > 0, JSON.stringify(del));

// ---------- second recording: strict privacy, an excluded site, toggle, viewer on Stop, panel mode ----------
const BASE2 = 'http://127.0.0.1:' + server.address().port;
await ctl.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: true, strictSites: ['localhost'], exclusions: ['127.0.0.1'] } }));
const s1 = await Tab.open(BASE + '/app.html?strict=1');
const x1 = await Tab.open(BASE2 + '/app.html?excluded=1');
const st2 = await send({ cmd: 'toggle' });
check('toggle starts a recording', st2.recording === true);
await sleep(1500);
const x2 = await Tab.open(BASE2 + '/app.html?excluded=2');
await s1.click('#send');
await s1.click('#subject'); await s1.keyboard.type('typed in strict', { delay: 10 });
await x1.click('#send');
await sleep(1500);
const exState = await Promise.all([x1, x2].map((t) => t.evaluate(() => ({ lib: typeof window.rrwebRecord, active: !!window.__abxActive }))));
check('excluded site never injected (open tab and new tab)', exState.every((e) => e.lib === 'undefined' && !e.active), JSON.stringify(exState));
const st3 = await send({ cmd: 'toggle' });
check('toggle stops it', st3.recording === false);
await sleep(1000);
const viewerOpen = (await targets()).some((t) => t.url === EXT + 'viewer.html?session=' + st2.sessionId);
check('viewer opens on Stop with the session', viewerOpen);
if (process.env.ABX_SHOTS) {
  const vt = (await targets()).find((t) => t.url === EXT + 'viewer.html?session=' + st2.sessionId);
  if (vt) await shot(await Tab.attach(vt.targetId), 'recorder-e2e-strict-viewer.png');
}
const d2 = await ctl.evaluate(async (id) => {
  const { openDB, loadSession } = await import('./db.js');
  const d = await loadSession(await openDB(), id);
  const json = JSON.stringify(d.chunks);
  return {
    hosts: [...new Set(d.tabs.filter((t) => t.url).map((t) => new URL(t.url).host))],
    chunkUrls: d.chunks.length, excludedSteps: d.steps.filter((s) => s.kind === 'excluded').map((s) => ({ url: s.url, label: s.label })),
    excludedTabsWithUrl: d.tabs.filter((t) => t.status === 'excluded' && (t.url || t.title)).length,
    leaks127: ['tabs', 'chunks', 'steps'].filter((k) => JSON.stringify(d[k]).includes('127.0.0.1')).concat(JSON.stringify(Object.assign({}, d.session, { settings: null })).includes('127.0.0.1') ? ['session'] : []),
    sensitiveVisible: json.includes('sara.ahmed@northwind.io') || json.includes('300 1234567'),
    plainTextKept: json.includes('Dashboard'),
    typed: JSON.stringify(d).includes('typed in strict'),
  };
}, st2.sessionId);
check('excluded site: only "Excluded site" steps without URL, nothing else stored', d2.excludedSteps.length >= 1 && d2.excludedSteps.every((x) => x.url === '' && x.label === 'Excluded site') && d2.excludedTabsWithUrl === 0 && d2.leaks127.length === 0, JSON.stringify(d2));
check('strict privacy removes detected sensitive text at capture, keeps ordinary text; typed text never stored', !d2.sensitiveVisible && d2.plainTextKept && !d2.typed, JSON.stringify({ sensitiveVisible: d2.sensitiveVisible, plainTextKept: d2.plainTextKept, typed: d2.typed }));
await ctl.evaluate(() => chrome.storage.local.set({ abxSettings: { toolbarClick: 'toggle' } }));
await sleep(400);
const popupLegacy = await swEval(async () => chrome.action.getPopup({}));
await ctl.evaluate(() => chrome.storage.local.set({ abxSettings: { clickToRecord: true } }));
await sleep(400);
const popupToggle = await swEval(async () => chrome.action.getPopup({}));
await ctl.evaluate(() => chrome.storage.local.set({ abxSettings: {} }));
await sleep(400);
const popupPanel = await swEval(async () => chrome.action.getPopup({}));
check('toolbar click: the panel stays enabled for defaults and both retired opt-ins', [popupPanel, popupLegacy, popupToggle].every(url => url.endsWith('/popup.html')), [popupPanel, popupLegacy, popupToggle].join(' | '));
const icons = await swEval(async () => { const r = await fetch(chrome.runtime.getURL('icons/rec-32.png')); return r.ok; });
check('recording icon assets exist', icons);

console.log('\nSummary: raw ' + (S.bytesRaw / 1048576).toFixed(3) + ' MB, stored ' + (S.bytesStored / 1048576).toFixed(3) + ' MB (' + (100 * (1 - S.bytesStored / S.bytesRaw)).toFixed(1) + '% smaller); logical events JSON ' + (report.logicalBytes / 1048576).toFixed(3) + ' MB; ' + report.blobCount + ' blobs; ' + report.pages.length + ' pages; ' + steps.length + ' steps');
if (pageErrors.length) console.log('page errors:', pageErrors.slice(0, 5));
const failed = results.filter((r) => !r.ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed');
ws.close();
proc.kill();
await sleep(300);
server.close();
fs.rmSync(userDataDir, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
