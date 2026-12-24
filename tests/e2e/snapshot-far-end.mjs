// A page drawn by the background renderer without its far end is the same picture as with all of it, wherever it is
// scrolled, also while the page changes and the renderer keeps what it read of it.
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = path.resolve('extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, ignoreDefaultArgs: ['--hide-scrollbars'],
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--host-resolver-rules=MAP * ~NOTFOUND'] });
const words = 'alpha be gamma delta-epsilon zeta eta theta iota kappa la mu'.split(' ');
const say = (i, n = 40) => Array.from({ length: n }, (_, k) => words[(i * 7 + k * 5) % 11]).join(' ');
const text = (n, from = 0) => Array.from({ length: n }, (_, i) => (i % 9 === 0 ? `<h2>Part ${i + from}</h2>` : '') + `<p>${say(i + from)} <a href="#">${say(i, 2)}</a></p>`).join('');
const list = n => Array.from({ length: n }, (_, i) => `<li>${say(i, 12)}</li>`).join('');
const page = (css, body) => `<!doctype html><style>body{font:15px/1.5 sans-serif;margin:18px}${css}</style>${body}`;
const CASES = {
  'an article': page('', `<main><h1>Orders</h1>${text(260)}</main><footer>The end</footer>`),
  'a ground that spans the page': page('body{margin:0}main{background:linear-gradient(#fff,#369);padding:20px;border:4px solid #a30}', `<main>${text(240)}</main><p>After</p>`),
  'pictures that float': page('.l{float:left;width:180px;height:260px;background:#9c6;margin:6px 14px 6px 0}.r{float:right;width:150px;height:900px;background:#c96}', `<div>${Array.from({ length: 60 }, (_, i) => `<div class="${i % 3 ? 'l' : 'r'}"></div>` + text(6, i)).join('')}</div>`),
  'columns side by side': page('.row{display:flex;gap:20px}.nav{width:200px}.main{flex:1}.aside{flex:0 1 auto;max-width:240px}', `<div class="row"><ul class="nav">${list(200)}</ul><div class="main">${text(200)}</div><div class="aside">${text(120)}</div></div><p>After</p>`),
  'a grid of areas': page('.g{display:grid;grid-template-columns:180px minmax(0,1fr) auto;column-gap:18px}.t{width:150px}', `<div class="g"><ol>${list(150)}</ol><section>${text(220)}</section><div class="t">${text(60)}</div></div>`),
  'boxes as wide as what they hold': page('.f{float:left;max-width:60%;border:2px solid}.i{display:inline-block;max-width:34%;vertical-align:top;border:2px solid #36c}', `<div class="f">${text(120)}<p>${say(3, 60)}</p></div><div class="i">${list(160)}</div>`),
  'a table with text in its cells': page('td{vertical-align:top;border:1px solid #999;padding:6px}', `<table><tr><td>${text(120)}</td><td>${text(90, 5)}<pre>${say(4, 30)}</pre></td></tr></table>${text(60)}`),
  'numbered lists': page('', `<ol>${list(300)}</ol><ol reversed>${list(200)}</ol>`),
  'newspaper columns': page('.c{columns:3;column-gap:24px}', `<div class="c">${text(200)}</div>${text(40)}`),
  'far things that stand in the view': page('.bar{position:fixed;left:0;right:0;bottom:0;background:#112233;color:#fff;padding:14px}.up{position:absolute;top:120px;right:20px;width:200px;background:#a30;color:#fff;padding:20px}.st{position:sticky;bottom:60px;background:#083;color:#fff;padding:10px}.zero{position:fixed;top:0;right:0;height:0}.zero div{background:#c0c;padding:12px}',
    `<div style="position:relative">${text(200)}<div class="up">Placed at the top</div><section>${text(20)}<div><div class="bar">Cookies?</div></div></section><div class="st">Stays below</div></div><div class="zero"><div>Menu</div></div>`),
  'boxes placed from far blocks': page('.a{position:relative;top:0}.a div,.z div{position:absolute;background:#e80;padding:16px;left:300px}.z{position:relative;height:0}',
    `<main>${text(150)}<div class="a"><p>${say(4)}</p><div style="bottom:5200px">Callout</div></div>${text(12)}<div class="z"><div style="top:-6900px;left:500px">Another</div></div>${text(9)}</main>`),
  'icons from a sheet at the end': page('.i{width:60px;height:60px;fill:#a30}.off{position:absolute;width:0;height:0}.g{fill:url(#ground)}', `<main><p><svg class="i"><use href="#star"/></svg><svg class="i"><use href="#dot"/></svg><svg class="i"><use href="#box"/></svg><svg class="i"><use href="#wave"/></svg><svg class="i"><path fill="url(#fade)" d="M0 0h60v60H0z"/></svg><svg class="i g"><path d="M0 0h60v60H0z"/></svg></p>${text(180)}</main><footer>The end</footer><svg style="display:none"><symbol id="star" viewBox="0 0 10 10"><path d="M5 0l5 10H0z"/></symbol></svg><div><svg class="off"><symbol id="dot" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5"/></symbol></svg></div><svg width="1" height="1"><symbol id="box" viewBox="0 0 10 10"><path d="M1 1h8v8H1z"/></symbol></svg><svg width="90" height="40"><defs><linearGradient id="ground"><stop stop-color="#083"/><stop offset="1" stop-color="#fc0"/></linearGradient></defs><path d="M0 0h90v40H0z"/></svg><svg width="200" height="90"><defs><linearGradient id="fade"><stop stop-color="#a30"/><stop offset="1" stop-color="#06c"/></linearGradient></defs><path id="wave" d="M0 0h60v30H0z"/><path d="M0 40h200v50H0z"/></svg>`),
  'a veil drawn by a far block': page('.m::before{content:"";position:fixed;inset:0 0 auto auto;width:300px;height:200px;background:#e80}', `<main>${text(180)}<div class="m">A window</div></main>`),
  'a panel that scrolls': page('.p{height:460px;overflow:auto;border:1px solid}', `<div class="p" id="p">${text(200)}</div>${text(160)}`),
  'a page without a doctype': page('table{border:1px solid}', `<div><b>Bold</b><div><img alt=""></div>${text(200)}</div>`).replace('<!doctype html>', ''),
};
const only = process.env.ONLY;
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const tab = await ctx.newPage();
  await tab.goto(new URL('/settings.html', sw.url()).href);
  let all = 0, less = 0;
  for (const [name, html] of Object.entries(CASES)) {
    if (only && !name.includes(only)) continue;
    const seen = await tab.evaluate(async ({ html }) => {
      const { createSnapshotter } = await import('/core/dom-snapshot.js');
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:600px;border:0';
      document.body.append(f);
      f.contentDocument.open(); f.contentDocument.write(html); f.contentDocument.close(); // a page given as srcdoc is never in quirks mode
      await new Promise(r => setTimeout(r, 60));
      const whole = createSnapshotter({ host: document }), short = createSnapshotter({ host: document }), doc = f.contentDocument, win = f.contentWindow, out = [];
      const pixels = async svg => {
        const img = new Image();
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        await img.decode();
        const g = new OffscreenCanvas(900, 600).getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        return g.getImageData(0, 0, 900, 600).data;
      };
      const look = async what => {
        const size = { width: 900, height: 600 };
        const all = whole.render(f, { ...size, frame: () => ({ privacy: null, key: null }) }), less = short.render(f, { ...size, cull: true, frame: () => ({ privacy: null, key: null, styles: 0 }) });
        const a = await pixels(all.svg), b = await pixels(less.svg);
        let differ = 0, ink = 0, orange = 0;
        for (let i = 0; i < a.length; i += 4) { if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 6) differ++; if (a[i + 1] < 128) ink++; if (b[i] === 0xee && b[i + 1] === 0x88 && !b[i + 2]) orange++; }
        out.push({ what, differ, ink, orange, all: all.stats.elements, less: less.stats.elements });
      };
      const max = doc.scrollingElement.scrollHeight;
      const placed = [...doc.querySelectorAll('.a div,.z div')].map(e => e.getBoundingClientRect().top - 200);
      for (const y of [0, 90, 599, 2400, max * .6, max, ...placed]) { win.scrollTo(0, y); await look('at ' + Math.round(y)); }
      win.scrollTo(0, 0);
      const panel = doc.querySelector('#p');
      if (panel) for (const y of [700, 1e6]) { panel.scrollTop = y; await look('panel at ' + y); }
      // changes near and far: words, a new block, one taken away, one that moves into the view and back
      const blocks = [...doc.querySelectorAll('p,li')], last = blocks.at(-3), rest = () => new Promise(r => setTimeout(r, 20));
      blocks[1].textContent = 'Changed words'; await rest(); await look('near words changed');
      last.insertAdjacentHTML('afterend', '<p>' + 'More of it. '.repeat(30) + '</p>'); await rest(); await look('more at the end');
      blocks[2].remove(); await rest(); await look('a block less');
      last.style.cssText = 'position:fixed;top:200px;left:300px;width:200px;background:#fc0;margin:0'; await rest(); await look('a far block in the view');
      last.style.cssText = ''; await rest(); await look('and back');
      whole.close(); short.close(); f.remove();
      return out;
    }, { html });
    for (const s of seen) {
      assert.ok(s.ink > 100, `${name}: something is drawn ${s.what}`);
      assert.equal(s.differ, 0, `${name}: the same picture ${s.what}: ${JSON.stringify(s)}`);
    }
    if (/placed from/.test(name)) assert.ok(seen.filter(s => s.orange > 1000).length >= 2, 'the boxes are in the view: ' + JSON.stringify(seen));
    if (/article|ground|float|grid|numbered/.test(name)) assert.ok(seen[0].less < seen[0].all / 2, `${name}: the far end is left out: ${JSON.stringify(seen[0])}`);
    all += seen[0].all; less += seen[0].less;
    console.log(`PASS ${name}: ${seen[0].less} of ${seen[0].all} elements read at the top`);
  }
  // what the person hid stays hidden when a drawing inside it is referred to from the view
  const leaks = only ? [] : await tab.evaluate(async ({ html }) => {
    const { createSnapshotter } = await import('/core/dom-snapshot.js'), f = document.createElement('iframe');
    f.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:600px;border:0';
    f.srcdoc = html;
    document.body.append(f);
    await new Promise(r => { f.onload = r; });
    const snap = createSnapshotter({ host: document }), out = [];
    for (const cull of [false, true]) out.push(snap.render(f, { width: 900, height: 600, cull, frame: () => ({ key: null, privacy: { full: false, ranges: () => [], check: () => [], verify: () => true, masked: el => el.hasAttribute('data-hide') } }) }).svg.includes('Ada'));
    snap.close(); f.remove();
    return out;
  }, { html: page('', `<main><svg width="200" height="40"><use href="#who"/></svg>${text(180)}</main><footer>The end</footer><div data-hide><svg width="1" height="1"><symbol id="who"><text y="20">Ada</text></symbol></svg></div>`) });
  assert.deepEqual(leaks, only ? [] : [false, false], 'a hidden name does not come back with its drawing');
  console.log(`${less} of ${all} elements`);
} finally { await ctx.close(); }
