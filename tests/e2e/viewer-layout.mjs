// Viewer layout at Windows-style display scaling, in the unpacked extension (real chrome.storage), on a 29-tab
// demo session (tests/e2e/many-tabs.mjs). For each screen size and scale: header, stage, filmstrip, timeline and
// steps panel inside the window and not overlapping, the main replay frame at least STAGE_MIN of the window height,
// every filmstrip item one height on one baseline, no toolbar overflow, and with the tab lanes shown the last lane
// reachable inside the window. Then: timeline and filmstrip collapse/resize by keyboard and by drag, remembered
// across a reload. Screenshots of three sizes with the timeline collapsed and expanded.
//   node tests/e2e/viewer-layout.mjs [outDir]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { blockedReplayAsset } from './export-lib.mjs';
import { manyTabsSession } from './many-tabs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-layout'));
fs.mkdirSync(out, { recursive: true });
const sessionFile = manyTabsSession(path.join(os.tmpdir(), 'abx-many-tabs.json'), { active: 9, idle: 20 });

// The main replay frame's share of the window height. the test bar (round 3, item 8): at least 60% at his window
// sizes; the same bar holds at every Windows scaling below with the default layout (compact timeline and strip).
const STAGE_MIN = 0.6;
// [label, CSS viewport = physical / scale, device scale factor]
const SIZES = [
  ['3840x2160@150%', 2560, 1440, 1.5], ['3840x2160@200%', 1920, 1080, 2],
  ['2560x1440@100%', 2560, 1440, 1], ['2560x1440@125%', 2048, 1152, 1.25],
  ['1920x1080@100%', 1920, 1080, 1], ['1920x1080@125%', 1536, 864, 1.25],
  ['Tovan 2040x1220@1.65', 2040, 1220, 1.65], ['Tovan 2244x1342@1.5', 2244, 1342, 1.5],
];
const SHOTS = new Set(['1920x1080@100%', '2560x1440@125%', '3840x2160@150%', 'Tovan 2040x1220@1.65']);

const server = http.createServer((req, res) => {
  if (new URL(req.url, 'http://x').pathname !== '/session.json') { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  fs.createReadStream(sessionFile).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const DEMO = `http://127.0.0.1:${server.address().port}/session.json`;

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`); };
const errors = [];

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-layout-prof-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: null,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--window-size=2600,1500'],
});
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const VIEWER = `chrome-extension://${extId}/viewer.html?demo=${encodeURIComponent(DEMO)}`;
await new Promise((r) => setTimeout(r, 800));
for (const p of ctx.pages()) if (p.url().includes('library.html')) await p.close();

// Screenshots through CDP: Playwright's page.screenshot resets the emulated device scale factor.
async function shot(p, file) {
  const s = p.__cdp;
  const { data } = await s.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
}

async function open(w, h, dsf) {
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|favicon/.test(m.text()) && !blockedReplayAsset(m.text())) errors.push(m.text()); });
  const s = await ctx.newCDPSession(p);
  await s.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: dsf, mobile: false });
  p.__cdp = s;
  await p.goto(VIEWER);
  await p.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && document.querySelector('.tile.is-main'), null, { timeout: 60000 });
  await p.waitForTimeout(1500);
  return p;
}

// Bounding boxes of the viewer's regions and the strip items, measured in the page.
const measure = (p) => p.evaluate(() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height, r: b.right, b: b.bottom }; };
  const vis = (el) => el && getComputedStyle(el).visibility !== 'hidden' && getComputedStyle(el).display !== 'none';
  const strip = [...document.querySelectorAll('.tile.is-thumb:not(.is-hidden), .st-idle')].filter(vis).map((el) => ({ kind: el.classList.contains('st-idle') ? 'idle' : el.classList.contains('is-card') ? 'card' : 'thumb', ...r(el) }))
    .filter((b) => b.r > 0 && b.x < innerWidth);
  const over = (el) => el ? Math.max(0, el.scrollWidth - el.clientWidth) : 0;
  const tlBody = document.getElementById('tlBody');
  const lanes = [...document.querySelectorAll('#tlLanes .tl-lane')];
  return {
    vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio,
    header: r(document.querySelector('header.vb')), stage: r(document.getElementById('stage')), main: r(document.querySelector('.tile.is-main')),
    timeline: r(document.getElementById('tl')), steps: r(document.querySelector('aside.steps')), stripBar: vis(document.querySelector('.st-stripbar')) ? r(document.querySelector('.st-stripbar')) : null,
    strip, overflow: { header: over(document.querySelector('header.vb')), tlBar: over(document.querySelector('.tl-bar')), stepsHead: over(document.querySelector('.steps-head')), stepsTools: over(document.querySelector('.steps-tools')) },
    tlBody: r(tlBody), lastLane: r(lanes[lanes.length - 1]), lastLabel: r([...document.querySelectorAll('#tlLabels .tl-lab')].pop()), lanes: lanes.length,
  };
});
const inter = (a, b) => (a && b ? Math.max(0, Math.min(a.r, b.r) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.b, b.b) - Math.max(a.y, b.y)) : 0);
const inside = (a, m) => a && a.x >= -0.5 && a.y >= -0.5 && a.r <= m.vw + 0.5 && a.b <= m.vh + 0.5;
const f1 = (x) => Math.round(x * 10) / 10;

