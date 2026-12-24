// A recording says which address each frame of a page showed, and which steps were made in a frame, so rules that go
// by address can reach frames when it is watched. The address is cleaned like a tab's: no secret parts, nothing for an
// excluded page, no code or key someone typed and nothing typed into a field that asks for one; an ordinary word they
// typed stays. Agent output and the offline page's events do not carry it (synthetic fixture).
// Usage: node tests/e2e/frame-addresses.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-frame-address-'));
const CODE = 'Zebra-Quartz-7719', SECRET_WORD = 'mangolantern';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const body = '<button id="b">Go</button><input id="f"><input id="code"><label>Recovery code <input id="secret"></label><p id="p">text</p>';
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>x</title>' + body + (p === '/app' ? '<iframe id="one" src="/billing/start?access_token=SECRETtoken&page=2"></iframe><iframe id="two" src="/docs/a"></iframe><iframe id="gone" src="/private/SECRETpage"></iframe><iframe id="strict" src="/strict/jane.roe@example.org"></iframe><iframe id="own" srcdoc="<button id=b>Go</button>"></iframe>'
    : p.startsWith('/strict') ? '<iframe id="under" src="/open/ann.poe@example.org"></iframe>' : p.startsWith('/docs') ? '<iframe id="inner" src="/billing/inner"></iframe>' : ''));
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
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'balanced', openViewerOnStop: false, cleanup: {}, exclusions: ['localhost/private'], strictSites: ['localhost/strict'] } }));
  const page = await ctx.newPage();
  await page.goto(base + '/app');
  await sleep(800);
  const tabId = await control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, page.url());
  const started = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
  if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
  await sleep(1500);
  const frame = async (id, inner) => { const f = await (await page.$('#' + id)).contentFrame(); return inner ? (await f.$('#' + inner)).contentFrame() : f; };
  await page.click('#b');
  await (await frame('one')).click('#b');
  await (await frame('two', 'inner')).click('#b');
  await (await frame('own')).click('#b');
  // an address changed without a load, with nothing else going on for longer than the page takes to go idle
  await sleep(6500);
  await (await frame('one')).evaluate(() => { history.pushState(null, '', '/billing/moved'); });
  await sleep(6000);
  // typed text that turns up in the frame's address
  const two = await frame('two');
  await two.click('#f');
  await two.type('#f', 'zanzibarquest');
  await two.evaluate(() => { history.pushState(null, '', '/docs/find?q=zanzibarquest'); document.getElementById('p').textContent = 'found'; });
  await two.click('#b');
  await sleep(7000);
  // a code in an ordinary field, and an ordinary word in a field that asks for a code, each repeated by the address, the
  // page and a button's name
  for (const [field, value] of [['code', CODE], ['secret', SECRET_WORD]]) {
    await two.focus('#' + field);
    await two.type('#' + field, value);
    await two.evaluate(([field, value]) => { history.pushState(null, '', '/docs/' + field + '?q=' + value); document.title = 'Found ' + value; document.getElementById('b').textContent = 'Open ' + value; }, [field, value]);
    await two.click('#b');
    await sleep(7000);
  }
  await (await frame('one')).evaluate(() => { location.href = '/docs/loaded'; });
  await sleep(1500);
  await page.evaluate(() => { document.dispatchEvent(new Event('resume')); });
  await sleep(1500);
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await sleep(2500);
  // the same rule for a tab: an ordinary address in a frame of a Strict page
  await page.goto(base + '/strict/tab');
  await sleep(800);
  const second = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
  if (!second?.recording) throw new Error('not recording: ' + JSON.stringify(second));
  await sleep(2500);
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await sleep(2500);
  const read = (id) => control.evaluate(async (sid) => {
    const { openDB, loadSession, dumpSession } = await import('/db.js');
    const { projectDump } = await import('/agent/export.js');
    await import('/shared/styles.js');
    if (!globalThis.ABX?.detect) await import('/shared/detect.js');
    const db = await openDB();
    try {
      const d = await loadSession(db, sid), events = d.chunks.flatMap((c) => c.events).sort((a, b) => a.timestamp - b.timestamp);
      const names = new Map(), walk = (n) => { if (n.tagName === 'iframe') names.set(n.id, n.attributes.id); for (const c of n.childNodes || []) walk(c); };
      for (const e of events) { if (e.type === 2) walk(e.data.node); for (const a of e.data?.adds || []) walk(a.node); }
      const last = events.findLastIndex((e) => e.type === 2);
      const note = (list) => list.filter((e) => e.data?.tag === 'abx-frame').map((e) => [names.get(e.data.payload.id), e.data.payload.url]);
      return { all: note(events), latest: note(events.slice(last)), steps: d.steps.filter((s) => s.kind === 'click').map((s) => names.get(s.frame) || (s.frame ?? 'page')), said: JSON.stringify([d.steps, d.tabs]),
        agent: JSON.stringify(projectDump(d)), dump: JSON.stringify(await dumpSession(db, sid)) };
    } finally { db.close(); }
  }, id);
  const out = await read(started.sessionId), strictTab = await read(second.sessionId);
  const of = (id) => out.all.filter(([n]) => n === id).map(([, u]) => u.replace(base, ''));
  check('a frame\'s address is recorded without its secret parts', of('one')[0]?.startsWith('/billing/start') && !JSON.stringify(out.all).includes('SECRETtoken'), of('one'));
  check('a frame inside a frame has its own', of('inner').includes('/billing/inner'), of('inner'));
  check('an address changed without a load, and a later load, are recorded', of('one').includes('/billing/moved') && of('one').includes('/docs/loaded'), of('one'));
  check('an excluded page in a frame leaves no address, a frame without one has none', !of('gone').length && !of('own').length && !out.dump.includes('SECRETpage'), [of('gone'), of('own')]);
  check('the address of a Strict frame is redacted', of('strict').length > 0 && !JSON.stringify(out.all).includes('jane.roe'), of('strict'));
  check('an ordinary address in a frame of a Strict frame, or of a Strict tab, is redacted too', of('under').length > 0 && strictTab.all.some(([n]) => n === 'under') && !JSON.stringify([out.all, strictTab.all]).includes('ann.poe'), [of('under'), strictTab.all]);
  check('an ordinary word someone typed stays in the address', of('two').includes('/docs/find?q=zanzibarquest'), of('two'));
  const typed = new RegExp([...CODE.split('-').slice(0, 2), '(?<!\\d)7719(?!\\d)', SECRET_WORD].join('|'), 'i');
  check('a code someone typed does not get into the address', of('two').some((u) => u.startsWith('/docs/code')) && !typed.test(JSON.stringify(out.all)), of('two'));
  check('nor does a word typed into a field that asks for a code', of('two').some((u) => u.startsWith('/docs/secret')) && !JSON.stringify(out.all).includes(SECRET_WORD), of('two'));
  check('the code does not get into a step or a page name either', /Open/.test(out.said) && !/Zebra|Quartz|(?<!\d)7719(?!\d)/i.test(out.said), out.said.match(/.{0,60}(?:Zebra|Quartz|7719).{0,40}/gi)?.slice(0, 4));
  check('nor does a word typed into a field that asks for a code', !out.said.includes(SECRET_WORD), out.said.match(/.{0,60}mangolantern.{0,40}/gi)?.slice(0, 4));
  check('each full snapshot is followed by the addresses of its frames', ['one', 'two', 'inner', 'strict'].every((id) => out.latest.some(([n]) => n === id)), out.latest);
  check('a step made in a frame says in which', JSON.stringify(out.steps) === JSON.stringify(['page', 'one', 'inner', 'own', 'two', 'two', 'two', 'two']), out.steps);
  check('agent output and the offline page\'s events carry neither', !/abx-frame|"frame":|billing|\/docs\//.test(out.agent), out.agent.match(/.{0,60}(?:abx-frame|"frame":|billing|\/docs\/).{0,40}/g)?.slice(0, 4));
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await ctx.close(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {}); }
console.log(failed ? failed + ' check(s) failed' : 'frame addresses: all checks passed');
process.exit(failed ? 1 : 0);
