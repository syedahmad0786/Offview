// The last change before Stop is in the replay (Studio, Grid) of every tab: a page that sat idle writes it only when
// it is stopped, a busy page later still. A change made after Stop is not. What is played shows the last change for
// two seconds; what was recorded still ends at Stop. Then the same for a recording that was
// saved with a late change before this was fixed, in Studio, every export and the offline page.
// Usage: node tests/e2e/stop-tail.mjs [output folder]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { makeAgentTask } from '../fixtures/agent-task.mjs';
import { finishBackgroundExport, root } from './export-lib.mjs';

const ext = process.env.ABX_EXT || path.join(root, 'extension');
const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'stop-tail-'));
fs.mkdirSync(out, { recursive: true });
const CLOSING_HOLD_MS = 2000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  ' + JSON.stringify(detail))); if (!ok) failed++; };
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Chat</title><h1>Chat</h1><p id="log">Hello</p><script>
    const say = t => { document.getElementById('log').textContent = t; };
    const busy = ms => { const end = performance.now() + ms; while (performance.now() < end); };</script>`);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = 'http://localhost:' + server.address().port;
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, acceptDownloads: true, viewport: null,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1600,950', '--force-device-scale-factor=1'] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const E = p => new URL('/' + p, worker.url()).href;
  const control = await ctx.newPage();
  await control.goto(E('settings.html'));
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true } }));
  const agent = await ctx.newPage();
  await agent.goto(E('agent.html'));
  const call = (cmd, args) => agent.evaluate(([c, a]) => window.offview.call(c, a, 'test'), [cmd, args]);
  const send = msg => control.evaluate(m => chrome.runtime.sendMessage(m), msg);
  const open = async id => {
    const page = await ctx.newPage();
    await page.goto(E('viewer.html?session=' + id));
    await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    return page;
  };
  // what every tab shows at the end of the replay, one at a time and in Grid
  async function shown(id, selector) {
    const page = await open(id);
    const text = await page.evaluate(async selector => {
      const s = window.__abx, wait = () => new Promise(r => setTimeout(r, 100));
      const read = t => t.r?.iframe?.contentDocument?.querySelector(selector)?.textContent ?? null;
      const settle = async () => { s.stage.seek(s.T, { exact: true }); for (let i = 0; i < 25; i++) { s.stage.frame(s.T); await wait(); } };
      s.T = s.model.end;
      const one = [], tabs = [...s.stage.tiles.values()];
      s.stage.setMode('director');
      for (const t of tabs) { s.stage.setPinned(t.tab.tabId); await settle(); one.push(read(t)); }
      s.stage.setPinned(null); s.stage.setMode('grid'); s.stage.toggleIdle(true); await settle();
      return { one, grid: tabs.map(read), end: s.model.end, recordedTo: s.model.recordedTo, stop: s.model.session.endedAt, lastEvents: s.model.tabs.map(t => t.end) };
    }, selector);
    await page.close();
    return text;
  }
  // in every world of the page, the recorder's included, the document says it is hidden: such a page writes at once
  async function hide(page) {
    const cdp = await ctx.newCDPSession(page);
    const worlds = [];
    cdp.on('Runtime.executionContextCreated', e => { worlds.push(e.context.id); cdp.send('Runtime.evaluate', { contextId: e.context.id, expression: "Object.defineProperty(document,'visibilityState',{get:()=>'hidden',configurable:true})" }).catch(() => {}); });
    await cdp.send('Runtime.enable');
    return worlds;
  }
  const same = (r, want) => [...r.one, ...r.grid].length === 4 && [...r.one, ...r.grid].every(t => t === want) &&
    r.recordedTo <= r.stop && r.lastEvents.every(t => t <= r.recordedTo) && r.end === Math.max(...r.lastEvents) + CLOSING_HOLD_MS;

  for (const quality of ['balanced', 'full']) for (const kind of ['agent', 'person', 'busy', 'hidden', 'shared']) {
    await control.evaluate(q => chrome.storage.local.set({ abxSettings: { quality: q, openViewerOnStop: false, cleanup: {} } }), quality);
    const sessionKey = `tail-${quality}-${kind}-key`;
    let id, other;
    if (kind === 'person') id = (await send({ cmd: 'start', scope: { mode: 'all' } })).sessionId;
    else {
      const started = await call('start', { sessionKey, scope: 'all', screen: 'off', quality });
      assert.ok(started.ok, JSON.stringify(started));
      id = started.result.sessionId;
    }
    const pages = [];
    for (const name of ['back', 'front']) { const p = await ctx.newPage(); if (kind === 'hidden') await hide(p); await p.goto(`${base}/${name}`); pages.push(p); }
    if (kind === 'shared') other = (await send({ cmd: 'start', scope: { mode: 'all' } })).sessionId;
    await sleep(7500); // both pages are idle by now
    for (const text of ['Thinking…', 'Final answer']) { for (const p of pages) await p.evaluate(t => say(t), text); await sleep(900); }
    // a page that is busy when it is stopped hears of it late, and does more before it does
    if (kind === 'busy' || kind === 'hidden') { for (const p of pages) p.evaluate(q => { setTimeout(() => { busy(1500); if (q === 'full') say('after Stop'); }, 0); }, quality).catch(() => {}); await sleep(100); }
    else for (const p of pages) p.evaluate(() => { setTimeout(() => say('after Stop'), 1500); }).catch(() => {});
    const stopped = kind === 'person' ? await send({ cmd: 'stop', openViewer: false }) : await call('stop', { sessionKey, id, export: 'none' });
    await sleep(2500);
    const r = await shown(id, '#log');
    check(`${quality}, ${kind}: both tabs end on the last change before Stop, alone and in Grid`, same(r, 'Final answer'), r);
    if (kind === 'agent') check(`${quality}: the reported duration ends at Stop`, stopped.result.recordingSummary.durationMs === r.stop - stopped.result.recordingSummary.startedAt, stopped.result.recordingSummary);
    if (other) await send({ cmd: 'stop', openViewer: false });
    for (const p of pages) await p.close();
  }

  // a recording as the fault left it: the last change turns each page green after the end time
  const dump = makeAgentTask({ seconds: 6.007, plan: { 1: { start: 0, clicks: [1], every: 3 }, 2: { start: 0, clicks: [4], every: 3 } }, id: 'late-change' });
  dump.session.startedBy = { agent: 'test', via: 'page' };
  for (const [i, c] of dump.chunks.entries()) {
    c.t1 = dump.session.endedAt + [16, 1300][i];
    c.events[c.events.length - 1] = { type: 3, timestamp: c.t1, data: { source: 0, adds: [], removes: [], texts: [{ id: 6, value: 'Final answer' }],
      attributes: [{ id: 4, attributes: { style: 'margin:0;min-height:100vh;background:#00805f' } }] } };
  }
  const id = await control.evaluate(async d => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try { return await importDump(db, d); } finally { db.close(); }
  }, dump);
  const saved = () => control.evaluate(async id => {
    const { openDB, loadSession, get, loadReplayIndex, loadReplayWindow, replayEventChunks } = await import('/db.js'), db = await openDB();
    try {
      const session = await get(db, 'sessions', id), index = await loadReplayIndex(db, session);
      const last = [];
      for (const from of [index.end - 1000, index.end]) for (const c of (await loadReplayWindow(db, index, { from, to: index.end })).chunks) last.push(c.events.at(-1).timestamp === session.endedAt && JSON.stringify(c.events).includes('Final answer'));
      for await (const c of replayEventChunks(db, id, new Set([1, 2]), index.start, index.end)) last.push(JSON.stringify(c.events).includes('Final answer') && c.events.at(-1).timestamp === session.endedAt);
      return { raw: (await loadSession(db, id, { asSaved: true })).chunks.map(c => c.events.at(-1).timestamp - session.endedAt), stop: session.endedAt, end: index.end, last };
    } finally { db.close(); }
  }, id);
  const before = await saved();
  check('an old recording: every reader has the last change, at the end', before.end === before.stop && before.last.length === 6 && before.last.every(Boolean), before);
  const old = await shown(id, 'p');
  check('an old recording: Studio and Grid end on the last change', same(old, 'Final answer') && old.recordedTo === old.stop, old);

  const lastGreen = file => {
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'crop=16:16:iw*0.45:ih*0.55,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-']);
    const frames = rgb.length / 3, at = i => [...rgb.subarray(i * 3, i * 3 + 3)], green = px => px[0] < 60 && px[1] > 90 && px[2] < 130;
    let held = 0;
    while (held < frames && green(at(frames - 1 - held))) held++;
    return { green: held > 0, px: at(frames - 1), held, frames };
  };
  for (const [name, choices] of [['full', ['[data-presentation=guided]', '[data-length=full]']], ['walkthrough', ['[data-presentation=guided]', '[data-length=walkthrough]']], ['plain', ['[data-presentation=plain]']]]) {
    const page = await open(id);
    for (const c of ['#export', '#insExport [data-kind=video]', ...choices.map(c => '#insExport ' + c), '#insExport [data-go]']) await page.click(c);
    const { file, info } = await finishBackgroundExport(page, worker, out);
    assert.equal(info?.status, 'done', JSON.stringify(info));
    const kept = path.join(out, name + path.extname(file));
    fs.renameSync(file, kept);
    const r = lastGreen(kept);
    check(`an old recording: the ${name} video ends on the last change`, r.green, r);
    await page.close();
  }

  const clean = await open(id);
  for (const c of ['#export', '#insExport [data-kind=video]', '#insExport [data-presentation=clean]', '#insExport [data-go]']) await clean.click(c);
  const { file: zip, info } = await finishBackgroundExport(clean, worker, out);
  assert.equal(info?.status, 'done', info?.message);
  const folder = fs.mkdtempSync(path.join(out, 'clean-'));
  execFileSync('unzip', ['-q', zip, '-d', folder]);
  const lanes = JSON.parse(fs.readFileSync(path.join(folder, 'index.json'))).lanes.map(l => ({ end: l.startMs + l.durationMs, ...lastGreen(path.join(folder, l.file)) }));
  check('an old recording: each tab\'s own video shows the last change from Stop on, for two seconds', lanes.length === 2 && lanes.every(l => Math.abs(l.end - 6007 - CLOSING_HOLD_MS) <= 40 && Math.abs(l.held / l.frames * l.end - CLOSING_HOLD_MS) <= 150), lanes);
  await clean.close();

  const studio = await open(id);
  await studio.click('#export');
  await studio.click('#insExport [data-kind=handoff]');
  const download = studio.waitForEvent('download', { timeout: 60000 });
  await studio.click('#insExport [data-go]');
  const html = path.join(out, 'offline.html');
  await (await download).saveAs(html);
  const offline = await ctx.newPage();
  await offline.goto('file://' + html);
  await offline.waitForFunction(() => document.querySelector('#page iframe') && !document.querySelector('#seek').disabled);
  for (const lane of await offline.$$eval('#lane option', o => o.map(x => x.value))) {
    await offline.evaluate(() => { const s = document.querySelector('#seek'); s.value = s.max; s.dispatchEvent(new Event('input', { bubbles: true })); });
    await offline.selectOption('#lane', lane);
    await sleep(800);
    const r = await offline.evaluate(() => ({ text: document.querySelector('#page iframe')?.contentDocument?.querySelector('p')?.textContent, max: document.querySelector('#seek').max }));
    check(`an old recording: the offline page ends on the last change (lane ${lane})`, r.text === 'Final answer' && Number(r.max) === 6007 + CLOSING_HOLD_MS, r);
  }
  check('an old recording: what was saved is not rewritten', JSON.stringify((await saved()).raw) === JSON.stringify(before.raw) && before.raw.join() === '16,1300', before.raw);
} finally { await ctx.close(); server.close(); }
console.log(failed ? failed + ' failed' : 'all passed');
process.exit(failed ? 1 : 0);
