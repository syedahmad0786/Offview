// Replay blur against the real vendored replayer: record the inbox fixture with lib/afr-capture.js
// (scripts on, ?mutate rewrites 50 nodes / 100 ms, then a new row is appended), replay it with
// lib/afr-replay.js, attach createBlur to the replayer's iframe document, and check coverage after
// the first build, after seeks (full rebuilds of the iframe document) and after incremental events.
// Run: node tests/e2e/blur-replay.mjs [--shots <dir>]
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import { serve, root, coverageInPage } from './blur-lib.mjs';

const shotsDir = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null;
const plants = JSON.parse(fs.readFileSync(path.join(root, 'tests/fixtures/blur-inbox.json'), 'utf8'));
const { server, origin } = await serve();
const browser = await chromium.launch({ channel: 'chromium', headless: true });
const checks = [];
const check = (name, ok, detail) => { checks.push(!!ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' ' + JSON.stringify(detail) : ''}`); };

try {
  // 1. record
  const rec = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await rec.goto(origin + '/tests/fixtures/blur-inbox.html?mutate');
  await rec.addScriptTag({ path: path.join(root, 'extension/lib/afr-capture.js') });
  await rec.evaluate(() => {
    window.events = [];
    window.stopRec = window.rrwebRecord({ emit: (e) => window.events.push(e), maskInputOptions: { password: true }, maskAllInputs: false });
  });
  await rec.waitForTimeout(1500);
  await rec.evaluate(() => {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td class="who"><span class="sender" email="nadia@late.test" name="Nadia Iqbal">Nadia Iqbal</span></td><td class="subj"><b>Late arrival</b> <span class="snip">- Ping nadia@late.test or 0321-7654321 about 4111 1111 1111 1111</span></td><td class="when">16:20</td>';
    document.querySelector('#inbox tbody').prepend(tr);
  });
  await rec.waitForTimeout(500);
  const events = await rec.evaluate(() => { window.stopRec(); return window.events; });
  await rec.close();
  const span = events[events.length - 1].timestamp - events[0].timestamp;
  console.log(`recorded ${events.length} events over ${span} ms (${(JSON.stringify(events).length / 1024).toFixed(0)} kB)`);

  // 2. replay
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(origin + '/tests/fixtures/blur-replay.html');
  await page.waitForFunction(() => window.harnessReady && window.rrweb);
  await page.evaluate((events) => {
    window.r = new window.rrweb.Replayer(events, { root: document.getElementById('root'), showWarning: false, skipInactive: false, triggerFocus: false });
    window.r.pause(300);
    window.names = new Set();
    window.blur = window.ABXBlur.createBlur(window.r.iframe.contentDocument, { opts: { names: true }, knownNames: window.names });
  }, events);
  const DOC = 'window.r.iframe.contentDocument';
  const drained = async () => { await page.waitForFunction(() => window.blur.pending === 0, null, { timeout: 10000 }); await page.waitForTimeout(400); await page.waitForFunction(() => window.blur.pending === 0); };
  const cov = () => page.evaluate(coverageInPage, { docExpr: DOC, sensitive: [...plants.sensitive, 'nadia@late.test', '0321-7654321', 'Nadia Iqbal'], clear: plants.clear, uncaught: plants.uncaught });
  await drained();
  let c = await cov();
  check('first build: every planted sensitive string covered, no false positives', c.sensitiveMissed.length === 0 && c.clearHit.length === 0 && c.sensitiveFound > 300, { found: c.sensitiveFound, missed: c.sensitiveMissed.slice(0, 5), clearHit: c.clearHit.slice(0, 5) });
  if (shotsDir) { fs.mkdirSync(shotsDir, { recursive: true }); await page.screenshot({ path: path.join(shotsDir, 'replay-blur-on.png') }); }

  // seek forward and back: the replayer rebuilds the iframe document from the full snapshot
  for (const t of [span - 600, 100, span + 50]) {
    const before = await page.evaluate(() => window.blur.stats.rebuilds);
    const sync = await page.evaluate(async ({ t, DOC }) => {
      const html = eval(DOC).documentElement;
      window.r.pause(t);
      await new Promise((r) => setTimeout(r, 100));
      return { replaced: eval(DOC).documentElement !== html };
    }, { t, DOC });
    await drained();
    const after = await page.evaluate(() => window.blur.stats.rebuilds);
    c = await cov();
    check(`seek to ${t} ms: ${sync.replaced ? 'document rebuilt' : 'same document'}, coverage intact`, c.sensitiveMissed.length === 0 && c.clearHit.length === 0 && (!sync.replaced || after > before), { rebuildsSeen: after - before, ...sync, found: c.sensitiveFound, missed: c.sensitiveMissed.slice(0, 5) });
  }
  const late = await page.evaluate((DOC) => {
    const doc = eval(DOC);
    const sn = doc.querySelector('.snip');
    return { present: !!doc.querySelector('[email="nadia@late.test"]'), firstRow: sn && sn.textContent };
  }, DOC);
  check('the row appended by an incremental event is present and covered', late.present && c.sensitiveMissed.length === 0, late);
  // play through the mutation stream and check coverage at the end
  await page.evaluate(() => window.r.play(0));
  await page.waitForTimeout(span + 300);
  await drained();
  c = await cov();
  check('after playing the whole recording (incremental text mutations), coverage intact', c.sensitiveMissed.length === 0 && c.clearHit.length === 0, { found: c.sensitiveFound, missed: c.sensitiveMissed.slice(0, 5) });
  if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'replay-blur-end.png') });
  await page.evaluate(() => window.blur.setEnabled(false));
  if (shotsDir) await page.screenshot({ path: path.join(shotsDir, 'replay-reveal.png') });
  check('no page errors', errors.length === 0, errors.slice(0, 3));
} finally {
  await browser.close();
  server.close();
}
console.log(`\n${checks.filter(Boolean).length}/${checks.length} checks passed`);
if (checks.some((x) => !x)) process.exit(1);
