// Measurable accessibility checks on every page state (run with the mock server from pages.mjs --serve).
//   node tests/e2e/pages-audit.mjs [base=http://127.0.0.1:8787/]
// Reports: text contrast below AA, interactive targets under 24x24 CSS px without a larger label,
// controls without an accessible name, images without alt, heading-level skips, and a keyboard walk
// that checks every focus stop has a visible focus indicator.
import { chromium } from 'playwright';

const BASE = process.argv[2] || 'http://127.0.0.1:8787/';
// Extra args: path@WxH targets (e.g. 'extension/viewer.html?demo=/samples/sample-session.json@1280x800') replace the default list.
const CUSTOM = process.argv.slice(3).map((a) => { const m = a.match(/^(.*)@(\d+)x(\d+)$/); return [m[1], +m[2], +m[3]]; });
const TARGETS = CUSTOM.length ? CUSTOM : [
  ['popup.html?mock=idle', 360, 600], ['popup.html?mock=discarded', 360, 600], ['popup.html?mock=recording', 360, 600], ['popup.html?mock=fresh', 360, 600], ['popup.html?mock=storagefull', 360, 600], ['popup.html?mock=excluded', 360, 600],
  ['library.html?mock=recording', 1280, 800], ['library.html?mock=fresh&welcome=1', 1280, 800], ['library.html?mock=empty', 1280, 800], ['library.html?mock=error', 1280, 800],
  ['settings.html?mock=idle', 1280, 800],
];

function pageAudit() {
  const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[ ,\/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const blend = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
  function bgOf(el) {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      const c = parse(cs.backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
      if (e.tagName === 'DIALOG' && e.open) break;
    }
    let bg = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) bg = blend(layers[i], bg);
    return bg;
  }
  const visible = (el) => { const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' && +cs.opacity > 0.05; };
  const out = { contrast: [], targets: [], names: [], alt: [], headings: [] };
  const seen = new Set();
  for (const el of document.querySelectorAll('body *')) {
    if (!visible(el) || el.closest('.sr-only,[aria-hidden="true"]')) continue;
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own) continue;
    const cs = getComputedStyle(el);
    let o = 1; for (let e = el; e; e = e.parentElement) o *= +getComputedStyle(e).opacity;
    const fg0 = parse(cs.color); const bg = bgOf(el);
    const fg = blend({ ...fg0, a: fg0.a * o }, bg);
    const L1 = lum(fg), L2 = lum(bg);
    const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    const size = parseFloat(cs.fontSize), bold = +cs.fontWeight >= 700;
    const need = size >= 24 || (size >= 18.66 && bold) ? 3 : 4.5;
    const disabled = el.closest(':disabled,[aria-disabled="true"],.is-off');
    if (ratio < need && !disabled) {
      const key = cs.color + '|' + ratio.toFixed(2) + '|' + el.className;
      if (!seen.has(key)) { seen.add(key); out.contrast.push(ratio.toFixed(2) + ':1 ' + el.tagName.toLowerCase() + '.' + String(el.className).split(' ')[0] + ' "' + el.textContent.trim().slice(0, 40) + '"'); }
    }
  }
  for (const el of document.querySelectorAll('button, a[href], input, select, [role="button"], [tabindex="0"]')) {
    if (!visible(el) || el.closest('.sr-only')) continue;
    const r = el.getBoundingClientRect();
    const label = el.closest('label') || (el.id && document.querySelector('label[for="' + el.id + '"]'));
    const lr = label && label.getBoundingClientRect();
    const inline = el.tagName === 'A' && getComputedStyle(el).display === 'inline';
    const stretched = getComputedStyle(el, '::after').position === 'absolute'; // stretched link: its ::after covers the whole card
    if ((r.width < 24 || r.height < 24) && !(lr && lr.width >= 24 && lr.height >= 24) && !inline && !stretched) out.targets.push(el.tagName.toLowerCase() + '.' + String(el.className).split(' ').join('.') + ' ' + Math.round(r.width) + 'x' + Math.round(r.height));
    const name = (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') && document.getElementById(el.getAttribute('aria-labelledby'))?.textContent || el.textContent || el.title || (label && label.textContent) || el.placeholder || '').trim();
    if (!name && el.type !== 'file') out.names.push(el.outerHTML.slice(0, 100));
  }
  for (const img of document.querySelectorAll('img')) if (!img.hasAttribute('alt')) out.alt.push(img.outerHTML.slice(0, 80));
  let last = 0;
  for (const h of document.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    if (!visible(h) && !h.closest('.sr-only')) continue;
    const l = +h.tagName[1];
    if (last && l > last + 1) out.headings.push('h' + last + ' -> h' + l + ' "' + h.textContent.trim().slice(0, 30) + '"');
    last = l;
  }
  return out;
}

const browser = await chromium.launch({ channel: 'chromium' });
let total = 0;
for (const [t, w, h] of TARGETS) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  await page.goto(BASE + t);
  await page.waitForTimeout(CUSTOM.length ? 1500 : 600);
  const r = await page.evaluate(pageAudit);
  // keyboard walk: every focus stop shows an outline or a box-shadow ring
  const noRing = [];
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press('Tab');
    const info = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const show = (e) => { const cs = getComputedStyle(e); return (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || /rgba?\(/.test(cs.boxShadow) && cs.boxShadow !== 'none'; };
      let ok = show(el);
      if (!ok && el.matches('input')) { const sib = el.nextElementSibling; ok = !!sib && show(sib); }
      if (!ok) { const card = el.closest('.sc,.st-pack,.st-q'); ok = !!card && show(card); }
      if (!ok) { const frame = el.querySelector(':scope > .tile-frame'); ok = !!frame && show(frame); } // stage tiles ring their frame
      return { ok, id: el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + '.' + String(el.className).split(' ').slice(0, 2).join('.') + ' ' + (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 24) };
    });
    if (!info) break;
    if (!info.ok) noRing.push(info.id);
  }
  r.focus = [...new Set(noRing)];
  const n = Object.values(r).reduce((a, x) => a + x.length, 0);
  total += n;
  console.log('\n== ' + t + ' @' + w + ' : ' + n + ' issue(s)');
  for (const [k, v] of Object.entries(r)) for (const x of v) console.log('  [' + k + '] ' + x);
  await ctx.close();
}
await browser.close();
console.log('\nTOTAL ' + total);
process.exit(total ? 1 : 0);
