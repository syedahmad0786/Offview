import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

if (['Xvfb', 'openbox', 'xterm', 'wmctrl'].some(bin => spawnSync('which', [bin], { stdio: 'ignore' }).status !== 0)) {
  console.log('SKIP covered windows: requires isolated Xvfb, Openbox, xterm and wmctrl.');
  process.exit(process.env.ABX_REQUIRE_X11 ? 1 : 0);
}

const ext = fileURLToPath(new URL('../../extension', import.meta.url));
const shots = process.env.ABX_SHOTS;
const token = randomUUID();
const site = createServer((req, res) => {
  const key = req.url.slice(1);
  const color = key === 'A' ? '#0198dc' : key === 'B' ? '#109349' : '#282358';
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Original ${key}</title>
    <style>body {background:${color};color:white;font:30px sans-serif;padding:30px} output {font-size:42px}</style>
    <h1>Original ${key}</h1><output></output>
    <script>setInterval(()=>document.querySelector('output').textContent=new Date().toISOString().slice(11,-2),100)</script>`);
});
const profile = await mkdtemp(join(tmpdir(), 'abx-windows-'));
const display = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1600x1000x24', '-nolisten', 'tcp']);
let ctx, manager, cover;
try {
  const [num] = await Promise.race([once(display.stdout, 'data'), once(display, 'exit').then(() => { throw new Error('Xvfb did not start'); })]);
  assert.match(String(num).trim(), /^\d+$/);
  const env = { ...process.env, DISPLAY: ':' + String(num).trim() };
  manager = spawn('openbox', [], { env, stdio: 'ignore' });
  await wait(350);
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const root = `http://127.0.0.1:${site.address().port}/`;
  const launch = () => chromium.launchPersistentContext(profile, {
    channel: 'chromium', env, headless: false, viewport: null,
    ignoreDefaultArgs: ['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'],
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--auto-select-desktop-capture-source=${token}`, '--no-first-run'],
  });
  ctx = await launch();
  ctx.setDefaultTimeout(10000);
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const extensionUrl = f => new URL(f, sw.url()).href;
  const ctl = ctx.pages()[0];
  await ctl.goto(extensionUrl('settings.html'));
  const cmd = m => ctl.evaluate(m => chrome.runtime.sendMessage(m), m);
  const { id, windows } = await ctl.evaluate(async root => {
    await chrome.storage.local.set({ abxSettings: { openViewerOnStop: false } });
    const { id } = await chrome.tabs.create({ url: root + 'Control', active: false });
    const windows = [];
    for (const key of ['A', 'B']) {
      const win = await chrome.windows.create({ width: 710, height: 500, top: 100, left: key === 'A' ? 50 : 770, url: root + key, focused: false });
      windows.push(win.id);
    }
    return { id, windows };
  }, root);
  const rec = await cmd({ cmd: 'start', scope: { mode: 'tab', tabIds: [id] } });
  assert.ok(rec.recording);
  const opened = ctx.waitForEvent('page', { predicate: p => p.url().endsWith('/capture.html') });
  assert.equal((await cmd({ cmd: 'screen.open' })).opened, true);
  const cap = await opened;
  const list = () => execFileSync('wmctrl', ['-lG'], { env, encoding: 'utf8' }).split('\n');
  const expectPicks = async count => {
    const matches = () => list().filter(line => line.includes(token)).length;
    for (let n = 0; n < 40 && matches() !== count; n++) await wait(50);
    assert.equal(matches(), count);
  };
  for (const [i, key] of ['A', 'B'].entries()) {
    const page = ctx.pages().find(p => p.url() === root + key);
    await page.evaluate(token => document.title = token, token);
    await expectPicks(1);
    await cap.click('#add-window');
    await cap.waitForFunction(n => [...__abxCapture.sources.values()].filter(s => s.state === 'live' && s.surface === 'window').length === n, i + 1);
    await page.evaluate(key => document.title = 'Original ' + key, key);
    await expectPicks(0);
  }
  cover = spawn('xterm', ['-T', 'Foreground144', '-bg', '#cc0077', '-geometry', '250x80+0+0',
    '-e', 'sh', '-c', 'while :; do date; sleep 0.3; done'], { env, stdio: 'ignore' });
  await wait(900);
  const [, , x, y, w, h] = list().find(line => line.endsWith('Foreground144')).split(/\s+/).map(Number);
  assert.ok(x <= 50 && y <= 100 && x + w >= 1480 && y + h >= 600);
  const at = await ctl.evaluate(async () => {
    window.changes = [];
    chrome.windows.onFocusChanged.addListener(id => changes.push(id));
    if ((await chrome.windows.getAll()).some(w => w.focused)) throw new Error('Foreground not isolated');
    return Date.now();
  });
  await wait(2300);
  await ctl.evaluate(async ({ root, windowId }) => {
    const tab = await chrome.tabs.create({ url: root + 'A2', windowId, active: false });
    await chrome.tabs.update(tab.id, { active: true });
  }, { root, windowId: windows[0] });
  await wait(2500);
  assert.deepEqual(await ctl.evaluate(() => changes), []);
  const closed = cap.waitForEvent('close');
  await cmd({ cmd: 'stop' });
  await closed;
  const saved = (await cmd({ cmd: 'screen.list', sessionId: rec.sessionId })).lanes;
  assert.equal(saved.length, 2);
  assert.ok(saved.every(l => l.surface === 'window' && l.frames > 1 && l.state === 'ended' && !l.partial && !l.saveFailures));
  cover.kill();
  await ctx.close();
  ctx = await launch();
  const v = ctx.pages()[0];
  await v.setViewportSize({ width: 1450, height: 900 });
  await v.goto(extensionUrl(`viewer.html?session=${rec.sessionId}&mode=grid`));
  await v.waitForFunction(() => window.__abx?.stage && !__abx.rest && !document.body.classList.contains('loading-tabs'));
  const sample = async (T, name, pin) => {
    await v.evaluate(T => { __abx.T = T; __abx.stage.seek(T, { exact: true }); }, T);
    await v.waitForFunction(({ T, pin }) => {
      const lanes = __abx.model.tabs.filter(t => t.kind === 'screen' && (!pin || pin === t.tabId));
      return lanes.length === (pin ? 1 : 2) && lanes.every(t => {
        const tile = __abx.stage.tiles.get(t.tabId);
        return tile.visible && tile.r?.settled() && Math.abs(tile.r.drawnFor - T) < 1;
      });
    }, { T, pin }, { timeout: 6000 });
    const result = await v.evaluate(pin => __abx.model.tabs.filter(t => t.kind === 'screen' && (!pin || pin === t.tabId)).map(t => {
      const { r } = __abx.stage.tiles.get(t.tabId);
      return { id: t.tabId, frame: r.drawnT, rgb: [...r.ctx.getImageData(r.canvas.width * 0.7, r.canvas.height * 0.7, 1, 1).data] };
    }), pin);
    assert.ok(result.every(p => p.frame <= T && T - p.frame < 1100));
    if (shots) { await mkdir(shots, { recursive: true }); await v.screenshot({ path: join(shots, name + '.png') }); }
    return result;
  };
  const before = await sample(at + 1300, 'before');
  const after = await sample(at + 4100, 'after');
  const a = before.find(p => p.rgb[2] > 195 && p.rgb[0] < 40);
  const b = before.find(p => p.rgb[1] > 120 && p.rgb[2] < 100);
  assert.ok(a && b);
  const changed = after.find(p => p.id === a.id);
  assert.ok(changed.rgb[1] < 60 && changed.rgb[2] < 100);
  const unchanged = after.find(p => p.id === b.id);
  assert.ok(unchanged.rgb[1] > 120 && unchanged.rgb[2] < 100);
  for (const p of before) {
    assert.ok(after.find(q => p.id === q.id).frame > p.frame);
    const n = await v.evaluate(id => __abx.model.tabs.findIndex(t => t.tabId === id) + 1, p.id);
    await v.keyboard.press(String(n));
    await v.waitForFunction(id => __abx.stage.mainId === id && __abx.stage.pinned === id, p.id);
    assert.deepEqual(await sample(at + 1300, 'pin' + p.id, p.id), [p]);
  }
  console.log('PASS covered Chromium windows: tab switch without focus, restart, Grid and both originals pinned', saved.map(l => l.frames));
} finally {
  site.close();
  cover?.kill();
  await ctx?.close();
  manager?.kill();
  display.kill();
  await rm(profile, { recursive: true, force: true });
}
