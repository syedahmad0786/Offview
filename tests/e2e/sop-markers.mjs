// SOP screenshots match their steps (round 3, item 11). Three local tabs (tests/fixtures/marker.html?tab=A|B|C)
// paint k + 1 solid bands in the tab's colour (A red, B green, C blue) at step k; a click on "Go Xn" moves tab X to
// step n. The steps alternate quickly between the tabs, so the Director's hysteresis would keep the previous tab on
// screen. The SOP zip is exported from the real extension and every step image is read back (ffmpeg, raw RGB) along
// a vertical line through the page: the step's tab colour must show exactly k + 1 bands and no other tab's colour.
//   node tests/e2e/sop-markers.mjs [outDir] [--ext dir]   (--ext: run against another build, e.g. the base branch)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const argv = process.argv.slice(2);
const ei = argv.indexOf('--ext');
const ext = ei >= 0 ? path.resolve(argv[ei + 1]) : path.join(root, 'extension');
const out = path.resolve(argv.find((a, i) => !a.startsWith('--') && argv[i - 1] !== '--ext') || path.join(os.tmpdir(), 'abx-sop-markers'));
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
const server = http.createServer((req, res) => {
  const f = path.join(root, 'tests/fixtures', decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/+/, ''));
  if (!f.startsWith(path.join(root, 'tests/fixtures')) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': 'text/html' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`); };
const errors = [];
const watch = (p, tag) => { p.on('pageerror', (e) => errors.push(`${tag} pageerror: ${e.message}`)); };

const TABS = 'ABC';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-sopm-prof-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--auto-accept-this-tab-capture', '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'],
});
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
await new Promise((r) => setTimeout(r, 800));
for (const p of ctx.pages()) if (p.url().includes('library.html')) await p.close();
const ctl = await ctx.newPage();
await ctl.goto(`chrome-extension://${extId}/settings.html`);
const send = (msg) => ctl.evaluate((m) => chrome.runtime.sendMessage(m), msg);

const pages = {};
for (const t of TABS) { const p = await ctx.newPage(); watch(p, t); await p.goto(`${BASE}/marker.html?tab=${t}`); pages[t] = p; }
await send({ cmd: 'start' });
await new Promise((r) => setTimeout(r, 2000));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// A1 B1 A2 C1 B2 A3 C2 B3 C3 A4: steps 0.7-1.2 s apart across tabs, each tab still "active" when the next acts
const seq = ['A', 'B', 'A', 'C', 'B', 'A', 'C', 'B', 'C', 'A'];
for (const [i, t] of seq.entries()) {
  const p = pages[t];
  await p.bringToFront();
  await pause(250);
  await p.mouse.move(400 + i * 20, 300); await p.mouse.wheel(0, 40);
  await p.click('#go');
  await pause(i % 2 ? 700 : 1100);
}
const rapid = pages.A;
await rapid.bringToFront();
await rapid.locator('#go').evaluate((el) => el.setAttribute('aria-label', 'Advance marker'));
const burst = [];
for (let k = 5; k <= 8; k++) {
  await rapid.mouse.click(35, 32);
  burst.push(Date.now());
  await pause(105);
}
await pause(1200);
// seven rapid Space-key activations of the focused button (regression re-review of c9f9c91: 7 page advances, 3 steps)
await rapid.locator('#go').evaluate((el) => { el.setAttribute('aria-label', 'Advance by key'); el.focus(); });
const keyBurst = [];
for (let k = 9; k <= 15; k++) {
  await rapid.keyboard.press(' ');
  keyBurst.push(Date.now());
  await pause(90);
}
await pause(1500);
const keyLabel = await rapid.evaluate(() => document.getElementById('label').textContent);
check('setup: the seven Space presses advanced the page seven times', keyLabel === 'TAB-A STEP-15', keyLabel);
const enterPage = pages.B;
await enterPage.bringToFront();
await enterPage.locator('#go').evaluate((el) => {
  el.setAttribute('aria-label', 'Advance by Enter');
  el.focus();
});
for (let i = 0; i < 3; i++) { await enterPage.keyboard.press('Enter'); await pause(90); }
await enterPage.evaluate(() => {
  const a = document.createElement('a');
  a.href = '#marker';
  a.textContent = 'Advance by link';
  a.onclick = (event) => { event.preventDefault(); k++; paint(); };
  document.querySelector('header').append(a);
  a.focus();
});
for (let i = 0; i < 3; i++) { await enterPage.keyboard.press('Enter'); await pause(90); }
check('setup: six Enter activations advanced the page six times', await enterPage.locator('#label').textContent() === 'TAB-B STEP-9');
await pause(1000);
const viewerP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('viewer.html'), timeout: 20000 });
await send({ cmd: 'stop' });
const viewer = await viewerP;
watch(viewer, 'viewer');
await viewer.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: 60000 });
await viewer.waitForTimeout(1000);

