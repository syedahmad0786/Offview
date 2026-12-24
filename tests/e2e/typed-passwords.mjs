// A password typed into a password field is not kept in readable form anywhere in a recording when the page repeats it:
// text, attributes, other fields, addresses, titles and step names, in frames, on a later page, in a tab the page
// opened, and where the page showed it before it was typed. Other typed text stays, and a password that is an ordinary
// word does not blank that word out (synthetic fixture). Usage: node tests/e2e/typed-passwords.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-passwords-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STRONG = 'Vq7!zebra&Kite', FRAME = 'Frame#pw42x', EARLY = 'Xk29-Temp!', PLAIN = 'summer', SCRIPT = 'Scripted%88z';
const own = (tail) => '<form id="form"><input id="user"><input id="pw" type="password"><button id="b" type="button">Sign in</button></form><p id="mirror"></p><p id="out"></p><input id="copy">' + tail;
const pages = {
  '/app': own('<p id="early">Your one-time password: ' + EARLY + '</p><p id="sale">Our summer sale</p><iframe id="in" src="/in"></iframe><button id="named">x</button>'),
  '/in': own(''),
  '/later': '<p>Welcome back. ' + STRONG + ' is saved.</p><p title="' + FRAME + '">later page</p><p>Late summer</p>',
  '/opened': '<p>Opened with ' + STRONG.replace('&', '&amp;') + '</p>',
};
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>x</title>' + (pages[p] || pages['/app']) + `<script>
    const $ = (id) => document.getElementById(id);
    $('pw')?.addEventListener('input', () => { $('mirror').textContent = 'You typed: ' + $('pw').value; });
  </script>`);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok && detail !== '' ? '  ' + JSON.stringify(detail).slice(0, 900) : '')); if (!ok) failed++; };
const ctx = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,900', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const control = await ctx.newPage();
  await control.goto(new URL('/settings.html', worker.url()).href);
  await sleep(2000);
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'balanced', openViewerOnStop: false, cleanup: {} } }));
  const page = await ctx.newPage();
  await page.goto(base + '/app');
  await sleep(800);
  const tabId = await control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, page.url());
  const started = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'all' }, via: 'popup' }), tabId);
  if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
  await sleep(1500);
  const frame = await (await page.$('#in')).contentFrame();
  const repeat = (f, v) => f.evaluate((x) => {
    const $ = (id) => document.getElementById(id);
    $('pw').value = '';
    $('out').textContent = 'Your password is ' + x + '. Keep it.';
    $('out').title = 'pw ' + x;
    $('out').dataset.json = JSON.stringify({ password: x });
    $('copy').value = x;
    $('copy').setAttribute('value', x);
    $('out').insertAdjacentHTML('afterend', '<ul><li>' + x.replace('&', '&amp;') + '</li></ul><a href="/reset?p=' + encodeURIComponent(x) + '">reset</a>');
    document.title = 'Hello ' + x;
    history.pushState(null, '', '/app/' + encodeURIComponent(x) + '?q=' + encodeURIComponent(x));
  }, v);
  await page.type('#user', 'ordinary typed words');
  await page.type('#pw', STRONG, { delay: 60 });
  await repeat(page, STRONG);
  await page.evaluate((x) => { document.getElementById('named').textContent = 'Use ' + x; }, STRONG);
  await page.click('#named');
  await frame.type('#pw', FRAME, { delay: 60 });
  await repeat(frame, FRAME);
  await page.evaluate((x) => { document.getElementById('sale').insertAdjacentHTML('afterend', '<p>From the frame: ' + x + '</p>'); }, FRAME);
  await sleep(1000);
  // set by a script, with no event at all, and shown at a click
  await page.evaluate((x) => { document.getElementById('pw').value = x; document.getElementById('b').onclick = () => { document.getElementById('mirror').textContent = 'Got ' + x; }; }, SCRIPT);
  await page.click('#b');
  await page.fill('#pw', '');
  await page.type('#pw', EARLY, { delay: 60 });
  await sleep(6000);
  await page.evaluate(() => { document.dispatchEvent(new Event('resume')); });
  await page.fill('#pw', '');
  await page.type('#pw', PLAIN, { delay: 60 });
  await page.evaluate(() => { document.getElementById('sale').textContent = 'The summer sale goes on'; document.getElementById('out').textContent = 'Your password is summer'; });
  await sleep(6000);
  const popup = ctx.waitForEvent('page');
  await page.evaluate(() => { window.open('/opened'); });
  await (await popup).waitForLoadState();
  await sleep(1500);
  await page.goto(base + '/later');
  await sleep(2500);
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  const look = () => control.evaluate(async (sid) => {
    const { openDB, loadSession, dumpSession, getAll } = await import('/db.js');
    const db = await openDB();
    try {
      const d = await loadSession(db, sid), rows = {};
      for (const name of ['sessions', 'steps', 'tabs']) rows[name] = (await getAll(db, name)).filter((r) => (r.sessionId || r.id) === sid);
      return { final: !!d.session.sourceRevision, events: JSON.stringify(d.chunks.flatMap((c) => c.events)), rows: JSON.stringify(rows), dump: JSON.stringify(await dumpSession(db, sid)), local: JSON.stringify(await chrome.storage.local.get(null)),
        names: d.steps.map((s) => s.label) };
    } finally { db.close(); }
  }, started.sessionId);
  let out;
  for (let i = 0; i < 60; i++) { await sleep(1500); out = await look(); if (out.final) break; }
  if (!out.final) throw new Error('the recording was not finished');
  // also in the ways an address, a page's source and JSON write it
  const forms = (v) => [...new Set([v, encodeURIComponent(v), v.replace('&', '&amp;'), JSON.stringify(v).slice(1, -1), encodeURIComponent(encodeURIComponent(v))])];
  const where = (v) => ['events', 'rows', 'dump', 'local'].flatMap((k) => forms(v).filter((f) => out[k].includes(f)).map((f) => k + ': ' + out[k].slice(Math.max(0, out[k].indexOf(f) - 90), out[k].indexOf(f) + 30)));
  check('a repeated password is kept nowhere: page, step, address, title, later page, opened tab', !where(STRONG).length, where(STRONG));
  check('nor one typed in a frame, there or in the page around it', !where(FRAME).length, where(FRAME));
  check('nor one a script put in the field', !where(SCRIPT).length, where(SCRIPT));
  check('nor one the page showed before it was typed', !where(EARLY).length, where(EARLY));
  check('what the page mirrored while it was typed is hidden from the first letter', !/You typed: [^•"]/.test(out.events), out.events.match(/You typed: [^"]{0,20}/g)?.slice(0, 5));
  check('a password that is an ordinary word is hidden where the page names it, and stays a word elsewhere', !out.events.includes('password is summer') && out.events.includes('The summer sale goes on') && out.events.includes('Late summer'));
  check('the text around it, other typed text and the pages are recorded', ['Your password is ••••••••. Keep it.', 'ordinary typed words', 'Welcome back. ••••••••', 'Opened with ••••••••', 'later page'].every((t) => out.events.includes(t)),
    ['Your password is ••••••••. Keep it.', 'ordinary typed words', 'Welcome back. ••••••••', 'Opened with ••••••••', 'later page'].filter((t) => !out.events.includes(t)));
  check('steps are recorded', out.names.some((n) => /Use ••••••••/.test(n)), out.names);
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await ctx.close(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {}); }
console.log(failed ? failed + ' check(s) failed' : 'typed passwords: all checks passed');
process.exit(failed ? 1 : 0);