function checkLayout(tag, m, { expanded }) {
  const regions = { header: m.header, stage: m.stage, timeline: m.timeline, steps: m.steps };
  const outside = Object.entries(regions).filter(([, b]) => !inside(b, m)).map(([k]) => k);
  check(`${tag}: header, stage, timeline, steps inside the window`, !outside.length, outside.length ? 'outside: ' + outside.join(', ') : `${m.vw}x${m.vh} @${m.dpr}`);
  const names = Object.keys(regions), overlaps = [];
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) { const a = inter(regions[names[i]], regions[names[j]]); if (a > 1) overlaps.push(`${names[i]}/${names[j]} ${Math.round(a)} px²`); }
  check(`${tag}: no two regions overlap`, !overlaps.length, overlaps.join(', '));
  const inStage = (b) => b && b.x >= m.stage.x - 0.5 && b.y >= m.stage.y - 0.5 && b.r <= m.stage.r + 0.5 && b.b <= m.stage.b + 0.5;
  const stripItems = m.strip.filter((s) => s.r > m.stage.x && s.x < m.stage.r);
  const stripOverMain = stripItems.filter((s) => inter(s, m.main) > 1).length + (inter(m.stripBar, m.main) > 1 ? 1 : 0);
  check(`${tag}: main frame and filmstrip inside the stage, not overlapping`, inStage(m.main) && (!m.stripBar || inStage(m.stripBar)) && stripOverMain === 0, `main ${f1(m.main.w)}x${f1(m.main.h)}, ${stripItems.length} strip items, ${stripOverMain} over the main frame`);
  if (!expanded) check(`${tag}: main frame >= ${STAGE_MIN * 100}% of the window height`, m.main.h / m.vh >= STAGE_MIN, `${f1(m.main.h)} of ${m.vh} px = ${(m.main.h / m.vh * 100).toFixed(1)}% (stage element ${(m.stage.h / m.vh * 100).toFixed(1)}%, main frame area ${(m.main.w * m.main.h / (m.vw * m.vh) * 100).toFixed(1)}% of the window)`);
  if (stripItems.length) {
    const hs = stripItems.map((s) => s.h), ys = stripItems.map((s) => s.y);
    const kinds = [...new Set(stripItems.map((s) => s.kind))].join('/');
    check(`${tag}: filmstrip items share one height and one baseline`, Math.max(...hs) - Math.min(...hs) <= 1 && Math.max(...ys) - Math.min(...ys) <= 1, `${stripItems.length} items (${kinds}), heights ${f1(Math.min(...hs))}-${f1(Math.max(...hs))}, tops ${f1(Math.min(...ys))}-${f1(Math.max(...ys))}`);
  }
  const ov = Object.entries(m.overflow).filter(([, v]) => v > 0);
  check(`${tag}: no toolbar overflows its box`, !ov.length, ov.map(([k, v]) => `${k} +${v}px`).join(', '));
  if (expanded) check(`${tag}: lanes shown, last lane reachable inside the window`, m.lastLane && m.lastLane.b <= m.tlBody.b + 0.5 && m.lastLane.b <= m.vh + 0.5 && m.lastLabel && m.lastLabel.b <= m.tlBody.b + 0.5, `${m.lanes} lanes, last lane bottom ${m.lastLane && f1(m.lastLane.b)}, lanes box bottom ${f1(m.tlBody.b)}, window ${m.vh}`);
}