// The SOP's steps, in order, with the colour each one must show.
const list = await viewer.evaluate(async () => {
  const { sopSteps } = await import('./core/sop.js');
  const { stepText } = await import('./core/session.js');
  const m = window.__abx.model;
  // lagMs: from the step to the first DOM change recorded in its tab after it (the click's own repaint)
  return sopSteps(m).map(({ s }) => {
    const tab = m.tabs.find((t) => t.tabId === s.tabId) || {};
    const mut = (tab.events || []).find((e) => e.type === 3 && e.data && e.data.source === 0 && e.timestamp >= s.ts - 50);
    const click = (tab.events || []).find((e) => e.type === 3 && e.data && e.data.source === 2 && e.data.type === 2 && Math.abs(e.timestamp - s.ts) < 1000);
    return { kind: s.kind, text: stepText(s), url: tab.url || s.url || '', lagMs: mut ? mut.timestamp - s.ts : null, clickMs: click ? click.timestamp - s.ts : null };
  });
});
const expected = list.map((x) => {
  const tab = (x.url.match(/tab=([ABC])/) || [])[1];
  const go = x.text.match(/Go ([ABC])(\d)/);
  return go ? `${go[1]}${go[2]}` : tab ? `${tab}0` : null;
});
const rapidSteps = list.flatMap((x, i) => /Advance marker/.test(x.text) ? [i] : []);
for (const [k, i] of rapidSteps.entries()) expected[i] = `A${k + 5}`;
const keySteps = list.flatMap((x, i) => /Advance by key/.test(x.text) ? [i] : []);
for (const [k, i] of keySteps.entries()) expected[i] = `A${k + 9}`;
for (const [label, start] of [['Advance by Enter', 4], ['Advance by link', 7]]) {
  const indices = list.flatMap((s, i) => s.text.includes(label) ? [i] : []);
  for (const [k, i] of indices.entries()) expected[i] = `B${start + k}`;
  check(`${label}: each Enter activation records exactly one click`, indices.length === 3 && indices.every((i) => list[i].kind === 'click'));
}
fs.writeFileSync(path.join(out, 'steps.json'), JSON.stringify(list.map((x, i) => ({ ...x, expect: expected[i] })), null, 1));
check('recording: every alternating click is an SOP step', list.filter((x) => /Go [ABC]\d/.test(x.text)).length === seq.length, `${list.length} SOP steps`);
check('recording: all four same-target clicks in the rapid burst remain distinct', rapidSteps.length === burst.length && burst.at(-1) - burst[0] <= 600,
  `${rapidSteps.length}/${burst.length} clicks in ${burst.at(-1) - burst[0]} ms`);

check('recording: each of the seven rapid Space-key activations is its own SOP step', keySteps.length === keyBurst.length,
  `${keySteps.length}/${keyBurst.length} activations in ${keyBurst.at(-1) - keyBurst[0]} ms`);

