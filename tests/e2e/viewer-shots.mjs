// Screenshots every viewer surface for design review, from the demo session (no extension needed).
//   node tests/e2e/viewer-shots.mjs [--out dir] [--only name,name] [--serve port]
// Serves the repo root and opens extension/viewer.html?demo=/samples/sample-session.json.
// Exits non-zero when the page throws or logs a console error.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const OUT = path.resolve(arg('--out', path.join(os.tmpdir(), 'offview-viewer')));
const ONLY = (arg('--only', '') || '').split(',').filter(Boolean);
const SERVE = arg('--serve', '');
fs.mkdirSync(OUT, { recursive: true });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const p = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!p.startsWith(root) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(SERVE ? +SERVE : 0, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + server.address().port;
export const VIEWER = '/extension/viewer.html?demo=/samples/sample-session.json';
if (SERVE) { console.log('serving ' + BASE + VIEWER); await new Promise(() => {}); }

const W = { s1280: { width: 1280, height: 800 }, s1440: { width: 1440, height: 900 } };
const ready = (p) => p.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage, null, { timeout: 20000 });
const step = async (p, i) => { const li = typeof i === 'number' ? p.locator('#log li[data-i]').nth(i) : p.locator('#log li[data-i]', { hasText: i }).first(); await li.click(); await p.waitForTimeout(250); };
const action = async (p, i) => { await step(p, i); await p.keyboard.press('Space'); await p.waitForTimeout(700); await p.keyboard.press('Space'); await p.waitForTimeout(150); };
const both = (name, def) => [{ ...def, name: name + '-1280', viewport: W.s1280 }, { ...def, name: name + '-1440', viewport: W.s1440 }];

const SHOTS = [
  ...both('director', { act: async (p) => { await action(p, /Clicked field/); } }),
  ...both('grid', { act: async (p) => { await p.keyboard.press('g'); await p.waitForTimeout(900); await action(p, /Clicked 445/); } }),
  ...both('timeline-zoom', { act: async (p) => {
    await p.locator('#tlView').focus(); for (let i = 0; i < 3; i++) await p.keyboard.press('+');
    await p.evaluate(() => { const m = window.__abx.model; const d = m.end - m.start; window.__abx.tl.setSelection({ from: m.start + d * 0.2, to: m.start + d * 0.45 }); });
    await p.waitForTimeout(300);
    const box = await p.locator('#tlLanes').boundingBox();
    await p.mouse.move(box.x + box.width * 0.55, box.y + 12); await p.waitForTimeout(900);
  } }),
  { name: 'timeline-hover-1280', viewport: W.s1280, act: async (p) => { const box = await p.locator('#tlLanes').boundingBox(); await p.mouse.move(box.x + box.width * 0.4, box.y + box.height - 8); await p.waitForTimeout(1000); } },
  ...both('steps-search', { act: async (p) => { await p.keyboard.press('/'); await p.keyboard.type('click'); await p.waitForTimeout(300); } }),
  { name: 'steps-bytab-1280', viewport: W.s1280, act: async (p) => { await p.click('#gTab'); await p.waitForTimeout(300); } },
  ...both('export-video', { act: async (p) => { await p.keyboard.press('e'); await p.waitForSelector('#insExport[data-open]'); await p.waitForTimeout(300); } }),
  ...both('export-sop', { act: async (p) => { await p.keyboard.press('e'); await p.waitForSelector('#insExport[data-open]'); await p.click('[data-kind="sop"]'); await p.waitForTimeout(300); } }),
  ...both('cheatsheet', { act: async (p) => { await p.keyboard.press('Shift+?'); await p.waitForTimeout(300); } }),
  { name: 'toast-1280', viewport: W.s1280, act: async (p) => { await p.keyboard.press('b'); await p.waitForTimeout(250); } },
  { name: 'reduced-motion-1280', viewport: W.s1280, motion: 'reduce', act: async (p) => { await action(p, /Clicked field/); } },
  { name: 'focus-walk-1280', viewport: W.s1280, act: async (p) => { for (let i = 0; i < 9; i++) await p.keyboard.press('Tab'); await p.waitForTimeout(200); } },
];

const failures = [];
export async function openViewer(browser, viewport, motion = 'no-preference') {
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1, reducedMotion: motion });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
  await page.goto(BASE + VIEWER);
  await ready(page);
  await page.waitForTimeout(800);
  return { ctx, page, errors };
}

const browser = await chromium.launch({ channel: 'chromium', args: ['--auto-accept-this-tab-capture'] });
for (const def of SHOTS) {
  if (ONLY.length && !ONLY.some((o) => def.name.startsWith(o))) continue;
  try {
    const { ctx, page, errors } = await openViewer(browser, def.viewport, def.motion);
    if (def.act) await def.act(page);
    await page.screenshot({ path: path.join(OUT, def.name + '.png') });
    if (errors.length) failures.push(def.name + ': ' + errors.join(' | '));
    console.log('shot', def.name, errors.length ? 'ERRORS ' + errors.join(' | ') : 'ok');
    await ctx.close();
  } catch (e) { failures.push(def.name + ': ' + e.message.split('\n')[0]); console.log('shot', def.name, 'FAILED', e.message.split('\n')[0]); }
}
// export running overlay: start a short SOP export (auto-accepted tab capture) and shoot it mid-run
if (!ONLY.length || ONLY.some((o) => 'export-running'.startsWith(o))) {
  for (const [name, vp] of [['export-running-1280', W.s1280], ['export-running-1440', W.s1440]]) {
    try {
      const { ctx, page, errors } = await openViewer(browser, vp);
      await page.keyboard.press('e'); await page.waitForSelector('#insExport[data-open]');
      await page.click('[data-kind="video"]');
      // the export runs in its own window (export.html); shoot the viewer (progress card) and that window
      const popP = ctx.waitForEvent('page', { predicate: (w) => w.url().includes('export.html'), timeout: 10000 });
      await page.locator('#insExport .ipx-sum .btn-primary').click();
      const ew = await popP;
      await ew.waitForSelector('.xp', { timeout: 10000 });
      await page.waitForTimeout(2500);
      await page.screenshot({ path: path.join(OUT, name + '.png') });
      await ew.screenshot({ path: path.join(OUT, name + '-window.png') });
      const cancel = ew.locator('.xp [data-cancel]'); if (await cancel.count()) await cancel.click();
      console.log('shot', name, errors.length ? 'ERRORS ' + errors.join(' | ') : 'ok');
      if (errors.length) failures.push(name + ': ' + errors.join(' | '));
      await ctx.close();
    } catch (e) { failures.push(name + ': ' + e.message.split('\n')[0]); console.log('shot', name, 'FAILED', e.message.split('\n')[0]); }
  }
}
await browser.close();
server.close();
console.log('\n' + (failures.length ? failures.length + ' problem(s):\n' + failures.join('\n') : 'all shots clean') + '\nout: ' + OUT);
process.exit(failures.length ? 1 : 0);
