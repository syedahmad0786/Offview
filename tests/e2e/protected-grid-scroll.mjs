import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || path.resolve('extension');
const ctx = await chromium.launchPersistentContext('', {
  channel: 'chromium', viewport: null, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext,
    '--force-device-scale-factor=1.65', '--host-resolver-rules=MAP * ~NOTFOUND'],
});
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  await page.goto(new URL('/library.html', worker.url()).href);
  const results = await page.evaluate(async () => {
    const { createSnapshotter } = await import('/core/dom-snapshot.js');
    const snap = createSnapshotter({ host: document });
    const frame = document.createElement('iframe');
    frame.style.cssText = 'width:1309px;height:818px;border:0';
    document.body.append(frame);
    const canvas = document.createElement('canvas');
    canvas.width = 1309; canvas.height = 818;
    const g = canvas.getContext('2d', { willReadFrequently: true });
    const results = [];
    for (const placement of ['grid-column:editor / editor', 'grid-column:editor;grid-row:body', 'grid-column:-1;grid-row:-1', 'grid-column:1;grid-row:1']) {
      const rows = Array.from({ length: 150 }, (_, i) => `<p>${'Masked note '.repeat(1 + (i * 3) % 6)}</p>`).join('');
      await new Promise(resolve => {
        frame.onload = resolve;
        frame.srcdoc = `<!doctype html><style>
          body { margin:0; overflow:hidden; font:16px/31px Arial }
          section { position:absolute; top:44px; left:270px; width:1039px; height:743px; overflow:auto; display:flex; flex-direction:column }
          main { margin-left:176px; position:relative; width:849px; flex:none; display:grid }
          article { ${placement}; display:flex; flex-direction:column; width:849px; height:5121px }
          header { height:270px; flex:none }
          p { margin:0 }
          </style><section><main><article><header></header><div>${rows}</div></article></main></section>`;
      });
      const doc = frame.contentDocument, panel = doc.querySelector('section');
      const samples = [];
      let prev;
      for (const y of [0, 679, 1358, 2037, 2716, 3395]) {
        panel.scrollTop = y;
        const rect = doc.querySelector('article > div').getBoundingClientRect();
        const { svg } = snap.render(doc.documentElement, { width: 1309, height: 818, privacy: { full: true } });
        if (svg.includes('Masked note')) throw new Error('Unmasked page text');
        const img = new Image();
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
        await img.decode();
        g.drawImage(img, 0, 0);
        const pixels = g.getImageData(446, 96, 520, 590).data;
        let bars = 0, changed = 0;
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] === 216 && pixels[i + 1] === 209 && pixels[i + 2] === 196) bars++;
          if (prev && Math.abs(pixels[i] - prev[i]) > 15) changed++;
        }
        samples.push([Math.round(rect.x), Math.round(rect.y), bars, changed]);
        prev = pixels;
      }
      results.push({ placement, samples });
    }
    return results;
  });
  console.log(JSON.stringify(results));
  for (const { samples } of results) {
    for (const [i, [x, y, bars, changed]] of samples.entries()) {
      assert.deepEqual([x, y], [446, 314 - 679 * i]);
      assert.ok(bars > 1000);
      if (i) assert.ok(changed > 1000);
    }
  }
} finally {
  await ctx.close();
}
