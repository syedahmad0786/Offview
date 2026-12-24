// A page on the exclusion list is not recorded when it is inside a frame of the same site: not its text, not what is
// typed or clicked there, however the frame got there (its first address, a later load, an address changed without a
// load, an exclusion added while recording), and not in frames inside it that have no address of their own. Frames
// that are not excluded are recorded as before, and one that leaves the excluded page is recorded again.
// Every marker SECRET… must be absent and every marker OPEN… present (synthetic fixture).
// Usage: node tests/e2e/excluded-frames.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-frames-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const doc = (title, body) => '<!doctype html><meta charset="utf-8"><title>' + title + '</title>' + body;
// a page that keeps changing, has a field and a button, and holds frames without an address
const busy = (mark) => doc(mark + 'title', '<p id="t">' + mark + 'text</p><input id="f"><button id="b" aria-label="' + mark + 'button">Go</button><div style="height:60px;overflow:auto" id="s"><p style="height:4000px">x</p></div>' +
  '<iframe id="blank"></iframe><iframe id="doc" srcdoc="<p>' + mark + 'srcdoc</p>"></iframe>' +
  '<script>const b=document.getElementById("blank").contentDocument;b.body.innerHTML="<p>' + mark + 'blank</p>";let n=0;setInterval(()=>{document.getElementById("t").textContent="' + mark + 'tick"+(++n)},300);' +
  'document.getElementById("b").onclick=()=>{document.body.append("' + mark + 'clicked")};document.getElementById("f").value="' + mark + 'preset";</script>');
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (p === '/app') return res.end(doc('App', '<h1>OPENtop</h1><p id="note">start</p><iframe id="first" src="/private/a?account=SECRETquery"></iframe><iframe id="loads" src="/ok/loads"></iframe>' +
    '<iframe id="spa" src="/ok/spa"></iframe><iframe id="late" src="/late/page"></iframe><iframe id="outer" src="/ok/outer"></iframe>'));
  if (p === '/ok/outer') return res.end(doc('Outer', '<p>OPENouter</p><iframe id="inner" src="/private/inner"></iframe>'));
  if (p.startsWith('/private')) return res.end(busy('SECRET' + p.split('/').pop()));
  res.end(busy('OPEN' + p.split('/').pop()));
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
  for (const quality of ['full', 'balanced']) {
    const set = (exclusions) => control.evaluate((s) => chrome.storage.local.set({ abxSettings: s }), { quality, openViewerOnStop: false, cleanup: {}, exclusions });
    await set(['localhost/private']);
    const page = await ctx.newPage();
    await page.goto(base + '/app');
    await sleep(800);
    const tabId = await control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, page.url());
    const started = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
    if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
    await sleep(1500);
    const frame = async (id, inner) => { const f = await (await page.$('#' + id)).contentFrame(); return inner ? (await f.$('#' + inner)).contentFrame() : f; };
    const use = async (f, text) => { await f.fill('#f', ''); await f.type('#f', text); await f.click('#b'); await f.evaluate(() => { document.getElementById('s').scrollTop = 900; }); await sleep(700); };
    await use(await frame('first'), 'SECRETtyped1');
    await use(await frame('outer', 'inner'), 'SECRETtyped2');
    await use(await frame('loads'), 'OPENtyped1');
    // the frame loads an excluded page, by its own script and then by the page's
    await (await frame('loads')).evaluate(() => { location.href = '/private/loaded'; });
    await sleep(1200);
    await use(await frame('loads'), 'SECRETtyped3');
    // the frame changes its address without a load
    await use(await frame('spa'), 'OPENtyped2');
    await (await frame('spa')).evaluate(() => { history.pushState(null, '', '/private/spa'); document.body.insertAdjacentHTML('beforeend', '<p>SECRETspa</p>'); });
    await use(await frame('spa'), 'SECRETtyped4');
    // an exclusion added while recording
    await use(await frame('late'), 'OPENtyped3');
    await set(['localhost/private', 'localhost/late']);
    await sleep(1000);
    await (await frame('late')).evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<p>SECRETlate</p>'); });
    await use(await frame('late'), 'SECRETtyped5');
    // a frame that is added later
    await page.evaluate(() => { const f = document.createElement('iframe'); f.id = 'added'; f.src = '/private/added'; document.body.append(f); document.getElementById('note').textContent = 'OPENnote'; });
    await sleep(1500);
    await use(await frame('added'), 'SECRETtyped6');
    // both kinds of way back
    await (await frame('spa')).evaluate(() => { history.pushState(null, '', '/ok/back'); for (const x of document.querySelectorAll('input,iframe,p:not(#t)')) x.remove(); document.body.insertAdjacentHTML('beforeend', '<h2>OPENagain</h2>'); });
    await page.evaluate(() => { document.getElementById('first').src = '/ok/returned'; });
    await sleep(2500);
    await use(await frame('first'), 'OPENtyped4');
    await sleep(6500); // an idle page, then a change of address and content with nothing else happening
    await (await frame('first')).evaluate(() => { history.pushState(null, '', '/private/quiet'); document.getElementById('f').value = 'SECRETquiet'; });
    await sleep(5000);
    await page.evaluate(() => { document.getElementById('note').textContent = 'OPENend'; });
    await sleep(300);
    await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
    await sleep(2500);
    const out = await control.evaluate(async (sid) => {
      const { openDB, loadSession, getAllBySession } = await import('/db.js');
      const db = await openDB();
      try {
        const { chunks } = await loadSession(db, sid), rest = [];
        for (const store of ['sessions', 'steps', 'tabs']) rest.push(store === 'sessions' ? await new Promise((r) => { const q = db.transaction(store).objectStore(store).get(sid); q.onsuccess = () => r(q.result); }) : await getAllBySession(db, store, sid));
        const events = chunks.flatMap((c) => c.events);
        return { text: JSON.stringify([events, rest]), steps: rest[1].map((s) => [s.kind, s.label]), full: events.filter((e) => e.type === 2).length, n: events.length };
      } finally { db.close(); }
    }, started.sessionId);
    const secrets = [...new Set(out.text.match(/SECRET\w*/g) || [])];
    console.log('INFO ' + quality + ': ' + out.n + ' events, ' + out.full + ' full snapshots, ' + out.steps.length + ' steps');
    check(quality + ': nothing of an excluded page in a frame is recorded', !secrets.length, secrets.slice(0, 30));
    const want = ['OPENtop', 'OPENouter', 'OPENloadstick', 'OPENloadsblank', 'OPENloadssrcdoc', 'OPENloadsclicked', 'OPENtyped1', 'OPENspatick', 'OPENtyped2', 'OPENpagetick', 'OPENtyped3', 'OPENnote', 'OPENagain', 'OPENreturnedtick', 'OPENtyped4', 'OPENend'];
    const missing = want.filter((w) => !out.text.includes(w));
    check(quality + ': frames that are not excluded are recorded, also after the way back', !missing.length, missing);
    check(quality + ': steps name only what was done outside excluded pages', out.steps.filter(([k, l]) => k === 'click' && /OPEN/.test(l)).length === 4, out.steps);
    await page.close();
  }
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await ctx.close(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {}); }
console.log(failed ? failed + ' check(s) failed' : 'excluded frames: all checks passed');
process.exit(failed ? 1 : 0);
