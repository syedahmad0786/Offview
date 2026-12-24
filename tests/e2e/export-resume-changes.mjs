// An export cut off without blur, in the extension: the same export goes on from its checkpoint, with the tab's real video.
// One with another blur choice, another list of hidden words or sites, or of a recording that has changed starts from its
// first frame. With something hidden by hand the tab shows its rebuilt page. The checkpoint goes when the export ends, is cancelled, or its recording is deleted.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startExport, exportWindow, finishExport, finishBackgroundExport, ffprobe } from './export-lib.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-resume-changes-'));
const extension = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const start = 1765000000000, url = 'https://example.test/', MOVING = 40000;
const options = { kind: 'video', fps: 30, speed: 1, skip: false, captions: false, trail: false, camera: false };
const text = (id, textContent) => ({ type: 3, id, textContent });
const el = (id, tagName, attributes, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
// The rebuilt page is red; the tab's video is blue for five seconds and then green.
const recording = (id, length) => ({
  format: 'afr-session', version: 2, session: { id, name: 'Checkpoint fixture', startedAt: start, endedAt: start + length }, tabs: [{ tabId: 1, url }],
  chunks: [{ tabId: 1, pageId: 'p1', t0: start, t1: start + length, events: [
    { type: 4, timestamp: start, data: { href: url, width: 1280, height: 720 } },
    { type: 2, timestamp: start + 1, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: 1, childNodes: [
      el(2, 'html', {}, [el(3, 'body', { style: 'margin:0;background:#e01010' }, [el(4, 'p', {}, [text(5, 'Neralza Nolan')]), el(6, 'i', { style: 'position:absolute;top:0;width:1px;height:9px;background:white' })])])] } } },
    ...Array.from({ length: MOVING / 100 }, (_, i) => ({ type: 3, timestamp: start + (i + 1) * 100, data: { source: 0, texts: [], adds: [], removes: [],
      attributes: [{ id: 6, attributes: { style: `position:absolute;top:0;width:${i % 9 + 1}px;height:9px;background:white` } }] } })),
    { type: 3, timestamp: start + length, data: { source: 0, texts: [], adds: [], removes: [], attributes: [] } },
  ] }],
  steps: [{ tabId: 1, ts: start + 400, kind: 'click', target: 'Fixture', url }],
});

const launch = async () => {
  const ctx = await chromium.launchPersistentContext(path.join(work, 'profile'), { channel: 'chromium', headless: true, acceptDownloads: true, viewport: null,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--auto-accept-this-tab-capture', '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'] });
  await ctx.addInitScript(() => { window.__abxExportInStudio = true; });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const control = await ctx.newPage();
  await control.goto(new URL('/settings.html', sw.url()).href);
  return { ctx, control };
};
let { ctx, control } = await launch();

const add = (dump) => control.evaluate(async ({ dump, moving }) => {
  const { importDump, openDB } = await import('/db.js');
  const { openScreenDB, putLane, putGop } = await import('/screen/store.js');
  const { packGop } = await import('/core/screen-lane.js');
  const db = await openDB(), screen = await openScreenDB(), from = dump.session.startedAt, to = from + moving;
  const id = await importDump(db, dump);
  const lane = { sessionId: id, laneId: -1, tabId: 1, source: 'tab-video', kind: 'still', surface: 'tab', label: 'Tab video', state: 'ended', startedAt: from, firstFrameAt: from,
    lastFrameAt: to, endedAt: to, w: 1280, h: 720, codec: 'avc1.42001f', parts: [{ from, to, kind: 'video', fps: 10 }] };
  const chunks = [], canvas = new OffscreenCanvas(lane.w, lane.h), g = canvas.getContext('2d');
  const encoder = new VideoEncoder({ error(e) { throw e; }, output(c, meta) {
    const data = new Uint8Array(c.byteLength);
    c.copyTo(data);
    if (meta.decoderConfig) lane.decoderConfig = meta.decoderConfig;
    chunks.push({ ts: c.timestamp / 1000, key: c.type === 'key', data });
  } });
  encoder.configure({ codec: lane.codec, width: lane.w, height: lane.h, framerate: 10, bitrate: 1e6, avc: { format: 'avc' } });
  for (let at = 0; at < moving; at += 100) {
    g.fillStyle = at < 5000 ? '#1010e0' : '#10c010';
    g.fillRect(0, 0, lane.w, lane.h);
    const frame = new VideoFrame(canvas, { timestamp: (from + at) * 1000 });
    encoder.encode(frame, { keyFrame: !at });
    frame.close();
  }
  await encoder.flush();
  encoder.close();
  await putLane(screen, lane);
  const gop = packGop(chunks, lane);
  await putGop(screen, gop, { bytes: gop.bytes, frames: chunks.length, gops: 1 });
  screen.close(); db.close();
  return id;
}, { dump, moving: MOVING });
// The names of what is kept for unfinished exports of a recording, or null when it has no place at all.
const kept = (id) => control.evaluate(async (id) => {
  const { videoSpoolOwner, videoSpoolDirectory } = await import('/core/video-spool-files.js');
  const names = [];
  try { for await (const [name, file] of await videoSpoolDirectory(await videoSpoolOwner(id))) if ((await file.getFile()).size) names.push(name); }
  catch (e) { if (e.name === 'NotFoundError') return null; throw e; }
  return names.sort();
}, id);
const checkpoint = (names) => names?.find((name) => name.endsWith('.json')) || null;
const setting = (patch) => control.evaluate(async (patch) => {
  const { abxSettings: old } = await chrome.storage.local.get('abxSettings');
  await chrome.storage.local.set({ abxSettings: { ...old, ...patch, blur: { ...old?.blur, ...patch.blur } } });
}, patch);

// Opens Studio and starts the export; resolves once it is known at which frame it begins.
async function begin(id, blur = false, normal = false) {
  const studio = await ctx.newPage();
  await studio.goto(new URL('/viewer.html?session=' + encodeURIComponent(id), control.url()).href);
  await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  // Behind another window Studio exports in the background, and nothing is kept of that.
  await studio.bringToFront();
  await studio.evaluate((on) => { window.__abxExportInStudio = on; }, !normal);
  await studio.evaluate(async () => chrome.windows.update((await chrome.windows.getCurrent()).id, { focused: true }));
  await studio.waitForFunction(async () => (await chrome.tabs.getCurrent()).active && (await chrome.windows.getCurrent()).focused);
  const length = await studio.evaluate(() => window.__abx.model.end - window.__abx.model.playStart);
  await startExport(studio, { ...options, blur, ...(length > 60000 && { range: { from: 0, to: MOVING / length } }) });
  if (normal) return studio;
  const { unblurred, handOnly, withVideo } = await studio.evaluate(() => window.__abx.exportHost.job);
  assert.deepEqual([!!(unblurred || handOnly), !!withVideo], [!blur, !blur], 'the export has the blur that was asked for');
  const page = await exportWindow(studio);
  assert(page, 'an export window');
  await page.waitForFunction(() => window.__abxExportDiag?.resumedFrames != null, null, { polling: 50, timeout: 45000 });
  return { studio, page, from: await page.evaluate(() => window.__abxExportDiag.resumedFrames) };
}
const saved = (page) => page.waitForFunction(() => window.__abxExportDiag?.checkpointFrame > 0, null, { polling: 50, timeout: 45000 });
async function cancel({ studio }) {
  await studio.evaluate(() => window.__abx.exportHost.abort('cancel'));
  await studio.waitForFunction(() => window.__abxLastExport?.status === 'cancelled');
  await studio.close();
}
async function cutOff(id) {
  const run = await begin(id);
  assert.equal(run.from, 0);
  await saved(run.page);
  await run.page.close();
  await run.studio.waitForFunction(() => window.__abxLastExport?.reason === 'window');
  await run.studio.close();
  const names = await kept(id);
  assert(checkpoint(names), 'an export cut off without blur leaves its checkpoint');
  return names;
}
const strongest = (file) => [1, 3, 6].map((at) => { const rgb = colour(file, at); return rgb.indexOf(Math.max(...rgb)); });
const colour = (file, at) => [...execFileSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'crop=2:2:960:540,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'])];
async function finish(id, run) {
  const out = await finishExport(run.studio, work, Date.now(), { timeoutMs: 120000 });
  assert.equal(out.info?.status, 'done', JSON.stringify(out.info));
  assert.deepEqual(strongest(out.file), [2, 2, 1], "the tab's real video before and after the frame it went on from");
  assert.equal(ffprobe(out.file).nb_frames, out.info.frames);
  assert.deepEqual(await kept(id), [], 'a finished export keeps nothing');
  await run.studio.close();
}

