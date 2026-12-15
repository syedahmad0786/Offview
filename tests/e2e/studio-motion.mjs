// Studio's motion pass (regression, plan change 17), in Chromium on the sample recording. Panels slide in for 160 ms on
// --ease (the inspector's Style and Export panes, the command menu, the Blur options popover, the Library ⋯ menu,
// toasts); primary buttons press to scale(.98). With reduced motion none of them animates longer than ~10 ms. The
// Director camera in the preview follows the same curve as the export: the main page's transform at several moments
// of a camera move matches an export-layout Stage of the same recording at the same moments.
//   node tests/e2e/studio-motion.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { blockedReplayAsset } from './export-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2' };
// Library's ⋯ menu and a toast on their own stylesheets (the Library page itself needs the extension).
const FIXTURE = '<!doctype html><link rel="stylesheet" href="/extension/ui/tokens.css"><link rel="stylesheet" href="/extension/ui/base.css">' +
  '<link rel="stylesheet" href="/extension/library.css"><link rel="stylesheet" href="/extension/ui/command-menu.css"><body>' +
  '<div class="menu lb-menu" id="lbMenu"><button>Rename</button></div><div class="toasts"><div class="toast" id="toast"><span>Saved</span></div></div>' +
  '<button class="btn btn-primary" id="prim">Export</button></body>';
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/motion-fixture.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(FIXTURE); }
  const f = path.join(root, decodeURIComponent(u.pathname));
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = 'http://127.0.0.1:' + server.address().port;
const url = origin + '/extension/viewer.html?demo=/samples/sample-session.json';
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (detail ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : '')); };
const errors = [];
const b = await chromium.launch({ channel: 'chromium' });

async function open(reducedMotion) {
  const ctx = await b.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion });
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|net::/.test(m.text()) && !blockedReplayAsset(m.text())) errors.push(m.text()); });
  await p.goto(url);
  await p.waitForFunction(() => window.__abx?.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
  await p.waitForTimeout(600);
  return { ctx, p };
}

// The motion an element carries: its CSS animation and transitions, and the curve, as computed by the browser.
const motionOf = (p, sel) => p.evaluate((sel) => {
  const el = document.querySelector(sel);
  if (!el) return null;
  const ms = (v) => v.split(',').map((x) => x.trim()).map((x) => (x.endsWith('ms') ? parseFloat(x) : parseFloat(x) * 1000));
  const cs = getComputedStyle(el);
  const curve = (x) => (x.match(/-?[\d.]+/g) || []).map(Number).join(',');
  return {
    name: cs.animationName, anim: Math.max(...ms(cs.animationDuration)), animCurve: curve(cs.animationTimingFunction),
    trans: Math.max(...ms(cs.transitionDuration)), transProps: cs.transitionProperty,
    running: el.getAnimations().map((a) => a.effect.getComputedTiming().duration),
    ease: curve(getComputedStyle(document.documentElement).getPropertyValue('--ease')),
  };
}, sel);
const slides = (m) => !!m && m.name !== 'none' && Math.abs(m.anim - 160) <= 1 && m.animCurve === m.ease && m.ease === '0.2,0.8,0.2,1';
const still = (m) => !!m && (m.name === 'none' || m.anim <= 10) && m.trans <= 10 && m.running.every((d) => d <= 10);
const pressScale = async (p, sel) => {
  const box = await p.locator(sel).boundingBox();
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await p.mouse.down();
  await p.waitForTimeout(250);
  const t = await p.evaluate((sel) => { const m = new DOMMatrix(getComputedStyle(document.querySelector(sel)).transform); return { a: +m.a.toFixed(4), d: +m.d.toFixed(4) }; }, sel);
  await p.mouse.up();
  return t;
};

