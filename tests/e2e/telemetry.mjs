// Optional usage analytics in a real browser (core/telemetry.js, core/telemetry-sender.js). Every request Chromium
// makes to a non-loopback host goes through a logging proxy started here (--proxy-server; loopback bypasses it), and
// the fixture intercepts the worker's batch fetch and sends it to a local stub, never to PostHog.
//   A  off (the default): record, stop, export an SOP and a video; no request leaves the machine, nothing is stored
//   B  on (Settings > Usage data): the stub gets allow-listed
//      batches only, with no URL, host, port, title, typed value or recording id, and "What was sent" matches them
//   C  off again: the install id is deleted, nothing waits, and a further recording sends nothing
//   node tests/e2e/telemetry.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { payloadProblem, STATE_KEY, LOG_KEY, HOST, PATH } from '../../extension/core/telemetry.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok && detail !== undefined ? '  ' + JSON.stringify(detail).slice(0, 1500) : ''));
};

// every request Chromium sends to a non-loopback host: plain http requests and CONNECT tunnels, all refused
const proxied = [];
const proxy = http.createServer((req, res) => {
  proxied.push({ method: req.method, url: req.url });
  res.writeHead(502); res.end();
});
proxy.on('connect', (req, socket) => {
  proxied.push({ method: 'CONNECT', url: req.url });
  socket.on('error', () => {});
  socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
});
// the analytics stub: logs every request, answers like PostHog's /batch/
const stubbed = [];
const stub = http.createServer((req, res) => {
  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    stubbed.push({ method: req.method, path: req.url, type: req.headers['content-type'] || '', cookie: req.headers.cookie || '', referer: req.headers.referer || '', body });
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Allow-Methods': 'POST' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
    res.end('{"status":1}');
  });
});

const TITLE = 'Quarterly Fjord Report';
const SECRET = 'zebra-typed-4417';
const fixture = http.createServer((req, res) => {
  if (new URL(req.url, 'http://x').pathname !== '/fjord-report') { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><html><head><title>' + TITLE + '</title></head><body><h1>' + TITLE + '</h1>' +
    '<label>Notes <input id="notes" type="text" autocomplete="off"></label><button id="go" onclick="this.textContent=\'Saved\'">Save</button>' +
    '<p style="height:1200px">Fjord figures</p></body></html>');
});
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
const proxyPort = await listen(proxy);
const stubPort = await listen(stub);
const sitePort = await listen(fixture);
const STUB = 'http://127.0.0.1:' + stubPort;
const PAGE = 'http://127.0.0.1:' + sitePort + '/fjord-report?q=fjord-figures';

// Chromium's own requests, silenced rather than filtered (a control run with no extension makes them too): Autofill
// server queries for the page's text field (content-autofill.googleapis.com) and the spellcheck dictionary download
// (redirector.gvt1.com/edgedl/chrome/dict/...). A second --disable-features replaces Playwright's list, so it is repeated.
const PLAYWRIGHT_DISABLED = ['AvoidUnnecessaryBeforeUnloadCheckSync', 'DestroyProfileOnBrowserClose', 'HttpsUpgrades', 'HttpsFirstBalancedModeAutoEnable',
  'LensOverlay', 'MediaRouter', 'PaintHolding', 'SuppressFullscreenFromUnfocusedView', 'ThirdPartyStoragePartitioning', 'AvoidCorsURLLoaderRestartOnRedirect',
  'OptimizationHints', 'NetworkTimeServiceQuerying', 'AimEnabled', 'PreconnectToSearch'];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-telemetry-prof-'));
