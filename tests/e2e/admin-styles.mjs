import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
const font = await fs.readFile(new URL('../../extension/ui/fonts/JetBrainsMono-Regular.woff2', import.meta.url));
const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const requests = [];
const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
};
const shell = `*{box-sizing:border-box}body{margin:0;font:16px system-ui}header{background:#13241c;color:white;display:flex;padding:18px 24px;gap:16px}
  svg{width:24px;height:24px;fill:#beeeb3}.layout{display:grid;grid-template-columns:240px 1fr;gap:24px}nav{padding:24px}main{padding:24px}
  article{padding:26px;border-radius:16px}button{padding:12px 24px}` +
  Array.from({ length: 1700 }, (_, i) => `.catalog${i}{padding:1px 4px;background:#fafafa}`).join('');
const components = '.late{padding:16px;background:#e5fad9;border-radius:14px;display:flex;gap:16px}';
const assets = http.createServer(async (req, res) => {
  const dest = req.headers['sec-fetch-dest'];
  requests.push({ url: req.url, dest, credentials: !!(req.headers.cookie || req.headers.referer) });
  const fontFile = req.url.endsWith('.woff2'), image = req.url.endsWith('.png');
  if (req.url === '/swap.css' && dest === 'style') await sleep(100);
  res.writeHead(dest === 'empty' && req.url.includes('missing') ? 403 : 200, {
    'Content-Type': fontFile ? 'font/woff2' : image ? 'image/png' : 'text/css',
    'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store',
  });
  if (fontFile || image) return res.end(fontFile ? font : pixel);
  res.end(req.url === '/shell.css' ? shell : req.url === '/late.css' ? components : req.url === '/swap.css' ? '.late{display:grid}' :
    `.row${Number(req.url.match(/\d+/)?.[0])}{display:flex;gap:4px}`);
});
const cdn = `http://127.0.0.1:${await listen(assets)}`;
const app = http.createServer((req, res) => {
  requests.push({ url: req.url, dest: 'page' });
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Store</title>
    <link rel="preload" as="style" id="shell" href="${cdn}/shell.css">
    <link rel="preload" as="style" href="${cdn}/inactive.css">
    <style>@font-face{font-family:Receipt;src:url(${cdn}/receipt.woff2)}
      @font-face{font-family:Absent;src:url(${cdn}/missing.woff2)}
      #saved{font:16px Receipt;background-image:url(${cdn}/saved.png)}
      #missing{font:16px/24px Absent,monospace;background-image:url(${cdn}/missing.png)}</style>
    <header><svg viewBox="0 0 20 20"><path d="M0 0H20V20H0Z"/></svg>Store</header>
    <div class="layout"><nav>Inventory</nav><main><h1>${req.url === '/orders' ? 'Orders' : 'Products'}</h1>
    <article><div class="late">Ready <span>14 orders</span></div><button>Review</button></article>
    <div id="saved">Receipt</div><div id="missing">Notes</div><div id="rows"></div></main></div>`);
});
const base = `http://localhost:${await listen(app)}`;
function measure(d) {
  return ['svg', 'header', 'main', '.late', '#saved', '.row48'].map(sel => {
    const el = d.querySelector(sel);
    const style = d.defaultView.getComputedStyle(el);
    return [el.offsetLeft ?? el.getBoundingClientRect().x, el.offsetWidth ?? el.getBoundingClientRect().width,
      el.getBoundingClientRect().height, style.display, style.backgroundColor];
  });
}
try {
  const quality = process.env.ADMIN_QUALITY || 'balanced';
  await rig.control.evaluate(quality => chrome.storage.local.set({ abxSettings: {
    quality, recordCanvas: true, replayOffline: true, saveImages: true, captureStyles: true, openViewerOnStop: false,
  } }), quality);
  const p = await rig.browser.newPage();
  await p.setViewportSize({ width: 1280, height: 800 });
  await p.goto(base + '/orders');
  const id = await rig.control.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    return (await chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tab', tabIds: [tab.id] } })).sessionId;
  }, p.url());
  const marks = [];
  for (const [index, move] of [() => {}, () => p.goto(base + '/products'), () => p.reload()].entries()) {
    await move();
    await waitFor(async () => (await rig.data(id)).rows.chunks2.filter(c => c.full).length > index, 'initial unstyled snapshot');
    await p.evaluate(cdn => {
      document.querySelector('#shell').rel = 'stylesheet';
      const late = document.createElement('link');
      late.id = 'late';
      late.rel = 'stylesheet';
      document.head.append(late);
      setTimeout(() => { late.href = cdn + '/late.css'; }, 50);
      for (let i = 0; i < 52; i++) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = cdn + '/chunk' + i + '.css';
        document.head.append(link);
      }
      document.querySelector('#rows').innerHTML = '<div class="row48">Package</div>'.repeat(700);
    }, cdn);
    await p.waitForFunction(() => [...document.querySelectorAll('link[rel="stylesheet"]')].every(n => n.sheet));
    await p.evaluate(() => document.fonts.ready);
    await sleep(1500);
    await p.click('button');
    const live = await p.evaluate(`(${measure})(document)`);
    assert.equal(live[0][1], 24);
    assert.equal(live[3][3], 'flex');
    marks.push({ live, t: Date.now() });
    await sleep(550);
    if (index === 0) {
      await p.evaluate(cdn => { document.querySelector('#late').href = cdn + '/swap.css'; }, cdn);
      await p.waitForFunction(() => getComputedStyle(document.querySelector('.late')).display === 'grid');
      await sleep(500);
      marks.push({ live: await p.evaluate(`(${measure})(document)`), t: Date.now() });
      await sleep(200);
      await p.evaluate(() => document.querySelector('#late').remove());
      await sleep(300);
      marks.push({ live: await p.evaluate(`(${measure})(document)`), t: Date.now() });
      await sleep(300);
    }
    await p.click('button');
  }
  await rig.send({ cmd: 'stop', openViewer: false });
  await waitFor(async () => (await rig.catalog(id))?.file, 'sealed recording', 30000);
  await rig.restart();
  const data = await rig.data(id);
  assert.equal(data.session.settings.quality, quality);
  assert.ok(!requests.some(r => r.dest === 'empty' && (r.url === '/inactive.css' || r.credentials)));
  const before = requests.length, errors = [];
  const viewer = await rig.browser.newPage();
  viewer.on('console', m => { if (/Content Security Policy/i.test(m.text())) errors.push(m.text().slice(0, 80)); });
  await viewer.goto(new URL('/viewer.html?session=' + id, rig.worker.url()).href);
  await viewer.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  if (await viewer.isChecked('#camera')) await viewer.click('label:has(#camera)');
  await viewer.evaluate(() => { const s = window.__abx.stage; s.setPinned([...s.tiles.keys()][0]); });
  const doc = '[...window.__abx.stage.tiles.values()][0].r.iframe.contentDocument';
  const checks = [];
  for (const { live, t } of marks) {
    await viewer.evaluate(t => { const s = window.__abx; s.T = t; s.stage.seek(t, { exact: true }); }, t);
    await sleep(850);
    assert.ok(await viewer.evaluate(() => {
      const tile = [...window.__abx.stage.tiles.values()][0];
      return tile.visible && tile.role === 'main' && !tile.veil.classList.contains('show') && tile.r.iframe.checkVisibility();
    }));
    const replay = await viewer.evaluate(`(${measure})(${doc})`);
    live.forEach((row, i) => { if (JSON.stringify(row) !== JSON.stringify(replay[i])) console.log(i, row, replay[i]); });
    const saved = await viewer.evaluate(`(d => [d.defaultView.getComputedStyle(d.querySelector('#saved')).backgroundImage.includes('data:image/'),
      [...d.fonts].some(f => f.family === 'Receipt' && f.status === 'loaded')])(${doc})`);
    checks.push({ matches: live.filter((row, i) => JSON.stringify(row) === JSON.stringify(replay[i])).length,
      icon: replay[0][1], saved });
  }
  console.log({ quality, pages: JSON.stringify(checks), csp: errors, replayRequests: requests.length - before });
  assert.equal(requests.length, before);
  assert.deepEqual(checks, marks.map(() => ({ matches: 6, icon: 24, saved: [true, true] })));
  assert.deepEqual(errors, []);
} finally {
  await rig.close();
  app.close();
  assets.close();
}
