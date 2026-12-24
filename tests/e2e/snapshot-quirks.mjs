// A page without a doctype, drawn by the background renderer, stands where the browser puts it: margins that quirks mode
// ignores are ignored in the picture too, and those the page sets are kept.
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = path.resolve('extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--host-resolver-rules=MAP * ~NOTFOUND'] });
const mark = '<b style="display:block;width:90px;height:30px;background:#e80"></b>';
const CASES = {
  'a heading first in a page without margins': `<title>t</title><body style="margin:0;font:32px sans-serif"><h1>Page</h1>${mark}<p>After</p>${mark}`,
  'a heading inside blocks': `<body style="margin:0"><div><section><h2>Page</h2></section></div>${mark}<ul><li>One</ul>${mark}`,
  'a margin the page set': `<style>h1{margin:40px 0 10px}</style><body style="margin:0"><h1>Page</h1>${mark}`,
  'text before the heading': `<body>Hello<h1>Page</h1>${mark}`,
  'cells': `<body><table border=1><tr><td><p>One</p></td><td><h3>Two</h3><p>Three</p></td><td>${mark}</td></tr></table>${mark}`,
  'a page with a border': `<body style="margin:0;border:6px solid;padding:5px"><p>First</p>${mark}<form><p>In a form</p></form>${mark}`,
  'a list first': `<body><ul><li>One<li>Two</ul>${mark}<blockquote>Said</blockquote>${mark}`,
  'an image and a table first': `<body><img alt="" style="width:40px;height:20px"><h1>Page</h1><table><tr><th><h4>Head</h4></th></tr></table>${mark}`,
};
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker'), tab = await ctx.newPage();
  await tab.goto(new URL('/settings.html', sw.url()).href);
  for (const [name, body] of Object.entries(CASES)) for (const doctype of ['', '<!doctype html>']) {
    const [page, picture, mode] = await tab.evaluate(async html => {
      const { createSnapshotter } = await import('/core/dom-snapshot.js'), f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:600px;border:0';
      document.body.append(f);
      // a page given as srcdoc is never in quirks mode
      f.contentDocument.open(); f.contentDocument.write(html); f.contentDocument.close();
      await new Promise(r => setTimeout(r, 60));
      const snap = createSnapshotter({ host: document }), img = new Image();
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(snap.render(f, { width: 900, height: 600, frame: () => ({ privacy: null, key: null }) }).svg);
      await img.decode();
      const g = new OffscreenCanvas(900, 600).getContext('2d');
      g.drawImage(img, 0, 0);
      const { data } = g.getImageData(0, 0, 900, 600), rows = [];
      for (let y = 0, on = false; y < 600; y++) {
        let there = false;
        for (let x = 0; x < 900 && !there; x += 3) { const i = (y * 900 + x) * 4; there = data[i] === 0xee && data[i + 1] === 0x88 && !data[i + 2]; }
        if (there && !on) rows.push(y);
        on = there;
      }
      const real = [...f.contentDocument.querySelectorAll('b')].map(b => Math.round(b.getBoundingClientRect().top));
      const mode = f.contentDocument.compatMode;
      snap.close(); f.remove();
      return [real, rows, mode];
    }, doctype + body);
    assert.equal(mode, doctype ? 'CSS1Compat' : 'BackCompat');
    assert.equal(picture.length, page.length, `${name}: ${JSON.stringify([page, picture])}`);
    page.forEach((y, i) => assert.ok(Math.abs(y - picture[i]) <= 1, `${name}${doctype ? '' : ', without a doctype'}: a mark at ${picture[i]} instead of ${y}`));
  }
  console.log('PASS ' + Object.keys(CASES).length + ' pages stand where the browser puts them, with and without a doctype');
} finally { await ctx.close(); }