fs.mkdirSync(path.join(profile, 'Default'));
fs.writeFileSync(path.join(profile, 'Default', 'Preferences'), JSON.stringify({ browser: { enable_spellchecking: false }, spellcheck: { dictionaries: [], dictionary: '' } }));
const downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-telemetry-dl-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--auto-accept-this-tab-capture', '--window-size=1280,800',
    '--proxy-server=http://127.0.0.1:' + proxyPort, '--disable-features=' + [...PLAYWRIGHT_DISABLED, 'AutofillServerCommunication'].join(',')],
});
const errors = [];
const recordingIds = [];
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;
  await sleep(800);
  for (const p of ctx.pages()) if (p.url().includes('library.html')) await p.close();
  const settings = await ctx.newPage();
  settings.on('pageerror', (e) => errors.push('settings: ' + e.message));
  await settings.goto('chrome-extension://' + extId + '/settings.html');
  const send = (msg) => settings.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const status = () => send({ cmd: 'telemetry' });
  const stored = () => settings.evaluate(() => chrome.storage.local.get(null));

  // record the fixture page: type a value, click, scroll, stop; Studio opens on the recording
  async function record() {
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push('page: ' + e.message));
    await page.goto(PAGE);
    await page.bringToFront();
    const r = await send({ cmd: 'start' });
    if (r && r.error) throw new Error('start: ' + r.error);
    await sleep(1500);
    await page.click('#notes');
    await page.keyboard.type(SECRET, { delay: 30 });
    await page.click('#go');
    await page.mouse.wheel(0, 300);
    await sleep(2500);
    const viewerP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('viewer.html'), timeout: 30000 });
    const s = await send({ cmd: 'stop' });
    if (s && s.error) throw new Error('stop: ' + s.error);
    const viewer = await viewerP;
    viewer.on('pageerror', (e) => errors.push('viewer: ' + e.message));
    await viewer.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: 60000 });
    const id = await viewer.evaluate(() => (window.__abx.model && window.__abx.model.id) || new URLSearchParams(location.search).get('id') || location.hash.slice(1));
    for (const v of [id, ...new URL(viewer.url()).searchParams.values()]) if (v && v.length >= 6 && !recordingIds.includes(v)) recordingIds.push(v);
    await page.close();
    return viewer;
  }
  async function exportFrom(viewer, kind) {
    await viewer.evaluate(() => { window.__abxExportInStudio = true; window.__abxLastExport = null; });
    await viewer.click('#export');
    await viewer.waitForSelector('#insExport[data-open]');
    await viewer.click('[data-kind="' + kind + '"]');
    const dl = viewer.waitForEvent('download', { timeout: 180000 });
    await viewer.click('[data-go]');
    const d = await dl;
    await d.saveAs(path.join(downloads, kind + '-' + d.suggestedFilename()));
    await viewer.waitForFunction(() => window.__abxLastExport, null, { timeout: 60000 }).catch(() => {});
    return viewer.evaluate(() => (window.__abxLastExport || {}).status);
  }
  async function setSwitch(on) {
    const toggle = settings.locator('#usage input[role=switch]');
    await settings.reload();
    await settings.waitForFunction(() => /^(On|Off)\./.test(document.querySelector('#usage [role=status]')?.textContent || ''));
    const label = settings.locator('#usage label[for="' + await toggle.getAttribute('id') + '"]');
    if (await toggle.isChecked() !== on) await label.click();
    await settings.waitForFunction((want) => document.querySelector('#usage [role=status]')?.textContent.startsWith(want ? 'On.' : 'Off.'), on, { timeout: 5000 });
  }

  // ---------- A. off (the default) ----------
  const s0 = await status();
  check('A: analytics are off on a fresh profile, with no install id and nothing sent or waiting',
    s0.enabled === false && s0.installId === null && s0.sent.length === 0 && s0.waiting === 0, s0);
  check('A: the analytics host is PostHog (no test host set)', s0.host === 'https://us.i.posthog.com', s0.host);
  const viewerA = await record();
  const denied = await viewerA.evaluate(() => chrome.runtime.sendMessage({ cmd: 'telemetry', set: true }));
  check('A: a non-Settings extension page cannot opt in', !!denied.error && !(await status()).enabled);
  const sopA = await exportFrom(viewerA, 'sop');
  check('A: the SOP export finished', sopA === 'done', sopA);
  const videoA = await exportFrom(viewerA, 'video');
  check('A: the video export finished', videoA === 'done', videoA);
  await viewerA.close();
  await sleep(6500);
  const sA = await status();
  const kA = await stored();
  check('A: no request went to any non-loopback host (proxy log empty)', proxied.length === 0, proxied);
  check('A: the analytics stub got no request', stubbed.length === 0, stubbed);
  check('A: status: off, nothing sent, nothing waiting', sA.enabled === false && sA.installId === null && sA.sent.length === 0 && sA.waiting === 0, sA);
  check('A: no install id and no sent log in chrome.storage.local',
    !(kA[STATE_KEY] && kA[STATE_KEY].installId) && !(LOG_KEY in kA) && !JSON.stringify(kA).includes('installId'), kA[STATE_KEY]);

  // ---------- B. on ----------
  await sw.evaluate(([batch, stub]) => {
    const original = self.fetch.bind(self);
    self.fetch = (url, init) => original(url === batch ? stub : url, init);
  }, [HOST + PATH, STUB + PATH]);
  await settings.evaluate(() => chrome.storage.local.set({ abxTelemetryTestHost: 'http://127.0.0.1:1' }));
  check('B: a stored test preference cannot change the destination', (await status()).host === HOST);
  await settings.evaluate(() => {
    const toggle = document.querySelector('#tel-on');
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change', { bubbles: true }));
  });
  check('B: a synthetic Settings event does not opt in', !(await status()).enabled);
  await setSwitch(true);
  const sOn = await status();
  check('B: the switch is on, with a random v4 install id, from the panel',
    sOn.enabled === true && sOn.inert === false && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(sOn.installId || '') && sOn.changedFrom === 'panel', sOn);
  const viewerB = await record();
  const sopB = await exportFrom(viewerB, 'sop');
  check('B: the SOP export finished', sopB === 'done', sopB);
  await viewerB.close();
  for (let i = 0; i < 100; i++) {
    const s = await status();
    if (s.waiting === 0 && stubbed.some((r) => r.body.includes('export_finished'))) break;
    await sleep(200);
  }
  await sleep(6000);
  const sB = await status();
  const posts = stubbed.filter((r) => r.method === 'POST');
  const others = stubbed.filter((r) => r.method !== 'POST' && r.method !== 'OPTIONS');
  check('B: the stub got POST /batch/ requests and nothing else', posts.length > 0 && posts.every((r) => r.path === '/batch/') && others.length === 0,
    stubbed.map((r) => r.method + ' ' + r.path));
  check('B: each request is JSON with no cookie and no referrer', posts.every((r) => r.type.startsWith('application/json') && !r.cookie && !r.referer), posts.map((r) => [r.type, r.cookie, r.referer]));
  const bodies = posts.map((r) => { try { return JSON.parse(r.body); } catch (e) { return null; } });
  check('B: every body passes payloadProblem()', bodies.every((b) => b && payloadProblem(b) === null), bodies.map((b) => b && payloadProblem(b)));
  // an expectation kept here, independent of core/telemetry.js
  const NAMES = ['analytics_enabled', 'recording_started', 'recording_stopped', 'export_finished', 'agent_error'];
  const PROPS = ['app_version', 'browser_family', 'os_family', 'surface', 'tabs', 'duration', 'export_kind', 'ok', 'error_code', '$process_person_profile', '$geoip_disable'];
  const events = bodies.flatMap((b) => (b && Array.isArray(b.batch) ? b.batch : []));
  const same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
  check('B: each body has only api_key (a phc_ project key) and batch', bodies.every((b) => b && same(Object.keys(b), ['api_key', 'batch']) && /^phc_[A-Za-z0-9]+$/.test(b.api_key)),
    bodies.map((b) => b && Object.keys(b)));
  check('B: each event has only event, distinct_id and properties', events.every((e) => same(Object.keys(e), ['event', 'distinct_id', 'properties'])), events.map((e) => Object.keys(e)));
  check('B: event names are a subset of the five documented events', events.length > 0 && events.every((e) => NAMES.includes(e.event)), events.map((e) => e.event));
  check('B: property keys are a subset of the documented list', events.every((e) => Object.keys(e.properties).every((k) => PROPS.includes(k))), events.map((e) => Object.keys(e.properties)));
  check('B: every property value is a boolean or a short word or bucket', events.every((e) => Object.values(e.properties).every((v) => typeof v === 'boolean' || (typeof v === 'string' && v.length <= 12))),
    events.map((e) => e.properties));
  check('B: distinct_id is the v4 install id of status()', events.every((e) => e.distinct_id === sOn.installId && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(e.distinct_id)),
    events.map((e) => e.distinct_id));
  const has = (name, fn) => events.some((e) => e.event === name && fn(e.properties));
  check('B: analytics_enabled with surface panel', has('analytics_enabled', (p) => p.surface === 'panel'), events.map((e) => e.event));
  check('B: recording_started from the panel', has('recording_started', (p) => p.surface === 'panel'), events.filter((e) => e.event === 'recording_started'));
  check('B: recording_stopped with a duration bucket', has('recording_stopped', (p) => p.surface === 'panel' && ['<10s', '10s-1m'].includes(p.duration)), events.filter((e) => e.event === 'recording_stopped'));
  check('B: export_finished with export_kind sop and ok true', has('export_finished', (p) => p.export_kind === 'sop' && p.ok === true), events.filter((e) => e.event === 'export_finished'));
  const raw = posts.map((r) => r.body).join('\n');
  const leaks = [PAGE, '127.0.0.1', 'localhost', ':' + sitePort, 'fjord', 'Fjord', TITLE, 'Quarterly', SECRET, 'zebra', '4417', 'fjord-report', ...recordingIds]
    .filter((s) => s && raw.toLowerCase().includes(String(s).toLowerCase()));
  check('B: no body has the page URL, host, port, title, typed value or recording id (' + recordingIds.length + ' id(s) checked)', leaks.length === 0 && recordingIds.length > 0, { leaks, recordingIds });
  check('B: the proxy still saw nothing', proxied.length === 0, proxied);
  check('B: status().sent lists exactly the bodies the stub got, verbatim',
    sB.sent.length === posts.length && sB.sent.every((s, i) => s.body === posts[i].body && s.url === HOST + PATH && s.status === 200),
    { sent: sB.sent.map((s) => [s.url, s.status, s.body.length]), stub: posts.map((r) => r.body.length) });
  check('B: nothing is left waiting', sB.waiting === 0, sB.waiting);
  if (await settings.locator('#usage').count() && await settings.locator('#usage input[role=switch]').count()) {
    const shown = await settings.locator('#usage pre').allTextContents();
    check('B: Settings > What was sent shows one entry per request', shown.length === posts.length, { shown: shown.length, posts: posts.length });
  }
  console.log('     ' + posts.length + ' batch(es): ' + events.map((e) => e.event + '(' + Object.entries(e.properties).filter(([k]) => !k.startsWith('$') && !['app_version', 'browser_family', 'os_family'].includes(k)).map(([k, v]) => k + '=' + v).join(',') + ')').join(' '));

  // ---------- C. off again ----------
  await setSwitch(false);
  const sOff = await status();
  const kC = await stored();
  check('C: the switch is off and nothing waits', sOff.enabled === false && sOff.installId === null && sOff.waiting === 0, sOff);
  check('C: the install id is deleted from chrome.storage.local', kC[STATE_KEY] && kC[STATE_KEY].enabled === false && !('installId' in kC[STATE_KEY]), kC[STATE_KEY]);
  const stubBefore = stubbed.length;
  const viewerC = await record();
  const off = await viewerC.evaluate(() => chrome.runtime.sendMessage({ cmd: 'telemetry', set: false }));
  check('C: a non-Settings extension page can opt out directly', off.enabled === false);
  await viewerC.close();
  await sleep(8000);
  const sC = await status();
  check('C: a further recording sends nothing within 8 s (stub)', stubbed.length === stubBefore, stubbed.slice(stubBefore).map((r) => r.method + ' ' + r.path));
  check('C: the proxy saw nothing during the whole run', proxied.length === 0, proxied);
  check('C: the sent log did not grow and nothing waits', sC.sent.length === posts.length && sC.waiting === 0, { sent: sC.sent.length, waiting: sC.waiting });
  check('no page errors', errors.length === 0, errors.slice(0, 5));
} catch (e) {
  failed++;
  console.log('FAIL the suite ran to its end  ' + (e && e.stack ? e.stack : e));
} finally {
  await ctx.close().catch(() => {});
  proxy.close(); stub.close(); fixture.close();
  fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(downloads, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'all checks passed');
process.exit(failed ? 1 : 0);