if (process.env.ABX_SOPM_DEBUG) {
  const dbg = await viewer.evaluate(async () => {
    const { sopSteps } = await import('./core/sop.js');
    const { Stage } = await import('./stage/stage.js');
    const m = window.__abx.model;
    const host = document.createElement('div'); Object.assign(host.style, { position: 'fixed', left: '0', top: '0', width: '1600px', height: '900px', zIndex: 999 }); document.body.appendChild(host);
    const st = new Stage(host, m, { layout: 'export', format: '16x9', mode: 'director', step: true, keep: 2, cardAfterMs: 0, showStrip: false });
    const out = [];
    let k = 0;
    for (const { s } of sopSteps(m)) {
      const T = s.ts + 220, now = k++ * 2000;
      st.setPinned(s.tabId); st.seek(T);
      for (let n = 0; n < 3; n++) st.frame(T, now + n * 100);
      await new Promise((r) => setTimeout(r, 300));
      st.frame(T, now + 400);
      const tile = st.tiles.get(st.mainId);
      const d = tile && tile.r && tile.r.iframe.contentDocument;
      out.push({ main: st.mainId === s.tabId, tier: tile && tile.tier, state: tile && tile.state, label: d && d.getElementById('label') ? d.getElementById('label').textContent : null, cur: tile && tile.r && tile.r.getCurrentTime && Math.round(tile.r.getCurrentTime()), off: tile && Math.round(T - tile.tab.start) });
    }
    st.destroy(); host.remove();
    return out;
  });
  console.log(JSON.stringify(dbg, null, 0));
}

// Export the SOP (its own window) and wait for the zip.
await viewer.click('#export');
await viewer.waitForSelector('#insExport[data-open]');
await viewer.click('[data-kind="sop"]');
const dl = viewer.waitForEvent('download', { timeout: 300000 });
await viewer.click('[data-go]');
const d = await dl;
const zip = path.join(out, d.suggestedFilename());
await d.saveAs(zip);
await viewer.waitForFunction(() => window.__abxLastExport, null, { timeout: 60000 }).catch(() => {});
const info = await viewer.evaluate(() => { const x = { ...(window.__abxLastExport || {}) }; delete x.md; return x; });
check('SOP exported with one image per step', info.status === 'done' && info.images === list.length, `${info.status} ${info.images} images for ${list.length} steps · ${JSON.stringify(info.diag)}`);
execFileSync('unzip', ['-oq', zip, '-d', path.join(out, 'zip')]);

// Read each image back along a vertical line at 3/4 of the width: runs of each tab's colour.
let matched = 0;
const rows = [];
const classify = (r, g, b) => { const mx = Math.max(r, g, b), mn = Math.min(r, g, b); if (mx - mn < 90) return -1; return mx === r ? 0 : mx === g ? 1 : 2; };
for (let i = 0; i < list.length; i++) {
  const f = path.join(out, 'zip', 'images', `step-${String(i + 1).padStart(2, '0')}.png`);
  if (!fs.existsSync(f)) { rows.push({ i: i + 1, expect: expected[i], error: 'missing' }); continue; }
  const [W, H] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', f], { encoding: 'utf8' }).trim().split(',').map(Number);
  const col = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-vf', `crop=1:${H}:${Math.round(W * 0.75)}:0`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 24 });
  const runs = [0, 0, 0];
  let cur = -1, len = 0;
  const close = () => { if (cur >= 0 && len >= 6) runs[cur]++; };
  for (let y = 0; y < H; y++) {
    const c = classify(col[y * 3], col[y * 3 + 1], col[y * 3 + 2]);
    if (c === cur) len++; else { close(); cur = c; len = 1; }
  }
  close();
  const got = runs.map((n, t) => (n ? `${TABS[t]}${n - 1}` : null)).filter(Boolean);
  const ok = !!expected[i] && got.length === 1 && got[0] === expected[i];
  if (ok) matched++;
  rows.push({ i: i + 1, step: list[i].text, expect: expected[i], got, ok });
  console.log(`     step ${i + 1} (mutation +${list[i].lagMs} ms, click event ${list[i].clickMs} ms): ${list[i].kind} "${list[i].text}" expect ${expected[i]}, image shows ${got.join(' + ') || 'no marker'}${ok ? '' : '  <-- mismatch'}`);
}
fs.writeFileSync(path.join(out, 'markers.json'), JSON.stringify(rows, null, 1));
check('every SOP image shows its own step (tab and state marker)', matched === list.length && list.length > 0, `${matched} of ${list.length} images match`);
check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
await ctx.close();
server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
