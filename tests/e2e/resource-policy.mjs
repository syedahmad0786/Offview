import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';

const hits = [];
const every = []; // every request the server saw, from the page or the worker: { host, address, fromWorker }
const server = http.createServer((req, res) => {
  const fromWorker = req.headers['sec-fetch-dest'] === 'empty' || (!req.headers.referer && req.url.endsWith('.css'));
  const address = req.url;
  every.push({ host: String(req.headers.host || '').split(':')[0], address, fromWorker });
  if (fromWorker) hits.push(address);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'text/css');
  if (address === '/page') {
    res.setHeader('Content-Type', 'text/html');
    return res.end(`<!doctype html><link rel="stylesheet" href="${cdn}/redirect.css">
      <link rel="stylesheet" href="${cdn}/public-redirect.css">
      <link rel="stylesheet" href="${cdn}/imports.css">
      <link rel="stylesheet" href="${local}/direct.css">
      <link rel="stylesheet" href="/own.css">
      <img src="${local}/picture.svg"><p>Recorded page</p>`);
  }
  if (address === '/picture.svg') {
    res.setHeader('Content-Type', 'image/svg+xml');
    return res.end('<svg xmlns="http://www.w3.org/2000/svg" width="17" height="8"/>');
  }
  if (address === '/direct.css') return res.end('.local-direct{color:red}');
  // a sheet of the page's own origin (readable in the page) that imports one of another origin: load evidence
  if (address === '/own.css') return res.end(`@import "${cdn}/imported.css";.own{color:red}`);
  if (address === '/imported.css') return res.end('.imported-response{color:blue}');
  if (address === '/public-redirect.css') {
    res.writeHead(302, { Location: '/public-destination.css' });
    return res.end();
  }
  if (address === '/public-destination.css') return res.end('.public-response{color:blue}');
  if (address === '/redirect.css') {
    if (!fromWorker) return res.end('p{color:green}');
    res.writeHead(302, { Location: local + '/destination.css' });
    return res.end();
  }
  if (address === '/destination.css') return res.end(`@import "${cdn}/from-private.css";.private-response{color:red}`);
  if (address === '/imports.css') {
    const imports = fromWorker || req.headers.referer?.startsWith(local + '/') ? `@import "${local}/local.css";` : '';
    // a commented @import and one after a rule: the browser loads neither, so the worker must not either
    return res.end(`/* @import "${cdn}/commented.css"; */${imports}@import "nested.css";.outer{color:blue}@import "${cdn}/late.css";`);
  }
  // the worker is served imports the page never loaded (a public one and a local one)
  if (address === '/nested.css') return res.end(`${fromWorker ? `@import "${local}/unloaded.css";@import "${cdn}/worker-only.css";` : ''}@import "second.css";.nested{color:green}`);
  if (address === '/second.css') return res.end(`${fromWorker ? '@import "over-limit.css";' : ''}.second{color:green}`);
  if (address === '/local.css') return res.end('.local-import{color:green}');
  if (address === '/sample.json') {
    res.setHeader('Content-Type', 'application/json');
    return res.end(readFileSync(new URL('../../samples/sample-session.json', import.meta.url)));
  }
  res.writeHead(404);
  res.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const local = `http://127.0.0.1:${port}`;
const cdn = `http://cdn.test:${port}`;
const ext = process.env.ABX_EXT || path.resolve('extension');
const browser = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--no-proxy-server',
    '--host-resolver-rules=MAP public.test 127.0.0.1, MAP cdn.test 127.0.0.1'],
});
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const control = await browser.newPage();
  await control.goto(new URL('settings.html', worker.url()).href);
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false } }));
  const send = msg => control.evaluate(m => chrome.runtime.sendMessage(m), msg);
  const settings = s => control.evaluate(v => chrome.storage.local.set({ abxSettings: v }), { openViewerOnStop: false, ...s });
  const record = async (origin, off = false) => {
    const page = await browser.newPage();
    await page.goto(origin + '/page');
    assert.deepEqual(await page.evaluate(() => [document.styleSheets.length, document.images[0].naturalWidth]), [5, 17]);
    const tab = await control.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, page.url());
    hits.length = 0;
    every.length = 0;
    const count = (await send({ cmd: 'diag.export' })).entries.filter(e => e.type === 'style.fetch' && !e.depth).length;
    const { sessionId } = await send({ cmd: 'start', scope: { mode: 'tabs', tabIds: [tab] }, via: 'popup' });
    assert.ok(sessionId);
    if (off) await page.waitForTimeout(4000);
    else {
      await control.waitForFunction(async before => {
        const { entries } = await chrome.runtime.sendMessage({ cmd: 'diag.export' });
        return entries.filter(e => e.type === 'style.fetch' && !e.depth).length >= before + 3;
      }, count);
      await page.waitForTimeout(1000);
    }
    await send({ cmd: 'stop', via: 'popup' });
    await page.close();
    const { stored, stylesMissing } = await control.evaluate(async id => {
      const { openDB, loadSession } = await import('/db.js');
      const db = await openDB();
      try {
        const s = await loadSession(db, id);
        return { stored: JSON.stringify(s.chunks), stylesMissing: s.tabs.reduce((n, t) => n + (t.stylesMissing || 0), 0) };
      } finally { db.close(); }
    }, sessionId);
    return { sessionId, stored, stylesMissing, requests: [...hits], every: [...every] };
  };
  const web = await record(`http://public.test:${port}`);
  const dev = await record(local);
  await settings({ captureStyles: false, saveImages: false });
  const off = await record(`http://public.test:${port}`, true);
  await settings({});
  // destinations a recording of the public page may never cause a request to, whatever answer comes back
  const never = ['/destination.css', '/from-private.css', '/public-destination.css', '/commented.css', '/late.css', '/worker-only.css', '/unloaded.css', '/local.css', '/over-limit.css'];
  const loopbackFromWorker = r => r.every.filter(e => e.fromWorker && e.host === '127.0.0.1').map(e => e.address);
  const viewer = await browser.newPage();
  await viewer.goto(new URL(`viewer.html?session=${web.sessionId}&demo=${encodeURIComponent(local + '/sample.json')}`, worker.url()).href);
  await viewer.waitForFunction(() => !!window.__abx?.stage);
  const checks = {
    'an @import the page loaded (seen in a readable sheet) is fetched and kept': web.requests.includes('/imported.css') && web.stored.includes('.imported-response') && dev.stored.includes('.imported-response'),
    'imports of a sheet the page cannot read have no load evidence: kept as text, never fetched, counted missing': web.stored.includes('.outer') && !web.requests.includes('/nested.css') && !web.requests.includes('/second.css') && web.stylesMissing >= 4,
    'public CDN redirect: refused before its destination is requested, and counted missing': web.requests.includes('/public-redirect.css') && !web.every.some(e => e.address === '/public-destination.css') && !web.stored.includes('.public-response') && web.stylesMissing >= 2,
    'leftover imports do not restart the worker hop budget': !web.requests.includes('/over-limit.css'),
    'public redirect to loopback: zero requests to the loopback destination': web.requests.includes('/redirect.css') && !web.every.some(e => e.address === '/destination.css') && !web.stored.includes('.private-response'),
    'public page: zero worker requests to any disallowed destination': never.every(a => !web.every.some(e => e.fromWorker && e.address === a)) && loopbackFromWorker(web).length === 0,
    'commented, misplaced and unloaded imports are never requested by anyone': ['/commented.css', '/late.css', '/worker-only.css'].every(a => !web.every.some(e => e.address === a) && !dev.every.some(e => e.address === a)),
    'no private imports requested from direct or nested public CSS': !web.requests.includes('/local.css') && !web.requests.includes('/unloaded.css'),
    'no direct worker loads of local styles or images on a public page': !web.requests.includes('/direct.css') && !web.requests.includes('/picture.svg'),
    'local development page follows no redirect and fetches no import without load evidence': !dev.every.some(e => e.address === '/destination.css') && !dev.requests.includes('/local.css') && !dev.requests.includes('/unloaded.css'),
    'both switches off: the worker makes no request at all': off.requests.length === 0 && off.every.filter(e => e.fromWorker).length === 0,
    'local development page retains its own styles and uncached image': dev.stored.includes('.local-direct') && dev.stored.includes('data:image/svg+xml;base64,'),
    'installed viewer ignores demo and opens saved session': !hits.includes('/sample.json') && await viewer.evaluate(id => window.__abx?.sessionId === id, web.sessionId),
  };
  for (const [label, ok] of Object.entries(checks)) console.log(`${ok ? 'PASS' : 'FAIL'} ${label}`);
  assert.ok(Object.values(checks).every(Boolean), JSON.stringify({ web: web.requests, dev: dev.requests, off: off.requests, missing: [web.stylesMissing, dev.stylesMissing] }));
} finally {
  await browser.close();
  server.close();
}
