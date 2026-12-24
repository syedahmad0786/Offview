// Nothing made from a password or a recognized card field may be stored: not the value, and not a typed-text tag of
// it. Fields are typed into while hidden, shown with a "Show password" button (the field turns into a text field),
// edited while shown, and the capture is started again while the password is on screen (synthetic fixture).
// Usage: node tests/e2e/password-derived.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-password-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE = '<!doctype html><meta charset="utf-8"><title>Synthetic sign-in</title><p>Welcome back</p>' +
  '<input id="user"><input id="a" type="password"><button id="show">Show</button><input id="b" type="password">' +
  '<input id="card" autocomplete="cc-number"><input id="csc" autocomplete="cc-csc"><button id="next">Next</button>' +
  '<script>document.getElementById("show").onclick=()=>{for(const x of ["a","b"]){const e=document.getElementById(x);e.type=e.type==="text"?"password":"text";}};</script>';
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(PAGE); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok && detail !== '' ? '  ' + JSON.stringify(detail).slice(0, 600) : '')); if (!ok) failed++; };
const ctx = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const control = await ctx.newPage();
  await control.goto(new URL('/settings.html', worker.url()).href);
  await sleep(1200);
  const base = { quality: 'balanced', openViewerOnStop: false, cleanup: {} };
  const set = (s) => control.evaluate((v) => chrome.storage.local.set({ abxSettings: v }), s);
  await set(base);
  const page = await ctx.newPage();
  await page.goto('http://localhost:' + server.address().port + '/');
  const tabId = await control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, page.url());
  const started = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
  if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
  await sleep(1500);
  const type = async (sel, text) => { await page.click(sel); await page.keyboard.press('End'); await page.keyboard.type(text); };
  await type('#user', 'ordinaryperson');
  await type('#a', 'zephyrquilt');          // typed while hidden, never shown to the recorder as text
  await page.click('#next');
  await type('#card', '4000056655665556');
  await type('#csc', '73194');
  await page.click('#next');
  await page.evaluate(() => { document.getElementById('b').value = 'marblefinch'; }); // filled by script: no typing seen
  await page.click('#show');
  await type('#a', 'violet');               // edited while shown
  await page.click('#next');
  await type('#b', 'copper');
  await page.click('#next');
  await sleep(1500);
  await set({ ...base, strictPrivacy: true }); // the capture starts again, twice, while the passwords are shown
  await sleep(2500);
  await set(base);
  await sleep(2500);
  await type('#a', 'thistle');
  await page.click('#next');
  await sleep(1500);
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await sleep(2000);
  // another recording of the same document, while the passwords are still shown
  const again = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
  await sleep(1500);
  await type('#b', 'saffron');
  await page.click('#next');
  await sleep(1500);
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await sleep(2000);
  const read = (id) => control.evaluate(async (sid) => {
    const { openDB, loadSession, get } = await import('/db.js');
    if (!globalThis.ABX?.detect) await import('/shared/detect.js');
    const db = await openDB();
    const { session, chunks, steps } = await loadSession(db, sid);
    const key = await get(db, 'abxEchoKeys', sid);
    const mac = ABX.detect.hmacFor(key), stored = session.typed?.h || [];
    const tagOf = (s) => btoa(String.fromCharCode(...mac(s).subarray(0, ABX.detect.TYPED_BYTES))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    // the kinds of tag a value can get, for what is stored, for blur (n:) and for agents (r:), without the marker every set carries
    const found = (value) => ['t:', 'v:', 'w:', 'd:', 'e:'].flatMap((k) => [k, 'n:' + k, 'r:' + k]).filter((k) => stored.includes(tagOf(k + value)));
    const text = JSON.stringify([chunks.map((c) => c.events), steps, session]);
    const events = chunks.flatMap((c) => c.events), idOf = new Map();
    const walk = (n) => { if (n.attributes?.id) idOf.set(n.id, n.attributes.id); for (const c of n.childNodes || []) walk(c); };
    let keys = 0;
    for (const e of events) { if (e.type === 2) walk(e.data.node); else if (e.type === 3 && e.data.source === 5 && /^(a|b|card|csc)$/.test(idOf.get(e.data.id))) keys++; }
    return { keys, tags: stored.length, full: chunks.flatMap((c) => c.events).filter((e) => e.type === 2).length, text, found: Object.fromEntries(
      ['ordinaryperson', 'zephyrquilt', 'zephyrquiltviolet', 'zephyrquiltvioletthistle', 'marblefinch', 'marblefinchcopper', 'marblefinchcoppersaffron', '4000056655665556', '73194'].map((v) => [v, found(v)])) };
  }, id);
  const out = await read(started.sessionId), next = await read(again.sessionId);
  console.log('INFO ' + out.tags + ' tags, ' + out.full + ' full snapshots');
  const { ordinaryperson, ...secrets } = out.found;
  check('an ordinary typed value has its tags', ordinaryperson.length > 0, out.found);
  for (const [value, kinds] of Object.entries(secrets)) check('no tag of ' + value, !kinds.length, kinds);
  check('no event for each key typed into those fields', out.keys === 0 && next.keys === 0, [out.keys, next.keys]);
  check('the next recording of the same document holds none of it either', next.full >= 1 && !/zephyrquilt|marblefinch|saffron|40000566|73194/.test(next.text) &&
    Object.entries(next.found).every(([v, kinds]) => v === 'ordinaryperson' || !kinds.length), next.found);
  check('the capture started again while the passwords were shown', out.full >= 3, out.full);
  for (const word of ['zephyrquilt', 'violet', 'marblefinch', 'copper', 'thistle', '4000056655665556', '73194']) check('the recording does not hold ' + word, !out.text.includes(word));
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await ctx.close(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {}); }
console.log(failed ? failed + ' check(s) failed' : 'password-derived: all checks passed');
process.exit(failed ? 1 : 0);
