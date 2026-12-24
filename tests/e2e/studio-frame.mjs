// Studio's export frame, in Chromium on the sample recording. While a person watches, the
// page keeps its full size (the bar: at least 60% of the window height). The frame turns on by itself while the
// inspector's Export or Style tab is open, following their shape and captions, and back off when it closes; the header's
// 16:9 | 9:16 control and the command menu turn it on for good (remembered). Inside it, the main page, its site
// header and the captions bar sit where an export composition (the same Stage in export layout, 1920x1080 or
// 1080x1920) puts them, times the preview's scale, within 1.5 preview px.
//   node tests/e2e/studio-frame.mjs [outDir]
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
const p = await b.newPage({ viewport: { width: 1600, height: 1000 } });
p.on('pageerror', (e) => errors.push(e.message));
p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|net::/.test(m.text()) && !blockedReplayAsset(m.text())) errors.push(m.text()); });
const ready = () => p.waitForFunction(() => window.__abx?.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });

// The preview's main page, header and captions bar against an export composition of the same recording at the same
// time with the same tab on screen: the largest difference, in preview pixels (rounding to whole pixels allows ~1).
const parity = () => p.evaluate(async () => {
  const st = window.__abx.stage, fb = st.frameBox;
  if (!fb) return { error: 'no frame' };
  const { exportFrameLayout, FRAME_FORMATS } = await import('/extension/core/export-frame.js');
  const fmt = st.o.frame.format, F = FRAME_FORMATS[fmt];
  const host = document.createElement('div');
  Object.assign(host.style, { position: 'fixed', left: '-5000px', top: '0', width: F.W + 'px', height: F.H + 'px' });
  document.body.appendChild(host);
  const es = new st.constructor(host, window.__abx.model, { layout: 'export', format: fmt, captions: !!st.o.frame.captions, unit: F.unit, showStrip: false, reduced: false, settings: st.o.settings, textHtml: st.o.textHtml, step: true, keep: 2, cardAfterMs: 0, camera: st.o.camera, trail: st.o.trail });
  es.setPinned(st.mainId);
  es.seek(window.__abx.T);
  // the export's replayer must have the page's size, and the 9:16 camera framing settles over a few frames (its
  // band changes the page's aspect, which changes the plan), so draw until both are steady, as an export does
  const pt = st.tiles.get(st.mainId);
  let last = null, steady = 0;
  for (let i = 0; i < 80 && steady < 4; i++) {
    es.frame(window.__abx.T);
    const et = es.tiles.get(st.mainId);
    const key = et.vw + 'x' + et.vh + ':' + (et.band || 0);
    steady = et.vw === pt.vw && et.vh === pt.vh && key === last ? steady + 1 : 0;
    last = key;
    await new Promise((r) => setTimeout(r, 50));
  }
  const rect = (el) => ({ x: new DOMMatrix(getComputedStyle(el).transform).m41, y: new DOMMatrix(getComputedStyle(el).transform).m42, w: parseFloat(el.style.width), h: parseFloat(el.style.height) });
  const pm = rect(st.tiles.get(st.mainId).el), em = rect(es.tiles.get(st.mainId).el);
  const k = fb.scale;
  const d = (a, b2) => Math.abs(a - b2) * k; // in preview pixels
  const ph = { x: parseFloat(st.head.style.left), y: parseFloat(st.head.style.top) }, eh = { x: parseFloat(es.head.style.left), y: parseFloat(es.head.style.top) };
  const res = {
    scale: +k.toFixed(4), format: fmt,
    main: Math.max(d((pm.x - fb.x) / k, em.x), d((pm.y - fb.y) / k, em.y), d(pm.w / k, em.w), d(pm.h / k, em.h)),
    head: Math.max(d((ph.x - fb.x) / k, eh.x), d((ph.y - fb.y) / k, eh.y)),
    cap: st.cap && es.cap ? Math.max(d((parseFloat(st.cap.style.top) - fb.y) / k, F.H - parseFloat(es.cap.style.height)), d(parseFloat(st.cap.style.height) / k, parseFloat(es.cap.style.height)), d(parseFloat(st.cap.style.fontSize) / k, parseFloat(es.cap.style.fontSize))) : (!st.cap && !es.cap ? 0 : 999),
    aspect: +(fb.w / fb.h).toFixed(4), expect: +(F.W / F.H).toFixed(4),
    band: d(st.tiles.get(st.mainId).band || 0, (es.tiles.get(st.mainId).band || 0) * k) / k,
    rail: st.chatRail && es.chatRail ? (() => { const r = st.chatRail.el.style, e = es.chatRail.el.style; return Math.max(d((parseFloat(r.left) - fb.x) / k, parseFloat(e.left)), d((parseFloat(r.top) - fb.y) / k, parseFloat(e.top)), d(parseFloat(r.width) / k, parseFloat(e.width)), d(parseFloat(r.height) / k, parseFloat(e.height)), d(parseFloat(r.fontSize) / k, parseFloat(e.fontSize))); })() : (!st.chatRail && !es.chatRail ? 0 : 999),
    geometry: exportFrameLayout(F.W, F.H, { vertical: fmt === '9x16', captions: !!st.o.frame.captions, unit: F.unit, src: { w: 1, h: 1 } }).pad,
  };
  es.destroy?.();
  host.remove();
  return res;
});

