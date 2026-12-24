// Studio's timeline, in Chromium on the sample recording. The ruler's labels and
// ticks follow the zoom level (core/ruler.js) and never collide; Ctrl/⌘ + wheel zooms at the pointer and Shift + wheel
// pans, with a hint at the right of the transport; the +/-/F keys and buttons still zoom and fit. Step markers are
// packed (core/tick-pack.js) so no two overlap, and hovering one previews its own step text, time and frame. The steps
// pane leaves out "Switched to this tab" rows and its count is the rows a person reads.
//   node tests/e2e/studio-timeline.mjs [outDir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { blockedReplayAsset } from './export-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const out = process.argv[2] ? path.resolve(process.argv[2]) : '';
if (out) fs.mkdirSync(out, { recursive: true });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const f = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/extension/viewer.html?demo=/samples/sample-session.json`;
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); };
const errors = [];
const b = await chromium.launch({ channel: 'chromium' });

// The ruler's labels (their text boxes, measured) and the gaps between their lines; the step markers' boxes per lane.
const rulerState = (p) => p.evaluate(() => {
  const spans = [...document.querySelectorAll('#tlRuler span')];
  const boxes = spans.map((s) => { const r = document.createRange(); r.selectNodeContents(s); const t = r.getBoundingClientRect(); return { line: s.getBoundingClientRect().left, left: t.left, right: t.right, text: s.textContent }; });
  let overlaps = 0, minGap = Infinity;
  for (let i = 1; i < boxes.length; i++) { if (boxes[i].left < boxes[i - 1].right + 2) overlaps++; minGap = Math.min(minGap, boxes[i].line - boxes[i - 1].line); }
  const span = window.__abx.tl.span;
  return { labels: boxes.length, ticks: document.querySelectorAll('#tlRuler i').length, overlaps, minGap: Number.isFinite(minGap) ? +minGap.toFixed(1) : null, span: Math.round(span), first: boxes[0]?.text, last: boxes.at(-1)?.text };
});
const markerState = (p) => p.evaluate(() => {
  let overlaps = 0, markers = 0, moved = 0;
  const pairs = [];
  for (const lane of document.querySelectorAll('#tlLanes .tl-lane')) {
    const rs = [...lane.querySelectorAll('.mk[data-i]')].map((m) => ({ i: m.dataset.i, ...m.getBoundingClientRect().toJSON() })).sort((a, b) => a.left - b.left);
    markers += rs.length;
    moved += lane.querySelectorAll('.mk.moved').length;
    for (let k = 1; k < rs.length; k++) if (rs[k].left < rs[k - 1].right - 0.01) { overlaps++; pairs.push([rs[k - 1].i, rs[k].i, +(rs[k - 1].right - rs[k].left).toFixed(2)]); }
  }
  return { markers, moved, overlaps, pairs: pairs.slice(0, 5) };
});

for (const [w, h] of [[1600, 1000], [1280, 800]]) {
  const p = await b.newPage({ viewport: { width: w, height: h } });
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|net::/.test(m.text()) && !blockedReplayAsset(m.text())) errors.push(m.text()); });
  await p.goto(url);
  await p.waitForFunction(() => window.__abx?.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
  await p.waitForTimeout(600);
  const at = ` at ${w}x${h}`;

  // ---------- the hint ----------
  const hint = await p.evaluate(() => {
    const el = document.querySelector('#tlHint'), r = el.getBoundingClientRect(), z = document.querySelector('#zoomOut').getBoundingClientRect(), tr = document.querySelector('#trail').closest('label').getBoundingClientRect();
    return { text: el.textContent, visible: r.width > 0 && getComputedStyle(el).display !== 'none', right: r.right, zoom: z.left, after: r.left >= tr.right };
  });
  check('the transport shows "Ctrl + wheel to zoom" at its right, before the zoom buttons' + at, hint.visible && hint.text === 'Ctrl + wheel to zoom' && hint.right <= hint.zoom && hint.after, hint);

  // ---------- ruler: fit, then three zoom levels (the + button), collapsed and with tab lanes ----------
  const rulers = [];
  rulers.push({ at: 'fit', ...(await rulerState(p)) });
  for (const clicks of [2, 2, 3]) {
    for (let i = 0; i < clicks; i++) await p.click('#zoomIn');
    rulers.push({ at: 'zoom', ...(await rulerState(p)) });
  }
  check('ruler labels never overlap and stand at least 120 px apart, at fit and 3 zoom levels' + at, rulers.every((r) => r.labels >= 2 && r.overlaps === 0 && r.minGap >= 119.5), rulers);
  check('ruler ticks subdivide the labels at every level' + at, rulers.every((r) => r.ticks >= r.labels), rulers.map((r) => [r.span, r.labels, r.ticks]));
  check('the deepest zoom labels tenths of a second' + at, /\.\d$/.test(rulers.at(-1).first + rulers.at(-1).last) || rulers.at(-1).span < 10000, rulers.at(-1));

  // ---------- keys and buttons still zoom and fit ----------
  await p.click('#zoomFit');
  const fitSpan = await p.evaluate(() => window.__abx.tl.span);
  const total = await p.evaluate(() => window.__abx.model.end - window.__abx.model.start);
  await p.locator('#tlView').focus();
  await p.keyboard.press('+');
  const plusSpan = await p.evaluate(() => window.__abx.tl.span);
  await p.keyboard.press('-');
  const minusSpan = await p.evaluate(() => window.__abx.tl.span);
  await p.keyboard.press('+'); await p.keyboard.press('f');
  const fSpan = await p.evaluate(() => window.__abx.tl.span);
  check('the Fit button, +, - and F still zoom and fit' + at, Math.abs(fitSpan - total) < 1 && plusSpan < fitSpan && minusSpan > plusSpan && Math.abs(fSpan - total) < 1, { fitSpan, plusSpan, minusSpan, fSpan });

  // ---------- Ctrl + wheel at the pointer ----------
  if (await p.locator('#tlToggle').getAttribute('aria-expanded') === 'false') { await p.click('#tlToggle'); await p.waitForTimeout(400); }
  const view = await p.locator('#tlView').boundingBox();
  const drift = [];
  for (const [frac, dy] of [[0.4, -120], [0.4, -240], [0.7, -100], [0.25, 120], [0.55, -360]]) {
    const px = view.x + view.width * frac, py = view.y + 40;
    await p.mouse.move(px, py);
    const t = await p.evaluate((x) => window.__abx.tl.t(x - document.querySelector('#tlView').getBoundingClientRect().left), px);
    const before = await p.evaluate(() => window.__abx.tl.span);
    await p.keyboard.down('Control');
    await p.mouse.wheel(0, dy);
    await p.keyboard.up('Control');
    await p.waitForTimeout(60);
    const after = await p.evaluate((tt) => ({ x: window.__abx.tl.x(tt) + document.querySelector('#tlView').getBoundingClientRect().left, span: window.__abx.tl.span }), t);
    drift.push({ frac, dy, before: Math.round(before), after: Math.round(after.span), drift: +Math.abs(after.x - px).toFixed(3) });
  }
  check('Ctrl + wheel zooms and keeps the time under the pointer within 1 px' + at, drift.every((d) => d.drift <= 1 && d.after !== d.before) && drift[0].after < drift[0].before && drift[3].after > drift[3].before, drift);
  const pageZoom = await p.evaluate(() => Math.round(window.visualViewport.scale * 100) / 100);
  check('Ctrl + wheel does not zoom the page' + at, pageZoom === 1, pageZoom);

  // ---------- Shift + wheel pans ----------
  const v0 = await p.evaluate(() => ({ v0: window.__abx.tl.v0, span: window.__abx.tl.span }));
  await p.mouse.move(view.x + view.width / 2, view.y + 40);
  await p.keyboard.down('Shift');
  await p.mouse.wheel(0, 200);
  await p.keyboard.up('Shift');
  await p.waitForTimeout(60);
  const v1 = await p.evaluate(() => ({ v0: window.__abx.tl.v0, span: window.__abx.tl.span }));
  await p.keyboard.down('Shift');
  await p.mouse.wheel(0, -100);
  await p.keyboard.up('Shift');
  await p.waitForTimeout(60);
  const v2 = await p.evaluate(() => ({ v0: window.__abx.tl.v0, span: window.__abx.tl.span }));
  check('Shift + wheel pans the zoomed timeline both ways and keeps the zoom' + at, v1.v0 > v0.v0 && v2.v0 < v1.v0 && Math.abs(v1.span - v0.span) < 1 && Math.abs(v2.span - v0.span) < 1, { v0, v1, v2 });

  // ---------- a click on the ruler jumps there, a drag selects ----------
  await p.click('#zoomFit');
  const bar = await p.locator('#tlRuler').boundingBox();
  const where = () => p.evaluate(() => { const { T, model: m, tl } = window.__abx; return { at: (T - m.start) / (m.end - m.start), sel: tl.sel && [(tl.sel.from - m.start) / (m.end - m.start), (tl.sel.to - m.start) / (m.end - m.start)] }; });
  const jumps = [];
  for (const f of [0.6, 0.25]) {
    await p.mouse.move(bar.x + bar.width * f, bar.y + 10);
    await p.mouse.down();
    await p.mouse.move(bar.x + bar.width * f + 2, bar.y + 10); // a hand is never quite still
    await p.mouse.up();
    jumps.push({ f, ...(await where()) });
  }
  check('a click on the ruler jumps to that time and selects nothing' + at, jumps.every((j) => Math.abs(j.at - j.f) < 0.005 && !j.sel), jumps);
  await p.mouse.move(bar.x + bar.width * 0.4, bar.y + 10);
  await p.mouse.down();
  await p.mouse.move(bar.x + bar.width * 0.7, bar.y + 10, { steps: 4 });
  await p.mouse.up();
  const dragged = await where();
  check('a drag on the ruler still selects a range and does not jump' + at, dragged.sel && Math.abs(dragged.sel[0] - 0.4) < 0.005 && Math.abs(dragged.sel[1] - 0.7) < 0.005 && Math.abs(dragged.at - 0.25) < 0.005, dragged);
  await p.evaluate(() => window.__abx.tl.setSelection(null));

  // ---------- step markers never overlap ----------
  const marks = [];
  await p.click('#zoomFit');
  marks.push({ at: 'fit lanes', ...(await markerState(p)) });
  for (let i = 0; i < 3; i++) { await p.click('#zoomIn'); marks.push({ at: 'zoom ' + (i + 1), ...(await markerState(p)) }); }
  await p.click('#zoomFit');
  await p.click('#tlToggle'); await p.waitForTimeout(300);
  marks.push({ at: 'fit collapsed', ...(await markerState(p)) });
  check('no two step markers overlap in any lane, at fit (lanes and collapsed) and 3 zoom levels' + at, marks.every((m) => m.markers > 0 && m.overlaps === 0), marks);
  if (out) await p.locator('#tl').screenshot({ path: path.join(out, `timeline-${w}x${h}-fit-collapsed.png`) });
  await p.click('#tlToggle'); await p.waitForTimeout(300);
  if (out) await p.locator('#tl').screenshot({ path: path.join(out, `timeline-${w}x${h}-fit-lanes.png`) });

  // ---------- hovering a marker previews its step: text, time and frame ----------
  const pick = await p.evaluate(() => {
    const mk = document.querySelector('#tlLanes .tl-lane[data-tab] .mk.moved[data-i]') || document.querySelector('#tlLanes .tl-lane[data-tab] .mk[data-i]');
    const r = mk.getBoundingClientRect();
    return { i: Number(mk.dataset.i), moved: mk.classList.contains('moved'), x: r.left + r.width / 2, y: r.top + r.height / 2, label: mk.getAttribute('aria-label') };
  });
  await p.mouse.move(pick.x, pick.y - 30);
  await p.mouse.move(pick.x, pick.y, { steps: 3 });
  await p.waitForTimeout(900);
  const pv = await p.evaluate((i) => {
    const box = document.querySelector('#tlPreview'), m = window.__abx.model, s = m.steps[i];
    const ms = s.ts - m.start, sec = Math.floor(ms / 1000);
    return { hidden: box.hidden, t: box.querySelector('.pv-t').textContent, s: box.querySelector('.pv-s').textContent, want: Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'), frame: getComputedStyle(box.querySelector('.pv-screen')).display !== 'none' && !!box.querySelector('.pv-screen iframe, .pv-screen canvas') };
  }, pick.i);
  const labelText = pick.label.replace(/ at \d+:\d\d(:\d\d)?$/, '');
  check('hovering a step marker shows its step text' + at, !pv.hidden && pv.s.length > 0 && pv.s === labelText, { pick, pv });
  check('the hover shows the step\'s own time and frame (a packed marker too)' + at, pv.t === pv.want && pv.frame, { moved: pick.moved, t: pv.t, want: pv.want, frame: pv.frame });
  if (out && w === 1600) await p.screenshot({ path: path.join(out, `timeline-${w}x${h}-marker-hover.png`) });
  await p.mouse.move(5, 5);

  // a marker in the collapsed All tabs lane previews its step's frame too
  await p.click('#tlToggle'); await p.waitForTimeout(300);
  const one = await p.evaluate(() => { const mk = document.querySelector('#tlLanes .tl-lane.all-row .mk[data-i]'); const r = mk.getBoundingClientRect(); return { i: Number(mk.dataset.i), x: r.left + r.width / 2, y: r.top + r.height / 2, label: mk.getAttribute('aria-label') }; });
  await p.mouse.move(one.x, one.y - 20); await p.mouse.move(one.x, one.y, { steps: 3 });
  await p.waitForTimeout(900);
  const pv2 = await p.evaluate(() => { const box = document.querySelector('#tlPreview'); return { hidden: box.hidden, s: box.querySelector('.pv-s').textContent, frame: getComputedStyle(box.querySelector('.pv-screen')).display !== 'none' }; });
  check('in the collapsed All tabs lane, hovering a marker shows its step text and frame' + at, !pv2.hidden && pv2.s === one.label.replace(/ at \d+:\d\d(:\d\d)?$/, '') && pv2.frame, { one, pv2 });
  await p.mouse.move(5, 5);

  // zoomed screenshots, with lanes
  await p.click('#tlToggle'); await p.waitForTimeout(300);
  for (let i = 0; i < 4; i++) await p.click('#zoomIn');
  if (out) await p.locator('#tl').screenshot({ path: path.join(out, `timeline-${w}x${h}-zoomed-lanes.png`) });
  await p.click('#zoomFit');

  // ---------- the steps pane ----------
  const log = await p.evaluate(async () => {
    const { isMinorStep } = await import('/extension/core/session.js');
    const m = window.__abx.model;
    const rows = [...document.querySelectorAll('#log li[data-i]')];
    const major = m.steps.filter((s) => !isMinorStep(s)).length;
    return {
      switched: rows.filter((li) => /Switched to this tab/.test(li.textContent)).length,
      focusRows: rows.filter((li) => m.steps[Number(li.dataset.i)].kind === 'focus').length,
      focusSteps: m.steps.filter((s) => s.kind === 'focus').length,
      rows: rows.length, counted: rows.filter((li) => !li.classList.contains('minor')).length,
      count: document.querySelector('#stepCount').textContent, major, meta: document.querySelector('#meta').textContent,
    };
  });
  check('the steps pane has no "Switched to this tab" rows (the recording has some)' + at, log.switched === 0 && log.focusRows === 0 && log.focusSteps > 0, log);
  check('the Steps count is the counted rows a person reads, and the header\'s step count' + at, log.count === '· ' + log.counted && log.counted === log.major && log.meta.includes(log.major + ' steps'), log);
  // the current row stays on the last listed step when the playhead sits on a tab switch
  const cur = await p.evaluate(async () => {
    const m = window.__abx.model, i = m.steps.findIndex((s) => s.kind === 'focus' && m.steps.indexOf(s) > 0);
    window.__abx.tl.cb.onSeek(m.steps[i].ts, false);
    await new Promise((r) => setTimeout(r, 200));
    const li = document.querySelector('#log li.cur');
    let want = i; while (want >= 0 && m.steps[want].kind === 'focus') want--;
    return { at: i, cur: li ? Number(li.dataset.i) : null, want };
  });
  check('on a tab switch the step list keeps the step before it current' + at, cur.cur === cur.want, cur);
  if (out) await p.screenshot({ path: path.join(out, `studio-${w}x${h}.png`) });
  await p.close();
}

check('no page errors', errors.length === 0, errors);
await b.close(); server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
