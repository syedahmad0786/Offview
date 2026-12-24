// A long table drawn by the background renderer without its far rows is the same picture as with all of them.
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = path.resolve('extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, ignoreDefaultArgs: ['--hide-scrollbars'],
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--host-resolver-rules=MAP * ~NOTFOUND'] });
const words = 'alpha be gamma delta-epsilon zeta eta theta iota kappa la mu'.split(' ');
const rows = (n, cell = (i, k) => (k ? words[(i * 7 + k * 5) % 11] + (i % 97 === 0 ? ' a much longer value ' + i : '') : 'Row ' + i), attr = () => '') =>
  Array.from({ length: n }, (_, i) => `<tr${attr(i)}>` + Array.from({ length: 5 }, (_, k) => `<td>${cell(i, k)}</td>`).join('') + '</tr>').join('');
const head = '<thead><tr><th>One</th><th>Two</th><th>Three</th><th>Four</th><th>Five</th></tr></thead>';
const page = (css, table, after = '<p>After the table</p>') => `<!doctype html><style>body{font:14px sans-serif;margin:20px}td,th{padding:4px 9px;text-align:left}${css}</style><h1>Orders</h1>${table}${after}`;
const CASES = {
  'columns as wide as their longest word': page('td{border-bottom:1px solid #999}', `<table>${head}<tbody>${rows(900)}</tbody></table>`),
  'shared borders': page('table{border-collapse:collapse}td,th{border:3px solid #38a}', `<table>${head}<tbody>${rows(700)}</tbody></table>`),
  'space between rows': page('table{border-spacing:4px 7px;width:90%}td{background:#def}', `<table>${head}<tbody>${rows(700)}</tbody></table>`),
  'striped, a heading that stays, some rows hidden': page('tr:nth-child(3n){background:#fdb}th{position:sticky;top:0;background:#fff}.off{display:none}', `<table>${head}<tbody>${rows(900, undefined, i => (i % 5 === 2 ? ' class="off"' : ''))}</tbody></table>`),
  'two bodies and a foot': page('tbody+tbody td{color:#a30}', `<table>${head}<tbody>${rows(300)}</tbody><tbody>${rows(400)}</tbody><tfoot><tr><td>Sum</td><td>1</td><td>2</td><td>3</td><td>4</td></tr></tfoot></table>`),
  'inside a scrolling panel': page('#p{height:420px;overflow:auto;border:1px solid}', `<div id="p"><table>${head}<tbody>${rows(800)}</tbody></table></div>`),
  'a panel fixed to the window': page('.f{position:fixed;left:560px;top:8px;width:260px;background:#123;color:#fff;padding:20px}.late.f{top:300px;background:#421}', `<table>${head}<tbody>${rows(700, (i, k) => (i === 350 && k === 2 ? '<div class="f">Details of row 350</div>' : i === 600 && k === 2 ? '<div class="late">Details of row 600</div>' : words[(i + k) % 11]))}</tbody></table>`),
  'cells that are moved to another place': page('.r{position:relative}.a{position:absolute;top:-6000px;left:0;background:#a30;padding:30px}.t{display:inline-block;transform:translateY(-4000px);background:#083;color:#fff;padding:30px}', `<table class="r">${head}<tbody>${rows(700, (i, k) => (i === 500 && k === 1 ? '<div class="r"><div class="a">Placed</div></div>' : i === 400 && k === 3 ? '<span class="t">Moved</span>' : `<span class="r">${words[(i + k) % 11]}</span>`))}</tbody></table>`),
  'numbered rows': page('tbody{counter-reset:n}tbody tr{counter-increment:n}td:first-child::before{content:counter(n) ". "}', `<table>${head}<tbody>${rows(500)}</tbody></table>`),
};
const only = process.env.ONLY;
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const tab = await ctx.newPage();
  await tab.goto(new URL('/settings.html', sw.url()).href);
  for (const [name, html] of Object.entries(CASES)) {
    if (only && !name.includes(only)) continue;
    const { out: seen, moves } = await tab.evaluate(async ({ html }) => {
      const { createSnapshotter } = await import('/core/dom-snapshot.js');
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:600px;border:0';
      f.srcdoc = html;
      document.body.append(f);
      await new Promise(r => { f.onload = r; });
      const snap = createSnapshotter({ host: document }), doc = f.contentDocument, panel = doc.querySelector('#p'), out = [];
      const pixels = async svg => {
        const img = new Image();
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        await img.decode();
        const g = new OffscreenCanvas(900, 600).getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        return g.getImageData(0, 0, 900, 600).data;
      };
      const max = (panel || doc.scrollingElement).scrollHeight;
      for (const y of [0, 130, 599, 601, 4321, max / 2, max - 900, max]) {
        if (panel) panel.scrollTop = y; else f.contentWindow.scrollTo(0, y);
        const size = { width: 900, height: 600, frame: () => ({ privacy: null, key: null }) };
        const all = snap.render(f, size), less = snap.render(f, { ...size, cull: true });
        const a = await pixels(all.svg), b = await pixels(less.svg);
        let differ = 0, ink = 0;
        for (let i = 0; i < a.length; i += 4) { if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 6) differ++; if (a[i + 1] < 128) ink++; }
        out.push({ y: Math.round(y), differ, ink, all: all.stats.elements, less: less.stats.elements });
      }
      // what was found out about the rows is kept with the styles, until a row changes
      const late = doc.querySelector('.late'), moves = [];
      if (late) for (const now of [false, true, false, true]) {
        f.contentWindow.scrollTo(0, 0);
        late.classList.toggle('f', now);
        await new Promise(r => setTimeout(r, 30));
        const size = { width: 900, height: 600, frame: () => ({ privacy: null, key: null, styles: 0 }) };
        const a = await pixels(snap.render(f, size).svg), less = snap.render(f, { ...size, cull: true }), b = await pixels(less.svg);
        let differ = 0, there = 0;
        for (let i = 0; i < a.length; i += 4) { if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 6) differ++; if (a[i] === 0x44 && a[i + 1] === 0x22 && a[i + 2] === 0x11) there++; }
        moves.push({ now, differ, there, less: less.stats.elements });
      }
      snap.close(); f.remove();
      return { out, moves };
    }, { html });
    for (const s of seen) {
      assert.ok(s.ink > 200, `${name}: something is drawn at ${s.y}`);
      assert.equal(s.differ, 0, `${name}: the same picture at ${s.y}`);
      if (name === 'numbered rows') assert.ok(s.less >= s.all - 1, 'numbered rows are all kept, and only the line after the table can be left out: ' + s.less + ' of ' + s.all);
      else assert.ok(s.less < s.all / 2, `${name}: far rows are left out at ${s.y}: ${s.less} of ${s.all}`);
    }
    for (const m of moves) assert.ok(m.differ === 0 && m.there > 3000 === m.now, `${name}: a panel that comes and goes: ${JSON.stringify(m)}`);
    if (name === 'a panel fixed to the window') assert.equal(moves.length, 4);
    console.log('PASS ' + name);
  }
} finally { await ctx.close(); }
