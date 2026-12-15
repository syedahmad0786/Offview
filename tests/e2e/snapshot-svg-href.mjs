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
  const result = await page.evaluate(async () => {
    const { createSnapshotter } = await import('/core/dom-snapshot.js');
    const snap = createSnapshotter({ host: document });
    const root = document.createElement('section');
    const gif = 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=';
    root.innerHTML = `<svg width="240" height="120" xmlns:xlink="http://www.w3.org/1999/xlink">
      <defs><rect id="modern" width="60" height="60" fill="green"/><rect id="old" width="60" height="60" fill="red"/></defs>
      <use href="#modern" xlink:href="#old"/><use x="60" xlink:href="#old" href="#modern"/>
      <use x="120" xlink:href="#old"/><use x="180" href="#modern"/>
      <image href="${gif}" xlink:href="${gif}"/><image xlink:href="${gif}" href="${gif}"/>
      <a href="https://blocked.invalid" xlink:href="#old"/><a xlink:href="https://blocked.invalid"/>
      <a href="" xlink:href="#old"/><a href="${gif}"/>
    </svg><svg style="display:none"><symbol id="sprite"><use xlink:href="#old" href="#modern"/></symbol></svg>`;
    document.body.append(root);
    const { svg } = snap.render(root, { width: 240, height: 120 });
    snap.close();
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    const hrefs = tag => [...doc.querySelectorAll(tag)].map(el => el.getAttribute('href'));
    return { valid: !doc.querySelector('parsererror'), legacy: svg.includes('xlink:href'), uses: hrefs('use'),
      images: hrefs('image').map(href => href === gif), links: hrefs('a'), external: svg.includes('blocked.invalid') };
  });
  assert.equal(result.valid, true, 'the complete picture must remain valid XML');
  assert.equal(result.legacy, false);
  assert.deepEqual(result.uses, ['#modern', '#modern', '#old', '#modern', '#modern']);
  assert.deepEqual(result.images, [true, true]);
  assert.deepEqual(result.links, [null, null, null, null]);
  assert.equal(result.external, false);
  console.log('PASS: both SVG attribute orders, single links, inline images, hidden sprites and rejected URLs');
} finally {
  await ctx.close();
}