try {
  const report = {};
  const short = await add(recording('checkpoint-short', MOVING)), long = await add(recording('checkpoint-long', 31 * 60000));

  const first = await cutOff(short);
  await ctx.close();
  ({ ctx, control } = await launch());
  assert.deepEqual(await kept(short), first, 'the checkpoint is there after the browser started again');
  for (const [name, change, back, blur] of [
    ['blur', () => {}, () => {}, true],
    ['words', () => setting({ blur: { terms: ['Nolan'] } }), () => setting({ blur: { terms: [] } })],
    ['sites', () => setting({ privateSites: ['bank.test'] }), () => setting({ privateSites: [] })],
  ]) {
    await change();
    const run = await begin(short, blur);
    assert.equal(run.from, 0, 'another choice of ' + name + ' starts from the first frame');
    await saved(run.page);
    assert.equal((await kept(short)).filter((file) => file.endsWith('.json')).length, 2, name + ': a checkpoint of its own');
    await cancel(run);
    assert.deepEqual(await kept(short), first, name + ': cancelling removes only its own');
    if (name === 'words') {
      const studio = await begin(short, false, true);
      const out = await finishBackgroundExport(studio, ctx.serviceWorkers()[0], work, { timeoutMs: 120000 });
      assert(out.file, 'a normal export with a hidden word is saved: ' + JSON.stringify(out.info));
      assert.deepEqual(strongest(out.file), [0, 0, 0], 'and shows the rebuilt page, never the video');
      await studio.close();
    }
    await back();
    report[name] = 'from the start';
  }
  const again = await begin(short);
  assert(again.from >= 60, 'the same export goes on from its checkpoint: ' + again.from);
  report.resumedFrames = again.from;
  await finish(short, again);

  await cutOff(long);
  const resumed = await begin(long);
  assert(resumed.from >= 60, 'a long recording goes on from its checkpoint: ' + resumed.from);
  report.longResumedFrames = resumed.from;
  await cancel(resumed);
  assert.deepEqual(await kept(long), [], 'a cancelled export keeps nothing');

  for (const id of [short, long]) {
    await cutOff(id);
    const renamed = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'session.rename', id, name: 'Changed since' }), id);
    assert.equal(renamed?.error, undefined);
    const run = await begin(id);
    assert.equal(run.from, 0, 'a recording changed since starts from the first frame');
    await cancel(run);
  }
  report.changed = 'from the start';

  for (const id of [short, long]) {
    await cutOff(id);
    const deleted = await control.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'session.delete', id }), id);
    assert.equal(deleted?.error, undefined);
    assert.equal(await kept(id), null, 'deleting the recording removes all of it');
  }
  report.deleted = true;
  console.log(JSON.stringify(report));
} finally {
  await ctx.close();
  fs.rmSync(work, { recursive: true, force: true });
}