const framed = () => p.evaluate(() => document.querySelector('#stage').classList.contains('st-framed'));
const pageShare = () => p.evaluate(() => document.querySelector('.tile.is-main').getBoundingClientRect().height / innerHeight);

await p.goto(url);
await ready();
for (const k of ['.', '.', '.']) await p.keyboard.press(k);
await p.waitForTimeout(800);
check('watching: no export frame; the page keeps its full size', !(await framed()) && await pageShare() >= 0.6, { share: +(await pageShare()).toFixed(3) });

// ---------- automatic: while Export is open ----------
await p.click('#export');
await p.waitForSelector('#insExport[data-open]');
await p.waitForTimeout(500);
const p16 = await parity();
check('opening Export frames the stage as the video (16:9)', await framed() && p16.format === '16x9', p16);
check('16:9: page, site header and captions bar sit where a 1920x1080 export puts them (within 1.5 preview px)', p16.aspect === p16.expect && p16.main <= 1.5 && p16.head <= 1.5 && p16.cap <= 1.5 && p16.band <= 1.5, p16);
const note = await p.evaluate(() => { const n = document.querySelector('.st-frame-note'); const r = n?.getBoundingClientRect(); const c = document.querySelector('.st-canvas').getBoundingClientRect(); return { text: n?.textContent, visible: !!r && r.height > 0, below: r && r.top >= c.bottom - 1 }; });
check('"What you see is what exports" under the frame', note.visible && note.below && /^What you see is what exports/.test(note.text), note);
if (out) await p.screenshot({ path: path.join(out, 'frame-export-open-16x9-1600.png') });
await p.click('#insExport [data-fmt="9x16"]');
await p.waitForTimeout(600);
const p916 = await parity();
check('choosing Vertical in the Export tab reframes the stage behind it as 1080x1920, same geometry as the export', p916.format === '9x16' && p916.aspect === p916.expect && p916.main <= 1.5 && p916.head <= 1.5 && p916.cap <= 1.5 && p916.band <= 1.5, p916);
if (out) await p.screenshot({ path: path.join(out, 'frame-export-open-9x16-1600.png') });
const capLabel = () => p.evaluate(() => document.querySelector('#stage .cap-s')?.textContent ?? null);
check('vertical: the captions bar drops the tab name, as the 1080x1920 export does', await capLabel() === '', { label: await capLabel() });
await p.click('#insTabStyle');
await p.waitForTimeout(300);
check('the Style tab keeps the export frame on (9:16)', await framed() && (await parity()).format === '9x16');
await p.locator('#insStyle input[data-opt="camera"]').evaluate((i) => i.click());
await p.locator('#insStyle input[data-opt="trail"]').evaluate((i) => i.click());
await p.waitForTimeout(300);
check('the Style tab\'s Camera zoom and Cursor trail switches change the preview at once, and are the transport\'s Camera and Trail', await p.evaluate(() => window.__abx.stage.o.camera === false && window.__abx.stage.o.trail === false && !document.querySelector('#camera').checked && !document.querySelector('#trail').checked && window.__abx.prefs.export?.camera === false && window.__abx.prefs.export?.trail === false));
await p.locator('#insStyle input[data-opt="captions"]').evaluate((i) => i.click());
await p.waitForTimeout(500);
const pNoCap = await parity();
check('turning Captions bar off in the Style tab takes it off the preview; the page still sits where the export puts it', !(await p.evaluate(() => !!window.__abx.stage.cap)) && pNoCap.main <= 1.5 && pNoCap.head <= 1.5 && pNoCap.cap === 0 && pNoCap.band <= 1.5, pNoCap);
await p.click('#insTabExport');
await p.waitForTimeout(300);
check('back on the Export tab, its choices are kept (Vertical) and the frame stays on', await framed() && await p.evaluate(() => document.querySelector('#insExport [data-fmt][aria-checked="true"]')?.dataset.fmt) === '9x16');
await p.keyboard.press('Escape');
await p.waitForFunction(() => !document.querySelector('#insExport[data-open]'));
await p.waitForTimeout(500);
check('Escape closes the Export tab back to Steps; the Style switches are saved settings, so camera and trail stay off', await p.evaluate(() => document.querySelector('#inspector').dataset.tab === 'steps' && window.__abx.stage.o.camera === false && window.__abx.stage.o.trail === false && !document.querySelector('#camera').checked));
await p.locator('#camera').evaluate((i) => i.click());
await p.locator('#trail').evaluate((i) => i.click());
await p.waitForTimeout(200);
check('the transport\'s Camera and Trail switches turn the Style tab\'s back on', await p.evaluate(() => document.querySelector('#insStyle input[data-opt="camera"]').checked && document.querySelector('#insStyle input[data-opt="trail"]').checked && window.__abx.stage.o.camera === true));
await p.click('#insTabStyle');
await p.locator('#insStyle input[data-opt="captions"]').evaluate((i) => i.click());
await p.click('#insTabSteps');
await p.waitForTimeout(500);
check('closing Export goes back to the full-size page', !(await framed()) && await pageShare() >= 0.6, { share: +(await pageShare()).toFixed(3) });

