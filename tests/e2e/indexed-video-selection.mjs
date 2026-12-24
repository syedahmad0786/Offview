import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync as exec } from 'node:child_process';
import { chromium } from 'playwright';
import { root, ffprobe, startExport, finishExport, frontAfterInstall, installExportWindowHook } from './export-lib.mjs';
import { START, HOUR } from '../../perf/long-fixture.mjs';

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'abx-indexed-scenes-'));
fs.mkdirSync(out, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-indexed-prof-'));
const ext = path.join(profile, 'extension');
fs.cpSync(process.env.ABX_EXT || path.join(root, 'extension'), ext, { recursive: true });
installExportWindowHook(ext, observeEncoder);
const sites = ['atlas.test', 'orchid.test'];
const colors = ['#008adb', '#a600ff'];
const targets = ['MAPLE', 'ORCHID'];
const tabs = sites.map((host, i) => ({ tabId: i + 1, url: `https://${host}/hidden-path`, title: `Private title ${targets[i]}`, status: 'live' }));
const chunks = [], steps = [];
for (const { tabId, url } of tabs) {
  for (const [seq, offset] of [0, HOUR].entries()) {
    const timestamp = START + offset;
    chunks.push({ tabId, pageId: `p${tabId}`, seq, t0: timestamp, t1: timestamp + 6000, events: [
      { type: 4, timestamp, data: { href: url, width: 1280, height: 720 } },
      { type: 2, timestamp: timestamp + 1, data: { initialOffset: { left: 0, top: 0 }, node: {
        type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
          { type: 2, id: 3, tagName: 'body', attributes: { style: `margin:0;min-height:100vh;background:${colors[tabId - 1]}` }, childNodes: [
            { type: 2, id: 4, tagName: 'h1', attributes: { style: 'margin:0;font:120px sans-serif;color:#ff0000' }, childNodes: [{ type: 3, id: 5, textContent: 'PUBLIC BOARD' }] },
          ] },
        ] }],
      } } },
      { type: 3, timestamp: timestamp + 6000, data: { source: 0, adds: [], removes: [], attributes: [], texts: [] } },
    ] });
    steps.push({ tabId, ts: timestamp + (tabId === 1 ? 300 : 850), kind: 'click', verb: 'Clicked', target: targets[tabId - 1], url });
  }
}
const fixture = { format: 'afr-session', version: 2, session: { name: 'Synthetic selector', startedAt: START, endedAt: START + HOUR + 6000 }, tabs, chunks, steps };
const ctx = await chromium.launchPersistentContext(path.join(profile, 'browser'), { channel: 'chromium', headless: true, viewport: null,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
const ff = (args) => exec('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 64 << 20 });
function countScreens(file, frames, selected, cards) {
  const rgb = ff(['-i', file, '-vf', 'scale=64:36:flags=neighbor,format=rgb24', '-threads', '1', '-f', 'rawvideo', '-']);
  const stride = 64 * 36 * 3;
  assert.equal(rgb.length, frames * stride);
  for (let n = 0; n < frames; n++) {
    const counts = [0, 0];
    for (let i = n * stride; i < (n + 1) * stride; i += 3) {
      if (rgb[i] < 16 && Math.abs(rgb[i + 1] - 138) < 16 && Math.abs(rgb[i + 2] - 219) < 16) counts[0]++;
      if (Math.abs(rgb[i] - 166) < 16 && rgb[i + 1] < 16 && rgb[i + 2] > 239) counts[1]++;
    }
    assert.equal(counts[1 - selected], 0, `excluded body on frame ${n}`);
    assert.ok(n < cards || counts[selected] > 60, `selected body missing on frame ${n}: ${counts}`);
  }
}
const ocr = file => exec('tesseract', [file, 'stdout', '--psm', '6'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).toUpperCase();
function observeEncoder(owner) {
  if (!owner?.__maskTrace) return;
  const encode = VideoEncoder.prototype.encode;
  let visitedPrivate = false, changes = 0;
  VideoEncoder.prototype.encode = function (...args) {
    const tile = document.querySelector('.xp-inner .tile.is-main');
    const heading = tile?.querySelector('iframe')?.contentDocument?.querySelector('h1');
    const trace = owner.__maskTrace;
    const row = { tab: Number(tile?.dataset.tab), sensitive: heading?.textContent.includes('@'), reused: window.__abxExportDiag?.reused || 0 };
    const justReused = row.reused === (trace.at(-1)?.reused ?? 0) + 1;
    const result = encode.apply(this, args);
    visitedPrivate ||= row.tab === 2;
    if (visitedPrivate && row.tab === 1 && justReused && changes < 2) {
      heading.firstChild.nodeValue = changes === 0 ? 'cache-boundary@example.test' : 'PUBLIC BOARD';
      row.afterEncode = changes++ === 0 ? 'protect' : 'restore';
    }
    trace.push(row);
    return result;
  };
}
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href;
  await ctx.addInitScript(() => { window.__abxExportInStudio = true; });
  const page = await ctx.newPage();
  await page.goto(origin + 'settings.html');
  const id = await page.evaluate(async dump => {
    const s = await import('/db.js'), db = await s.openDB();
    try { return await s.importDump(db, dump); } finally { db.close(); }
  }, fixture);
  await page.goto(origin + 'viewer.html?session=' + encodeURIComponent(id));
  await page.waitForFunction(() => window.__abx?.replay && window.__abx?.stage);
  await frontAfterInstall(page);
  let interrupted = false;
  for (const [selected, layout, restart] of process.env.ABX_MASK_ONLY ? [] : [[0, 'grid'], [0, 'director'], [1, 'grid'], [0, 'grid', true], [0, 'grid', true]]) {
    await page.locator('#export').click();
    await page.locator('#insExport[data-open]').waitFor();
    await page.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
    await page.locator(`[data-layout="${layout}"]`).click();
    for (let i = 0; i < 2; i++) await page.locator('[data-scene-tab]').nth(i).setChecked(i === selected);
    await page.locator('#insTabStyle').click();
    await page.locator('[data-opt="camera"]').uncheck();
    await page.locator('[data-opt="trail"]').uncheck();
    await page.locator('[data-opt="captions"]').check();
    const clip = layout === 'director';
    // Length Walkthrough (the default) is Offview's cut and places its own cards: no title card per scene
    if (clip) assert.equal(await page.locator('[data-opt="titleCard"]').isDisabled(), true);
    await page.locator('#insTabExport').click();
    if (clip) await page.locator('[data-opt="separate"]').check();
    await page.evaluate(() => { window.__abxLastExport = null; });
    const opened = ctx.waitForEvent('page', { predicate: p => /export\.html/.test(p.url()) });
    const abort = restart && !interrupted;
    const downloaded = abort ? null : page.waitForEvent('download', { timeout: 120000 });
    downloaded?.catch(() => {});
    await page.locator('[data-go]').click();
    const pop = await opened;
    if (abort) {
      await pop.waitForFunction(() => window.__abxExportDiag?.checkpointFrame > 0, null, { polling: 16 });
      await pop.close();
      await page.waitForFunction(() => window.__abxLastExport?.status === 'cancelled');
      interrupted = true;
      continue;
    }
    const download = await downloaded;
    const stem = `${layout}-${selected + 1}${restart ? '-resumed' : ''}`;
    const movie = path.join(out, stem + '.mp4');
    if (clip) {
      const zip = path.join(out, stem + '.zip');
      await download.saveAs(zip);
      assert.deepEqual(exec('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n').sort(), ['chapters.txt', 'scene-001.mp4']);
      assert.equal(exec('unzip', ['-p', zip, 'chapters.txt'], { encoding: 'utf8' }).trim(), '00:00:00.000\tatlas.test');
      fs.writeFileSync(movie, exec('unzip', ['-p', zip, 'scene-001.mp4']));
    } else await download.saveAs(movie);
    await page.waitForFunction(() => window.__abxLastExport?.status === 'done');
    const diag = await page.evaluate(() => window.__abxLastExport.diag);
    assert.ok(restart ? diag.resumedFrames > 0 && diag.rangeReads >= 1 : diag.rangeReads >= 2, JSON.stringify(diag));
    const frames = ffprobe(movie).nb_frames;
    const cards = 0;
    countScreens(movie, frames, selected, cards);
    ff(['-i', movie, '-vf', `select=gte(n\\,${cards}),crop=1480:112:0:968,scale=740:56,tile=1x12:padding=3:color=black`, '-fps_mode', 'passthrough', path.join(out, stem + '-caption-%03d.png')]);
    const transcript = fs.readdirSync(out).filter(x => x.startsWith(stem + '-caption-')).sort().map(x => ocr(path.join(out, x))).join('\n');
    fs.writeFileSync(path.join(out, stem + '-ocr.txt'), transcript);
    assert.match(transcript, new RegExp(targets[selected]));
    assert.doesNotMatch(transcript, new RegExp(targets[1 - selected]));
    console.log(`${stem}: ${frames} decoded frames, ${diag.rangeReads} range reads, caption ${targets[selected]} only${clip ? ', chapter atlas.test' : ''}${restart ? `, resumed at ${diag.resumedFrames}` : ''}`);
  }
  const maskFixture = structuredClone(fixture);
  for (const c of maskFixture.chunks.filter(c => c.seq === 0)) {
    const mutation = (offset, value) => ({ type: 3, timestamp: START + offset, data: { source: 0, adds: [], removes: [], attributes: [], texts: [{ id: 5, value }] } });
    c.events.pop();
    if (c.tabId === 1) c.events.push(mutation(3000, 'probe@example.test'), mutation(5700, 'PUBLIC BOARD'));
    c.t1 = c.events.at(-1).timestamp;
  }
  maskFixture.steps = [[1, 250], [2, 9000], [1, 15500]].map(([tabId, ts]) =>
    ({ tabId, ts: START + ts, kind: 'click', verb: 'Clicked', target: 'Next', url: tabs[tabId - 1].url }));
  const maskId = await page.evaluate(async dump => {
    await chrome.storage.local.set({ abxSettings: { privateSites: ['orchid.test'], blur: { enabled: true, chosen: true } } });
    const s = await import('/db.js'), db = await s.openDB();
    try { return await s.importDump(db, dump); } finally { db.close(); }
  }, maskFixture);
  await page.goto(origin + 'viewer.html?session=' + encodeURIComponent(maskId));
  await page.waitForFunction(() => window.__abx?.replay && window.__abx?.stage);
  const range = await page.evaluate(() => {
    window.__maskTrace = [];
    const m = window.__abx.model;
    return { from: 0, to: 18000 / (m.end - m.playStart) };
  });
  const t0 = await startExport(page, { kind: 'video', format: '16x9', layout: 'director', range, fps: 15, skip: false, captions: false, camera: false, trail: false });
  const mask = await finishExport(page, out, t0, { timeoutMs: 120000 });
  assert.equal(mask.info?.status, 'done', JSON.stringify(mask.info));
  const trace = await page.evaluate(() => window.__maskTrace);
  assert.equal(trace.length, ffprobe(mask.file).nb_frames, JSON.stringify(mask.info.diag));
  const rgb = ff(['-i', mask.file, '-vf', 'scale=160:90:flags=neighbor,format=rgb24', '-threads', '1', '-f', 'rawvideo', '-']);
  const stride = 160 * 90 * 3;
  assert.equal(rgb.length, trace.length * stride);
  const groups = [];
  for (const [n, row] of trace.entries()) {
    const phase = row.tab === 2 ? 'private' : row.sensitive ? 'sensitive' : 'public';
    if (groups.at(-1)?.phase !== phase) groups.push({ phase, frames: 0, reused: 0, visible: 0 });
    const group = groups.at(-1);
    group.frames++;
    if (row.reused > (trace[n - 1]?.reused || 0)) group.reused++;
    let red = 0;
    for (let i = n * stride; i < (n + 1) * stride; i += 3) {
      if (rgb[i] > 155 && rgb[i + 1] < 70 && rgb[i + 2] < 65) red++;
    }
    if (red > 5) group.visible++;
    if (phase !== 'public') assert.equal(red, 0, `stale red heading in protected frame ${n}: ${JSON.stringify({ phase, red, row })}`);
  }
  assert.equal(mask.info.diag.reused, groups.reduce((n, g) => n + g.reused, 0));
  assert.deepEqual(groups.map(g => g.phase), ['public', 'sensitive', 'public', 'private', 'public', 'sensitive', 'public'], JSON.stringify(groups));
  for (const g of groups) {
    if (g.phase === 'public') assert.ok(g.visible >= g.frames - 2, JSON.stringify(g));
  }
  assert.ok(groups.slice(2).every(g => g.reused > 0), `expected cached frames on each side of both mask-policy changes: ${JSON.stringify(groups)}`);
  for (let n = 1; n < trace.length; n++) if (trace[n].tab !== trace[n - 1].tab) {
    assert.equal(trace[n].reused, trace[n - 1].reused, 'must render a fresh frame on a tab cut');
    assert.ok(trace[n].reused > trace[n - 8].reused && trace[n + 11].reused > trace[n].reused, 'verified reuse on both sides of the tab cut');
  }
  const boundaries = trace.flatMap((r, n) => r.afterEncode ? [n] : []);
  assert.deepEqual(boundaries.map(n => trace[n].afterEncode), ['protect', 'restore']);
  for (const n of boundaries) {
    const protect = trace[n].afterEncode === 'protect';
    assert.equal(trace[n].tab, trace[n + 1].tab);
    assert.equal(trace[n].reused, trace[n - 1].reused + 1, `frame ${n} must be a cache hit immediately before mutation`);
    assert.equal(trace[n + 1].reused, trace[n].reused, `frame ${n + 1} must use a fresh capture`);
    assert.equal(trace[n].sensitive, !protect);
    assert.equal(trace[n + 1].sensitive, protect);
    const pixels = ff(['-i', mask.file, '-vf', `select=between(n\\,${n}\\,${n + 1}),format=rgb24`, '-fps_mode', 'passthrough', '-threads', '1', '-f', 'rawvideo', '-']);
    const frameBytes = 1920 * 1080 * 3;
    assert.equal(pixels.length, frameBytes * 2);
    const red = [0, 0];
    for (let i = 0; i < pixels.length; i += 3) if (pixels[i] > 155 && pixels[i + 1] < 70 && pixels[i + 2] < 65) red[Number(i >= frameBytes)]++;
    assert.equal(red[protect ? 1 : 0], 0, 'no heading ink in protected frame');
    assert.ok(red[protect ? 0 : 1] > 1000, `visible heading positive control: ${red}`);
    console.log(`${trace[n].afterEncode}: cached frame ${n} → fresh frame ${n + 1} (zero-based), full-frame red pixels ${red.join(' → ')}`);
  }
  console.log('Decoded mask/scene transitions with verified reuse:', JSON.stringify(groups));
} finally {
  await ctx.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
