// A drawn page has the fonts of its own site, as the recording holds them: words are as wide as on the page and lines
// break where they did. Two pages can use one name for different fonts. And a sheet the page switched off stays off.
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = path.resolve('extension');
const ctx = await chromium.launchPersistentContext('', {
  channel: 'chromium', headless: true,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--host-resolver-rules=MAP * ~NOTFOUND'],
});
try {
  await ctx.route(/^https?:/, route => route.abort());
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  await page.goto(new URL('/settings.html', sw.url()).href);
  const fonts = await page.evaluate(async () => {
    const { createSnapshotter } = await import('/core/dom-snapshot.js');
    const data = async name => {
      const blob = await (await fetch('/ui/fonts/' + name)).blob();
      return new Promise(r => { const f = new FileReader(); f.onload = () => r(f.result.replace(/^data:[^;]*/, 'data:font/woff2')); f.readAsDataURL(blob); });
    };
    const root = document.createElement('section');
    root.style.cssText = 'width:900px;height:200px';
    document.body.append(root);
    const add = async (src) => {
      const f = document.createElement('iframe');
      f.style.cssText = 'display:block;width:900px;height:100px;border:0';
      root.append(f);
      f.contentDocument.write('<!doctype html><style>@font-face{font-family:Site;src:url("' + src + '") format("woff2");size-adjust:90%}@font-face{font-family:Site;src:url("") format("woff2");unicode-range:U+400-4FF}' +
        'body{margin:0;font:30px Site,serif}</style><div><section><span>illicit illumination</span></section></div>');
      f.contentDocument.close();
      return f;
    };
    const frames = [await add(await data('JetBrainsMono-Regular.woff2')), await add(await data('InstrumentSans-Variable.woff2'))];
    const snap = createSnapshotter({ host: document });
    const draw = () => snap.render(root, { width: 900, height: 200, frame: () => ({ privacy: null, key: 'same', scroll: { x: 0, y: 0 } }) });
    for (const f of frames) await f.contentDocument.fonts.load('30px Site');
    const shot = draw(), again = draw();
    const img = new Image();
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(shot.svg);
    await img.decode();
    const c = new OffscreenCanvas(900, 200), g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const ink = top => { const { data: d } = g.getImageData(0, top, 900, 100); let right = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 100 && d[i + 3] > 100) right = Math.max(right, i / 4 % 900); return right; };
    const out = { names: [...new Set(shot.svg.match(/page\d+-\d+/g))].length, faces: shot.svg.match(/@font-face/g).length, adjusted: shot.svg.includes('size-adjust:90%'),
      live: frames.map(f => f.contentDocument.querySelector('span').getBoundingClientRect().width), drawn: [ink(0), ink(100)], same: JSON.stringify(shot.pieces) === JSON.stringify(again.pieces) };
    // the same page with its styles kept, whose font is there only from the second picture on
    const [f] = frames, d = f.contentDocument, late = createSnapshotter({ host: document }), fresh = createSnapshotter({ host: document });
    const kept = s => s.render(f, { width: 900, height: 100, frame: () => ({ privacy: null, key: 'same', styles: 0, scroll: { x: 0, y: 0 } }) }).svg.replace(/page\d+-/g, 'page-');
    Object.defineProperty(d, 'fonts', { configurable: true, value: Object.assign([{ family: 'Site', status: 'unloaded' }], { size: 1 }) });
    const before = kept(late);
    delete d.fonts;
    const after = kept(late), whole = kept(fresh);
    out.late = [before.includes('page-'), (after.match(/page-0/g) || []).length, (whole.match(/page-0/g) || []).length];
    late.close(); fresh.close();
    snap.close();
    root.remove();
    return out;
  });
  assert.equal(fonts.names, 2, 'one name, two fonts: ' + JSON.stringify(fonts));
  assert.equal(fonts.faces, 2, 'only the faces the recording holds');
  assert.ok(fonts.adjusted && fonts.same, 'with their own settings, and an unchanged page is the same picture');
  assert.ok(Math.abs(fonts.live[0] - fonts.live[1]) > 60, 'the two fonts differ: ' + fonts.live);
  fonts.live.forEach((width, i) => assert.ok(Math.abs(width - fonts.drawn[i]) < 6, 'each page in its own font: ' + JSON.stringify(fonts)));

  assert.deepEqual([fonts.late[0], fonts.late[1] > 1, fonts.late[1]], [false, true, fonts.late[2]], 'a font that comes late is used from then on: ' + fonts.late);

  const sheets = await page.evaluate(async () => {
    const { holdScheme } = await import('/stage/replay-scheme.js');
    const iframe = document.createElement('iframe'), on = {};
    document.body.append(iframe);
    const doc = iframe.contentDocument;
    doc.head.innerHTML = '<style>body{color:rgb(1,1,1)}</style><style id="dark" disabled>body{color:rgb(2,2,2)}</style>';
    holdScheme({ iframe, on: (name, fn) => { on[name] = fn; } }, []);
    const colour = async () => { await new Promise(r => setTimeout(r)); return getComputedStyle(doc.body).color; };
    on['fullsnapshot-rebuilded']({ timestamp: 1 });
    const seen = [await colour()], dark = doc.querySelector('#dark');
    dark.removeAttribute('disabled'); seen.push(await colour());
    dark.setAttribute('media', ''); dark.setAttribute('disabled', ''); seen.push(await colour());
    dark.textContent = 'body{color:rgb(3,3,3)}'; seen.push(await colour());
    return seen;
  });
  assert.deepEqual(sheets, ['rgb(1, 1, 1)', 'rgb(2, 2, 2)', 'rgb(1, 1, 1)', 'rgb(1, 1, 1)']);
  console.log('PASS: a drawn page has its own fonts, and a sheet the page switched off stays off');
} finally {
  await ctx.close();
}
