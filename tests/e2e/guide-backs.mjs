// Export SOP of a page with `backface-visibility: hidden` inside a part transparent element. Chrome 159 and 160 die when
// such a page is drawn into a canvas, and Studio with it (extension/stage/replay-backs.js). The same in a shadow root, and with a page's own !important.
// A step on a page that has only begun to load has no picture, and the other steps keep theirs.
// A flip card shows its front, and after its turn its back.
//   node tests/e2e/guide-backs.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { root, savedViewer } from './export-lib.mjs';

const ext = process.env.ABX_EXT || path.join(root, 'extension'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guide-backs-'));
const start = 1765000000000, url = 'https://example.test/cards', HIDDEN = 'backface-visibility:hidden;', FULL = 'position:absolute;inset:0;';
let id = 10;
const el = (tagName, style, childNodes = [], more = {}) => ({ type: 2, id: id++, tagName, attributes: style ? { style } : {}, childNodes, ...more });
const text = textContent => ({ type: 3, id: id++, textContent });
const trap = () => el('section', '', [el('div', 'opacity:.5', [el('p', HIDDEN, [text('Fades in')])]), el('div', 'opacity:.5', [{ ...el('p', '', [text('Heavier')]), attributes: { class: 'heavy' } }])]);
const heavy = () => ({ ...el('style', ''), attributes: { _cssText: '.heavy { backface-visibility: hidden !important; }' } });
const card = el('div', FULL + 'transform-style:preserve-3d', [el('div', FULL + HIDDEN + 'background:#e00000'), el('div', FULL + HIDDEN + 'background:#0000e0;transform:rotateY(180deg)')]);
const host = el('div', '', [{ ...heavy(), isShadow: true }, { ...trap(), isShadow: true }], { isShadowHost: true });
const node = { type: 0, id: 1, childNodes: [el('html', '', [el('head', '', [heavy()]), el('body', 'margin:0;background:#fff', [
  trap(), host, el('div', 'position:absolute;left:400px;top:100px;width:600px;height:500px;perspective:1000px', [card])])])] };
const events = [
  { type: 4, timestamp: start, data: { href: url, width: 1280, height: 720 } },
  { type: 2, timestamp: start + 1, data: { node, initialOffset: { left: 0, top: 0 } } },
  { type: 3, timestamp: start + 5010, data: { source: 0, texts: [], adds: [], removes: [], attributes: [{ id: card.id, attributes: { style: FULL + 'transform-style:preserve-3d;transform:rotateY(180deg)' } }] } },
  { type: 4, timestamp: start + 7000, data: { href: url + '/next', width: 1280, height: 720 } },
  { type: 2, timestamp: start + 7001, data: { node: { type: 0, id: 800, childNodes: [{ type: 2, id: 801, tagName: 'html', attributes: {}, childNodes: [{ type: 2, id: 802, tagName: 'head', attributes: {}, childNodes: [] }] }] }, initialOffset: { left: 0, top: 0 } } },
  { type: 5, timestamp: start + 9000, data: { tag: 'abx-tick', payload: {} } },
];
const dump = { format: 'afr-session', version: 2, session: { id: 'guide-backs', name: 'Cards', startedAt: start, endedAt: start + 10000, settings: {} },
  tabs: [{ tabId: 1, url, title: 'Cards' }], chunks: [{ tabId: 1, pageId: 'doc', t0: start, t1: start + 10000, events }],
  steps: [...[1000, 5000].map((at, i) => ({ tabId: 1, ts: start + at, kind: 'click', verb: 'Clicked', target: ['Look', 'Turn'][i], url })), { tabId: 1, ts: start + 7000, kind: 'nav', url: url + '/next', title: 'Next' }] };

const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1600,1000'] });
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage(), viewer = await savedViewer(ctx, sw, dump);
  const crashed = new Promise((_, fail) => page.on('crash', () => fail(new Error('Studio crashed'))));
  crashed.catch(() => {});
  await page.goto(viewer);
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: 60000 });
  await page.click('#export');
  await page.click('[data-kind="sop"]');
  const saved = page.waitForEvent('download', { timeout: 60000 });
  await page.click('#insExport [data-go]');
  const zip = path.join(dir, 'sop.zip');
  await (await Promise.race([saved, crashed])).saveAs(zip);
  execFileSync('unzip', ['-q', zip, '-d', dir]);
  const files = fs.readdirSync(path.join(dir, 'images')).sort();
  assert.equal(files.length, 2);
  assert.match(fs.readFileSync(path.join(dir, 'sop.md'), 'utf8'), /cards\/next|Next/, 'the step without a picture is in the guide');
  const share = file => {
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(dir, 'images', file), '-vf', 'scale=320:180:flags=neighbor', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']), n = { red: 0, blue: 0 };
    for (let i = 0; i < raw.length; i += 3) { if (raw[i] > 180 && raw[i + 1] < 60 && raw[i + 2] < 60) n.red++; else if (raw[i + 2] > 180 && raw[i] < 60 && raw[i + 1] < 60) n.blue++; }
    return n;
  };
  const [front, back] = files.map(share);
  if (process.env.KEEP) console.log(dir, front, back);
  assert.ok(front.red > 4000 && front.blue < 50, 'the front of the card: ' + JSON.stringify(front));
  assert.ok(back.blue > 4000 && back.red < 50, 'and after its turn the back: ' + JSON.stringify(back));
  console.log('PASS Export SOP of a page that kills Chrome when it is drawn; a flip card shows the right side; a page without a body only costs its own picture');
} finally {
  await ctx.close().catch(() => {});
  if (!process.env.KEEP) fs.rmSync(dir, { recursive: true, force: true });
}
