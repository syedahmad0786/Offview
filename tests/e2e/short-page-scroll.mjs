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
  await page.goto(new URL('/settings.html', worker.url()).href);
  const results = await page.evaluate(async () => {
    const { createSnapshotter } = await import('/core/dom-snapshot.js');
    const snap = createSnapshotter({ host: document });
    const frame = document.createElement('iframe');
    frame.style.cssText = 'width:1309px;height:818px;border:0';
    frame.setAttribute('scrolling', 'no');
    frame.srcdoc = `<!doctype html><style>
      body { margin:0; font:13px monospace }
      header { height:54px; background:#195486 }
      aside { position:fixed; top:30px; right:0; width:80px; height:55px; background:#ad360b }
      </style><header></header><aside></aside><main><div>&lt;entry&gt;Trail report&lt;/entry&gt;</div></main>`;
    await new Promise(resolve => { frame.onload = resolve; document.body.append(frame); });
    const doc = frame.contentDocument, win = frame.contentWindow;
    const width = win.innerWidth, height = win.innerHeight;
    const main = doc.querySelector('main'), line = main.firstElementChild;
    const count = Math.floor((height - 46) / Math.max(1, line.getBoundingClientRect().height));
    for (let i = 1; i < count; i++) main.appendChild(line.cloneNode(true));
    doc.querySelector('header').style.height = height + 8 - main.getBoundingClientRect().height + 'px';
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    const g = canvas.getContext('2d', { willReadFrequently: true });
    const rows = [];
    for (const y of [0, 17, 0]) {
      win.scrollTo({ top: y, behavior: 'instant' });
      const shot = snap.render(doc.documentElement, { width, height, key: 'same-page' });
      const img = new Image();
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(shot.svg);
      await img.decode();
      g.drawImage(img, 0, 0);
      const band = (x, rgb) => {
        const pixels = g.getImageData(x, 0, 1, 100).data;
        const count = Array.from({ length: 100 }, (_, i) => rgb.every((v, j) => Math.abs(v - pixels[4 * i + j]) < 3));
        return count.lastIndexOf(true);
      };
      rows.push({ y: win.scrollY, edge: band(420, [25, 84, 134]), fixed: band(width - 20, [173, 54, 11]) });
    }
    return { width, height, scrollHeight: doc.documentElement.scrollHeight, rows };
  });
  console.log(results);
  const [start, moved, back] = results.rows;
  assert.ok(Math.abs(results.scrollHeight - results.height - 8) <= 1);
  assert.ok(moved.y > 1 && moved.y < 18);
  assert.ok(start.edge > 20 && start.fixed > 30);
  assert.equal(moved.fixed, start.fixed);
  assert.ok(Math.abs(start.edge - moved.edge - moved.y) <= 1);
  assert.deepEqual(back, start);
} finally {
  await ctx.close();
}
