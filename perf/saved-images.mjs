import fs from 'node:fs';
import { gzip } from '../extension/db.js';
import { chromium } from 'playwright';

const pictures = new Map();
const original = JSON.parse(fs.readFileSync(new URL('../samples/sample-session.json', import.meta.url), 'utf8'), (key, value) => {
  if (key !== 'src' || !value.startsWith('data:image/')) return value;
  if (!pictures.has(value)) pictures.set(value, `https://pictures.test/${pictures.size}.svg`);
  return pictures.get(value);
});
const inline = structuredClone(original);
const browser = await chromium.launch({ channel: 'chromium' });
const page = await browser.newPage({ offline: true });
const nodes = [];
function collect(node) {
  if (!node) return;
  const attr = node.attributes;
  if (node.tagName === 'img' && /^https?:/.test(attr.src || '') && !attr.rr_dataURL) nodes.push(attr);
  node.childNodes?.forEach(collect);
}
for (const { events } of inline.chunks) {
  for (const event of events) {
    if (event.type === 2) collect(event.data.node);
    if (event.type === 3 && event.data.source === 0) event.data.adds?.forEach((add) => collect(add.node));
  }
}
try {
  const specs = new Map();
  for (const img of nodes) {
    if (!specs.has(img.src)) specs.set(img.src, {
      width: Math.min(1920, Math.max(1, parseInt(img.width, 10) || 240)),
      height: Math.min(1080, Math.max(1, parseInt(img.height, 10) || 120)),
      seed: [...img.src].reduce((n, c) => (Math.imul(n, 31) + c.charCodeAt(0)) >>> 0, 0),
    });
  }
  const images = await page.evaluate((specs) => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    return specs.map(({ width, height, seed }) => {
      canvas.width = width;
      canvas.height = height;
      const gradient = ctx.createLinearGradient(0, 0, width, height);
      gradient.addColorStop(0, `hsl(${seed % 360} 65% 42%)`);
      gradient.addColorStop(1, `hsl(${(seed >>> 8) % 360} 46% 75%)`);
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#fff';
      ctx.beginPath();
      ctx.arc(width / 2, height / 2, Math.min(width, height) * 0.3, 0, 2 * Math.PI);
      ctx.fill();
      return canvas.toDataURL();
    });
  }, [...specs.values()]);
  const byUrl = new Map([...specs.keys()].map((src, i) => [src, images[i]]));
  for (const img of nodes) img.rr_dataURL = byUrl.get(img.src);
  const measure = async (dump) => {
    const hashes = new Set();
    let payload = 0;
    for (const c of dump.chunks) {
      const { json, blobs } = globalThis.ABX.rec.encodeEvents(c.events, hashes);
      payload += (await gzip(json)).z.byteLength;
      for (const blob of blobs) payload += (await gzip(blob.text)).z.byteLength;
    }
    return { payload, portable: Buffer.byteLength(JSON.stringify(dump)) };
  };
  console.log(`Simulated demo: ${nodes.length} img instances, ${specs.size} distinct offline substitute PNGs`);
  console.log('Images off:', await measure(original));
  console.log('Images on: ', await measure(inline));
} finally {
  await browser.close();
}