// ---------- a recording with a conversation: the export's conversation panel is in the preview too ----------
await p.evaluate(() => {
  const m = window.__abx.model, t0 = m.playStart || m.start;
  m.chat = [{ tabId: 0, ts: t0 + 1000, kind: 'chat', role: 'person', intent: 'instruction', text: 'Find the supplier quote.', src: 'post' },
    { tabId: 0, ts: t0 + 4000, kind: 'chat', role: 'agent', intent: 'update', text: 'Mailing the quote to jane.doe@example.com now.', src: 'post' }];
  window.__abx.stage.setModel(m);
});
for (const fmt of ['16x9', '9x16']) {
  await p.click('#export');
  await p.waitForSelector('#insExport[data-open]');
  await p.click(`#insExport [data-fmt="${fmt}"]`);
  await p.waitForTimeout(600);
  const pc = await parity();
  check(`${fmt}: the conversation panel, page and captions sit where the export puts them (within 1.5 preview px)`, pc.rail <= 1.5 && pc.main <= 1.5 && pc.head <= 1.5 && pc.cap <= 1.5 && await p.evaluate(() => !!document.querySelector('#stage .chat-rail') && getComputedStyle(document.querySelector('#stage .chat-rail')).display !== 'none'), pc);
  if (out) await p.screenshot({ path: path.join(out, `frame-chat-${fmt}-1600.png`) });
  await p.keyboard.press('Escape');
  await p.waitForFunction(() => !document.querySelector('#insExport[data-open]'));
}
await p.click('#aspect [data-f="16x9"]');
await p.waitForTimeout(400);
const railText = () => p.evaluate(() => document.querySelector('#stage .chat-rail .cr-feed')?.textContent || '');
await p.evaluate(() => document.activeElement?.blur());
await p.keyboard.press('b'); // Studio starts with blur off
await p.waitForTimeout(400);
const blurred = await railText();
await p.keyboard.press('b');
await p.waitForTimeout(400);
const revealed = await railText();
await p.keyboard.press('b');
await p.waitForTimeout(400);
const again = await railText();
check('the conversation panel follows Blur at once: the address is hidden, shown on Reveal, hidden again', !blurred.includes('jane.doe@example.com') && revealed.includes('jane.doe@example.com') && !again.includes('jane.doe@example.com'), { blurred, revealed, again });
await p.keyboard.press('Control+k');
await p.keyboard.type('hide the export frame');
await p.keyboard.press('Enter');
await p.waitForTimeout(300);
check('with the frame off, the conversation panel is not drawn on the stage', await p.evaluate(() => { const r = document.querySelector('#stage .chat-rail'); return !r || getComputedStyle(r).display === 'none'; }));