// ---------- motion on ----------
{
  const { ctx, p } = await open('no-preference');
  const prim = await motionOf(p, '#export');
  check('primary button: transform eases in 80-120 ms on --ease', /transform/.test(prim.transProps) && await p.evaluate(() => {
    const cs = getComputedStyle(document.querySelector('#export'));
    const props = cs.transitionProperty.split(',').map((s) => s.trim()), durs = cs.transitionDuration.split(',').map((s) => s.trim());
    const d = parseFloat(durs[props.indexOf('transform') % durs.length]) * 1000;
    return d >= 80 && d <= 120;
  }), prim);
  const pressed = await pressScale(p, '#export');
  check('primary button: pressed (:active) is scale(.98)', pressed.a === 0.98 && pressed.d === 0.98, pressed);
  await p.waitForSelector('#insExport[data-open]');
  const ex = await motionOf(p, '#insExport');
  check('inspector Export pane slides in: 160 ms on --ease', slides(ex) && ex.running.some((d) => Math.abs(d - 160) <= 1), ex);
  await p.waitForTimeout(400);
  const exAfter = await p.evaluate(() => ({ t: getComputedStyle(document.querySelector('#insExport')).transform, o: getComputedStyle(document.querySelector('#insExport')).opacity }));
  check('the Export pane comes to rest with no transform left on it', exAfter.t === 'none' && exAfter.o === '1', exAfter);
  await p.click('#insTabStyle');
  const sty = await motionOf(p, '#insStyle');
  check('inspector Style pane slides in: 160 ms on --ease', slides(sty), sty);

  // camera: the preview's main page against an export-layout Stage at the same moments of one camera move
  await p.click('#insTabExport');
  await p.waitForTimeout(500);
  const cam = await p.evaluate(async () => {
    const st = window.__abx.stage, fb = st.frameBox, id = st.mainId, pt = st.tiles.get(id);
    if (!fb) return { error: 'no frame' };
    if (!st.o.camera) return { error: 'camera off' };
    const camCss = getComputedStyle(pt.cam);
    const plan = st.planFor(pt);
    const seg = plan.find((s) => s.t1 - s.t0 > 200 && (Math.abs(s.to.z - s.from.z) > 0.05 || Math.hypot(s.to.cx - s.from.cx, s.to.cy - s.from.cy) > 20));
    if (!seg) return { error: 'no camera move', plan: plan.length };
    const times = [0, 0.2, 0.4, 0.5, 0.6, 0.8, 1].map((u) => seg.t0 + u * (seg.t1 - seg.t0));
    const { FRAME_FORMATS } = await import('/extension/core/export-frame.js');
    const fmt = st.o.frame.format, F = FRAME_FORMATS[fmt];
    const host = document.createElement('div');
    Object.assign(host.style, { position: 'fixed', left: '-5000px', top: '0', width: F.W + 'px', height: F.H + 'px' });
    document.body.appendChild(host);
    const es = new st.constructor(host, window.__abx.model, { layout: 'export', format: fmt, captions: !!st.o.frame.captions, unit: F.unit, showStrip: false, reduced: false, settings: st.o.settings, textHtml: st.o.textHtml, step: true, keep: 2, cardAfterMs: 0, camera: true, trail: st.o.trail, speed: st.o.speed });
    es.setPinned(id);
    es.seek(times[0]);
    let last = null, steady = 0;
    for (let i = 0; i < 80 && steady < 4; i++) {
      es.frame(times[0]);
      const et = es.tiles.get(id);
      const key = et.vw + 'x' + et.vh + ':' + (et.band || 0) + ':' + et.screen.clientWidth + 'x' + et.screen.clientHeight;
      steady = et.vw === pt.vw && et.vh === pt.vh && key === last ? steady + 1 : 0;
      last = key;
      await new Promise((r) => setTimeout(r, 50));
    }
    const et = es.tiles.get(id);
    const tf = (el) => { const m = new DOMMatrix(el.style.transform); return { s: m.a, tx: m.e, ty: m.f }; };
    const k = fb.scale, rows = [];
    const pinned = st.pinned;
    st.setPinned(id);
    for (const T of times) {
      st.frame(T); es.frame(T);
      const v = tf(pt.cam), e = tf(et.cam);
      rows.push({ u: +((T - seg.t0) / (seg.t1 - seg.t0)).toFixed(2), z: +(v.s / (pt.screen.clientWidth / pt.vw)).toFixed(4), dx: +Math.abs(v.tx - e.tx * k).toFixed(2), dy: +Math.abs(v.ty - e.ty * k).toFixed(2), ds: +(Math.abs(v.s - e.s * k) * pt.vw).toFixed(2) });
    }
    st.setPinned(pinned);
    st.frame(window.__abx.T);
    es.destroy?.(); host.remove();
    return { seg: { from: seg.from, to: seg.to, ms: seg.t1 - seg.t0 }, rows, transition: camCss.transitionDuration, sameMain: st.mainId === id };
  });
  const worst = cam.rows ? Math.max(...cam.rows.map((r) => Math.max(r.dx, r.dy, r.ds))) : Infinity;
  const moving = cam.rows ? new Set(cam.rows.map((r) => r.z.toFixed(3) + ':' + r.dx)).size > 2 || new Set(cam.rows.map((r) => r.z.toFixed(3))).size > 2 : false;
  check('camera: the preview follows the export\'s curve through a camera move (within 1.5 preview px)', !cam.error && worst <= 1.5, { worst, ...cam });
  check('camera: the sampled move really moves, and the preview adds no CSS transition of its own on top', !cam.error && moving && cam.transition === '0s', { moving, transition: cam.transition });

  await p.keyboard.press('Escape');
  await p.waitForFunction(() => !document.querySelector('#insExport[data-open]'));
  await p.evaluate(() => document.activeElement?.blur());
  await p.keyboard.press('Control+k');
  await p.waitForSelector('dialog#cmdk[open]');
  const k = await motionOf(p, 'dialog#cmdk');
  check('command menu animates in: 160 ms on --ease', slides(k), k);
  await p.keyboard.press('Escape');
  await p.click('#blurMenu');
  await p.waitForSelector('#blurPop:popover-open');
  const bp = await motionOf(p, '#blurPop');
  check('Blur options popover animates in: 160 ms on --ease', slides(bp), bp);
  await p.keyboard.press('Escape');
  await p.goto(origin + '/motion-fixture.html');
  const lm = await motionOf(p, '#lbMenu'), ts = await motionOf(p, '#toast');
  check('Library ⋯ menu animates in: 160 ms on --ease', slides(lm), lm);
  check('toasts animate in: 160 ms on --ease', slides(ts), ts);
  await ctx.close();
}