// The header fits every window from 1280 px up, with a long recording name, the tab-accounting badge and extra
// header actions (another lane's buttons): no sideways scroll; labels turn into icons first.
// The documented minimum, 1280x720, with the 29-tab recording: every header and panel control is clickable at its
// centre (hit-testing, not only boxes), and nothing scrolls sideways.
{
  const p = await open(1280, 720, 1);
  for (const mode of ['director', 'grid']) {
  if (mode === 'grid') { await p.click('#mGrid'); await p.waitForTimeout(1500); }
  // a real recording's long name (the reviewer's fixture): it must truncate, not widen the page
  await p.evaluate(() => { const n = document.getElementById('name'); n.value = 'Client onboarding for the Northwind renewal with finance, legal and the regional sales team, second pass'; n.dispatchEvent(new Event('input', { bubbles: true })); });
  await p.waitForTimeout(200);
  const r = await p.evaluate(() => {
    const ids = ['export', 'copySop', 'tlToggle', 'mDirector', 'mGrid', 'blur', 'cmdkOpen', 'stepSearch'];
    const res = {};
    for (const id of ids) {
      const el = document.getElementById(id);
      if (!el) { res[id] = 'missing'; continue; }
      const b = el.getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      res[id] = hit && (hit === el || el.contains(hit)) ? 'ok' : `miss (${Math.round(b.left + b.width / 2)},${Math.round(b.top + b.height / 2)})`;
    }
    return { res, doc: document.documentElement.scrollWidth, vw: document.documentElement.clientWidth, body: Math.round(document.body.getBoundingClientRect().width) };
  });
  const miss = Object.entries(r.res).filter(([, v]) => v !== 'ok');
  check(`1280x720, 29 tabs, ${mode}: Export, Copy SOP, Tab lanes, Director/Grid, Blur, Commands (the shortcut sheet moved into it) and step search clickable at their centres; no sideways scroll`,
    !miss.length && r.doc <= r.vw, `doc ${r.doc} / window ${r.vw}, body ${r.body}${miss.length ? ', ' + miss.map(([k, v]) => k + ' ' + v).join(', ') : ''}`);
  await shot(p, path.join(out, `viewer-1280x720-${mode}.png`));
  }
  await p.close();
}
for (const w of [1280, 1366, 1440, 1480, 1536, 1920]) {
  const p = await open(w, w === 1280 ? 720 : 860, 1);
  const r = await p.evaluate(async () => {
    const hd = document.querySelector('header.vb');
    const name = document.getElementById('name');
    name.value = 'Quarterly client onboarding walkthrough for the Northwind renewal, second attempt with the finance team';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    const acc = document.getElementById('accounting');
    acc.classList.remove('hidden'); acc.textContent = '12 tabs frozen · 3 closed';
    const extra = document.createElement('button');
    extra.className = 'btn btn-ghost'; extra.innerHTML = '<span class="lbl">Screen capture</span>';
    hd.querySelector('.shell-actions').prepend(extra);
    await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    const vw = document.documentElement.clientWidth, b = hd.getBoundingClientRect();
    const out = [...hd.querySelectorAll('button, a, input')].filter((e) => { const r = e.getBoundingClientRect(); return r.width && (r.left < -0.5 || r.right > vw + 0.5); }).map((e) => e.id || e.className);
    const boxes = [...hd.querySelectorAll('.shell-lead a, .shell-ctx > *, .shell-actions > *')].map((e) => ({ e, r: e.getBoundingClientRect() })).filter((x) => x.r.width > 1 && getComputedStyle(x.e).visibility !== 'hidden');
    const overlaps = [];
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i].r, c = boxes[j].r;
      if (boxes[i].e.contains(boxes[j].e) || boxes[j].e.contains(boxes[i].e)) continue;
      if (boxes[j].e.id === 'blurMenu' && boxes[i].e.id === 'blur') continue; // one split button by design
      const ix = Math.min(a.right, c.right) - Math.max(a.left, c.left), iy = Math.min(a.bottom, c.bottom) - Math.max(a.top, c.top);
      if (ix > 1 && iy > 1) overlaps.push((boxes[i].e.id || boxes[i].e.className) + '/' + (boxes[j].e.id || boxes[j].e.className));
    }
    const nameW = name.getBoundingClientRect().width;
    return { vw, doc: document.documentElement.scrollWidth, hd: Math.round(b.width), right: Math.round(b.right), fit: hd.dataset.fit, out, overlaps, name: Math.round(nameW), export: !!document.getElementById('export').getBoundingClientRect().width };
  });
  check(`header at ${w} px (long name, accounting badge, one extra action): no sideways scroll, every control inside the window`,
    r.doc <= r.vw && r.right <= r.vw && !r.out.length && r.export, `doc ${r.doc} / window ${r.vw}, header ${r.hd}, fit level ${r.fit}${r.out.length ? ', outside: ' + r.out.join(',') : ''}`);
  check(`header at ${w} px: no two header items overlap, the name keeps at least 12 characters of room`, !r.overlaps.length && r.name >= 90, `name ${r.name} px${r.overlaps.length ? ', overlaps: ' + r.overlaps.join(', ') : ''}`);
  if (w === 1280 || w === 1480) await shot(p, path.join(out, `viewer-header-${w}.png`));
  await p.close();
}

