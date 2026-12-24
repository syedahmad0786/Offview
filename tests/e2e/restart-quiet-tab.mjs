// Two things a restart showed.
// 1. A quiet background tab lost its last changes. A hidden page runs its own timers about once a minute, so a
//    change it made just after a batch waited in the page for that long, and a quit lost it. The worker now asks
//    every recorder every 8 s to hand over what it holds. Measured here in a real hidden, throttled tab: how long a
//    change takes to reach the store, over rounds at random moments, then a kill at a random moment after the last
//    change (a change made more than 10 s before the kill must be stored).
// 2. After the restart the recording holds no tab: Aside brings its page back under a new id, and a restored tab is
//    never taken back by itself (claim-only). With no tab claimed again it ends by itself after the no-tab period,
//    marked interrupted, sealed and exportable. When its agent claims a tab with its key in time it records on, and a
//    tab that closes after that starts no clock (as in normal use).
// The browser is driven over its debugging port: the usual test driver keeps its pages focused and visible.
// Usage: node tests/e2e/restart-quiet-tab.mjs   (ABX_ROUNDS=n rounds, default 6; ABX_MEASURE=s: only measure the
// write cost of a hidden tab for s seconds and print it, ABX_MEASURE_MODE=busy for a busy one; ABX_EXT: another
// extension folder)
import { workerURL } from './worker-url.mjs';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const NO_TABS_MS = 25000;   // longer than the first seconds after a restart, in which every tab counts as an old one
const WINDOW_MS = 10000;
const ROUNDS = Number(process.env.ABX_ROUNDS) || 6;
const MEASURE_S = Number(process.env.ABX_MEASURE) || 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

const src = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-restart-'));
const ext = path.join(root, 'ext');
await fs.cp(src, ext, { recursive: true });
// the two-minute no-tab period, shortened (the same clock ends a recording that never had a tab)
const swPath = path.join(ext, 'sw.js');
const CLOCKS = 'const STOP_CLOCKS = { noTabsMs: 120000, minuteMs: 60000 };';
const swText = await fs.readFile(swPath, 'utf8');
if (!swText.includes(CLOCKS)) throw new Error('sw.js no longer has ' + CLOCKS);
await fs.writeFile(swPath, swText.replace(CLOCKS, 'const STOP_CLOCKS = { noTabsMs: ' + NO_TABS_MS + ', minuteMs: 60000 };'));

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Quiet ' + req.url + '</title><p id="note">loaded</p><ol id="log"></ol>');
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
if (!display) { console.log('SKIP restart quiet tab e2e: no X display and no Xvfb'); server.close(); process.exit(0); }
const profile = path.join(root, 'profile');
function launch() {
  spawn(chromium.executablePath(), [
    '--user-data-dir=' + profile, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--no-sandbox', '--window-position=0,0', '--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext,
    // a hidden page's timers are cut to one wake-up a minute after 5 minutes hidden; here sooner
    '--enable-features=IntensiveWakeUpThrottling:grace_period_seconds/10', 'about:blank',
  ], { stdio: 'ignore', env: Object.assign({}, process.env, { DISPLAY: display }) });
}
// SIGKILL to every process of this profile: nothing gets to write or close
async function kill() {
  try { execFileSync('pkill', ['-9', '-f', profile]); } catch (e) { /* none left */ }
  await sleep(500);
  for (const f of ['DevToolsActivePort', 'SingletonLock', 'SingletonCookie', 'SingletonSocket']) await fs.rm(path.join(profile, f), { force: true });
}

// ---------- a minimal debugging-protocol client ----------
async function connect() {
  let port = null;
  for (let i = 0; i < 150 && !port; i++) {
    try { port = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n'); } catch (e) { await sleep(100); }
  }
  if (!port) throw new Error('The browser did not start');
  const ws = new WebSocket('ws://127.0.0.1:' + port[0] + port[1]);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('debugging port refused')); });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.error) w.rej(new Error(msg.error.message)); else w.res(msg.result);
  };
  ws.onclose = () => { for (const w of waiting.values()) w.rej(new Error('debugging port closed')); waiting.clear(); };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++seq;
    waiting.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { send, close: () => ws.close() };
}