// ---------- by choice: the header's shape control, remembered ----------
await p.click('#aspect [data-f="9x16"]');
await p.waitForTimeout(600);
const pressed = await p.evaluate(() => [...document.querySelectorAll('#aspect button')].map((b) => b.getAttribute('aria-pressed')).join());
const pHdr = await parity();
check('9:16 in the header turns the frame on, vertical, as the export\'s own setting', await framed() && pressed === 'false,true' && pHdr.format === '9x16' && pHdr.main <= 1.5 && await p.evaluate(() => window.__abx.prefs.export?.format === '9x16'), { pressed, pHdr });
if (out) await p.screenshot({ path: path.join(out, 'frame-header-9x16-1600.png') });
check('switching shape redraws the captions bar for it (no tab name in 9:16)', await capLabel() === '', { label: await capLabel() });
await p.click('#aspect [data-f="16x9"]');
await p.waitForTimeout(400);
check('and back in 16:9 the tab name returns', !!(await capLabel()), { label: await capLabel() });
await p.click('#aspect [data-f="9x16"]');
await p.waitForTimeout(400);
await p.click('#export');
await p.waitForSelector('#insExport[data-open]');
check('the Export tab opens on the shape the header shows', await p.evaluate(() => document.querySelector('#insExport [data-fmt][aria-checked="true"]')?.dataset.fmt) === '9x16');
await p.keyboard.press('Escape');
await p.waitForFunction(() => !document.querySelector('#insExport[data-open]'));
await p.reload(); await ready(); await p.waitForTimeout(600);
check('the framed view is remembered across a reload', await framed());
await p.evaluate(() => document.activeElement?.blur());
await p.keyboard.press('g');
await p.waitForTimeout(500);
check('Grid shows the plain stage (no frame, no note)', await p.evaluate(() => getComputedStyle(document.querySelector('.st-canvas')).display === 'none' && getComputedStyle(document.querySelector('.st-frame-note')).display === 'none' && !document.querySelector('#stage').classList.contains('st-framed')));
await p.keyboard.press('d');
await p.locator('#camera').evaluate((i) => i.click());
check('the transport\'s Camera switch is the export\'s camera setting', await p.evaluate(() => window.__abx.prefs.export?.camera === false && window.__abx.stage.o.camera === false));
await p.locator('#camera').evaluate((i) => i.click());
await p.keyboard.press('Control+k');
await p.keyboard.type('hide the export frame');
await p.keyboard.press('Enter');
await p.waitForTimeout(500);
await p.reload(); await ready(); await p.waitForTimeout(500);
check('"Hide the export frame" in the command menu goes back to the full-size page, remembered', !(await framed()) && await p.evaluate(() => window.__abx.layout.frame === false));

// ---------- the same bar with the frame off (measured as viewer-layout.mjs does: the main tile's height over the window's) ----------
const sizes = [];
for (const [label, w, h, dpr] of [['1920x1080', 1920, 1080, 1], ['2040x1220@1.65', 2040, 1220, 1.65], ['2560x1440', 2560, 1440, 1]]) {
  const q = await b.newPage({ viewport: { width: Math.round(w), height: Math.round(h) }, deviceScaleFactor: dpr });
  await q.goto(url);
  await q.waitForFunction(() => window.__abx?.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
  await q.waitForTimeout(800);
  sizes.push({ label, share: +(await q.evaluate(() => document.querySelector('.tile.is-main').getBoundingClientRect().height / innerHeight)).toFixed(3), framed: await q.evaluate(() => document.querySelector('#stage').classList.contains('st-framed')) });
  await q.close();
}
check('frame off: the page is at least 60% of the window height at 1920x1080, 2040x1220@1.65 and 2560x1440', sizes.every((x) => !x.framed && x.share >= 0.6), sizes);
check('no page errors', errors.length === 0, errors);
await b.close(); server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
