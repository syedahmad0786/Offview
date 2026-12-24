import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { finishExport, root, startExport } from './export-lib.mjs';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-replay-network-'));
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-replay-network'));
fs.mkdirSync(out, { recursive: true });
const ext = path.resolve(process.env.ABX_TEST_EXTENSION || path.join(root, 'extension'));
const font = fs.readFileSync(path.join(root, 'extension/ui/fonts/JetBrainsMono-Medium.woff2'));
const image = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" fill="#ed6c0c"/><circle cx="120" cy="60" r="38" fill="#fff"/></svg>';
const requests = [];
const expected = ['/image.svg', '/responsive.svg', '/background.svg', '/font.woff2', '/import.css', '/late.svg', '/cors.svg', '/tainted.svg'];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost').pathname;
  requests.push(url);
  res.setHeader('Cache-Control', 'no-store');
  if (url === '/fixture') {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Replay assets</title>
      <style>@import url(${base.replace('127.0.0.1', 'localhost')}/import.css);
      @font-face{font-family:fixture;src:url('/font.woff2')}body{font:24px fixture,monospace;margin:32px}
      #background{width:240px;height:80px;background:url('/background.svg')}</style>
      <h1>Local replay assets</h1><img id="logo" width="240" height="120" alt="Fixture logo" src="/image.svg">
      <img id="responsive" width="240" height="120" alt="Responsive logo" srcset="/responsive.svg">
      <img id="cors" width="240" height="120" alt="CORS image" crossorigin="anonymous" src="${base.replace('127.0.0.1', 'localhost')}/cors.svg">
      <img id="tainted" width="240" height="120" alt="Non-CORS image" src="${base.replace('127.0.0.1', 'localhost')}/tainted.svg">
      <div id="background"></div><button id="add">Add another image</button>
      <script>document.querySelector('#add').onclick=()=>document.body.insertAdjacentHTML('beforeend',
         '<img alt="Late image" width="240" height="120" src="/late.svg"><link rel="prefetch" href="/prefetch">')</script></html>`);
  } else if (url.endsWith('.svg')) {
    res.setHeader('Content-Type', 'image/svg+xml');
    if (url === '/cors.svg') res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(image);
  } else if (url === '/import.css') {
    res.setHeader('Content-Type', 'text/css');
    res.end('h1 { color: #193f3d; }');
  } else if (url === '/font.woff2') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'font/woff2');
    res.end(font);
  } else {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
let ctx;
let checks = 0;
function check(condition, label) {
  assert.ok(condition, label);
  checks++;
  console.log('ok  ' + label);
}
try {
  ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--auto-accept-this-tab-capture',
      '--window-size=1920,1080', '--screen-info={0,0 1920x1080}',
      '--host-resolver-rules=MAP localhost 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = `chrome-extension://${new URL(sw.url()).host}`;
  const ctl = await ctx.newPage();
  await ctx.addInitScript(() => { window.__abxExportInStudio = true; });
  await ctl.goto(`${origin}/settings.html`);
  for (const p of ctx.pages()) if (p.url().includes('/library.html')) await p.close();
  const save = (settings) => ctl.evaluate((s) => chrome.storage.local.set({ abxSettings: { ...s, quality: 'full', openViewerOnStop: false } }), settings);
  const send = (cmd, scope) => ctl.evaluate((msg) => chrome.runtime.sendMessage(msg), { cmd, scope });
  // "Capture page styles" stores the cross-origin stylesheet with the recording. The cases below that expect replay
  // to ask for /import.css record with it off; the case with it on is at the end of the fixture checks.
  const record = async (saveImages, captureStyles = false) => {
    await save({ saveImages, fidelity: 1, replayOffline: true, captureStyles });
    const p = await ctx.newPage();
    await p.goto(base + '/fixture');
    await p.evaluate(() => document.fonts.ready);
    if (saveImages) requests.length = 0;
    const tabId = await ctl.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id, p.url());
    assert.ok(tabId, 'fixture tab id');
    const start = await send('start', { mode: 'tab', tabIds: [tabId] });
    assert.ok(start.ok !== false, JSON.stringify(start));
    await p.waitForTimeout(1200);
    await p.click('#add');
    await p.waitForTimeout(1500);
    await p.click('h1');
    await p.waitForTimeout(600);
    const stop = await send('stop');
    assert.ok(stop.ok !== false, JSON.stringify(stop));
    await p.close();
    const captureRequests = [...requests];
    const data = await ctl.evaluate(async () => {
      const d = await import('./db.js');
      const db = await d.openDB();
      const [s] = await d.listSessions(db);
      const dump = await d.dumpSession(db, s.id);
      return { id: s.id, bytes: s.bytesStored, jsonBytes: new Blob([JSON.stringify(dump)]).size, embedded: /"tag":"abx-asset","payload":\{"url":"[^"]+","_data":"data:image\//.test(JSON.stringify(dump)) };
    });
    return { ...data, captureRequests };
  };
  const plain = await record(false);
  const inline = await record(true);
  const styled = await record(false, true);
  console.log(`fixture bytes (stored / portable JSON): off ${plain.bytes} / ${plain.jsonBytes}; on ${inline.bytes} / ${inline.jsonBytes}`);
  const open = async (id, offline) => {
    await save({ replayOffline: offline });
    const p = await ctx.newPage();
    await p.goto(`${origin}/viewer.html?session=${id}`);
    await p.waitForFunction(() => window.__abx?.stage && document.querySelector('.tile iframe')?.contentDocument?.getElementById('logo'));
    await p.evaluate(() => {
      const camera = document.getElementById('camera');
      camera.checked = false;
      camera.dispatchEvent(new Event('change'));
    });
    const timing = await p.evaluate(() => ({ start: __abx.model.playStart, end: __abx.model.end }));
    await p.evaluate((t) => { window.__abx.T = t; window.__abx.stage.seek(t); }, timing.end - 100);
    return p;
  };
  const logo = (p) => p.frameLocator('.tile iframe').locator('#logo');
  for (const offline of [true, false]) {
    const mode = offline ? 'offline' : 'online';
    requests.length = 0;
    const p = await open(plain.id, offline);
    await p.waitForTimeout(700);
    if (offline) {
      check(requests.length === 0, `offline viewer sends zero requests (got ${requests.join(', ')})`);
      check(await logo(p).evaluate((i) => i.complete && i.naturalWidth > 0 && getComputedStyle(i).backgroundColor === 'rgb(234, 231, 226)'), 'offline remote image renders a neutral placeholder');
      await p.screenshot({ path: path.join(out, 'viewer-offline-placeholder.png') });
    } else {
      check(expected.every((a) => requests.includes(a)), `online viewer requests all fixture assets (got ${[...new Set(requests)].join(', ')})`);
    }
    requests.length = 0;
    const t = await startExport(p, { kind: 'video', speed: 4, skip: false, captions: false, camera: false, trail: false });
    const { info, file } = await finishExport(p, out, t, { timeoutMs: 60000 });
    check(info?.status === 'done' && !!file, `${mode} video export completes (${info?.status})`);
    if (offline) check(requests.length === 0, `offline video export sends zero requests (got ${requests.join(', ')})`);
    else check(expected.every((a) => requests.includes(a)), `online video export requests all fixture assets (got ${[...new Set(requests)].join(', ')})`);
    await p.close();
  }
  check(!plain.embedded && inline.embedded, 'Save images adds image data URLs to newly recorded events');
  // This server sends no caching headers, so the browser kept none of the pictures and the worker asks for each
  // once. (A picture of the page's own origin that is in the browser's cache is read from it with no request:
  // tests/e2e/pictures.mjs.)
  check(['/image.svg', '/responsive.svg', '/cors.svg', '/tainted.svg'].every((a) => inline.captureRequests.filter((b) => b === a).length <= 1), 'Save pictures asks at most once for each picture (got ' + inline.captureRequests.join(', ') + ')');
  requests.length = 0;
  const p = await open(inline.id, true);
  await logo(p).evaluate((i) => i.decode());
  check(await logo(p).evaluate((i) => i.src.startsWith('data:image/') && i.naturalWidth === 240 && !i.hasAttribute('data-abx-offline-image')), 'saved image displays its original pixels offline');
  check(await p.frameLocator('.tile iframe').locator('#cors').evaluate(async (i) => { await i.decode(); return i.naturalWidth === 240; }), 'CORS-permitted cross-origin image is saved');
  check(await p.frameLocator('.tile iframe').locator('#tainted').evaluate(async (i) => { await i.decode(); return i.src.startsWith('data:image/') && i.naturalWidth === 240 && !i.hasAttribute('data-abx-offline-image'); }), 'cross-origin image without CORS is saved too (fetched once by the worker, without cookies)');
  const savedBackground = await p.frameLocator('.tile iframe').locator('#background').evaluate(e => getComputedStyle(e).backgroundImage);
  check(savedBackground === `url("data:image/svg+xml;base64,${Buffer.from(image).toString('base64')}")`, 'offline background uses the exact saved SVG bytes');
  check(requests.length === 0, 'offline saved-image replay still sends zero requests');
  await p.screenshot({ path: path.join(out, 'viewer-offline-saved.png') });
  await p.close();

  for (const offline of [true, false]) {
    const mode = offline ? 'offline' : 'online';
    requests.length = 0;
    const p = await open(styled.id, offline);
    await p.waitForTimeout(700);
    check(!requests.includes('/import.css'), `Capture page styles: ${mode} viewer does not request the stored stylesheet (got ${[...new Set(requests)].join(', ')})`);
    check(await p.frameLocator('.tile iframe').locator('h1').evaluate((h) => getComputedStyle(h).color) === 'rgb(25, 63, 61)', `Capture page styles: ${mode} viewer applies the stored stylesheet`);
    if (offline) check(requests.length === 0, `Capture page styles: offline viewer sends zero requests (got ${requests.join(', ')})`);
    else check(expected.filter((a) => a !== '/import.css').every((a) => requests.includes(a)), `Capture page styles: online viewer still requests the other fixture assets (got ${[...new Set(requests)].join(', ')})`);
    await p.close();
  }

  const wikiFile = path.join(profile, 'static-export-fixture.json');
  execFileSync(process.execPath, [path.join(root, 'perf/static-export-fixture.mjs'), wikiFile]);
  const cssPaths = ['/trail-marker.svg', '/trail-link.svg'];
  const wiki = JSON.parse(fs.readFileSync(wikiFile, 'utf8').replace(/https?:\/\/[\w.-]+(?=\/)/gi, base), (key, value) => {
    if (value?.tagName === 'style') value.childNodes[0].textContent +=
      `header{background:url("${base}${cssPaths[0]}?v=1")}article strong{--trail-marker:applied;background:url("${base}${cssPaths[1]}?v=1")}`;
    return value;
  });
  const wikiStart = wiki.chunks[0].events[0].timestamp;
  Object.assign(wiki.session, { id: 'wiki-replay-network', startedAt: wikiStart, endedAt: wikiStart + 4500 });
  wiki.steps.at(-1).ts = wiki.session.endedAt;
  await ctl.evaluate(async (dump) => {
    const { importDump, openDB } = await import('./db.js');
    await importDump(await openDB(), dump);
  }, wiki);
  const cspErrors = [];
  const openWiki = async (offline) => {
    await save({ replayOffline: offline });
    requests.length = 0;
    const viewer = await ctx.newPage();
    if (offline) viewer.on('console', m => { if (/content security policy/i.test(m.text())) cspErrors.push(m.text()); });
    const arrivals = offline ? [] : cssPaths.map((asset) =>
      viewer.waitForResponse((r) => r.url().startsWith(`${base}${asset}?`) && r.ok()));
    await Promise.all([viewer.goto(`${origin}/viewer.html?session=${wiki.session.id}`), ...arrivals]);
    const links = viewer.frameLocator('.tile iframe').locator('article strong');
    await links.first().waitFor({ state: 'attached' });
    const css = await links.first().evaluate(a => {
      const s = getComputedStyle(a);
      return { marker: s.getPropertyValue('--trail-marker'), background: s.backgroundImage };
    });
    check(css.marker === 'applied', `Trail guide stylesheet is applied in ${offline ? 'offline' : 'online'} viewer`);
    check(css.background === (offline ? 'url("")' : `url("${base}${cssPaths[1]}?v=1")`),
      `Trail guide background is ${offline ? 'inert offline' : 'the exact recorded URL online'} (got ${css.background})`);
    return viewer;
  };
  const onlineWiki = await openWiki(false);
  await onlineWiki.close();
  check(cssPaths.every((asset) => requests.includes(asset)), 'online trail guide replay reaches the loopback server for both stylesheet SVGs');
  const offlineWiki = await openWiki(true);
  await offlineWiki.waitForTimeout(700);
  check(requests.length === 0, `offline trail guide viewer sends zero requests (got ${requests.join(', ')})`);
  const wikiExport = await startExport(offlineWiki, { kind: 'video', speed: 4, skip: false, captions: false, camera: false, trail: false });
  const wikiVideo = await finishExport(offlineWiki, out, wikiExport, { timeoutMs: 60000 });
  check(wikiVideo.info?.status === 'done' && !!wikiVideo.file, `offline trail guide video export completes (${wikiVideo.info?.status})`);
  await offlineWiki.close();
  check(cspErrors.length === 0, `offline trail guide viewer reports no CSP errors (got ${cspErrors.join(', ')})`);
  check(requests.length === 0, `offline trail guide viewer and export send zero requests (got ${requests.join(', ')})`);

  await ctl.locator('#privacy').scrollIntoViewIfNeeded();
  await ctl.locator('#privacy').screenshot({ path: path.join(out, 'replay-settings.png') });
  console.log(`${checks}/${checks} checks passed`);
} finally {
  if (ctx) await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true });
  await new Promise((r) => server.close(r));
}
