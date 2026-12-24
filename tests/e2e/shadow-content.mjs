// Web components that get their content late (synthetic fixture). A page built from components is recorded while it
// is still a shell: roots that are filled after the first snapshot, a component defined after its elements are in
// the page, a host whose root is attached in a later task, nested and slotted components, constructed stylesheets
// adopted inside the roots. Then the app swaps the view under the recording: hosts are replaced, a root's content is
// rendered again, a host is moved, two new hosts go in one after the other above an embedded frame (the second is
// recorded first and the first as going before it). After a browser restart Studio must paint, at each moment, what the live page
// showed at that moment: from the changes themselves, not from a later full snapshot (the recording has one per
// document). Styles changed from script are followed too: a rule inserted in front of the others, a constructed sheet
// replaced by one with as many rules, one rule's own style, a rule inserted in the task that rewrote the text of its
// <style>. The blur must reach an amount and an email address
// inside a shadow root.
// Usage: node tests/e2e/shadow-content.mjs
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-shadow-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('timeout: ' + label);
    await sleep(100);
  }
}

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Synthetic component admin</title>
<style>body{margin:0;font:14px system-ui;background:#f1f2f4;color:#1f2124}main{padding:20px;max-width:900px}.tiles{display:flex;gap:16px;margin-bottom:16px}.tiles>*{flex:1}nav a{margin:0 12px 0 20px;cursor:pointer}</style><style id="cssinjs"></style><style id="rewritten">nav a{text-decoration:none}</style></head>
<body><nav><a data-view="home">Home</a><a data-view="reports">Reports</a></nav><main id="view"></main>
<script>
const sheet=(css)=>{const s=new CSSStyleSheet();s.replaceSync(css);return s;};
// CSS-in-JS: rules that exist only in the style element's sheet, never in its text
const em=document.getElementById('cssinjs').sheet;em.insertRule('nav{background:rgb(250,250,250);padding:8px 0}',0);em.insertRule('nav a{font-weight:600}',1);
const statSheet=sheet(':host{display:block}.stat{background:rgb(255,255,255);border-radius:12px;padding:16px}.v{font-size:24px;font-weight:700;color:rgb(11,107,58)}');
const cardSheet=sheet(':host{display:block;margin-bottom:16px}.wrap{display:grid;grid-template-columns:160px 1fr;gap:16px;background:rgb(255,255,255);border-radius:12px;padding:16px}.side{background:rgb(241,248,245);padding:10px}::slotted(p){margin:0;color:rgb(48,50,52)}h3{margin:0 0 8px}');
const pillSheet=sheet(':host{display:inline-block}.pill{display:inline-flex;height:24px;padding:0 10px;border-radius:12px;background:rgb(44,110,203);color:rgb(255,255,255)}');
customElements.define('nw-stat',class extends HTMLElement{connectedCallback(){const r=this.shadowRoot||this.attachShadow({mode:'open'});r.adoptedStyleSheets=[statSheet];r.innerHTML='<div class="stat"><div class="l">'+this.getAttribute('label')+'</div><div class="v">'+this.getAttribute('value')+'</div></div>';}});
customElements.define('nw-pill',class extends HTMLElement{connectedCallback(){if(this.shadowRoot)return;const r=this.attachShadow({mode:'open'});r.adoptedStyleSheets=[pillSheet];r.innerHTML='<span class="pill"><slot></slot></span>';}});
customElements.define('nw-card',class extends HTMLElement{connectedCallback(){if(this.shadowRoot)return;const r=this.attachShadow({mode:'open'});r.adoptedStyleSheets=[cardSheet];r.innerHTML='<div class="wrap"><div class="side"><nw-pill>'+(this.getAttribute('tag')||'')+'</nw-pill></div><div class="body"><h3>'+(this.getAttribute('heading')||'')+'</h3><slot></slot></div></div>';}});
// an empty root that is filled when "data arrives", and added to again later
customElements.define('nw-async',class extends HTMLElement{connectedCallback(){if(this.shadowRoot)return;const r=this.attachShadow({mode:'open'});r.adoptedStyleSheets=[cardSheet,pillSheet];setTimeout(()=>{r.innerHTML='<div class="wrap"><div class="side"><span class="pill">loaded</span></div><div class="body"><h3>Queue</h3><p class="row">14 orders ready</p></div></div>';setTimeout(()=>{const p=document.createElement('p');p.className='row';p.textContent='3 orders on hold';r.querySelector('.body').append(p);},300);},400);}});
// a host that is in the page first and gets its root in a later task, its content later still
customElements.define('nw-defer',class extends HTMLElement{connectedCallback(){if(this.__done)return;this.__done=1;setTimeout(()=>{const r=this.attachShadow({mode:'open'});r.adoptedStyleSheets=[cardSheet];setTimeout(()=>{r.innerHTML='<div class="wrap"><div class="side"><nw-pill>'+this.getAttribute('tag')+'</nw-pill></div><div class="body"><h3>'+this.getAttribute('heading')+'</h3><slot></slot></div></div>';},250);},60);}});
// defined after its elements are in the page: they are upgraded in place
setTimeout(()=>{customElements.define('nw-late',class extends HTMLElement{constructor(){super();const r=this.attachShadow({mode:'open'});r.adoptedStyleSheets=[cardSheet];r.innerHTML='<div class="wrap"><div class="side"><nw-pill>late</nw-pill></div><div class="body"><h3>Payout</h3><slot></slot></div></div>';}});},1100);
// an embedded frame below the view, as an admin that embeds its apps has
const FRAME='<iframe title="Embedded app" width="300" height="40" style="border:0"></iframe>';
const VIEWS={
 home:()=>'<div class="tiles"><nw-stat label="Total sales" value="$48,210.33"></nw-stat><nw-stat label="Orders" value="312"></nw-stat><nw-stat label="Contact" value="dana.buyer@example.invalid"></nw-stat></div><nw-card tag="Brightlane Logistics Ltd" heading="Top customer"><p>Spent $8,940.75 this month</p></nw-card><nw-async></nw-async><nw-late><p>Next payout on Friday</p></nw-late><nw-defer tag="deferred" heading="Supplier note"><p>Invoice due</p></nw-defer>'+FRAME,
 reports:()=>'<div class="tiles"><nw-stat label="Refunds" value="$1,077.25"></nw-stat><nw-stat label="Disputes" value="3"></nw-stat><nw-stat label="Returning" value="41"></nw-stat></div><nw-card tag="Sora Systems GmbH" heading="Newest customer"><p>Ordered twice this week</p></nw-card><nw-async></nw-async>'+FRAME};
const view=document.getElementById('view');
function render(name){window.__ready=null;view.innerHTML='<p>Loading</p>';setTimeout(()=>{view.innerHTML=VIEWS[name]();setTimeout(()=>{window.__ready=name;},1500);},200);}
document.querySelector('nav').addEventListener('click',(e)=>{const a=e.target.closest('a');if(a)render(a.dataset.view);});
// the app changes a view that is already on screen
window.__swap=()=>{const tiles=document.querySelector('.tiles');
 tiles.innerHTML='<nw-stat label="Refunds today" value="$212.40"></nw-stat><nw-stat label="Chargebacks" value="1"></nw-stat>';
 const as=document.querySelector('nw-async');as.shadowRoot.innerHTML='<div class="wrap"><div class="side"><span class="pill">reloaded</span><nw-pill>nested</nw-pill></div><div class="body"><h3>Queue (updated)</h3><p class="row">9 orders ready</p></div></div>';
 const d=document.createElement('nw-defer');d.setAttribute('tag','Cedar Point Trading Co');d.setAttribute('heading','Added later');d.innerHTML='<p>Invoice $640.00</p>';
 const card=document.querySelector('nw-card');card.after(d);tiles.before(card);
 // a second new host put after the first in the same task: the first is recorded as going before it
 const c2=document.createElement('nw-card');c2.setAttribute('tag','Quill & Oak LLC');c2.setAttribute('heading','Second new customer');c2.innerHTML='<p>First order placed</p>';d.after(c2);
 const st=document.querySelector('nw-stat');st.setAttribute('value','$999.00');st.connectedCallback();
 // styles changed without a node changing: a rule put in front of the others, a constructed sheet replaced by one
 // with as many rules, and one rule's own style
 em.insertRule('nav a{color:rgb(200,30,30)}',0);
 pillSheet.replaceSync(':host{display:inline-block}.pill{display:inline-flex;height:24px;padding:0 10px;border-radius:12px;background:rgb(11,107,58);color:rgb(255,255,255)}');
 statSheet.cssRules[2].style.color='rgb(120,20,160)';
 // a <style> whose text is changed and that gets a rule from script in the same task
 const rw=document.getElementById('rewritten');rw.firstChild.data='nav a{text-decoration:none;text-transform:uppercase}';rw.sheet.insertRule('nav a{letter-spacing:2px}',1);
 window.__ready=null;setTimeout(()=>{window.__ready='swapped';},1500);};
// a part of the view that holds components is moved as a whole (a list put in another order), and then one of the
// components in it changes
window.__move=()=>{const tiles=document.querySelector('.tiles');document.querySelector('nw-card').after(tiles);
 setTimeout(()=>{const r=document.querySelector('nw-stat').shadowRoot;const d=document.createElement('div');d.className='l';d.textContent='updated after the move';r.querySelector('.stat').append(d);},300);
 window.__ready=null;setTimeout(()=>{window.__ready='moved';},1500);};
render('home');
</script></body></html>`;

const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' }); res.end(PAGE); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;

// What a document shows of its components: every shadow host in tree order (through nested roots), with the text and
// element count of its root, whether its adopted styles apply, and where it sits.
const SHAPE = `(doc) => { const win = doc.defaultView, hosts = [];
  // the colour of a value, unless it is one the blur hides (an amount, an email address)
  const ink = (el) => (/[$@]/.test(el.textContent) ? '' : win.getComputedStyle(el).color);
  const text = (n) => { let s = ''; for (const c of n.childNodes) { if (c.nodeType === 3) s += c.data; else if (c.nodeType === 1 && c.localName !== 'style') s += text(c); } return s; };
  const walk = (root, depth) => { for (const el of root.querySelectorAll('*')) { if (!el.shadowRoot) continue;
    const r = el.shadowRoot, first = r.querySelector('.stat, .wrap, .pill'), box = el.getBoundingClientRect();
    hosts.push({ tag: el.localName, depth, nodes: r.querySelectorAll('*').length - r.querySelectorAll('style').length, text: text(r).replace(/\\s+/g, ' ').trim(),
      bg: first ? win.getComputedStyle(first).backgroundColor : '', ink: ink(r.querySelector('.v, h3, .pill') || el), display: first ? win.getComputedStyle(first).display : '', x: Math.round(box.x), w: Math.round(box.width), h: Math.round(box.height) });
    walk(r, depth + 1); } };
  walk(doc, 0);
  const link = doc.querySelector('nav a'), nav = doc.querySelector('nav');
  return { hosts, page: { link: link ? win.getComputedStyle(link).color : '', weight: link ? win.getComputedStyle(link).fontWeight : '', nav: nav ? win.getComputedStyle(nav).backgroundColor : '', spacing: link ? win.getComputedStyle(link).letterSpacing : '', transform: link ? win.getComputedStyle(link).textTransform : '' }, order: [...doc.querySelectorAll('main > *')].map((el) => el.localName + (el.getAttribute('heading') ? ':' + el.getAttribute('heading') : '')), empty: hosts.filter((h) => !h.nodes).length, nodes: hosts.reduce((a, h) => a + h.nodes, 0), light: (doc.body ? doc.body.innerText : '').replace(/\\s+/g, ' ').trim() }; }`;

const launch = () => chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
let ctx = await launch();
let failed = 0;
const check = (name, fn) => { try { fn(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + String(e && e.message).split('\n').slice(0, 12).join('\n     ')); } };
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href.slice(0, -1);
  const control = await ctx.newPage();
  await control.goto(origin + '/settings.html');
  await sleep(1200);
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'balanced', openViewerOnStop: false, blur: { enabled: true, amounts: true, names: true, terms: [] } } }));
  await sleep(300);
  const send = (m) => control.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const page = await ctx.newPage();
  await page.goto(base + '/start');
  await page.bringToFront();
  await waitFor(() => page.evaluate(() => window.__ready === 'home'), 'first page');
  const tab = await control.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u), page.url());
  const started = await send({ cmd: 'start', scope: { mode: 'tab', tabIds: [tab.id] } });
  assert.ok(started && started.sessionId, 'recording started');
  await sleep(1200);

  const marks = [];
  const mark = async (name, ready) => {
    await waitFor(() => page.evaluate((r) => window.__ready === r, ready), name);
    const live = await page.evaluate('(' + SHAPE + ')(document)');
    await sleep(1500); // the page is still; the moment asked of the replay is after what the live page showed here
    marks.push({ name, t: Date.now(), live });
    await sleep(400);
  };
  // a new document: it is recorded from its first moment, while its components are still empty
  await page.goto(base + '/admin');
  await mark('shell-first page, components filled late', 'home');
  await page.click('nav a[data-view="reports"]');
  await mark('view swapped by the app', 'reports');
  await page.evaluate(() => window.__swap());
  await mark('components replaced in a view already recorded', 'swapped');
  await page.click('nav a[data-view="home"]');
  await mark('back to the first view', 'home');
  await page.evaluate(() => window.__move());
  await mark('a part of the view that holds components is moved, then a component in it changes', 'moved');
  await send({ cmd: 'stop' });
  await sleep(3000);
  await page.close();
  await ctx.close();
  await sleep(600);

  // after a browser restart
  ctx = await launch();
  await (ctx.serviceWorkers()[0] || ctx.waitForEvent('serviceworker'));
  const viewer = await ctx.newPage();
  await viewer.setViewportSize({ width: 1700, height: 1100 });
  await viewer.goto(origin + '/viewer.html?session=' + encodeURIComponent(started.sessionId));
  await viewer.bringToFront();
  await waitFor(() => viewer.evaluate(() => !!(window.__abx && window.__abx.stage && window.__abx.model && !document.body.classList.contains('loading-tabs'))), 'Studio', 30000);

  const stored = await viewer.evaluate(async (sid) => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const d = await loadSession(db, sid);
      const ev = d.chunks.flatMap((c) => c.events).sort((a, b) => a.timestamp - b.timestamp);
      const fulls = ev.filter((e) => e.type === 2);
      const last = fulls.at(-1);
      let hosts = 0, shadowNodes = 0;
      const walk = (n) => { if (!n) return; if (n.isShadowHost) hosts++; if (n.isShadow) shadowNodes++; for (const c of n.childNodes || []) walk(c); };
      walk(last && last.data.node);
      let lateHosts = 0, lateShadow = 0, adopted = 0;
      for (const e of ev) {
        if (!last || e.timestamp < last.timestamp || e.type !== 3 || !e.data || e.data.source !== 0) continue;
        for (const a of e.data.adds || []) { if (a.node.isShadowHost) lateHosts++; if (a.node.isShadow) lateShadow++; if (a.node.attributes && 'data-abx-adopted' in a.node.attributes) adopted++; }
      }
      return { fulls: fulls.length, lastFullAt: last ? last.timestamp : 0, hosts, shadowNodes, lateHosts, lateShadow, adopted };
    } finally { db.close(); }
  }, started.sessionId);
  console.log('stored: ' + JSON.stringify(stored));
  check('one full snapshot per document (nothing below is painted from a later snapshot)', () => {
    assert.equal(stored.fulls, 2);
    assert.ok(stored.lastFullAt < marks[0].t - 1500, 'the last full snapshot is before the first moment checked');
  });
  check('the snapshot of the new document was taken while its components were still a shell', () => {
    assert.ok(stored.shadowNodes < marks[0].live.nodes, stored.shadowNodes + ' shadow nodes in the snapshot, ' + marks[0].live.nodes + ' on the page');
  });
  check('shadow content added after the snapshot is in the recording as changes', () => {
    assert.ok(stored.lateShadow >= marks[0].live.nodes - stored.shadowNodes, JSON.stringify(stored));
    assert.ok(stored.adopted > 0, 'adopted stylesheets of late roots');
  });

  // the same counts from the saved session file, as the operator takes them without a viewer
  const dump = await viewer.evaluate(async (sid) => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try { const d = await loadSession(db, sid); return { tabs: d.tabs.map((t) => ({ tabId: t.tabId })), chunks: d.chunks.map((c) => ({ tabId: c.tabId, events: c.events })) }; } finally { db.close(); }
  }, started.sessionId);
  const dumpFile = path.join(profile, 'session.json');
  await fs.writeFile(dumpFile, JSON.stringify(dump));
  const counted = spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/recording-counters.mjs', import.meta.url)), dumpFile, '--json'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const counters = counted.status === 0 ? JSON.parse(counted.stdout).total : null;
  console.log('counters: ' + (counters ? JSON.stringify(counters) : counted.stderr));
  check('scripts/recording-counters.mjs: a shell-first segment that is filled later, no empty host at the end, no add without a parent', () => {
    assert.ok(counters, 'the script ran');
    assert.equal(counters.shellFirst, 1);
    assert.equal(counters.shellFirstFilledLater, 1);
    assert.equal(counters.hostsEmptyAtEnd, 0);
    assert.equal(counters.decayed, 0);
    assert.equal(counters.parentMissing, 0);
    assert.ok(counters.shadowAdded >= stored.lateShadow, counters.shadowAdded + ' shadow nodes added as changes');
  });

  const main = await viewer.evaluate(() => { const s = window.__abx; const t = s.model.tabs.filter((x) => x.kind !== 'screen').sort((a, b) => b.events.length - a.events.length)[0]; if (s.stage.setPinned) s.stage.setPinned(t.tabId); return t.tabId; });
  for (const m of marks) {
    await viewer.evaluate((T) => { const s = window.__abx; s.T = T; s.stage.seek(T, { exact: true }); }, m.t);
    await sleep(1800);
    const replay = await viewer.evaluate(({ tid, shape }) => {
      const tile = window.__abx.stage.tiles.get(tid), f = tile && tile.r && tile.r.iframe;
      return f && f.contentDocument ? (0, eval)('(' + shape + ')')(f.contentDocument) : null;
    }, { tid: main, shape: SHAPE }).catch(() => null) || await viewer.evaluate(new Function('a', 'const tile = window.__abx.stage.tiles.get(a.tid), f = tile && tile.r && tile.r.iframe; return f && f.contentDocument ? (' + SHAPE + ')(f.contentDocument) : null;'), { tid: main });
    console.log(m.name + ': live ' + m.live.hosts.length + ' hosts, ' + m.live.empty + ' empty, ' + m.live.nodes + ' shadow nodes; replay ' +
      (replay ? replay.hosts.length + ' hosts, ' + replay.empty + ' empty, ' + replay.nodes + ' shadow nodes' : 'nothing'));
    if (m.name.startsWith('components replaced')) check('the live page shows the script-made style changes', () => {
      assert.equal(m.live.page.link, 'rgb(200, 30, 30)');
      assert.equal(m.live.page.transform, 'uppercase', 'rewritten text');
      assert.equal(m.live.page.spacing, '2px', 'a rule inserted in the same task as the rewrite');
      assert.ok(m.live.hosts.some((h) => h.tag === 'nw-pill' && h.bg === 'rgb(11, 107, 58)'), 'replaced sheet');
      assert.ok(m.live.hosts.some((h) => h.tag === 'nw-stat' && h.ink === 'rgb(120, 20, 160)'), 'changed rule');
    });
    check(m.name + ': the live page had every component filled', () => { assert.ok(m.live.hosts.length >= 6, m.live.hosts.length + ' hosts'); assert.equal(m.live.empty, 0); });
    check(m.name + ': the replay has the same components, content, styles and boxes', () => {
      assert.ok(replay, 'a replayed document');
      const differ = m.live.hosts.map((h, i) => [h, replay.hosts[i]]).filter(([a, b]) => JSON.stringify(a) !== JSON.stringify(b)).slice(0, 3);
      assert.deepEqual(replay.hosts, m.live.hosts, JSON.stringify(differ));
      assert.deepEqual(replay.order, m.live.order, 'the order of the view (this seek goes forward from the moment before)');
      assert.equal(replay.light, m.live.light);
      assert.deepEqual(replay.page, m.live.page, 'rules a script put into a stylesheet');
    });
    if (m === marks[0]) {
      const blur = await viewer.evaluate(new Function('a', String.raw`const tile = window.__abx.stage.tiles.get(a.tid), doc = tile.r.iframe.contentDocument, win = doc.defaultView;
        const stats = [...doc.querySelectorAll('nw-stat')].map((x) => x.shadowRoot), color = (el) => win.getComputedStyle(el).color;
        return { amount: color(stats[0].querySelector('.v')), label: color(stats[0].querySelector('.l')), count: color(stats[1].querySelector('.v')), email: color(stats[2].querySelector('.v')), on: window.__abx.blurOn };`), { tid: main });
      check('the blur reaches an amount and an email address inside shadow roots, and nothing else there', () => {
        assert.equal(blur.on, true);
        assert.equal(blur.amount, 'rgba(0, 0, 0, 0)', 'amount');
        assert.equal(blur.email, 'rgba(0, 0, 0, 0)', 'email address');
        assert.notEqual(blur.label, 'rgba(0, 0, 0, 0)', 'label');
        assert.notEqual(blur.count, 'rgba(0, 0, 0, 0)', 'a plain count');
      });
      console.log('blur: ' + JSON.stringify(blur));
    }
  }
} finally {
  await ctx.close().catch(() => {});
  server.close();
  await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
}
console.log(failed ? failed + ' check(s) failed' : 'shadow content: all checks passed');
process.exit(failed ? 1 : 0);
