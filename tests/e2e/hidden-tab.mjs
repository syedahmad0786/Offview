// An agent working in a BACKGROUND tab: Aside drives its task tabs without showing them. A hidden
// document gets no rendering updates, so scrolling it from script fires no scroll event and its timers are
// throttled; the recorder samples the position instead and writes its own scroll event and a step. Clicks and page
// changes made by script in the hidden tab are recorded as they happen.
// The browser is driven over its debugging port directly: the usual test driver keeps every page it controls
// "focused and visible", which is exactly what this test must not have.
// Usage: node tests/e2e/hidden-tab.mjs
import { workerURL } from './worker-url.mjs';
import { holdTabs } from './held-tabs.mjs';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-hidden-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (req.url.startsWith('/empty')) return res.end('');
  res.end('<!doctype html><title>Fixture ' + req.url + '</title><button id="go">Open report</button><p id="note">loaded ' + req.url + '</p><div style="height:6000px">tall page</div>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;

let xvfb = null, display = process.env.DISPLAY || '';
const haveXvfb = (() => { try { execFileSync('which', ['Xvfb']); return true; } catch (e) { return false; } })();
if (haveXvfb && !process.env.ABX_USE_DISPLAY) {
  const n = 40 + Math.floor(Math.random() * 40);
  xvfb = spawn('Xvfb', [':' + n, '-screen', '0', '1600x900x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  display = ':' + n;
  await sleep(800);
}
if (!display) { console.log('SKIP hidden tab e2e: no X display and no Xvfb'); server.close(); process.exit(0); }
const chrome = spawn(chromium.executablePath(), [
  '--user-data-dir=' + path.join(root, 'profile'), '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
  '--no-sandbox', '--window-position=0,0', '--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext, 'about:blank',
], { stdio: 'ignore', env: Object.assign({}, process.env, { DISPLAY: display }) });

// ---------- a minimal debugging-protocol client ----------
async function connect() {
  let port = null;
  for (let i = 0; i < 100 && !port; i++) {
    try { port = (await fs.readFile(path.join(root, 'profile', 'DevToolsActivePort'), 'utf8')).split('\n'); } catch (e) { await sleep(100); }
  }
  if (!port) throw new Error('The browser did not start');
  const ws = new WebSocket('ws://127.0.0.1:' + port[0] + port[1]);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('debugging port refused')); });
  let seq = 0;
  const waiting = new Map();
  const contexts = []; // script worlds announced by the pages (Runtime.enable), to reach the recorder's own world
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.method === 'Runtime.executionContextCreated') contexts.push({ sessionId: msg.sessionId, ...msg.params.context });
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.error) w.rej(new Error(msg.error.message)); else w.res(msg.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++seq;
    waiting.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { send, contexts, close: () => ws.close() };
}
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : '')); if (!ok) failed++; };
let cdp = null;
try {
  cdp = await connect();
  const targets = async () => (await cdp.send('Target.getTargets')).targetInfos;
  let sw = null;
  for (let i = 0; i < 100 && !sw; i++) { sw = (await targets()).find((t) => t.type === 'service_worker' && t.url === workerURL); if (!sw) await sleep(100); }
  const E = (p) => new URL('/' + p, sw.url).href;
  async function tab(url, background = false) {
    const { targetId } = await cdp.send('Target.createTarget', { url, background });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    return { targetId, sessionId };
  }
  async function run(t, fn, arg) {
    const r = await cdp.send('Runtime.evaluate', { expression: '(' + fn + ')(' + JSON.stringify(arg ?? null) + ')', awaitPromise: true, returnByValue: true }, t.sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async function until(fn, label, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = await fn().catch(() => null); if (v) return v; await sleep(150); }
    throw new Error('Timed out waiting for ' + label);
  }
  let frontUrl = null;
  const settings = await tab(E('settings.html#agent'));
  await until(() => run(settings, () => !!document.querySelector('label[for="agent-on"]')), 'Settings');
  await run(settings, () => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await run(settings, () => document.querySelector('label[for="agent-on"]').click());
  await sleep(600);
  // one agent turn in its own tab (which comes to the front, as a new tab does)
  async function agent(query) {
    const t = await tab(E('agent.html?' + query));
    await until(() => run(t, () => ['ok', 'error'].includes(document.body.dataset.state)), 'the agent page');
    const out = await run(t, () => { const text = document.getElementById('result').textContent; try { return JSON.parse(text); } catch (e) { return { ok: document.body.dataset.state === 'ok', markdown: text }; } });
    await cdp.send('Target.closeTarget', { targetId: t.targetId });
    // closing a tab brings a neighbour to the front; the tab in front must stay the one the person looks at
    if (frontUrl) await run(settings, async (u) => { const x = (await chrome.tabs.query({})).find((y) => y.url === u); if (x) await chrome.tabs.update(x.id, { active: true }); }, frontUrl);
    return out;
  }
  // claim-and-go: the agent page tab becomes the task's tab and goes to the work page
  const work = await tab(E('agent.html?cmd=open&sessionKey=task-h&start=true&agent=aside&url=' + encodeURIComponent(base + '/work')));
  await until(() => run(work, (u) => location.href === u && document.readyState === 'complete', base + '/work'), 'the work page');
  const workTab = await run(settings, async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, base + '/work');
  const idH = (await agent('cmd=status&sessionKey=task-h&agent=aside')).result.sessionId;
  await sleep(1200);
  // another tab in front: the task's tab is now a background tab, as in Aside
  const front = await tab(base + '/front');
  frontUrl = base + '/front';
  await until(() => run(front, (u) => location.href === u && document.readyState === 'complete', base + '/front'), 'the front page');
  await until(() => run(settings, async (u) => { const t = (await chrome.tabs.query({})).find((x) => x.url === u); if (t) await chrome.tabs.update(t.id, { active: true }); return !!t; }, base + '/front'), 'the front tab');
  await sleep(800);
  // a second task tab the agent claims in the background and never shows: a page with nothing in it
  const blank = await tab(E('agent.html?cmd=open&sessionKey=task-h&agent=aside&url=' + encodeURIComponent(base + '/empty')), true);
  await until(() => run(blank, (u) => location.href === u && document.readyState === 'complete', base + '/empty'), 'the empty page');
  const blankTab = await run(settings, async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, base + '/empty');
  const blankOpenedAt = Date.now();
  check('the empty page was never shown', await run(blank, () => document.visibilityState) === 'hidden');
  const hidden = await run(work, () => document.visibilityState);
  check('the task tab is hidden while the agent works in it', hidden === 'hidden', hidden);

  const nativeScrollEvents = await run(work, async () => {
    let n = 0;
    window.addEventListener('scroll', () => { n++; }, true);
    window.scrollTo(0, 1800);
    await new Promise((r) => setTimeout(r, 3000));
    return n;
  });
  console.log('INFO native scroll events fired in the hidden tab: ' + nativeScrollEvents);
  await run(work, () => { document.getElementById('note').textContent = 'HIDDEN-TAB-WORK'; document.getElementById('go').click(); });
  await sleep(1500);
  await run(work, () => window.scrollTo(0, 3100));
  await sleep(3000);
  const h = await agent('cmd=health&sessionKey=task-h&agent=aside');
  check('a hidden tab that keeps answering is healthy, not stale', h.ok && (h.result.tabs || []).find((t) => t.tabId === workTab)?.state === 'ok', h.result || h);
  check('the task tab stayed hidden throughout', await run(work, () => document.visibilityState) === 'hidden');
  // blank needs no paint: an empty body is blank, also in a tab nobody ever looked at (reported after the grace period)
  await sleep(Math.max(0, blankOpenedAt + 11000 - Date.now()));
  let hb = null, polls = 0;
  for (let i = 0; i < 12; i++) {
    polls++;
    hb = await agent('cmd=health&sessionKey=task-h&agent=aside');
    if ((hb.result?.tabs || []).find((t) => t.tabId === blankTab)?.state === 'blank') break;
    await sleep(2000);
  }
  const bt = (hb.result?.tabs || []).find((t) => t.tabId === blankTab);
  const blankAfterMs = Date.now() - blankOpenedAt;
  console.log('INFO blank reported on health check ' + polls + ', ' + Math.round(blankAfterMs / 1000) + ' s after the empty page opened');
  // 8 s grace counted from the page's own first blank heartbeat; while that clock runs health is computed afresh,
  // never answered from the last check. (Counted from the first health request it took 21 s.)
  check('blank is counted from the page\'s own heartbeats: the first check after the grace period says so', polls === 1 && blankAfterMs <= 13000, { polls, blankAfterMs });
  check('a never-shown empty page is reported blank, by tab id', bt?.state === 'blank' && hb.result.problems.some((p) => p.code === 'tab_blank' && p.tabId === blankTab) && hb.result.state === 'degraded', hb.result || hb);
  check('the empty page stayed hidden', await run(blank, () => document.visibilityState) === 'hidden');
  // panels scrolled from script in the hidden tab: two in one turn with nothing else changing, one back to its start,
  // one in a shadow root
  const panelEvents = await run(work, async () => {
    let n = 0;
    const box = (id) => '<div id="' + id + '" style="height:80px;overflow:auto"><p style="height:9000px">panel</p></div>';
    document.body.insertAdjacentHTML('beforeend', ['pa', 'pb', 'pc'].map(box).join('') + '<div id="ps"></div>');
    const inner = document.getElementById('ps').attachShadow({ mode: 'open' });
    inner.innerHTML = box('pd');
    addEventListener('scroll', () => { n++; }, true);
    await new Promise((r) => setTimeout(r, 2500));
    document.getElementById('pc').scrollTop = 555;
    document.body.dataset.at = 'panels';
    await new Promise((r) => setTimeout(r, 2500));
    document.getElementById('pa').scrollTop = 1111;
    document.getElementById('pb').scrollTop = 2222;
    document.getElementById('pc').scrollTop = 0;
    inner.getElementById('pd').scrollTop = 3333;
    await new Promise((r) => setTimeout(r, 11000));
    return n;
  });
  check('panels scrolled from script in the hidden tab fire no scroll event', panelEvents === 0, panelEvents);
  // Live in Aside no scroll step was written at all for the agents' tabs. A tab an agent browser drives can
  // call itself "visible" while nothing paints it, so it fires no scroll event either. Reproduced here with a
  // background tab whose recorder is told "visible" (in the recorder's own script world only): the tab is truly
  // unpainted, as the zero scroll events below show.
  const quiet = await tab(E('agent.html?cmd=open&sessionKey=task-h&agent=aside&url=' + encodeURIComponent(base + '/quiet')), true);
  await until(() => run(quiet, (u) => location.href === u && document.readyState === 'complete', base + '/quiet'), 'the quiet page');
  const quietTab = await run(settings, async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, base + '/quiet');
  await cdp.send('Runtime.enable', {}, quiet.sessionId);
  const world = await until(async () => cdp.contexts.filter((c) => c.sessionId === quiet.sessionId && c.auxData?.type === 'isolated' && String(c.origin) === sw.url.split('/').slice(0, 3).join('/')).at(-1), 'the recorder\'s script world');
  const told = await cdp.send('Runtime.evaluate', { contextId: world.id, returnByValue: true,
    expression: "Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true }); document.visibilityState" }, quiet.sessionId);
  check('the recorder of the unpainted tab is told the page is visible', told.result?.value === 'visible' && await run(quiet, () => document.visibilityState) === 'hidden', told);
  await sleep(1500);
  const quietEvents = await run(quiet, async () => {
    let n = 0;
    addEventListener('scroll', () => { n++; }, true);
    // The recorder waits a moment for the page's own scroll event before it writes the position itself. This tab
    // really is in the background, so the recorder's interval may run only once a minute; it looks when the page
    // changes (an agent's page does), and then once more from a timer of its own. Each position is given 4 s.
    window.scrollTo(0, 2200);
    document.body.dataset.at = '2200';
    await new Promise((r) => setTimeout(r, 4000));
    window.scrollTo(0, 4100);
    document.body.dataset.at = '4100';
    await new Promise((r) => setTimeout(r, 4000));
    return n;
  });
  check('the unpainted tab fired no scroll event of its own', quietEvents === 0, quietEvents);
  // and a tab that IS painted: its own scroll events are the record, and the sampler adds nothing to them
  const frontTab = await run(settings, async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, base + '/front');
  const worker = await cdp.send('Target.attachToTarget', { targetId: (await targets()).find((t) => t.type === 'service_worker' && t.url === workerURL).targetId, flatten: true });
  const held = await holdTabs({ evaluate: (fn, arg) => run(worker, fn, arg) }, 'task-h', frontTab);
  await cdp.send('Target.detachFromTarget', { sessionId: worker.sessionId });
  check('the tab in front is held by the recording', held.tabs[0].outcome === 'added' && held.sessionId === idH, held);
  await sleep(1500);
  const frontEvents = await run(front, async () => {
    let n = 0;
    addEventListener('scroll', () => { n++; }, true);
    for (const y of [700, 1400, 2600]) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 1300)); }
    return { n, visible: document.visibilityState };
  });
  check('the painted tab reports its own scrolling', frontEvents.visible === 'visible' && frontEvents.n >= 3, frontEvents);
  await run(work, () => { document.getElementById('pa').scrollTop = 1234; });
  await agent('cmd=stop&sessionKey=task-h&agent=aside');
  await sleep(1500);
  const H = await run(settings, async (sid) => {
    const { openDB, getAllBySession, loadSession } = await import('/db.js');
    const db = await openDB();
    try { return { text: JSON.stringify((await loadSession(db, sid)).chunks), steps: await getAllBySession(db, 'steps', sid) }; } finally { db.close(); }
  }, idH);
  const scrolls = [...H.text.matchAll(/"source":3,"id":\d+,"x":0,"y":(\d+)/g)].map((m) => Number(m[1]));
  check('the scroll positions reached in the hidden tab are in the recording', scrolls.includes(1800) && scrolls.includes(3100), scrolls);
  const steps = H.steps.filter((s) => s.tabId === workTab);
  const at = (y) => (H.text.match(new RegExp('"source":3,"id":\\d+,"x":0,"y":' + y + '\\b', 'g')) || []).length;
  check('the positions of panels scrolled in the hidden tab are recorded, once each', at(1111) === 1 && at(2222) === 1 && at(3333) === 1 && at(555) === 1, [1111, 2222, 3333, 555].map(at));
  const panelC = H.text.match(/"source":3,"id":(\d+),"x":0,"y":555\b/)?.[1];
  check('a panel that goes back to its start is recorded there', !!panelC && H.text.includes('"source":3,"id":' + panelC + ',"x":0,"y":0'), panelC);
  check('the last position before Stop is recorded', at(1234) === 1, at(1234));
  check('scrolling in the hidden tab is a step', steps.filter((s) => s.kind === 'scroll').length >= 2, steps.map((s) => s.kind));
  check('a scripted click in the hidden tab is a step', steps.some((s) => s.kind === 'click' && /Open report/.test(s.label || s.target || '')), steps.map((s) => [s.kind, s.label]));
  check('the page change made in the hidden tab is recorded', H.text.includes('HIDDEN-TAB-WORK'));
  check('the scroll step carries no address or page text', steps.filter((s) => s.kind === 'scroll').every((s) => s.label === 'Scrolled the page' && !s.target.includes('http')), steps.filter((s) => s.kind === 'scroll'));
  const quietSteps = H.steps.filter((s) => s.tabId === quietTab);
  check('the positions reached in the tab that says "visible" but is not painted are in the recording', scrolls.includes(2200) && scrolls.includes(4100), scrolls);
  check('scrolling in that tab is a step too', quietSteps.filter((s) => s.kind === 'scroll').length >= 2, quietSteps.map((s) => s.kind));
  const frontSteps = H.steps.filter((s) => s.tabId === frontTab);
  check('the painted tab\'s scrolling is recorded by its own events', scrolls.includes(2600), scrolls);
  // three scrolls 1.3 s apart: each position is stored once (the page's own event; the sampler adds nothing), and in
  // an agent's recording scrolling a painted page is a step too, at most one per 1.5 s (live in Aside: the
  // agent's tabs were painted, their scrolling was in the replay and no step said so)
  check('and the sampler adds no second copy of a position the page reported itself', [700, 1400, 2600].every((y) => scrolls.filter((v) => v === y).length === 1), scrolls);
  const frontScrollSteps = frontSteps.filter((s) => s.kind === 'scroll');
  check('scrolling a painted tab of an agent\'s recording is a step, not one per event', frontScrollSteps.length >= 1 && frontScrollSteps.length <= 3 && frontScrollSteps.every((s) => s.label === 'Scrolled the page' && !/http|\d/.test(s.target + s.context)), frontSteps.map((s) => [s.kind, s.label]));
  // the person's own recording of the same tab: the scrolling is in the replay, and it is not a step, as before
  const own = await run(settings, (tabId) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [tabId] }, via: 'popup' }), frontTab);
  check('the person\'s own recording of the painted tab starts', own?.recording === true && !own.startedBy, own);
  await sleep(1500);
  const ownEvents = await run(front, async () => {
    let n = 0;
    addEventListener('scroll', () => { n++; }, true);
    for (const y of [900, 1900]) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 1700)); }
    return n;
  });
  await run(settings, () => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await sleep(1500);
  const O = await run(settings, async (sid) => {
    const { openDB, getAllBySession, loadSession } = await import('/db.js');
    const db = await openDB();
    try { return { text: JSON.stringify((await loadSession(db, sid)).chunks), steps: await getAllBySession(db, 'steps', sid) }; } finally { db.close(); }
  }, own?.sessionId);
  const ownScrolls = [...O.text.matchAll(/"source":3,"id":\d+,"x":0,"y":(\d+)/g)].map((m) => Number(m[1]));
  check('in the person\'s own recording the scrolling is stored for replay', ownEvents >= 2 && ownScrolls.includes(900) && ownScrolls.includes(1900), { ownEvents, ownScrolls });
  check('and is not a step there', O.steps.every((s) => s.kind !== 'scroll'), O.steps.map((s) => s.kind));
  void front;
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  if (cdp) cdp.close();
  chrome.kill();
  await sleep(300);
  server.close();
  if (xvfb) xvfb.kill();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
console.log(failed ? failed + ' check(s) failed' : 'hidden tab: all checks passed');
process.exit(failed ? 1 : 0);