for (const [label, w, h, dsf] of SIZES) {
  const p = await open(w, h, dsf);
  await p.evaluate(() => chrome.storage.local.remove('abxViewer'));
  await p.reload();
  await p.waitForFunction(() => window.__abx && window.__abx.stage && document.querySelector('.tile.is-main'), null, { timeout: 60000 });
  await p.waitForTimeout(1500);
  const m = await measure(p);
  checkLayout(label, m, { expanded: false });
  const slug = label.replace(/[^\w@.]+/g, '-').replace(/%/g, 'pct');
  if (SHOTS.has(label)) await shot(p, path.join(out, `viewer-${slug}-timeline-collapsed.png`));
  const strip = p.locator('.st-strip-toggle');
  check(`${label}: filmstrip starts folded on a fresh layout`, await strip.getAttribute('aria-expanded') === 'false' && !m.strip.length);
  await strip.click();
  await p.waitForSelector('.tile.is-thumb:not(.is-hidden)');
  checkLayout(label + ' filmstrip opened', await measure(p), { expanded: false });
  // tab lanes on demand, idle group opened, scrolled to the end
  await p.click('#tlToggle');
  await p.waitForTimeout(300);
  const grp = p.locator('#tlLabels .grp-row');
  if (await grp.count()) await grp.click();
  await p.evaluate(() => { const b = document.getElementById('tlBody'); b.scrollTop = b.scrollHeight; });
  await p.waitForTimeout(400);
  const m2 = await measure(p);
  checkLayout(label + ' lanes shown', m2, { expanded: true });
  if (SHOTS.has(label)) await shot(p, path.join(out, `viewer-${slug}-timeline-expanded.png`));
  await p.close();
}

