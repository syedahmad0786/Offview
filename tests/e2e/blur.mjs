// Replay blur end to end in Chromium: the 200-row inbox fixture in a sandboxed same-origin iframe
// (like the replayer's), createBlur attached from the parent page. Asserts coverage of every planted
// sensitive string, no hits on the false-positive strings, Reveal, manual blur, survival of a
// document replacement, and prints performance numbers.
// Run: node tests/e2e/blur.mjs [--shots <dir>]
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { serve, root, coverageInPage, fpsInPage } from './blur-lib.mjs';

const shotsDir = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null;
const plants = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/blur-inbox.json'), 'utf8'));
const { server, origin } = await serve();
const browser = await chromium.launch({ channel: 'chromium', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
// Expected noise: the sandboxed fixture's own script is blocked (as in a replay) and there is no favicon.
const NOISE = /Blocked script execution|status of 404/;
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error' && !NOISE.test(m.text())) errors.push(m.text()); });
const results = { checks: [], perf: {} };
const check = (name, ok, detail) => { results.checks.push({ name, ok: !!ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + JSON.stringify(detail) : ''}`); };
const DOC = "document.querySelector('iframe').contentDocument";
const coverage = () => page.evaluate(coverageInPage, { docExpr: DOC, sensitive: plants.sensitive, clear: plants.clear, uncaught: plants.uncaught });
const drained = () => page.waitForFunction(() => window.blur && window.blur.pending === 0, null, { timeout: 30000 });

// Mutation load from the parent page, like the replayer applying incremental events: 50 text nodes / 100 ms.
// 'whole': phone spans flip between a phone number and a time. 'partial': sentences with a phone inside.
const startLoad = (mode = 'whole') => page.evaluate((mode) => {
  const doc = document.querySelector('iframe').contentDocument;
  let k = 0;
  window.loadTimer = setInterval(() => {
    const ph = doc.querySelectorAll(mode === 'whole' ? '.ph' : '.snip .fp');
    for (let j = 0; j < 50; j++) {
      const el = ph[(k + j) % ph.length];
      const p = '+92 321 765432' + (j % 10);
      el.firstChild.data = mode === 'whole' ? ((k + j) % 2 ? p : 'call at 14:' + String(j).padStart(2, '0'))
        : ((k + j) % 2 ? 'moved to ' + p + ' today' : 'moved at 14:' + String(j).padStart(2, '0'));
    }
    k += 50;
  }, 100);
}, mode);
const stopLoad = () => page.evaluate(() => clearInterval(window.loadTimer));

try {
  await page.goto(origin + '/tests/fixtures/blur-harness.html');
  await page.waitForFunction(() => window.harnessReady && window.ABXBlur);
  const nodeCount = await page.evaluate((d) => { const doc = eval(d); return { elements: doc.getElementsByTagName('*').length, rows: doc.querySelectorAll('#inbox tr').length }; }, DOC);
  results.perf.fixture = nodeCount;

  // 1. fps without blur, under mutation load
  await startLoad();
  results.perf.fpsNoBlur = await page.evaluate(fpsInPage, 4000);
  await stopLoad();

  // 2. attach and measure the initial scan
  const init = await page.evaluate((d) => {
    const doc = eval(d);
    window.names = new Set();
    const t0 = performance.now();
    window.blur = window.ABXBlur.createBlur(doc, { opts: { names: true, amounts: false, terms: [] }, knownNames: window.names });
    return { syncMs: +(performance.now() - t0).toFixed(2), pendingAfterSync: window.blur.pending };
  }, DOC);
  const t0 = Date.now();
  await drained();
  await page.evaluate(() => new Promise((r) => setTimeout(r, 400))); // let learned names trigger their rescan
  await drained();
  const st = await page.evaluate(() => ({ ...window.blur.stats, names: [...window.names] }));
  const marks = await page.evaluate((d) => eval(d).querySelectorAll('[data-abx-blur="text"]').length, DOC);
  results.perf.initialScan = { ...init, cpuMs: +st.totalMs.toFixed(2), firstPassWallMs: +st.lastFullScanMs.toFixed(2), drainWallMs: Date.now() - t0, slices: st.slices, maxSliceMs: +st.maxSliceMs.toFixed(2), syncSliceMs: +st.syncMs.toFixed(2), textNodesScanned: st.texts, rangesCreated: st.ranges, textMarks: marks };
  console.log('learned names:', st.names.join(', '));
  check('learned sender names from the DOM (email/name attributes, avatars, autocomplete)', st.names.includes('Jane Doe') && st.names.includes('Ali Raza') && st.names.includes('Tovan Mirello'), { count: st.names.length });

  // 3. coverage
  let cov = await coverage();
  check('every planted sensitive string is covered', cov.sensitiveMissed.length === 0 && cov.sensitiveFound > 0, { found: cov.sensitiveFound, missed: cov.sensitiveMissed.slice(0, 10) });
  check('no false-positive string is blurred', cov.clearHit.length === 0 && cov.clearOk > 0, { ok: cov.clearOk, hit: cov.clearHit.slice(0, 10) });
  check('an unmarked free-text name with a common given name is caught', cov.uncaught.length > 0 && cov.uncaught.every((u) => u.covered), cov.uncaught);
  const els = await page.evaluate((d) => {
    const doc = eval(d), w = doc.defaultView;
    const f = (sel) => [...doc.querySelectorAll(sel)].map((e) => w.getComputedStyle(e).filter);
    return { name: f('#f-name'), avatars: f('.avatar img'), email: f('#f-email'), search: f('#f-search'), emailAttr: doc.querySelector('#f-email').getAttribute('data-abx-blur') };
  }, DOC);
  check('name-autocomplete input is blurred', els.name[0].startsWith('blur'), els.name[0]);
  check('all avatars are blurred', els.avatars.length === 201 && els.avatars.every((x) => x.startsWith('blur')), { n: els.avatars.length });
  check('input whose value is an email is blurred', els.email[0].startsWith('blur') && els.emailAttr === 'auto', els.email[0]);
  check('ordinary search input is not blurred', els.search[0] === 'none', els.search[0]);

  // a second replay iframe ("another tab") sharing the session's name Set: names learned in the inbox
  // are blurred in its plain text, and a name only that tab marks up reaches the inbox's Set too.
  const cross = await page.evaluate(async () => {
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-same-origin');
    f.style.cssText = 'position:absolute;left:0;top:0;width:400px;height:100px;visibility:hidden';
    f.srcdoc = '<p id="a">Meeting notes: Ali Raza joined late, Hamza Sheikh presented.</p><p id="b">Unrelated: Project Phoenix</p><p><span data-hovercard-id="x">Bilal Chaudhry</span></p>';
    document.body.appendChild(f);
    await new Promise((r) => { f.onload = r; });
    const doc2 = f.contentDocument;
    window.blur2 = window.ABXBlur.createBlur(doc2, { opts: { names: true }, knownNames: window.names });
    while (window.blur2.pending) await new Promise((r) => requestAnimationFrame(r));
    await new Promise((r) => setTimeout(r, 400));
    while (window.blur2.pending || window.blur.pending) await new Promise((r) => requestAnimationFrame(r));
    const n = doc2.getElementById('a').firstChild;
    const hl = [...f.contentWindow.CSS.highlights.get('abx-blur')];
    const covered = (s) => { const i = n.data.indexOf(s); return hl.some((r) => r.isPointInRange(n, i) && r.isPointInRange(n, i + s.length)); };
    const res = { ali: covered('Ali Raza'), hamza: covered('Hamza Sheikh'), phoenix: hl.some((r) => r.intersectsNode(doc2.getElementById('b'))), bilalShared: window.names.has('Bilal Chaudhry') };
    window.blur2.detach(); f.remove();
    return res;
  });
  check('names learned in one tab are blurred in another tab sharing the Set', cross.ali && cross.hamza && !cross.phoenix && cross.bilalShared, cross);

  if (shotsDir) { fs.mkdirSync(shotsDir, { recursive: true }); await page.screenshot({ path: path.join(shotsDir, 'blur-on.png') }); }

  // 4. Reveal
  const reveal = await page.evaluate((d) => {
    const doc = eval(d), w = doc.defaultView;
    const before = window.blur.stats.texts;
    const t0 = performance.now();
    window.blur.setEnabled(false);
    const ms = performance.now() - t0;
    return { ms: +ms.toFixed(3), registered: w.CSS.highlights.has('abx-blur'), avatar: w.getComputedStyle(doc.querySelector('.avatar img')).filter, rescanned: window.blur.stats.texts - before, pending: window.blur.pending };
  }, DOC);
  check('Reveal removes text and element blur instantly without rescanning', !reveal.registered && reveal.avatar === 'none' && reveal.rescanned === 0 && reveal.pending === 0, reveal);
  results.perf.revealToggleMs = reveal.ms;
  if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'blur-reveal.png') });
  await page.evaluate(() => window.blur.setEnabled(true));
  cov = await coverage();
  check('re-enable restores the blur', cov.sensitiveMissed.length === 0, { missed: cov.sensitiveMissed.length });

  // setOptions: amounts on blurs prices, terms add client names; back off restores the defaults
  const amt = await page.evaluate(async (d) => {
    const doc = eval(d), w = doc.defaultView;
    const drain = async () => { while (window.blur.pending) await new Promise((r) => requestAnimationFrame(r)); };
    const priceNode = () => [...doc.querySelectorAll('.fp')].find((e) => e.textContent === '$1,234.56');
    const subj = () => doc.querySelector('.subj b');
    const isBlurred = (el) => { const cs = w.getComputedStyle(el); return cs.webkitTextFillColor === 'rgba(0, 0, 0, 0)'; };
    window.blur.setOptions({ names: true, amounts: true, terms: [subj().textContent] });
    await drain();
    const on = { price: isBlurred(priceNode()), term: [...w.CSS.highlights.get('abx-blur')].some((r) => r.intersectsNode(subj().firstChild)) || isBlurred(subj()) };
    window.blur.setOptions({ names: true, amounts: false, terms: [] });
    await drain();
    const off = { price: isBlurred(priceNode()), term: isBlurred(subj()) };
    return { on, off };
  }, DOC);
  check('setOptions: amounts and terms toggle on and off', amt.on.price && amt.on.term && !amt.off.price && !amt.off.term, amt);

  const badge = await page.evaluate(async (d) => {
    const doc = eval(d), label = doc.body.appendChild(doc.createElement('span'));
    const covered = async () => {
      do { await new Promise(requestAnimationFrame); } while (window.blur.pending);
      return doc.defaultView.getComputedStyle(label).webkitTextFillColor === 'rgba(0, 0, 0, 0)';
    };
    label.textContent = 'Q7';
    window.blur.setOptions({ terms: ['Q7'] });
    const picked = await covered();
    label.style.fontSize = '56px';
    const shadow = doc.defaultView.getComputedStyle(label).textShadow;
    label.firstChild.data = 'Q8';
    const other = await covered();
    label.firstChild.data = 'q7';
    const repeated = await covered();
    window.blur.setOptions({ terms: [] });
    const removed = await covered();
    label.remove();
    return { picked, other, repeated, removed, shadow };
  }, DOC);
  check('a standalone two-character term follows the active picks and replay changes',
    badge.picked && !badge.other && badge.repeated && !badge.removed, badge);
  check('large badge text gets a blur radius in proportion to the type', parseFloat(badge.shadow.split(' ').at(-1)) >= 28, badge.shadow);

  // 5. click-to-blur through hitTestElement
  const manual = await page.evaluate((d) => {
    const doc = eval(d), w = doc.defaultView;
    const target = doc.querySelector('.fp-a');
    const r = target.getBoundingClientRect();
    const el = window.ABXBlur.hitTestElement(doc, r.left + 10, r.top + r.height / 2);
    const info = window.blur.blurElement(el);
    return { hit: el === target, tag: el.nodeName, info, filter: w.getComputedStyle(target).filter };
  }, DOC);
  check('hitTestElement picks the text element and blurElement blurs it', manual.hit && manual.filter.startsWith('blur'), manual);
  if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'blur-manual.png'), clip: { x: 960, y: 40, width: 320, height: 420 } });
  await page.evaluate((d) => window.blur.unblurElement(eval(d).querySelector('.fp-a')), DOC);

  // 6. incremental mutations under load: new phone numbers are covered by the next frame
  await startLoad();
  results.perf.fpsBlurOn = await page.evaluate(fpsInPage, 4000);
  const mutStats = await page.evaluate(async (d) => {
    const s0 = { ...window.blur.stats };
    await new Promise((r) => setTimeout(r, 2000));
    const s1 = window.blur.stats;
    return { slicesPerSec: +((s1.slices - s0.slices) / 2).toFixed(1), scanMsPerSec: +((s1.totalMs - s0.totalMs) / 2).toFixed(2), avgSliceMs: +((s1.totalMs - s0.totalMs) / Math.max(1, s1.slices - s0.slices)).toFixed(3), maxSliceMs: +s1.maxSliceMs.toFixed(2), textsPerSec: (s1.texts - s0.texts) / 2 };
  }, DOC);
  results.perf.mutationLoad = mutStats;
  const live = await page.evaluate(async (d) => {
    const doc = eval(d);
    clearInterval(window.loadTimer);
    const el = doc.querySelector('.ph');
    el.firstChild.data = '+92 333 7654321';
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const cs = doc.defaultView.getComputedStyle(el);
    return cs.webkitTextFillColor === 'rgba(0, 0, 0, 0)' && el.getAttribute('data-abx-blur') === 'text';
  }, DOC);
  check('a phone number written by a mutation is blurred within one frame', live);
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  cov = await coverage();
  // partial matches (Ranges) under load
  await startLoad('partial');
  results.perf.fpsBlurOnPartial = await page.evaluate(fpsInPage, 4000);
  await stopLoad();
  const livePartial = await page.evaluate(async (d) => {
    const doc = eval(d);
    const el = doc.querySelector('.snip .fp');
    el.firstChild.data = 'moved to +92 333 7654321 today';
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const n = el.firstChild;
    return [...doc.defaultView.CSS.highlights.get('abx-blur')].some((r) => r.startContainer === n && n.data.slice(r.startOffset, r.endOffset) === '+92 333 7654321');
  }, DOC);
  check('a phone inside a sentence written by a mutation is blurred within one frame (Range)', livePartial);
  check('coverage holds after the mutation load', cov.sensitiveMissed.length === 0 && cov.clearHit.length === 0, { missed: cov.sensitiveMissed.slice(0, 5), clearHit: cov.clearHit.slice(0, 5) });

  // 7. blur present but toggled off (Reveal) under load
  await page.evaluate(() => window.blur.setEnabled(false));
  await startLoad();
  results.perf.fpsBlurRevealed = await page.evaluate(fpsInPage, 4000);
  await stopLoad();
  await page.evaluate(() => window.blur.setEnabled(true));

  // 8. document replacement the way the replayer rebuilds on a full snapshot / seek: close, open, append a new tree
  // The replacement is 5x the inbox (1,000 rows) so its rescan cannot finish inside the synchronous budget
  // and the export guard has to cover the gap.
  const base = fs.readFileSync(path.join(root, 'tests/fixtures/blur-inbox.html'), 'utf8').replace('Spoke with Zainab Malik', 'Call Sara Ahmed (sara@ahmed.pk) on +971 50 123 4567');
  const rowsHtml = base.slice(base.indexOf('<tbody>') + 7, base.indexOf('</tbody>'));
  const html = base.replace('</tbody>', rowsHtml.repeat(4) + '</tbody>');
  const rb = await page.evaluate(({ d, html }) => {
    const doc = eval(d);
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    parsed.querySelectorAll('script').forEach((s) => s.remove());
    const oldBody = doc.body;
    window.blur.setGuard(true);
    const t0 = performance.now();
    doc.close(); doc.open();
    doc.appendChild(doc.importNode(parsed.documentElement, true));
    const buildMs = performance.now() - t0;
    return { replaced: doc.body !== oldBody, buildMs: +buildMs.toFixed(2) };
  }, { d: DOC, html });
  const afterMicrotask = await page.evaluate((d) => ({ pending: window.blur.pending, rebuilds: window.blur.stats.rebuilds, guardFilter: eval(d).defaultView.getComputedStyle(eval(d).documentElement).filter }), DOC);
  await drained();
  cov = await coverage();
  const rbExtra = await page.evaluate((d) => {
    const doc = eval(d), w = doc.defaultView;
    const t = [...doc.querySelectorAll('dd')].find((x) => x.textContent.includes('Sara'));
    const hl = w.CSS.highlights.get('abx-blur');
    const covered = (s) => { const n = t.firstChild, i = n.data.indexOf(s); return [...hl].some((r) => r.isPointInRange(n, i) && r.isPointInRange(n, i + s.length)); };
    return { sara: covered('Sara Ahmed'), email: covered('sara@ahmed.pk'), phone: covered('+971 50 123 4567'), avatar: w.getComputedStyle(doc.querySelector('.avatar img')).filter };
  }, DOC);
  check('blur survives a document replacement (close/open/append)', rb.replaced && afterMicrotask.rebuilds >= 1 && cov.sensitiveMissed.length === 0 && cov.clearHit.length === 0 && rbExtra.email && rbExtra.phone && rbExtra.sara && rbExtra.avatar.startsWith('blur'), { ...rb, ...afterMicrotask, missed: cov.sensitiveMissed.length, ...rbExtra });
  check('export guard blurs the whole rebuilt document until its rescan drains', afterMicrotask.pending > 0 && afterMicrotask.guardFilter.startsWith('blur'), afterMicrotask);
  const guardAfter = await page.evaluate((d) => { const f = eval(d).defaultView.getComputedStyle(eval(d).documentElement).filter; window.blur.setGuard(false); return f; }, DOC);
  check('guard lifts by itself once the rescan drains', guardAfter === 'none', guardAfter);
  results.perf.rebuild1000Rows = { ...rb, pendingAfterMicrotask: afterMicrotask.pending, ...(await page.evaluate(() => ({ firstPassWallMs: +window.blur.stats.lastFullScanMs.toFixed(2), syncSliceMs: +window.blur.stats.syncMs.toFixed(2) }))) };

  // back to the 200-row inbox for the throttled comparison
  await page.evaluate(({ d, html }) => {
    const doc = eval(d);
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    parsed.querySelectorAll('script').forEach((x) => x.remove());
    doc.close(); doc.open();
    doc.appendChild(doc.importNode(parsed.documentElement, true));
  }, { d: DOC, html: base });
  await drained();

  // 9. same comparison under 4x CPU throttling (a busy laptop with 25 tabs). Throttled frame rates are
  // noisy, so conditions are interleaved and repeated, and medians are reported.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  await page.evaluate(() => window.blur.detach());
  const med = (rs) => { const f = rs.map((r) => r.fps).sort((a, b) => a - b); const l = rs.map((r) => r.long).sort((a, b) => a - b); return { fpsMedian: f[Math.floor(f.length / 2)], fpsRuns: rs.map((r) => r.fps), longFramesMedian: l[Math.floor(l.length / 2)] }; };
  const measure = async (mode) => { await startLoad(mode); const r = await page.evaluate(fpsInPage, 3000); await stopLoad(); return r; };
  await measure('whole'); // warm-up
  const off = { whole: [], partial: [] }, on = { whole: [], partial: [] }, revealed = { whole: [], partial: [] };
  for (let i = 0; i < 3; i++) for (const m of ['whole', 'partial']) off[m].push(await measure(m));
  const t4 = await page.evaluate((d) => {
    const t0 = performance.now();
    window.blur = window.ABXBlur.createBlur(eval(d), { opts: { names: true }, knownNames: window.names });
    return performance.now() - t0;
  }, DOC);
  await drained();
  results.perf.initialScanCpu4x = { syncMs: +t4.toFixed(2), ...(await page.evaluate(() => ({ cpuMs: +window.blur.stats.totalMs.toFixed(2), firstPassWallMs: +window.blur.stats.lastFullScanMs.toFixed(2) }))) };
  for (let i = 0; i < 3; i++) for (const m of ['whole', 'partial']) {
    await page.evaluate(() => window.blur.setEnabled(true));
    on[m].push(await measure(m));
    await page.evaluate(() => window.blur.setEnabled(false));
    revealed[m].push(await measure(m));
  }
  await page.evaluate(() => window.blur.setEnabled(true));
  results.perf.cpu4x = {
    whole: { noBlur: med(off.whole), blurOn: med(on.whole), revealed: med(revealed.whole) },
    partial: { noBlur: med(off.partial), blurOn: med(on.partial), revealed: med(revealed.partial) },
  };
  await startLoad('partial');
  results.perf.mutationLoadCpu4x = await page.evaluate(async () => {
    const s0 = { ...window.blur.stats };
    await new Promise((r) => setTimeout(r, 2000));
    const s1 = window.blur.stats;
    return { scanMsPerSec: +((s1.totalMs - s0.totalMs) / 2).toFixed(2), avgSliceMs: +((s1.totalMs - s0.totalMs) / Math.max(1, s1.slices - s0.slices)).toFixed(3), maxSliceMs: +s1.maxSliceMs.toFixed(2) };
  });
  await stopLoad();
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });

  // 10. detach leaves the document as it was
  const det = await page.evaluate((d) => {
    const doc = eval(d);
    window.blur.detach();
    return { attrs: doc.querySelectorAll('[data-abx-blur]').length, sheets: doc.adoptedStyleSheets.length, registered: doc.defaultView.CSS.highlights.has('abx-blur') };
  }, DOC);
  check('detach removes every trace', det.attrs === 0 && det.sheets === 0 && !det.registered, det);
  check('no page errors', errors.length === 0, errors.slice(0, 5));
} finally {
  await browser.close();
  server.close();
}

console.log('\nPERF ' + JSON.stringify(results.perf, null, 2));
const failed = results.checks.filter((c) => !c.ok);
console.log(`\n${results.checks.length - failed.length}/${results.checks.length} checks passed`);
if (failed.length) process.exit(1);