// ---------- reduced motion ----------
{
  const { ctx, p } = await open('reduce');
  const prim = await motionOf(p, '#export');
  check('reduced motion: the primary button has no transition over 10 ms', prim.trans <= 10, prim);
  await p.click('#export');
  await p.waitForSelector('#insExport[data-open]');
  const ex = await motionOf(p, '#insExport');
  check('reduced motion: the Export pane does not animate', still(ex), ex);
  await p.click('#insTabStyle');
  const sty = await motionOf(p, '#insStyle');
  check('reduced motion: the Style pane does not animate', still(sty), sty);
  await p.keyboard.press('Escape');
  await p.waitForFunction(() => !document.querySelector('#insExport[data-open]') && document.querySelector('#inspector').dataset.tab === 'steps');
  await p.evaluate(() => document.activeElement?.blur());
  await p.keyboard.press('Control+k');
  await p.waitForSelector('dialog#cmdk[open]');
  const k = await motionOf(p, 'dialog#cmdk');
  check('reduced motion: the command menu does not animate', still(k), k);
  await p.keyboard.press('Escape');
  await p.click('#blurMenu');
  await p.waitForSelector('#blurPop:popover-open');
  const bp = await motionOf(p, '#blurPop');
  check('reduced motion: the Blur options popover does not animate', still(bp), bp);
  await p.keyboard.press('Escape');
  await p.goto(origin + '/motion-fixture.html');
  const lm = await motionOf(p, '#lbMenu'), ts = await motionOf(p, '#toast'), pb = await motionOf(p, '#prim');
  check('reduced motion: the Library ⋯ menu, toasts and a primary button do not animate', still(lm) && still(ts) && pb.trans <= 10, { lm, ts, pb });
  await p.evaluate(() => document.querySelector('#toast').classList.add('toast--out'));
  const out = await motionOf(p, '#toast');
  check('reduced motion: a toast leaving does not animate', out.trans <= 10, out);
  await ctx.close();
}

check('no page errors', errors.length === 0, errors);
await b.close(); server.close();
const failed = results.filter((r) => !r.ok).length;
console.log('\n' + (results.length - failed) + '/' + results.length + ' checks passed');
process.exit(failed ? 1 : 0);
