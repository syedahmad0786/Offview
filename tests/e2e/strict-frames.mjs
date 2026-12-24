// A site that is always recorded in Strict is so in a frame of another page of the same site too: contact details,
// amounts and typed text are replaced before they are stored, in the frame and in the steps made there. The page
// around it, and other frames, keep their originals. The rule follows the frame's address (synthetic fixture).
// Usage: node tests/e2e/strict-frames.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-strict-frames-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// every private detail of a page carries its mark, so what is stored says where it came from
const body = (m) => '<p id="who">Contact ' + m + '.person@example.org, total $4,321.00 for ' + m + '</p><input id="f" aria-label="Note"><input id="set" value="' + m + 'preset">' +
  '<div id="ed" contenteditable="true">' + m + 'draft</div><select id="s" aria-label="Plan"><option value="x">Plan x</option><option value="' + m + 'plan">' + m + 'plan</option></select>' +
  '<a id="l" href="/x?mail=' + m + '.link@example.org" title="Write to ' + m + '.title@example.org">Link</a><button id="b" aria-label="Pay ' + m + '.button@example.org">Pay</button><textarea id="t">' + m + 'area</textarea>' +
  '<img src="/pic.png?mail=' + m + '.pic@example.org">' +
  '<iframe srcdoc="<p>' + m + '.inner@example.org</p>"></iframe>';
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/pic.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC', 'base64')); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (p === '/app') return res.end('<!doctype html><title>App</title>' + body('topmark') + '<iframe id="strict" src="/strict/a"></iframe><iframe id="open" src="/open/a"></iframe><iframe id="moves" src="/open/moves"></iframe>');
  res.end('<!doctype html><title>Frame</title>' + body(p.startsWith('/strict') ? 'strictmark' : p.endsWith('moves') ? 'movesmark' : 'openmark'));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok && detail !== '' ? '  ' + JSON.stringify(detail).slice(0, 900) : '')); if (!ok) failed++; };
const ctx = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,900', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const control = await ctx.newPage();
  await control.goto(new URL('/settings.html', worker.url()).href);
  await sleep(2000);
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'balanced', openViewerOnStop: false, cleanup: {}, strictSites: ['localhost/strict'] } }));
  const page = await ctx.newPage();
  await page.goto('http://localhost:' + server.address().port + '/app');
  await sleep(800);
  const tabId = await control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, page.url());
  const started = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
  if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
  await sleep(1500);
  const frame = async (id) => (await page.$('#' + id)).contentFrame();
  const use = async (f, mark) => {
    await f.fill('#f', '');
    await f.type('#f', mark + 'typed');
    await f.click('#ed');
    await page.keyboard.type(mark + 'edited');
    await f.selectOption('#s', { index: 1 });
    await f.click('#b');
    await f.evaluate((m) => {
      document.getElementById('who').textContent = 'Now ' + m + '.changed@example.org owes $8,765.00';
      document.getElementById('set').value = m + 'scripted';
      document.getElementById('l').title = 'Ask ' + m + '.newtitle@example.org';
      document.body.insertAdjacentHTML('beforeend', '<p>Added ' + m + '.added@example.org</p>');
    }, mark);
    await sleep(1500);
  };
  await use(page.mainFrame(), 'topmark');
  await use(await frame('strict'), 'strictmark');
  await use(await frame('open'), 'openmark');
  // full snapshots while the Strict frame changes without pause: the library writes a frame again a moment after the page
  await (await frame('strict')).evaluate(() => { let n = 0; window.busy = setInterval(() => { const p = document.createElement('p'); p.textContent = 'gapmark' + (++n) + '.gap@example.org'; document.body.append(p); setTimeout(() => { p.firstChild.data = 'gapmark.text@example.org'; p.title = 'gapmark.attr@example.org'; }, 0); if (n > 40) document.body.lastElementChild.previousElementSibling.remove(); }, 1); });
  for (let i = 0; i < 6; i++) { await page.evaluate(() => { document.dispatchEvent(new Event('resume')); }); await sleep(250); }
  await (await frame('strict')).evaluate(() => clearInterval(window.busy));
  await sleep(800);
  // the frame moves to a Strict address without a load, and its page is still the same document
  await use(await frame('moves'), 'movesmark');
  await (await frame('moves')).evaluate(() => { history.pushState(null, '', '/strict/moved'); document.getElementById('who').textContent = 'Now latemark.first@example.org'; });
  await use(await frame('moves'), 'latemark');
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await sleep(2500);
  const out = await control.evaluate(async (sid) => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    const { chunks, steps } = await loadSession(db, sid);
    db.close();
    return { events: JSON.stringify(chunks.flatMap((c) => c.events)), steps: JSON.stringify(steps), full: chunks.flatMap((c) => c.events).filter((e) => e.type === 2).length };
  }, started.sessionId);
  const kinds = ['.person@', '.changed@', '.added@', '.title@', '.newtitle@', '.inner@', '.link@', 'typed', 'edited', 'preset', 'scripted', 'draft', 'area'];
  const found = (mark) => kinds.filter((k) => out.events.includes(mark + k));
  const pictures = () => { const events = JSON.parse(out.events), src = new Set(), saved = new Set(); const walk = (n) => { if (n.tagName === 'img' && /\/pic\.png/.test(n.attributes?.src || '')) src.add(n.attributes.src); for (const c of n.childNodes || []) walk(c); }; for (const e of events) { if (e.type === 2) walk(e.data.node); for (const a of e.data?.adds || []) walk(a.node); if (e.data?.tag === 'abx-asset' && e.data.payload?.url) saved.add(e.data.payload.url); } return [...src].filter((u) => !u.includes('topmark') && !u.includes('openmark') && !u.includes('movesmark') && saved.has(u)); };
  console.log('INFO ' + out.full + ' full snapshots');
  check('the page around the frame keeps its originals', found('topmark').length === kinds.length, found('topmark'));
  check('a frame of an ordinary address keeps its originals', found('openmark').length === kinds.length, found('openmark'));
  check('a Strict frame: no contact detail, typed text or field value is stored', !found('strictmark').length && !/strictmark[\w.]*@/.test(out.events), found('strictmark'));
  check('a Strict frame: the chosen option is not stored', !/"text":"strictmarkplan"|"value":"strictmarkplan","selected"/.test(out.events), out.events.match(/.{0,80}strictmarkplan.{0,40}/g)?.slice(0, 4));
  check('a frame that moves to a Strict address is Strict from then on', !found('latemark').length && !/latemark[\w.]*@/.test(out.events), found('latemark'));
  check('a Strict frame that changes while full snapshots are taken stays redacted', !/gapmark[\w.]*@/.test(out.events) && out.full >= 6, [out.full, out.events.match(/gapmark[\w.]*@/g)?.slice(0, 5)]);
  check('a picture of a Strict frame is saved under the address the frame was stored with', !/strictmark\.pic/.test(out.events) && pictures().length >= 1, pictures());
  check('steps in a Strict frame hide the detail, steps elsewhere do not', !/strictmark\.button@|latemark\.button@/.test(out.steps) && /topmark\.button@/.test(out.steps) && /openmark\.button@/.test(out.steps), out.steps.match(/Clicked[^"]*/g));
  check('the Strict frame is still recorded', /Contact /.test(out.events) && /Plan x/.test(out.events));
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await ctx.close(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {}); }
console.log(failed ? failed + ' check(s) failed' : 'strict frames: all checks passed');
process.exit(failed ? 1 : 0);