let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : '')); if (!ok) failed++; };
let cdp = null, E = null, settings = null;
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
async function until(fn, label, ms = 15000, every = 150) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn().catch(() => null); if (v) return v; await sleep(every); }
  throw new Error('Timed out waiting for ' + label);
}
async function boot() {
  launch();
  cdp = await connect();
  let sw = null;
  for (let i = 0; i < 150 && !sw; i++) { sw = (await cdp.send('Target.getTargets')).targetInfos.find((t) => t.type === 'service_worker' && t.url === workerURL); if (!sw) await sleep(100); }
  if (!sw) throw new Error('no service worker');
  E = (p) => new URL('/' + p, sw.url).href;
  settings = await tab(E('settings.html#agent'));
  await until(() => run(settings, () => !!document.querySelector('label[for="agent-on"]')), 'Settings');
  // a command is answered only once the worker has finished starting
  await until(() => run(settings, () => chrome.runtime.sendMessage({ cmd: 'safe.report' }).then((r) => !!r, () => false)), 'the worker to start', 30000);
}
// one agent turn in its own tab
async function agent(query) {
  const t = await tab(E('agent.html?' + query));
  await until(() => run(t, () => ['ok', 'error'].includes(document.body.dataset.state)), 'the agent page');
  const out = await run(t, () => { const text = document.getElementById('result').textContent; try { return JSON.parse(text); } catch (e) { return { ok: document.body.dataset.state === 'ok', markdown: text }; } });
  await cdp.send('Target.closeTarget', { targetId: t.targetId });
  // closing it brings the tab beside it to the front, which may be the hidden page: Settings goes in front instead
  await cdp.send('Target.activateTarget', { targetId: settings.targetId });
  return out;
}
// the same from a script on the agent page, for a reply too large to show on it
async function agentCall(cmd, args) {
  const t = await tab(E('agent.html'));
  await until(() => run(t, () => !!window.offview), 'the agent page script');
  const out = await run(t, ([c, a]) => window.offview.call(c, a, 'test'), [cmd, args]);
  await cdp.send('Target.closeTarget', { targetId: t.targetId });
  await cdp.send('Target.activateTarget', { targetId: settings.targetId });
  return out;
}
const tabIdOf = (url) => run(settings, async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id ?? null, url);
const registry = (sid) => run(settings, async (id) => [].concat((await chrome.storage.local.get('abxActiveSessions')).abxActiveSessions || []).find((a) => a && a.sessionId === id) || null, sid);
const sessionRow = (sid) => run(settings, async (id) => {
  const { openDB, get } = await import('/db.js');
  const db = await openDB();
  try { return await get(db, 'sessions', id); } finally { db.close(); }
}, sid);
// what the store holds of a recording's page data: batch rows and the latest moment they reach
const stored = (sid) => run(settings, async (id) => {
  const { openDB, getAllBySession } = await import('/db.js');
  const db = await openDB();
  try {
    const rows = await getAllBySession(db, 'chunks2', id);
    return { rows: rows.length, t1: rows.reduce((a, r) => Math.max(a, r.t1 || 0), 0), z: rows.reduce((a, r) => a + (r.zs || r.z?.byteLength || r.z?.size || 0), 0) };
  } finally { db.close(); }
}, sid);
// a short burst of page changes, made from outside (a debugger call is not a page timer, so it is not held back):
// the second change comes while the first one's batch has just left, so it is the one that waits
async function burst(t, label) {
  await run(t, (l) => { const li = document.createElement('li'); li.textContent = l + ' a'; document.getElementById('log').append(li); }, label);
  await sleep(1000);
  return run(t, (l) => { const li = document.createElement('li'); li.textContent = l + ' b'; document.getElementById('log').append(li); document.getElementById('note').textContent = l; return Date.now(); }, label);
}
// a one-second timer of the page's own, counted over 20 s: about 20 while it is not throttled, 0 or 1 once it is
async function waitThrottled(t) {
  await run(t, () => { window.__n = 0; setInterval(() => window.__n++, 1000); });
  let n0 = 0;
  for (let i = 0; i < 12; i++) {
    await sleep(20000);
    const n = await run(t, () => window.__n);
    const ticks = n - n0;
    n0 = n;
    if (ticks <= 2) { console.log('throttled after ' + (i + 1) * 20 + ' s hidden: ' + ticks + ' ticks in 20 s'); return true; }
  }
  return false;
}
// bytes the browser's processes wrote to storage (Linux /proc/<pid>/io write_bytes), and the disk the profile uses
function written() {
  let sum = 0;
  try {
    for (const pid of execFileSync('pgrep', ['-f', profile]).toString().split('\n').filter(Boolean)) {
      try { sum += Number(/write_bytes: (\d+)/.exec(execFileSync('cat', ['/proc/' + pid + '/io']).toString())[1]); } catch (e) { /* gone */ }
    }
  } catch (e) { /* none */ }
  return sum;
}
const du = (dir) => { try { return Number(execFileSync('du', ['-sk', dir]).toString().split('\t')[0]); } catch (e) { return 0; } };
const diskKb = () => du(path.join(profile, 'Default', 'IndexedDB')) + du(path.join(profile, 'Default', 'File System'));

