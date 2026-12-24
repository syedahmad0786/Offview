// Blank lanes in real Chromium: a lane whose snapshots are a structurally empty app shell (painted purple, so a leak
// is visible) is flagged in Studio and in the Export dialog, left out of the default cut, and after one-click removal
// never reaches the export window or the video. A legitimately dark lane stays in. An agent note is cut in as a card.
//   node tests/e2e/blank-lanes.mjs [outDir]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync as exec } from 'node:child_process';
import { chromium } from 'playwright';
import { root, ffprobe, installExportWindowHook, unfoldExport } from './export-lib.mjs';

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'abx-blank-lanes-'));
fs.mkdirSync(out, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-blank-prof-'));
const ext = path.join(profile, 'extension');
fs.cpSync(process.env.ABX_EXT || path.join(root, 'extension'), ext, { recursive: true });
installExportWindowHook(ext, owner => {
  if (!owner?.__blankTrace) return;
  const encode = VideoEncoder.prototype.encode;
  VideoEncoder.prototype.encode = function (...args) {
    const card = document.querySelector('.xp-title-card');
    const tiles = [...document.querySelectorAll('.xp-inner .tile:not(.is-hidden)')].map(t => Number(t.dataset.tab));
    owner.__blankTrace.push({ tiles, card: card && !card.hidden ? card.querySelector('b').textContent : null,
      model: (window.__abx?.model || owner.__abx?.model)?.tabs?.map(t => t.tabId) });
    return encode.apply(this, args);
  };
});

const START = Date.UTC(2026, 11, 1, 10);
let nid = 1;
const el = (tagName, attributes = {}, childNodes = []) => ({ type: 2, id: nid++, tagName, attributes, childNodes });
const page = (bodyStyle, kids) => ({ type: 0, id: nid++, childNodes: [el('html', {}, [el('head', {}, [el('title', {}, [{ type: 3, id: nid++, textContent: 'Shell' }])]), el('body', { style: bodyStyle }, kids)])] });
const lanes = [
  { host: 'blank.test', node: () => page('margin:0;min-height:100vh;background:#a600ff', [el('div', { id: 'root' })]) },
  { host: 'atlas.test', node: () => page('margin:0;min-height:100vh;background:#008adb', [el('h1', { style: 'margin:0;font:120px sans-serif;color:#ff0000' }, [{ type: 3, id: nid++, textContent: 'PUBLIC BOARD' }])]) },
  { host: 'night.test', node: () => page('margin:0;min-height:100vh;background:#000', [el('h1', { style: 'margin:0;font:96px sans-serif;color:#1c1c1c' }, [{ type: 3, id: nid++, textContent: 'NIGHT DASH' }])]) },
];
// A guessed URL that answered 404: real content (so not blank), but every document it loaded failed.
lanes.push({ host: 'guess.test', row: { errorOnly: true, loadError: { status: 404, at: START + 40 } },
  node: () => page('margin:0;min-height:100vh;background:#00c853', [el('h1', { style: 'margin:0;font:96px sans-serif;color:#003300' }, [{ type: 3, id: nid++, textContent: '404 Not Found' }])]) });
const tabs = lanes.map(({ host, row }, i) => ({ tabId: i + 1, url: `https://${host}/`, title: host, status: 'live', ...row }));
const chunks = lanes.map(({ node }, i) => ({ tabId: i + 1, pageId: 'p' + (i + 1), seq: 0, t0: START, t1: START + 9000, events: [
  { type: 4, timestamp: START, data: { href: tabs[i].url, width: 1280, height: 720 } },
  { type: 2, timestamp: START + 1, data: { initialOffset: { left: 0, top: 0 }, node: node() } },
  { type: 3, timestamp: START + 9000, data: { source: 1, positions: [{ x: 5, y: 5, id: 1, timeOffset: 0 }] } },
] }));
const click = (tabId, ts) => ({ tabId, ts: START + ts, kind: 'click', verb: 'Clicked', target: 'Next', url: tabs[tabId - 1].url });
const steps = [click(1, 600), click(2, 1000), click(4, 1800), click(3, 4200), click(2, 7600),
  { tabId: 4, ts: START + 60, kind: 'loaderror', status: 404, label: 'Page failed to load (404)' },
  { ts: START + 2500, kind: 'note', title: 'Checking the report', text: 'Comparing the two totals before saving.' }];
const fixture = { format: 'afr-session', version: 2, session: { name: 'Blank lanes', startedAt: START, endedAt: START + 9000 }, tabs, chunks, steps };

const ctx = await chromium.launchPersistentContext(path.join(profile, 'browser'), { channel: 'chromium', headless: true, viewport: { width: 1440, height: 900 },
  acceptDownloads: true, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
const errors = [];
const shot = (p, name) => p.screenshot({ path: path.join(out, name + '.png') });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href;
  const p = await ctx.newPage();
  await p.addInitScript(() => { window.__abxExportInStudio = true; });
  p.on('pageerror', e => errors.push(e.message));
  await p.goto(origin + 'settings.html');
  const id = await p.evaluate(async dump => {
    const s = await import('/db.js'), db = await s.openDB();
    try { return await s.importDump(db, dump); } finally { db.close(); }
  }, fixture);
  await p.goto(origin + 'viewer.html?session=' + encodeURIComponent(id) + '&t=2700');
  await p.waitForFunction(() => window.__abx?.stage && window.__abx.model?.tabs.length === 4);
  await p.waitForFunction(() => !document.querySelector('#noteCard').hidden);
  assert.match(await p.locator('#noteCard').innerText(), /Checking the report/);
  assert.ok(await p.locator('#log li.note').count() === 1, 'the note is in the step list');
  await shot(p, '1-studio-note-card');

  // Export dialog: the whole-lane scan marks the shell lane Blank and leaves it out of the default selection.
  await p.locator('#export').click();
  await unfoldExport(p);
  const rows = await p.locator('#insExport .xd-tab').allInnerTexts();
  assert.equal(rows.length, 4);
  assert.match(rows[3], /guess\.test[\s\S]*Failed to load/);
  assert.equal(await p.locator('[data-scene-tab="3"]').isChecked(), false, 'a lane that only failed to load is not selected by default');
  assert.match(rows[0], /blank\.test[\s\S]*Blank/);
  assert.equal(await p.locator('[data-scene-tab="0"]').isChecked(), false, 'a verified blank lane is not selected by default');
  assert.equal(await p.locator('[data-scene-tab="1"]').isChecked(), true);
  assert.equal(await p.locator('[data-scene-tab="2"]').isChecked(), true, 'a dark lane is legitimate content');
  await p.locator('[data-scene-tab="0"]').check();
  await p.waitForSelector('.xd-blank-note');
  assert.match(await p.locator('.xd-blank-note').innerText(), /recorder saw as blank/);
  await p.locator('.xd-tablist').scrollIntoViewIfNeeded();
  await shot(p, '2-export-dialog-blank-selected');
  await p.locator('[data-scene-tab="0"]').uncheck();
  await p.locator('[data-scene-tab="3"]').check();
  await p.waitForSelector('.xd-failed');
  assert.match(await p.locator('.xd-failed').innerText(), /Pages that failed to load \(0:0\d( across the selected tabs)?\) are left out of the video/);
  await p.locator('.xd-failed').scrollIntoViewIfNeeded();
  await shot(p, '2b-export-dialog-failed-selected');
  await p.locator('[data-scene-tab="3"]').uncheck();
  await p.locator('#insExport [data-close]').click();

  // Studio: each lane warning names its lane; one click removes it.
  const warnings = {};
  for (let k = 0; k < 2; k++) {
    await p.waitForFunction(() => !document.querySelector('#laneHealth').hidden && !document.querySelector('#removeLane').hidden);
    const text = await p.locator('#laneHealthText').innerText();
    const kind = /guess\.test/.test(text) ? 'failed' : 'blank';
    warnings[kind] = text;
    await shot(p, kind === 'blank' ? '3-studio-blank-lane-warning' : '3b-studio-failed-lane-warning');
    await p.locator('#removeLane').click();
    await p.waitForFunction(n => window.__abx.model.tabs.length === n, 3 - k);
  }
  assert.match(warnings.blank, /blank\.test · No visible content was captured in this lane/);
  assert.match(warnings.failed, /guess\.test · This page failed to load \(404\)\. It isn’t selected by default for video\./);
  await p.waitForFunction(() => !document.querySelector('#restoreLanes').hidden);
  assert.match(await p.locator('#laneHealthText').innerText(), /2 lanes removed/);
  assert.equal(await p.evaluate(() => window.__abx.stage.tiles.has(4)), false);
  assert.equal(await p.evaluate(() => window.__abx.model.steps.some(s => s.tabId === 1 && s.kind !== 'note')), false, 'the removed lane’s steps are gone; notes are narration and stay');
  assert.equal(await p.evaluate(() => window.__abx.model.steps.some(s => s.kind === 'note')), true);
  assert.equal(await p.evaluate(() => window.__abx.model.steps.some(s => s.tabId === 1)), false);
  assert.equal(await p.evaluate(() => window.__abx.stage.tiles.has(1)), false);
  await shot(p, '4-studio-lane-removed');

  await p.locator('#export').click();
  await unfoldExport(p);
  const after = await p.locator('#insExport .xd-tab').allInnerTexts();
  assert.equal(after.length, 2);
  assert.ok(!after.some(r => /blank\.test/.test(r)), 'a removed lane is not offered for export');
  await p.locator('#insTabStyle').click();
  for (const opt of ['camera', 'trail', 'captions']) await p.locator(`[data-opt="${opt}"]`).uncheck();
  await p.locator('#insTabExport').click();
  await p.locator('[data-length="full"]').click(); // the full length
  assert.equal(await p.locator('[data-opt="notes"]').isChecked(), true, 'note cards are on by default');
  await p.evaluate(() => { window.__blankTrace = []; window.__abxLastExport = null; });
  const downloaded = p.waitForEvent('download', { timeout: 180000 });
  await p.locator('[data-go]').click();
  const download = await downloaded;
  const movie = path.join(out, 'removed-lane.mp4');
  await download.saveAs(movie);
  await p.waitForFunction(() => window.__abxLastExport?.status === 'done', null, { timeout: 60000 });
  const trace = await p.evaluate(() => window.__blankTrace);
  const info = ffprobe(movie);
  assert.equal(trace.length, info.nb_frames);
  assert.ok(trace.every(r => !r.tiles.includes(1) && !r.tiles.includes(4)), 'no frame shows a removed lane');
  assert.ok(trace.every(r => !r.model || (!r.model.includes(1) && !r.model.includes(4))), 'the export window never receives a removed lane');
  const cards = trace.filter(r => r.card);
  assert.ok(cards.length >= 15 && cards.every(r => r.card === 'Checking the report'), JSON.stringify(cards.slice(0, 3)));
  assert.ok(trace.some(r => r.tiles.includes(3) && !r.card), 'the dark lane is in the cut');
  const W = 64, H = 36, stride = W * H * 3;
  const rgb = exec('ffmpeg', ['-v', 'error', '-i', movie, '-vf', `scale=${W}:${H}:flags=neighbor,format=rgb24`, '-f', 'rawvideo', '-'], { maxBuffer: 64 << 20 });
  let purple = 0, blue = 0, green = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    if (Math.abs(rgb[i] - 166) < 24 && rgb[i + 1] < 30 && rgb[i + 2] > 220) purple++;
    if (rgb[i] < 20 && Math.abs(rgb[i + 1] - 138) < 20 && Math.abs(rgb[i + 2] - 219) < 20) blue++;
    if (rgb[i] < 30 && rgb[i + 1] > 170 && rgb[i + 2] > 50 && rgb[i + 2] < 120) green++;
  }
  assert.equal(purple, 0, 'no pixel of the removed blank lane');
  assert.equal(green, 0, 'no pixel of the removed failed-to-load lane');
  assert.ok(blue > stride / 3 * 5, 'the kept lane is visible');
  const n = trace.findIndex(r => r.card);
  exec('ffmpeg', ['-v', 'error', '-y', '-i', movie, '-vf', `select=eq(n\\,${n + 3})`, '-frames:v', '1', path.join(out, '5-video-note-card.png')]);
  const k = trace.findIndex(r => r.tiles.includes(3) && !r.card);
  exec('ffmpeg', ['-v', 'error', '-y', '-i', movie, '-vf', `select=eq(n\\,${k + 3})`, '-frames:v', '1', path.join(out, '6-video-dark-lane.png')]);

  await p.locator('#restoreLanes').click();
  await p.waitForFunction(() => window.__abx.model.tabs.length === 4);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, out, frames: info.nb_frames, cardFrames: cards.length, purple, green, blue }));
} finally {
  await ctx.close();
}
