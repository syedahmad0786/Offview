// A rebuilt page looks as the page did: text in the page's own size and font where the page leaves the body's alone
// (Chrome gives an extension's documents a small system font), so what stands below the text is where it was; a link to
// a place in the page keeps the style the page gives such links; and a frame from another site inside a component says
// what it is. Each page is compared with its live self, in Studio and in the markup a background export draws.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = path.resolve(process.env.ABX_EXT || 'extension');
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-own-look-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const text = '<p>The example shows a three column grid with new rows, made of a sentence that wraps over several lines.</p>'.repeat(30);
const styles = {
  plain: 'html{font-family:monospace}',
  own: 'html{font-family:monospace}body{font-size:20px;font-family:serif}',
  layer: '@layer base{body{font-size:22px;font-family:monospace}}',
  untouched: '',
  where: ':where(html, body){color:#222}:where(body){font-size:24px;font-family:serif}',
  star: '*{font-family:monospace}@media (min-width: 900px){:where(body){font-size:19px}}@media (max-width: 899px){:where(body){font-size:40px}}',
  state: ':where(body.large){font-size:24px;font-family:serif}h6, :where(html.none, body:not(.large)){font-size:18px}',
  both: ':where(body){font-size:24px;font-family:monospace}body{font-size:17px}',
};
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  const name = req.url.slice(1);
  if (name === 'frame') return res.end('<!doctype html><p>Another site');
  res.end(`<!doctype html><meta charset="utf-8"><title>${name}</title><style>${styles[name] ?? ''}
    main{width:600px} main a{color:inherit;text-decoration:none!important} main a:not([href^="#"]){text-decoration:underline!important}</style>
    <main>${text}<h2 id="reference"><a id="inside" href="#reference">Reference</a></h2><a id="outside" href="/other">Another page</a><outer-part></outer-part>${text}</main>
    <script>
      customElements.define('inner-part', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<iframe width="400" height="120" src="http://localhost:${server.address().port}/frame"></iframe>'; } });
      customElements.define('outer-part', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<inner-part></inner-part>'; } });
    </script>`);
});
await new Promise(r => server.listen(0, r));
const base = 'http://127.0.0.1:' + server.address().port + '/';
const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true, viewport: null,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1600,900'] });
const measure = (doc) => {
  const css = (q) => doc.defaultView.getComputedStyle(doc.querySelector(q));
  return { size: css('body').fontSize, font: css('body').fontFamily, height: doc.documentElement.scrollHeight, y: doc.defaultView.scrollY,
    top: Math.round(doc.querySelector('#reference').getBoundingClientRect().top), inside: css('#inside').textDecorationLine, outside: css('#outside').textDecorationLine };
};
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const control = await ctx.newPage();
  await control.goto(origin + 'settings.html');
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false } }));
  const windowId = await control.evaluate(async () => (await chrome.windows.getCurrent()).id);
  const { sessionId } = await control.evaluate(w => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'window', windowId: w } }), windowId);
  const live = [];
  for (const name of Object.keys(styles)) {
    const page = await ctx.newPage();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto(base + name);
    await sleep(1200);
    if (name === 'state') { // the look of a moment is that of its own classes, before and after a change
      live.push({ name, at: await page.evaluate(() => { document.body.classList.add('large'); return new Promise(r => setTimeout(() => r(Date.now()), 600)); }), look: await page.evaluate(`(${measure})(document)`), still: true });
      await page.evaluate(() => document.body.classList.remove('large'));
    }
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, 900);
    await sleep(1000);
    live.push({ name, at: await page.evaluate(() => Date.now()), look: await page.evaluate(`(${measure})(document)`) });
    await sleep(500);
  }
  await control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', openViewer: false }));
  await sleep(1500);
  for (const { name, at, look, still } of live) {
    const studio = await ctx.newPage();
    await studio.goto(origin + 'viewer.html?session=' + sessionId);
    await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    await studio.evaluate(`globalThis.measure = ${measure}`);
    const shown = await studio.evaluate(async ({ url, at, still }) => {
      const s = window.__abx, tab = s.model.tabs.find(t => t.firstUrl === url);
      s.T = at;
      s.stage.setPinned(tab.tabId);
      s.stage.seek(at, { exact: true });
      const frame = () => s.stage.tiles.get(tab.tabId)?.r?.iframe;
      for (let i = 0; i < 60 && !(frame()?.contentDocument?.querySelector('#reference') && (still || frame().contentWindow.scrollY)); i++) await new Promise(r => setTimeout(r, 100));
      const doc = frame().contentDocument;
      const inner = doc.querySelector('outer-part').shadowRoot.querySelector('inner-part').shadowRoot.querySelector('iframe');
      const { snapshot } = await import('./core/dom-snapshot.js');
      const { svg } = snapshot(doc.documentElement, { width: frame().clientWidth, height: frame().clientHeight });
      return { look: globalThis.measure(doc), label: doc.defaultView.getComputedStyle(inner).backgroundImage, drawn: svg.includes('Frame%20from%20another%20site%2C%20not%20rebuilt') };
    }, { url: base + name, at, still }).catch(e => { throw new Error(name + ': ' + e.message); });
    assert.deepEqual(shown.look, look, name + ' looks as it did live');
    assert.equal(look.inside, 'none');
    assert.equal(look.outside, 'underline');
    assert.equal(look.y, still ? 0 : 900);
    assert.match(shown.label, /Frame%20from%20another%20site/, name + ': the frame in a component is named');
    assert.ok(shown.drawn, name + ': an export names it too');
    await studio.close();
    console.log('PASS ' + name + ' ' + JSON.stringify(look));
  }
  console.log('page own look: all checks passed');
} finally {
  await ctx.close();
  server.close();
  await rm(dir, { recursive: true, force: true });
}