try {
  await boot();
  await run(settings, () => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false, cleanup: {} } }));
  await run(settings, () => document.querySelector('label[for="agent-on"]').click());
  await until(() => run(settings, () => chrome.runtime.sendMessage({ cmd: 'agent.consent' }).then((c) => c.enabled)), 'Agent control to be on');
  await run(settings, () => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { allowExport: true } }));

  // the agent's page, opened through Offview in a background tab that stays hidden
  const quiet = await tab(E('agent.html?cmd=open&sessionKey=quiet-1&start=true&agent=test&url=' + encodeURIComponent(base + '/q1')), true);
  await until(() => run(quiet, (u) => location.href === u && document.readyState === 'complete', base + '/q1'), 'the quiet page');
  const st = await agent('cmd=status&sessionKey=quiet-1&agent=test');
  const sid = st.result?.sessionId;
  check('the agent\'s recording runs with its page', st.ok && st.result.recording === true && !!sid, st);
  await until(async () => (await stored(sid)).rows > 0, 'the first snapshot');
  check('the page is hidden', await run(quiet, () => document.visibilityState) === 'hidden');
  check('the hidden page\'s own timers are throttled to about one a minute', await waitThrottled(quiet));

  if (MEASURE_S) {
    // write cost of a hidden tab: quiet (a short burst of changes at moments 15–40 s apart, the same seeded sequence
    // on every run, so two builds record the same content), or busy (a change every 500 ms that no page timer makes,
    // as when an agent drives the tab: ABX_MEASURE_MODE=busy)
    const busy = process.env.ABX_MEASURE_MODE === 'busy';
    let seed = 20261211;
    const gap = () => 15000 + ((seed = (seed * 48271) % 2147483647) / 2147483647) * 25000;
    const w0 = written(), d0 = diskKb(), s0 = await stored(sid), t0 = Date.now();
    let bursts = 0;
    while (Date.now() - t0 < MEASURE_S * 1000) {
      if (busy) { await run(quiet, (l) => { document.getElementById('note').textContent = l; }, 'b' + bursts++); await sleep(500); }
      else { await burst(quiet, 'm' + bursts++); await sleep(gap()); }
    }
    await sleep(12000);
    const s1 = await stored(sid);
    const seconds = Math.round((Date.now() - t0) / 1000), writeBytes = written() - w0, diskKbAfter = diskKb();
    // what Offview keeps: the finished recording's size as the Library reports it, once it is sealed and compacted
    await agent('cmd=stop&sessionKey=quiet-1&agent=test');
    const kept = await until(() => run(settings, async (id) => {
      const { openDB, get } = await import('/db.js');
      const { sessionBytes } = await import('/core/storage.js');
      const db = await openDB();
      try { const r = await get(db, 'sessions', id); return r?.sourceRevision && r.compactedAt ? { keptBytes: sessionBytes(r), bytesStored: r.bytesStored, bytesRaw: r.bytesRaw, chunks: r.chunkCount } : null; } finally { db.close(); }
    }, sid), 'the sealed, compacted recording', 180000);
    console.log('MEASURE ' + JSON.stringify({ mode: busy ? 'busy' : 'quiet', seconds, bursts, batches: s1.rows - s0.rows, batchBytes: s1.z - s0.z, writeBytes, diskKbBefore: d0, diskKbAfter, ...kept }));
  } else {
    // ---------- 1. how long a quiet tab's last change waits before it is stored ----------
    const waits = [];
    for (let i = 0; i < ROUNDS; i++) {
      await sleep(rand(2000, 15000));
      const at = await burst(quiet, 'r' + i);
      const got = await until(async () => { const s = await stored(sid); return s.t1 >= at ? Date.now() : null; }, 'round ' + i + ' to be stored', 90000, 100).catch(() => null);
      waits.push(got ? got - at : null);
    }
    console.log('stored after (ms): ' + JSON.stringify(waits));
    check('every round\'s last change was stored within about 10 s, while the page\'s own timers ran once a minute', waits.every((w) => w != null && w <= WINDOW_MS + 500), waits);

    // a second recording whose agent will claim a tab again after the restart
    const other = await tab(E('agent.html?cmd=open&sessionKey=quiet-2&start=true&agent=test&url=' + encodeURIComponent(base + '/q2')), true);
    await until(() => run(other, (u) => location.href === u && document.readyState === 'complete', base + '/q2'), 'the second page');
    const st2 = await agent('cmd=status&sessionKey=quiet-2&agent=test');
    const sid2 = st2.result?.sessionId;
    await until(async () => (await stored(sid2)).rows > 0, 'the second recording\'s first snapshot');

    // ---------- the quit, at a random moment more than 10 s after the last change ----------
    const last = await burst(quiet, 'final');
    const after = Math.round(rand(WINDOW_MS + 500, 30000));
    await sleep(Math.max(0, after - (Date.now() - last)));
    const killedAt = Date.now();
    cdp.close();
    await kill();
    console.log('killed ' + (killedAt - last) + ' ms after the last change');
    const quitAt = Date.now();
    await boot();
    const kept = await stored(sid);
    check('after a kill ' + Math.round((killedAt - last) / 1000) + ' s after the last change, that change is stored', kept.t1 >= last, { kept, last, killedAt });

    // ---------- 2. the restart ----------
    const live = await agent('cmd=status&sessionKey=quiet-1&agent=test');
    check('after the restart the recording is still live', live.ok && live.result.recording === true && live.result.sessionId === sid, live);
    const reg = await registry(sid);
    check('it holds no tab and its restart clock runs', reg?.restartedAt >= quitAt && !!reg.emptySince && !(reg.scope?.tabIds?.length), reg);

    // the second agent takes a new tab with its key, within the period; one from the first seconds is an old one
    await tab(base + '/restored', true);
    const early = await agent('cmd=tabs.add&sessionKey=quiet-2&agent=test&tabIds=' + await until(() => tabIdOf(base + '/restored'), 'the restored tab'));
    check('a tab from the first seconds after the restart is refused', early.result?.tabs?.[0]?.outcome === 'not_yours', early);
    await sleep(Math.max(0, 16000 - (Date.now() - quitAt)));
    const fresh = await tab(base + '/again', true);
    await until(() => run(fresh, () => document.readyState === 'complete'), 'the fresh tab');
    const freshId = await until(() => tabIdOf(base + '/again'), 'the fresh tab’s number');
    const claimed = await agent('cmd=tabs.add&sessionKey=quiet-2&agent=test&tabIds=' + freshId);
    check('the second agent claims a tab again with its key', claimed.ok && claimed.result.tabs?.[0]?.outcome === 'added', claimed);
    const reg2 = await until(async () => { const r = await registry(sid2); return r && !r.restartedAt ? r : null; }, 'the claim to stop the restart clock', 8000).catch(() => null);
    check('the claim turns its restart clock off', !!reg2, await registry(sid2));

    const ended = await until(async () => ((await registry(sid)) ? null : true), 'the unclaimed recording to end', NO_TABS_MS + 20000).catch(() => false);
    const row = await until(async () => { const r = await sessionRow(sid); return r?.stopReason ? r : null; }, 'its stop reason', 10000).catch(() => null);
    check('with no tab claimed again it ends by itself after the no-tab period (shortened here)', ended && row?.endedAt - quitAt >= NO_TABS_MS - 1000, { endedAfter: row?.endedAt - quitAt });
    check('it is marked interrupted, kept up to its last stored page data', row?.stopReason === 'interrupted' && row.interrupted?.at >= quitAt && row.interrupted.keptUntil >= last && row.interrupted.keptUntil < killedAt, { stopReason: row?.stopReason, interrupted: row?.interrupted, last, killedAt });
    const said = await agent('cmd=status&sessionKey=quiet-1&agent=test');
    check('status tells its agent it ended as interrupted, and up to when it was kept', said.ok && said.result.recording === false && said.result.stopped?.reason === 'interrupted' && said.result.stopped.interrupted?.keptUntil === row?.interrupted?.keptUntil, said);
    const sealed = await until(async () => { const c = ((await run(settings, async () => (await chrome.storage.local.get('abxSafeCatalog')).abxSafeCatalog)) || {})[sid]; return c?.file ? c : null; }, 'the recording to be sealed', 90000).catch(() => null);
    check('it is sealed into its file', !!sealed, sealed);
    const exp = await agentCall('recording.export', { id: sid, sessionKey: 'quiet-1' });
    const chunks = exp.result?.dump?.chunks || [];
    const events = chunks.reduce((a, c) => a + (c.events?.length || 0), 0);
    check('it exports, with the page data from before the quit', exp.ok && events > 0 && chunks.some((c) => c.t1 >= last), { ok: exp.ok, events, chunks: chunks.length, error: exp.error });
    const lib = await tab(E('library.html'));
    const mark = await until(() => run(lib, () => document.querySelector('[data-mark="interrupted"]')?.textContent || null), 'the Interrupted mark in the library', 15000).catch(() => null);
    check('the library shows it as Interrupted', !!mark && /Interrupted/.test(mark), mark);

    // the claimed recording records on past the period; its tab closing later starts no clock (normal use)
    check('the recording whose agent claimed a tab again is still live after the period', !!(await registry(sid2)));
    await cdp.send('Target.closeTarget', { targetId: fresh.targetId });
    await sleep(NO_TABS_MS + 5000);
    const still = await agent('cmd=status&sessionKey=quiet-2&agent=test');
    check('and after its tab closes it still runs past the no-tab period, as in normal use', still.ok && still.result.recording === true, still);
    const stop = await agent('cmd=stop&sessionKey=quiet-2&agent=test');
    check('it stops when its agent says so', stop.ok && stop.result.recording === false, stop);
  }
} catch (e) {
  console.log('FAIL ' + ((e && e.stack) || e));
  failed++;
} finally {
  try { cdp?.close(); } catch (e) { /* closed */ }
  await kill();
  xvfb?.kill();
  server.close();
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
}
console.log(failed ? failed + ' failed' : MEASURE_S ? 'measured' : 'restart and quiet tab: all passed');
process.exit(failed ? 1 : 0);
