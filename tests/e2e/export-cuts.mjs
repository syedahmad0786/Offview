// Export cuts in Studio: "Walkthrough" (waits shortened) and "Full recording" (every recorded moment, start
// to end) on a synthetic agent task with background tabs, long idle spans and few actions.
//   1. The dialog shows both lengths before export, from the same plan the export runs.
//   2. Full recording, with a tab hidden from video exports and Camera zoom off, gives a file of N seconds within one
//      frame; the walkthrough gives the length the dialog showed.
//   3. Camera zoom off keeps the page at one scale for the whole export (no zoom, no pan); on, it zooms toward actions.
// ABX_CUT_MINUTES=10 makes the recording that long and samples browser memory while the full cut exports.
// Usage: node tests/e2e/export-cuts.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exportWindow, ffprobe, finishExport, launch, lumaScan, memSampler, openViewer, serve, startExport, unfoldExport } from './export-lib.mjs';
import { makeAgentTask } from '../fixtures/agent-task.mjs';
import { CLOSING_HOLD_MS } from '../../extension/core/recording-end.js';

const minutes = Number(process.env.ABX_CUT_MINUTES || 1);
const seconds = Math.round(minutes * 60);
const played = seconds * 1000 + CLOSING_HOLD_MS; // what changed last is held after the end
const fps = 15;
const frameMs = 1000 / fps;
const plan = {
  1: { start: 0, clicks: [3, 6, Math.round(seconds * 0.6)], every: 5 },
  2: { start: 4, clicks: [Math.round(seconds * 0.4)], scrolls: [Math.round(seconds * 0.3)], every: 2 },
  3: { start: 9, clicks: [seconds - 5], every: 3 },
};
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-export-cuts-'));
const file = path.join(out, 'session.json');
fs.writeFileSync(file, JSON.stringify(makeAgentTask({ seconds, plan, id: 'export-cuts', start: Date.now() - seconds * 1000 - 60000 })));
const { server, base } = await serve(file);
const { ctx, profile } = await launch();
const errors = [];
// While an export runs: memory, and every transform the export window's main tile is drawn with.
function watch(p, mem) {
  const scales = new Set(), moves = new Set();
  return { scales, moves, async sample() {
    mem?.take();
    const pop = await exportWindow(p);
    const t = await pop?.evaluate(() => document.querySelector('.tile.is-main .tile-cam')?.style.transform || null).catch(() => null);
    const m = t && /translate\(([-\d.]+)px, ([-\d.]+)px\) scale\(([\d.]+)\)/.exec(t);
    if (m) { scales.add(Number(m[3]).toFixed(3)); moves.add(m[1] + ',' + m[2]); }
  } };
}
try {
  const p = await openViewer(ctx, base, errors);
  assert.equal(await p.evaluate(() => window.__abx.model.end - window.__abx.model.start), played);

  // 1. both lengths before export
  await p.click('#export');
  await p.waitForSelector('#insExport[data-open]');
  const lengths = () => p.evaluate(() => Object.fromEntries([...document.querySelectorAll('[data-length][data-ms]')].map((e) => [e.dataset.length, { ms: Number(e.dataset.ms) }])));
  const line = () => p.textContent('.xd-length');
  const shown = await lengths();
  assert.equal(shown.full.ms, played, JSON.stringify(shown));
  assert.ok(shown.walkthrough.ms < shown.full.ms * 0.6, 'the walkthrough shortens the waits: ' + JSON.stringify(shown));
  assert.deepEqual(await p.$$eval('[data-length]', (b) => b.map((x) => [x.dataset.length, x.getAttribute('aria-pressed'), x.disabled])),
    [['walkthrough', 'true', false], ['full', 'false', false], ['sel', 'false', true]], 'Walkthrough is the default; no selection');
  assert.equal(await p.$('[data-opt="skip"]'), null, '"Skip idle" is replaced by the Length choice');
  assert.equal(await p.$('[data-range]'), null, 'Range is part of the Length choice');
  const fmt = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
  const walkLine = await line();
  assert.match(walkLine, new RegExp('^\\d+:\\d\\d → ' + fmt(shown.walkthrough.ms) + ' · Every action'), walkLine);
  assert.match(await p.textContent('.xd-est'), new RegExp('^Export will be ' + fmt(shown.walkthrough.ms) + ' · MP4'));
  const controls = await p.$$eval('#insExport button, #insExport input[type=checkbox]', (els) => els.length);
  // hide tab 3 from this recording's videos: the full cut still covers the whole recording
  await unfoldExport(p);
  await p.click('#xdHide2');
  const hidden = await lengths();
  assert.equal(hidden.full.ms, played, 'full length with a hidden tab: ' + JSON.stringify(hidden));
  await p.click('[data-length="full"]');
  assert.equal(Number(await p.getAttribute('[data-video-length]', 'data-video-length')), played, 'the line says the chosen length');
  assert.match(await line(), new RegExp('^' + fmt(seconds * 1000) + ' → ' + fmt(played) + ' · Every recorded moment, start to end'));
  // a selection on the timeline becomes the third choice, every moment inside it
  await p.click('[data-close]');
  await p.evaluate(() => { const m = window.__abx.model; window.__abx.tl.setSelection({ from: m.start + 10000, to: m.start + 40000 }); });
  await p.click('#export');
  await p.waitForSelector('#insExport[data-open]');
  assert.equal(await p.getAttribute('[data-length="sel"]', 'aria-pressed'), 'true', 'an existing selection is picked');
  assert.equal(Number(await p.getAttribute('[data-length="sel"]', 'data-ms')), 30000);
  assert.match(await line(), /^0:30 → 0:30 · The selection, every moment$/);
  assert.equal(await p.$$eval('#insExport button, #insExport input[type=checkbox]', (els) => els.length), controls, 'the dialog has as many controls with a selection');
  await p.evaluate(() => window.__abx.tl.setSelection(null));
  await p.click('[data-close]');
  console.log(`dialog: "${walkLine}"; walkthrough ${shown.walkthrough.ms} ms, full ${shown.full.ms} ms of a ${seconds} s recording; full with tab 3 hidden ${hidden.full.ms} ms; a 30 s selection 30000 ms; ${controls} controls with or without a selection`);

  // 2. full recording, zoom off
  const mem = memSampler(profile);
  const t0 = await startExport(p, { kind: 'video', format: '16x9', fps, speed: 1, cut: 'full', camera: false });
  const fullCam = watch(p, mem);
  const full = await finishExport(p, out, t0, { mem: fullCam });
  assert.ok(fullCam.scales.size === 1 && fullCam.moves.size === 1, 'Camera zoom off: one scale and one position: ' + JSON.stringify([[...fullCam.scales], [...fullCam.moves]]));
  assert.equal(full.info?.status, 'done', JSON.stringify(full.info));
  const f = ffprobe(full.file);
  assert.ok(Math.abs(f.nb_frames - played / 1000 * fps) <= 1, `full: ${f.nb_frames} frames for ${seconds} s`);
  assert.ok(Math.abs(f.duration * 1000 - played) <= frameMs, `full: ${f.duration} s for ${seconds} s`);
  assert.deepEqual(lumaScan(full.file).blacks, [], 'no black frame');
  const exported = await p.evaluate(() => window.__abx.prefs?.export || null);
  assert.equal(exported?.cut, 'full', 'the dialog remembers the cut');
  const m = mem.summary();
  console.log(`full recording: ${f.nb_frames} frames, ${f.duration.toFixed(3)} s for a ${seconds} s recording, ${fs.statSync(full.file).size} bytes in ${(full.ms / 1000).toFixed(1)} s; browser PSS peak ${m?.peakTotalMB} MB, renderer peak ${m?.peakRendererMB} MB over ${m?.n} samples`);

  // 3. walkthrough, zoom on: the length the dialog showed (with tab 3 still hidden)
  const t1 = await startExport(p, { kind: 'video', format: '16x9', fps, speed: 1, cut: 'walkthrough', camera: true });
  const walkCam = watch(p);
  const walk = await finishExport(p, out, t1, { mem: walkCam });
  assert.ok(walkCam.scales.size > 1, 'Camera zoom on: the camera zooms: ' + JSON.stringify([...walkCam.scales]));
  assert.equal(walk.info?.status, 'done', JSON.stringify(walk.info));
  const w = ffprobe(walk.file);
  assert.ok(Math.abs(w.duration * 1000 - hidden.walkthrough.ms) <= frameMs, `walkthrough: ${w.duration} s, dialog said ${hidden.walkthrough.ms} ms`);
  console.log(`camera: zoom off drew the main tile at ${[...fullCam.scales]} only (${fullCam.moves.size} position); zoom on at ${walkCam.scales.size} scales`);
  console.log(`walkthrough: ${w.nb_frames} frames, ${w.duration.toFixed(3)} s, as the dialog said (${hidden.walkthrough.ms} ms)`);
  assert.deepEqual(errors, []);
  console.log('export cuts: OK');
} finally {
  await ctx.close();
  server.close();
  fs.rmSync(out, { recursive: true, force: true });
}
