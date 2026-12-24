// Where the pointer is drawn (synthetic fixture): a real recording of clicks on the page, after scrolling, inside a frame
// of the same site, in one that was scrolled, and with a smaller window. Studio must draw the pointer on the element that
// was clicked. A click inside a frame of another site is not recorded: no click is drawn. A click the browser makes itself after Enter has no place: the
// pointer stays where it was.
// Usage: node tests/e2e/pointer-place.mjs   (ABX_EXT=dir runs another copy of the extension, SHOTS=dir keeps pictures)
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-place-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const css = '<!doctype html><meta charset="utf-8"><style>body{margin:0;font:18px sans-serif}button{position:absolute;width:120px;height:40px}iframe{position:absolute;left:300px;width:400px;height:260px;border:6px solid #345;padding:4px}</style>';
const server = http.createServer((req, res) => {
  const other = 'http://localhost:' + server.address().port;
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(req.url === '/' ? css + '<title>Places</title><div style="height:2400px"><button id="top" style="left:90px;top:120px">Top</button>' +
    '<iframe id="same" src="/inner" style="top:200px"></iframe><iframe id="cross" src="' + other + '/inner" style="top:560px"></iframe>' +
    '<button id="low" style="left:500px;top:1500px">Low</button><form style="position:absolute;top:1600px;left:200px" onsubmit="return false"><input id="q"><button id="go" style="left:220px">Search</button></form></div>'
    : css + '<div style="height:900px"><button id="in" style="left:60px;top:70px">Inside</button><button id="deep" style="left:200px;top:600px">Deep</button></div>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok ? '  ' + JSON.stringify(detail).slice(0, 700) : '')); if (!ok) failed++; };
const ctx = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,900', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const control = await ctx.newPage();
  await control.goto(new URL('/settings.html', worker.url()).href);
  await sleep(2000);
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'balanced', openViewerOnStop: false, cleanup: {} } }));
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  const tabId = await control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, page.url());
  const started = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
  if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
  await sleep(1500);
  const real = [];
  const click = async (name, target) => {
    await target.scrollIntoViewIfNeeded();
    await sleep(500);
    const b = await target.boundingBox(), at = { x: b.x + 30, y: b.y + 12 };
    await page.mouse.move(at.x - 40, at.y + 60, { steps: 4 });
    await page.mouse.move(at.x, at.y, { steps: 6 });
    const ts = Date.now();
    await page.mouse.click(at.x, at.y);
    real.push({ name, ts, ...at });
    await sleep(1800);
  };
  const same = page.frameLocator('#same'), cross = page.frameLocator('#cross');
  await click('on the page', page.locator('#top'));
  await click('inside a frame', same.locator('#in'));
  await click('inside a scrolled frame', same.locator('#deep'));
  await click('inside a frame of another site', cross.locator('#in'));
  await click('after scrolling the page', page.locator('#low'));
  await page.focus('#q');
  const enter = Date.now();
  await page.keyboard.press('Enter');
  await sleep(1800);
  const window = await ctx.newCDPSession(page);
  const { windowId } = await window.send('Browser.getWindowForTarget');
  await window.send('Browser.setWindowBounds', { windowId, bounds: { width: 900, height: 700 } });
  await sleep(1000);
  await click('in a smaller window', page.locator('#top'));
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await sleep(2500);

  const studio = await ctx.newPage();
  await studio.setViewportSize({ width: 1500, height: 950 });
  await studio.goto(new URL('/viewer.html?session=' + started.sessionId, worker.url()).href);
  await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: 60000 });
  await studio.evaluate(() => { const c = document.querySelector('#camera'); if (c?.checked) c.click(); });
  const at = async (ts) => {
    await studio.evaluate((t) => window.__abx.tl.cb.onSeek(t, false), ts);
    await sleep(1200);
    return studio.evaluate(() => {
      const tile = window.__abx.stage.tiles.get(window.__abx.stage.mainId), m = new DOMMatrix(getComputedStyle(tile.cam).transform), cur = tile.ovl.cursor;
      const c = cur.hidden ? null : new DOMMatrix(getComputedStyle(cur).transform), unit = c?.a;
      const place = c && { x: (c.e + 3 * unit - m.e) / m.a, y: (c.f + 2.5 * unit - m.f) / m.a };
      const ring = [...tile.ovl.el.querySelectorAll('.ovl-rings > *')].some((r) => !r.hidden && getComputedStyle(r).opacity > 0);
      return { place, ring, size: [tile.vw, tile.vh], source: tile.source?.textContent };
    });
  };
  const near = (a, b) => a && Math.hypot(a.x - b.x, a.y - b.y) < 3;
  for (const r of real) {
    const seen = await at(r.ts + 150);
    if (process.env.SHOTS) { await fs.mkdir(process.env.SHOTS, { recursive: true }); await studio.screenshot({ path: path.join(process.env.SHOTS, r.name.replace(/ /g, '-') + '.png') }); }
    if (r.name.endsWith('another site')) check('a click ' + r.name + ': nothing of it is recorded, so no click is drawn and the pointer stays on the page', !seen.ring && !near(seen.place, { x: 90, y: 82 }), { real: r, seen });
    else check('a click ' + r.name + ': the pointer is on it', near(seen.place, r), { real: r, seen });
  }
  const low = real.find((r) => r.name === 'after scrolling the page'), after = await at(enter + 400);
  check('a click the browser made after Enter: the pointer stays where it was', near(after.place, low) && !after.ring, { low, after });
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await ctx.close(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {}); }
console.log(failed ? failed + ' check(s) failed' : 'pointer place: all checks passed');
process.exit(failed ? 1 : 0);