// Collapse and resize, by keyboard and by drag, remembered across a reload (chrome.storage.local, abxViewer.layout).
{
  const p = await open(2040, 1220, 1.65);
  await p.evaluate(() => chrome.storage.local.remove('abxViewer'));
  await p.reload();
  await p.waitForFunction(() => window.__abx && window.__abx.stage && document.querySelector('.tile.is-main'), null, { timeout: 60000 });
  await p.waitForTimeout(800);
  const h0 = await p.evaluate(() => document.getElementById('tlBody').getBoundingClientRect().height);
  // keyboard: focus the timeline grip, Enter shows the lanes, ArrowUp twice grows them
  await p.focus('#tlGrip'); await p.keyboard.press('Enter'); await p.keyboard.press('ArrowUp'); await p.keyboard.press('ArrowUp');
  const kb = await p.evaluate(() => ({ open: window.__abx.layout.tlOpen, h: document.getElementById('tlBody').getBoundingClientRect().height, aria: document.getElementById('tlGrip').getAttribute('aria-valuetext') }));
  check('timeline grip: Enter shows the lanes, ArrowUp grows them', kb.open && kb.h > h0 + 40, `collapsed ${f1(h0)} px -> ${f1(kb.h)} px (${kb.aria})`);
  // drag the timeline grip up by 120 px
  const g = await p.locator('#tlGrip').boundingBox();
  await p.mouse.move(g.x + g.width / 2, g.y + g.height / 2); await p.mouse.down();
  await p.mouse.move(g.x + g.width / 2, g.y + g.height / 2 - 60, { steps: 4 }); await p.mouse.move(g.x + g.width / 2, g.y + g.height / 2 - 120, { steps: 4 }); await p.mouse.up();
  const dragged = await p.evaluate(() => document.getElementById('tlBody').getBoundingClientRect().height);
  check('timeline grip: drag resizes the lanes', Math.abs(dragged - (kb.h + 120)) <= 6, `${f1(kb.h)} -> ${f1(dragged)} px for a 120 px drag`);
  await p.click('.st-strip-toggle');
  await p.waitForSelector('.tile.is-thumb:not(.is-hidden)');
  // filmstrip: keyboard shrink, then drag up, then collapse with its button
  const th0 = await p.evaluate(() => window.__abx.stage.stripTh);
  await p.focus('.st-grip'); await p.keyboard.press('ArrowUp'); await p.keyboard.press('ArrowUp'); await p.keyboard.press('ArrowDown');
  await p.waitForTimeout(200);
  const th1 = await p.evaluate(() => window.__abx.stage.stripTh);
  check('filmstrip grip: arrow keys resize the cards (Up twice, Down once: +8 px)', th1 === th0 + 8, `${th0} -> ${th1} px`);
  const sg = await p.locator('.st-grip').boundingBox();
  await p.mouse.move(sg.x + sg.width / 2, sg.y + sg.height / 2); await p.mouse.down();
  await p.mouse.move(sg.x + sg.width / 2, sg.y + sg.height / 2 - 40, { steps: 5 }); await p.mouse.up();
  await p.waitForTimeout(200);
  const th2 = await p.evaluate(() => window.__abx.stage.stripTh);
  check('filmstrip grip: drag makes the cards taller', Math.abs(th2 - (th1 + 40)) <= 3, `${th1} -> ${th2} px for a 40 px drag`);
  const mainBefore = await p.evaluate(() => document.querySelector('.tile.is-main').getBoundingClientRect().height);
  await p.click('.st-strip-toggle');
  await p.waitForTimeout(400);
  const col = await p.evaluate(() => ({ open: window.__abx.stage.strip.open, thumbs: [...document.querySelectorAll('.tile.is-thumb:not(.is-hidden)')].length, main: document.querySelector('.tile.is-main').getBoundingClientRect().height, label: document.querySelector('.st-strip-toggle').textContent }));
  check('filmstrip: collapse hides the cards and gives the room to the main frame', !col.open && col.thumbs === 0 && col.main > mainBefore, `thumbs ${col.thumbs}, main ${f1(mainBefore)} -> ${f1(col.main)} px, button "${col.label}"`);
  const before = await p.evaluate(() => ({ ...window.__abx.layout, tlBody: Math.round(document.getElementById('tlBody').getBoundingClientRect().height) }));
  const stored = await p.evaluate(async () => (await chrome.storage.local.get('abxViewer')).abxViewer.layout);
  await p.reload();
  await p.waitForFunction(() => window.__abx && window.__abx.stage && document.querySelector('.tile.is-main'), null, { timeout: 60000 });
  await p.waitForTimeout(800);
  const after = await p.evaluate(() => ({ ...window.__abx.layout, tlBody: Math.round(document.getElementById('tlBody').getBoundingClientRect().height), thumbs: [...document.querySelectorAll('.tile.is-thumb:not(.is-hidden)')].length }));
  check('layout remembered across a reload (chrome.storage.local abxViewer.layout)', after.tlOpen === before.tlOpen && after.tlH === before.tlH && after.tlBody === before.tlBody && after.stripOpen === false && after.stripH === before.stripH && after.thumbs === 0,
    `stored ${JSON.stringify(stored)}; after reload ${JSON.stringify(after)}`);
  await shot(p, path.join(out, 'viewer-Tovan-2040x1220-resized-strip-collapsed.png'));
  // the T key toggles the lanes
  await p.focus('#log'); await p.keyboard.press('t');
  const t = await p.evaluate(() => window.__abx.layout.tlOpen);
  check('T toggles the tab lanes', t === !after.tlOpen, `tlOpen ${after.tlOpen} -> ${t}`);
  await p.close();
}

check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
fs.writeFileSync(path.join(out, 'layout-results.json'), JSON.stringify({ results, errors }, null, 1));
await ctx.close();
server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
