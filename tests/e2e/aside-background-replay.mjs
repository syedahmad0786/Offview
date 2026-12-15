import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { sleep, waitFor } from './crash-safe-lib.mjs';

if (process.platform === 'win32') process.exit(0);
const home = mkdtempSync(path.join(os.tmpdir(), 'offview-replay-'));
const out = process.argv[2] || home, profile = path.join(home, 'profile'), dir = path.join(home, 'bridge');
const ext = path.join(dir, 'runtime/extension');
const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  OFFVIEW_AGENT_DIR: dir, OFFVIEW_MEDIA_DIR: path.join(home, 'media'), OFFVIEW_ASIDE_DB: path.join(home, 'bayside.sqlite') };
const products = ['Ledger', 'Stock', 'Delivery'];
const colors = ['#1864cf', '#088567', '#8540b2', '#ef008d'];
const site = createServer((req, res) => {
  const name = req.url.slice(1), index = products.indexOf(name);
  const color = colors[index < 0 ? 3 : index];
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>${name}</title><style>
    body{margin:0;color:#16263a;background:${index < 0 ? color : '#f0f3f6'};font:24px system-ui}
    main{max-width:80%;margin:8vh auto;height:185vh}
    h1{font-size:54px;margin:20px 0}section{padding:36px;background:white;border-radius:20px}
    button,a{display:inline-block;font:600 24px system-ui;border:0;border-radius:12px;padding:16px 24px;cursor:pointer}
    button{background:#152339;color:white}a{color:#394667}aside{margin-top:32px;background:#dce3ea;padding:34px;border-radius:16px}
    .done{background:${color};color:white}footer{margin-top:32vh;padding:32px;border-radius:16px;background:#c4d5e4}
    </style><main>ORDER REVIEW &nbsp; / &nbsp; ${index + 1}
    <h1>${name}</h1><section><p>Ready for confirmation</p>
    <button onclick="this.textContent='Confirmed';document.querySelector('aside').className='done';document.querySelector('aside').textContent='${name} approved'">Confirm ${name}</button>
    ${name === 'Stock' ? '<a href="/Delivery" target="_blank">Review delivery</a>' : ''}</section>
    <aside>Awaiting approval</aside><footer>${name} details</footer></main>`);
});
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + site.address().port + '/';
mkdirSync(profile);
execFileSync(process.execPath, ['agent/offview.mjs', 'install', '--profile-dir', profile, '--agents', 'aside'], { env });
const launch = () => chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env,
  viewport: { width: 1280, height: 800 }, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
const sessionKey = randomUUID();
let ctx;
try {
  ctx = await launch();
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = name => new URL('/' + name, worker.url()).href;
  const agent = url('agent.html');
  const settings = await ctx.newPage();
  await settings.goto(url('settings.html'));
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, asideChat: false } }));
  const connected = p => waitFor(() => p.evaluate(async () =>
    (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'native bridge');
  await connected(settings);
  const first = await settings.evaluate(async () => (await chrome.tabs.getCurrent()).windowId);
  const windowFor = async name => {
    const created = ctx.waitForEvent('page');
    const id = await settings.evaluate(async url => (await chrome.windows.create({ url, focused: true })).id, base + name);
    const p = await created;
    await p.waitForSelector('button');
    return { id, p };
  };
  const second = await windowFor('Unrelated'), front = await windowFor('Foreground');
  const open = async (windowId, url = agent, extra = {}) => {
    const created = ctx.waitForEvent('page');
    const id = await settings.evaluate(async opts => (await chrome.tabs.create(opts)).id, { windowId, url, active: false, ...extra });
    const p = await created;
    await p.waitForURL(url);
    return { p, id };
  };
  const control = await open(first);
  const call = async (p, cmd, args) => {
    const reply = await p.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, args]);
    assert.ok(reply.ok, reply.error?.message);
    return reply.result;
  };
  const own = (cmd, args = {}) => call(control.p, cmd, { sessionKey, ...args });
  const foreground = await settings.evaluate(async () => {
    window.changes = [];
    chrome.windows.onFocusChanged.addListener(id => changes.push(id));
    chrome.tabs.onActivated.addListener(t => changes.push(t.tabId));
    return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id;
  });
  const main = await open(first);
  const { sessionId } = await call(main.p, 'open', { sessionKey, start: true, screen: 'off', url: base + products[0] });
  const ready = async ({ p, id }, name) => {
    await p.waitForURL(base + name);
    await waitFor(async () => (await own('health')).tabs.some(t => t.tabId === id && t.pageReady && t.state === 'ok'), 'saved current ' + name, 10000);
  };
  const action = async (tab, name) => {
    await ready(tab, name);
    await sleep(900);
    await tab.p.click('button');
    assert.equal(await tab.p.textContent('aside'), name + ' approved');
    await sleep(650);
    await tab.p.evaluate(() => scrollTo(0, 340));
    await sleep(1650);
  };
  await action(main, products[0]);
  const { offer } = await own('delegate', { pair: true });
  const helper = await open(second.id), work = await open(second.id);
  const { request } = await call(helper.p, 'helper-request', { offer });
  await own('helper-approve', { offer, request });
  const { pageCode } = await call(work.p, 'helper-page', { offer });
  assert.equal((await call(helper.p, 'helper-open', { offer, pageCode, url: base + products[1] })).tabId, work.id);
  await ready(work, products[1]);
  await settings.evaluate(([id, windowId]) => chrome.tabs.move(id, { windowId, index: -1 }), [work.id, first]);
  await action(work, products[1]);
  const before = ctx.waitForEvent('page');
  await work.p.click('a', { button: 'middle' });
  const child = await before;
  await child.waitForURL(base + products[2]);
  const childId = await waitFor(async () => (await own('status')).scope.descendants[0], 'verified child target');
  await action({ p: child, id: childId }, products[2]);
  const decoy = await open(first, base + 'Decoy', { openerTabId: work.id });
  for (const p of [front.p, second.p, decoy.p]) await p.click('button');
  assert.ok((await call(helper.p, 'helper-done', { offer })).finished);
  assert.deepEqual(await settings.evaluate(async () => [changes, (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id]), [[], foreground]);
  const receipt = await own('stop', { id: sessionId, export: { video: false, sop: false } });
  assert.ok(receipt.saved);
  assert.equal(receipt.recordingSummary.capturedTabs, 3);
  await ctx.close();
  ctx = await launch();
  const viewer = await ctx.newPage();
  await viewer.goto(url('viewer.html?session=' + sessionId));
  await viewer.bringToFront();
  await connected(viewer);
  await viewer.waitForFunction(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const data = await viewer.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const { tabs, steps, chunks } = await loadSession(await openDB(), id);
    return { tabs: tabs.map(t => t.tabId).sort(), clicks: steps.filter(s => s.kind === 'click').map(s => s.tabId).sort(),
      exposed: /Foreground|Unrelated|Decoy/.test(JSON.stringify({ tabs, steps, chunks })) };
  }, sessionId);
  const expected = [main.id, work.id, childId].sort();
  assert.deepEqual(data.tabs, expected);
  assert.deepEqual(data.clicks, expected);
  assert.ok(!data.exposed);
  await viewer.locator('#skip').evaluate(el => { if (el.checked) el.click(); });
  await viewer.evaluate(() => {
    window.observed = [];
    const watch = () => {
      const s = window.__abx;
      const tile = s.stage.tiles.get(s.stage.mainId);
      const doc = tile?.r?.iframe.contentDocument;
      const name = doc?.querySelector('h1')?.textContent;
      if (name && s.playing && tile.r.iframe.checkVisibility({ visibilityProperty: true })) {
        const state = [name, doc.querySelector('aside')?.textContent, doc.defaultView.scrollY];
        if (JSON.stringify(observed.at(-1)?.state) !== JSON.stringify(state)) observed.push({ t: Math.round(s.T - s.model.start), state });
      }
      if (!observed.length || s.playing) requestAnimationFrame(watch);
    };
    requestAnimationFrame(watch);
  });
  await viewer.click('#play');
  await viewer.waitForFunction(() => observed.length && !window.__abx.playing, null, { timeout: 60000 });
  const observed = await viewer.evaluate(() => observed);
  if (process.argv[2]) await viewer.screenshot({ path: path.join(out, 'studio.png') });
  const run = JSON.parse((await promisify(execFile)(process.execPath, ['agent/offview.mjs', 'direct', sessionId, '--presentation', 'plain', '--wait'],
    { env: { ...env, OFFVIEW_SESSION_KEY: sessionKey }, encoding: 'utf8', timeout: 180000 })).stdout);
  assert.equal(run.status, 'done', run.error?.message);
  const movie = path.join(out, 'background.mp4');
  copyFileSync(run.video.path, movie);
  const map = JSON.parse(readFileSync(run.sidecar.path));
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', movie, '-vf', 'scale=120:72', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 64 << 20 });
  const stride = 120 * 72 * 3;
  const frames = colors.map(hex => {
    const rgb = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    const frames = [], tops = [];
    for (let f = 0; f * stride < pixels.length; f++) {
      let count = 0, y = 0;
      for (let i = f * stride; i < (f + 1) * stride; i += 3) {
        if (!rgb.every((v, j) => Math.abs(pixels[i + j] - v) < 18)) continue;
        count++;
        y += Math.floor((i - f * stride) / 360);
      }
      if (count > 150) { frames.push(f); tops.push(Math.round(y / count)); }
    }
    return { count: frames.length, rows: [...new Set(tops)] };
  });
  console.log('Decoded', pixels.length / stride, 'approval frames and unrelated:', JSON.stringify(frames));
  assert.equal(map.steps.filter(s => s.kind === 'click').length, 3);
  assert.ok(Math.abs(pixels.length / stride - map.frames) <= 1);
  assert.equal(frames[3].count, 0);
  for (const [i, name] of products.entries()) {
    assert.ok(frames[i].count >= 5, name + ' confirmed in video');
    assert.ok(Math.max(...frames[i].rows) - Math.min(...frames[i].rows) > 15, name + ' motion in video');
    const states = observed.filter(row => row.state[0] === name);
    console.log(name, 'moving playback', states.length, 'changes', states[0], states.at(-1));
    assert.ok(states.some(row => row.state[1] === name + ' approved'), name + ' confirmation in playback');
    assert.ok(states.some(row => row.state[2] >= 300), name + ' scroll in playback');
  }
} finally {
  await ctx?.close();
  site.close();
  rmSync(home, { recursive: true, force: true });
}
