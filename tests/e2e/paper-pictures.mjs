// The app is dark (Graphite); the pictures people keep are light (paper): exported videos and SOP screenshots
// (export.html), pictures and videos drawn for agents (media.html), Library poster frames and the offline HTML file.
// Each of those documents must keep the paper values of the tokens it paints with, and text drawn on paper must
// not take a light ink from a dark page around it. This test fails when a paper document turns dark, or when text
// and its ground come out nearly the same colour.
//   node tests/e2e/paper-pictures.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.OFFVIEW_EXT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png' };

// The offline file is written by handoff/export.js: the tokens from ":root {" on, inside a page whose header holds
// the "offline" mark. The probe below has the same skeleton; these two lines keep it honest.
const handoff = fs.readFileSync(path.join(ext, 'handoff/export.js'), 'utf8');
assert.ok(handoff.includes('<html lang="en" class="studio">') && handoff.includes('<span class="offline">'), 'the offline file still has the skeleton this test probes');
const tokens = fs.readFileSync(path.join(ext, 'ui/tokens.css'), 'utf8');
const OFFLINE = '<!doctype html><html lang="en" class="studio"><meta charset="utf-8"><style>' + tokens.slice(tokens.indexOf(':root {')) +
  '\nbody { background: var(--bg); color: var(--ink); }</style><body><header><span class="offline">Offline replay</span></header><main></main></body></html>';

const server = http.createServer((req, res) => {
  const name = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (name === '/__offline.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(OFFLINE); }
  const file = path.join(ext, name);
  if (!file.startsWith(ext) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  if (file.endsWith('.js')) { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(''); } // styles only: no page script runs
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const base = 'http://127.0.0.1:' + server.address().port + '/';

// In the page: the tokens a picture is painted with, and every piece of probe text against its ground.
const measure = (probe) => {
  const lum = (c) => { const v = c.map((x) => x / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
  const parse = (s) => { const m = s.match(/[\d.]+/g).map(Number); return { rgb: m.slice(0, 3), a: m.length > 3 ? m[3] : 1 }; };
  const over = (top, under) => top.rgb.map((v, i) => v * top.a + under[i] * (1 - top.a));
  const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return +((hi + 0.05) / (lo + 0.05)).toFixed(2); };
  const swatch = document.createElement('i'); document.body.append(swatch);
  const token = (name) => { swatch.style.color = 'var(' + name + ', rgba(1, 2, 3, 0))'; const c = parse(getComputedStyle(swatch).color); return c.a ? c.rgb : null; };
  const t = {}; for (const k of ['--bg', '--raised', '--stage', '--ink', '--ink-2']) t[k] = token(k);
  swatch.remove();
  const box = document.createElement('div'); box.innerHTML = probe; document.body.append(box);
  const texts = [];
  for (const el of box.querySelectorAll('*')) {
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    const cs = getComputedStyle(el); const fg = parse(cs.color); const stack = [];
    for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c.a > 0) { stack.push(c); if (c.a >= 1) break; } }
    let bg = stack.length && stack[stack.length - 1].a >= 1 ? stack.pop().rgb : [255, 255, 255]; // an unpainted page is white
    for (const c of stack.reverse()) bg = over(c, bg);
    texts.push({ text: el.textContent.trim(), ratio: ratio(over(fg, bg), bg), ink: cs.color, ground: bg.map(Math.round).join(',') });
  }
  box.remove();
  return { tokens: t, light: { bg: t['--bg'] && lum(t['--bg']), raised: t['--raised'] && lum(t['--raised']), stage: t['--stage'] && lum(t['--stage']) },
    ink: t['--ink'] && t['--bg'] && ratio(t['--ink'], t['--bg']), ink2: t['--ink-2'] && t['--bg'] && ratio(t['--ink-2'], t['--bg']), texts };
};

// What an export draws: its cover with the heading and a line of status, a title card, a caption and a step bubble.
const EXPORT_PROBE = '<div class="xp" style="position:static"><div class="xp-cover" style="position:static"><div class="xp-card"><div class="xp-head"><h2 id="xpTitle">Exporting video</h2></div>' +
  '<div class="xp-meta"><span class="xp-status num">Frame 12 of 300</span><span class="xp-keep">You can keep working or close Studio.</span></div></div></div>' +
  '<div class="xp-title-card" style="position:static"><span>Recorded with Offview</span><b>Synthetic order</b><p>Three steps on one page</p></div>' +
  '<div class="cap-bar" style="position:static"><span class="cap-n">2</span><span class="cap-t">Clicked Save the order</span></div>' +
  '<div class="ovl" style="position:static"><div class="ovl-bubble" style="position:static"><i></i><span>Clicked Done</span></div></div></div>';
const PLAIN_PROBE = '<p>Text that sets no colour of its own</p>';
// media.html shows one notice on a dark matte while it draws; the notice is a paper card.
const MEDIA_PROBE = '<div class="mn"><p>Offview is drawing protected pictures or a video for an agent.</p></div>';

// document, whether it must be paper, the text to probe in it
const DOCS = [
  ['export.html', true, EXPORT_PROBE],
  ['media.html', true, MEDIA_PROBE],
  ['ui/poster-frame.html', true, ''],
  ['__offline.html', true, PLAIN_PROBE],
  // Studio itself is dark, but an export root placed inside it must still read: paper tokens and a dark ink.
  ['viewer.html', false, EXPORT_PROBE],
];

const browser = await chromium.launch({ channel: 'chromium' });
const failures = [];
const check = (ok, message, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + message + (ok ? '' : ' :: ' + JSON.stringify(detail))); if (!ok) failures.push(message); };
try {
  const page = await browser.newPage();
  for (const [doc, paper, probe] of DOCS) {
    await page.goto(base + doc);
    const m = await page.evaluate(measure, probe);
    if (paper) {
      check(m.light.bg > 0.8 && m.light.raised > 0.8 && m.light.stage > 0.6, doc + ': the page, its cards and the ground behind a recording are light', m.light);
      check(m.ink >= 7 && m.ink2 >= 4.5, doc + ': ink on the page reads (' + m.ink + ':1, second ink ' + m.ink2 + ':1)', m.tokens);
    }
    const faint = m.texts.filter((x) => x.ratio < 3);
    if (probe) check(m.texts.length > 0 && !faint.length, doc + ': no text is nearly the colour of its ground (' + m.texts.length + ' pieces, lowest ' + Math.min(...m.texts.map((x) => x.ratio)) + ':1)', faint.length ? faint : m.texts);
  }
} finally { await browser.close(); server.close(); }
assert.deepEqual(failures, []);
console.log('paper pictures: all checks passed');
