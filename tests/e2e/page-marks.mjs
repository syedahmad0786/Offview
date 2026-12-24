// A page cannot keep anything out of a recording by marking itself: the capture library's own class names and size marks
// hide nothing, on the whole page, on a part marked later, and in a frame. Passwords and card fields stay out (synthetic
// fixture). Usage: node tests/e2e/page-marks.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-page-marks-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const part = (m) => '<p id="p">' + m + 'text</p><button id="b">Go</button><input id="f" class="rr-ignore"><input id="set" class="rr-ignore"><input id="pw" type="password">' +
  '<input id="card" autocomplete="cc-number"><div rr_width="10px" rr_height="10px"><p id="sized">' + m + 'sized</p></div><div id="later"><p id="lp">' + m + 'early</p></div>' +
  '<div id="scroller" style="height:60px;overflow:auto"><div style="height:900px">' + m + 'long</div></div>';
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>x</title><body class="rr-block rr-mask">' + (p === '/app' ? part('top') + '<iframe id="in" src="/in?www.youtube.com/embed/"></iframe>' : part('frame')));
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
  const started = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: [id] }, via: 'popup' }), tabId);
  if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
  await sleep(1500);
  const inner = await (await page.$('#in')).contentFrame();
  for (const [f, m] of [[page.mainFrame(), 'top'], [inner, 'frame']]) {
    await f.click('#f');
    await f.type('#f', m + 'typed');
    await f.type('#pw', m + 'secret');
    await f.type('#card', '4000056655665556');
    await f.evaluate((x) => {
      const $ = (id) => document.getElementById(id);
      $('p').textContent = x + 'changed';
      $('sized').textContent = x + 'resized';
      $('set').value = x + 'scripted';
      $('later').className = 'rr-block rr-mask';
      $('later').setAttribute('rr_width', '0px');
      setTimeout(() => { $('lp').textContent = x + 'after'; $('later').insertAdjacentHTML('beforeend', '<p>' + x + 'added</p>'); $('scroller').scrollTop = 300; }, 300);
    }, m);
    await f.click('#b');
    await sleep(3000);
  }
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await sleep(2500);
  const out = await control.evaluate(async (sid) => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const events = (await loadSession(db, sid)).chunks.flatMap((c) => c.events);
      return { text: JSON.stringify(events), scrolls: events.filter((e) => e.type === 3 && e.data.source === 3 && e.data.y === 300).length, clicks: events.filter((e) => e.type === 3 && e.data.source === 2 && e.data.type === 2).length };
    } finally { db.close(); }
  }, started.sessionId);
  // both players: the grey area for a part an older recording left out covers nothing else
  const bg = async (file) => {
    const blockClass = (await fs.readFile(path.join(ext, file), 'utf8')).match(/blockClass: '([^']+)'/)?.[1];
    return control.evaluate(async (blockClass) => {
      if (!globalThis.rrweb) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = '/lib/afr-replay.js'; s.onload = res; s.onerror = rej; document.head.append(s); });
      let id = 1;
      const el = (tagName, attributes, childNodes = []) => ({ type: 2, id: ++id, tagName, attributes, childNodes });
      const text = () => [{ type: 3, id: ++id, textContent: 'text' }];
      const node = { type: 0, id: 1, childNodes: [el('html', {}, [el('head', {}, [el('style', { _cssText: '.own { background: rgb(1, 2, 3); }' })]), el('body', {}, [
        el('div', { class: 'rr-block', id: 'old', rr_width: '200px', rr_height: '50px' }), el('div', { class: 'rr-block own', id: 'own', style: 'width: 20px; height: 20px;' }),
        el('div', { class: 'rr-block', id: 'marked' }, text()), el('div', { class: 'none', id: 'plain' }, text())])])] };
      const host = document.createElement('div');
      document.body.append(host);
      const r = new globalThis.rrweb.Replayer([{ type: 4, timestamp: 1, data: { href: 'http://x/', width: 500, height: 400 } }, { type: 2, timestamp: 2, data: { node, initialOffset: { left: 0, top: 0 } } }, { type: 5, timestamp: 900, data: { tag: 'x', payload: {} } }], { root: host, ...(blockClass && { blockClass }) });
      r.pause(500);
      await new Promise((x) => setTimeout(x, 300));
      const doc = r.iframe.contentDocument;
      const out = ['old', 'own', 'marked', 'plain'].map((k) => doc.defaultView.getComputedStyle(doc.getElementById(k)).backgroundColor).join(' | ');
      host.remove();
      return out;
    }, blockClass);
  };
  for (const file of ['stage/stage.js', 'handoff/player.js']) {
    const got = await bg(file);
    check(file + ': only an empty box of an older recording is drawn grey', got === 'rgb(0, 0, 0) | rgb(1, 2, 3) | rgba(0, 0, 0, 0) | rgba(0, 0, 0, 0)', got);
  }
  for (const m of ['top', 'frame']) {
    const missing = ['text', 'sized', 'early', 'long', 'typed', 'changed', 'resized', 'scripted', 'after', 'added'].filter((k) => !out.text.includes(m + k));
    check((m === 'top' ? 'a page' : 'a page in a frame') + ' that marks itself is recorded in full', !missing.length, missing);
  }
  check('scrolling and clicks in marked parts are recorded', out.scrolls >= 2 && out.clicks >= 2, [out.scrolls, out.clicks]);
  check('passwords and card numbers stay out', !/topsecret|framesecret|4000056655665556/.test(out.text.replace(/[ -]/g, '')));
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await ctx.close(); server.close(); await fs.rm(profile, { recursive: true, force: true }).catch(() => {}); }
console.log(failed ? failed + ' check(s) failed' : 'page marks: all checks passed');
process.exit(failed ? 1 : 0);
