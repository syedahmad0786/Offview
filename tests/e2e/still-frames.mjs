// A clean export writes a picture that does not change once and leaves it up, instead of encoding it for every frame.
// Nothing that did change may be lost by that. One recorded page has a script-driven blinking cursor, a small number
// that counts, a hover colour, a dot of a few pixels and long stretches in which nothing happens. In the saved file
// every one of those changes must stand on the frame of its own time, nothing else may change, every frame must lie
// on the frame grid, and the file must be as long as the tab. The drawn chat of the same recording is checked too: each
// message appears on its own frame.
// KEEP=1 keeps the file.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { finishBackgroundExport, gridFrames, root, savedViewer } from './export-lib.mjs';

const ext = process.env.ABX_EXT || path.join(root, 'extension');
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-still-frames-'));
const start = 1765000000000, seconds = 40, fps = 15, url = 'https://example.test/editor';

// What changes, and where: areas in page pixels (1280x720; the file is 1.5 times that).
const areas = { cursor: [100, 200, 8, 32], count: [100, 300, 120, 40], hover: [400, 200, 160, 60], dot: [900, 500, 6, 6] };
const changes = { cursor: [], count: [], hover: [], dot: [] };
let id = 10;
const el = (tagName, attributes, childNodes = []) => ({ type: 2, id: id++, tagName, attributes, childNodes });
const text = textContent => ({ type: 3, id: id++, textContent });
const box = ([x, y, w, h], more = '') => 'position:absolute;left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px;' + more;
const cursor = el('i', { style: box(areas.cursor, 'background:#000') });
const digits = text('100'), count = el('b', { style: box(areas.count, 'font:32px monospace') }, [digits]);
const button = el('button', { class: 'go', style: box(areas.hover) }, [text('Go')]);
const dot = el('i', { style: box(areas.dot, 'background:#fff') });
const node = { type: 0, id: 1, childNodes: [el('html', {}, [
  el('head', {}, [el('style', {}, [{ ...text('body{margin:0;background:#fff;font:16px sans-serif}.go{border:0;background:#ddd}.go:hover{background:#c33}'), isStyle: true }])]),
  el('body', {}, [el('h1', {}, [text('Notes')]), cursor, count, button, dot, ...Array.from({ length: 30 }, (_, i) => el('p', { style: 'margin:4px 0 4px 1000px' }, [text('Line ' + i)]))]),
])] };
const events = [
  { type: 4, timestamp: start, data: { href: url, width: 1280, height: 720 } },
  { type: 2, timestamp: start + 1, data: { node, initialOffset: { left: 0, top: 0 } } },
];
const style = (at, target, value) => events.push({ type: 3, timestamp: start + at, data: { source: 0, texts: [], adds: [], removes: [], attributes: [{ id: target.id, attributes: { style: value } }] } });
const pointer = (at, x, y, target) => events.push({ type: 3, timestamp: start + at, data: { source: 1, positions: [{ x, y, id: target, timeOffset: 0 }] } });
// 2 s to 12 s: the cursor blinks every 530 ms, as in a text field
for (let at = 2000, on = false; at < 12000; at += 530, on = !on) { style(at, cursor, box(areas.cursor, 'background:' + (on ? '#000' : '#fff'))); changes.cursor.push(at); }
// 5 s to 9 s: the number counts, once every 400 ms
for (let at = 5010, n = 101; at < 9000; at += 400, n++) { events.push({ type: 3, timestamp: start + at, data: { source: 0, texts: [{ id: digits.id, value: String(n) }], adds: [], removes: [], attributes: [] } }); changes.count.push(at); }
// after 15 s of nothing the pointer reaches the button, and later leaves it
pointer(27040, 480, 230, button.id); changes.hover.push(27040);
pointer(29500, 700, 600, 1); changes.hover.push(29500);
// a dot of six pixels appears for a single frame's time, long after everything else
style(34010, dot, box(areas.dot, 'background:#000')); changes.dot.push(34010);
style(34080, dot, box(areas.dot, 'background:#fff')); changes.dot.push(34080);
for (let at = 1000; at < seconds * 1000; at += 1000) events.push({ type: 5, timestamp: start + at + 7, data: { tag: 'abx-tick', payload: {} } });
events.sort((a, b) => a.timestamp - b.timestamp);
const said = [[300, 'person', 'Please tidy the notes.'], [20050, 'agent', 'I opened the notes and counted the lines.'], [33333, 'agent', 'The notes are tidy now.']];
const dump = { format: 'afr-session', version: 2, session: { id: 'still-frames', name: 'Still frames', startedAt: start, endedAt: start + seconds * 1000, settings: {} },
  tabs: [{ tabId: 1, url, title: 'Notes' }], chunks: [{ tabId: 1, pageId: 'doc', t0: start, t1: start + seconds * 1000, events }],
  steps: [...said.map(([at, role, text]) => ({ tabId: 0, ts: start + at, kind: 'chat', src: 'post', role, ...(role === 'agent' && { intent: 'action' }), text })), { tabId: 1, ts: start + 200, kind: 'click', verb: 'Clicked', target: 'Notes', url }, { tabId: 1, ts: start + seconds * 1000, kind: 'close', verb: 'Closed' }] };

// The stored pictures that differ clearly from the one before them, in any place.
function changed(file) {
  const w = 480, h = 270, raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-vf', `scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 512 << 20 });
  const found = [];
  for (let i = 1; i * w * h < raw.length; i++) for (let p = i * w * h; p < (i + 1) * w * h; p++) if (Math.abs(raw[p] - raw[p - w * h]) > 40) { found.push(i); break; }
  return found;
}
// The mean brightness of one area in every decoded frame.
function levels(file, [x, y, w, h]) {
  const s = 1.5;
  return [...execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-fps_mode', 'passthrough', '-vf', 'crop=' + [w * s, h * s, x * s, y * s].join(':') + ':exact=1,scale=1:1:flags=area,format=gray',
    '-f', 'rawvideo', '-'], { maxBuffer: 64 << 20 })];
}

const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--window-size=1366,800'] });
let failed = true;
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const viewer = await savedViewer(ctx, sw, dump);
  const studio = await ctx.newPage();
  await studio.goto(viewer);
  await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await studio.click('#export');
  await studio.waitForSelector('#insExport[data-open]');
  await studio.click('[data-kind="video"]');
  await studio.click('[data-presentation="clean"]');
  await studio.evaluate(() => { window.__abxLastExport = null; });
  const t0 = Date.now();
  await studio.click('#insExport [data-go]');
  const { file: zip, info } = await finishBackgroundExport(studio, sw, dir);
  assert.ok(zip, JSON.stringify(info));
  const out = path.join(dir, 'out');
  await mkdir(out);
  execFileSync('unzip', ['-q', zip, '-d', out]);
  const index = JSON.parse(await readFile(path.join(out, 'index.json'), 'utf8')), lane = index.lanes.find(l => l.kind === 'page');
  const file = path.join(out, lane.file), frames = lane.frames;
  assert.equal(index.fps, fps);
  assert.equal(frames, Math.round(lane.durationMs * fps / 1000));
  assert.ok(Math.abs(lane.durationMs - seconds * 1000) <= 1000 / fps, 'the lane is as long as the tab: ' + lane.durationMs);

  const { starts, frames: lasts } = gridFrames(file, fps); // the grid frame each stored picture starts on
  assert.equal(starts[0], 0);
  assert.equal(lasts, frames, 'the video lasts as long as its index says');
  assert.equal(starts.at(-1), frames - 1, 'the last frame is a picture of its own, so every program sees the full length');
  const longest = Math.max(...starts.map((x, i) => (starts[i + 1] ?? frames) - x));
  assert.ok(longest <= 2 * fps, 'no picture stands longer than two seconds: ' + longest);
  assert.ok(starts.length < frames / 3, 'still pictures are written once: ' + starts.length + ' of ' + frames);

  // A program that jumps into the file takes the first stored picture from there on: it must show that moment.
  const stores = new Set(starts);
  // The first frame at or after the moment of a change is the one that shows it.
  const offset = lane.startMs - (index.startedAt ? Date.parse(index.startedAt) - start : 0);
  const frameOf = ms => Math.ceil((ms - offset) * fps / 1000 - 1e-6);
  const seen = {}, wanted = {};
  for (const [name, area] of Object.entries(areas)) {
    const level = levels(file, area);
    assert.equal(level.length, starts.length);
    seen[name] = starts.filter((_, i) => i && Math.abs(level[i] - level[i - 1]) >= (name === 'count' ? 1 : 12));
    wanted[name] = changes[name].map(frameOf);
  }
  assert.deepEqual({ ...seen, count: null }, { ...wanted, count: null }, 'every change stands on its own frame and nothing else changes');
  for (const frame of Object.values(wanted).flat()) assert.ok(stores.has(frame - 1), 'the picture before the change on frame ' + frame + ' is stored on its last frame');
  // Two digits can be equally bright, and an encoder touches a number up a level later: each count must still be a picture of its own.
  for (const frame of wanted.count) assert.ok(starts.includes(frame), 'the number changes on frame ' + frame);
  assert.ok(seen.count.filter(f => wanted.count.includes(f)).length >= wanted.count.length - 2, JSON.stringify([seen.count, wanted.count]));

  const chat = index.lanes.find(l => l.kind === 'chat'), talk = path.join(out, chat.file), grid = gridFrames(talk, fps);
  assert.deepEqual([grid.starts[0], grid.starts.at(-1), grid.frames], [0, chat.frames - 1, chat.frames]);
  assert.ok(grid.starts.length < chat.frames / 6, 'a still chat is written once: ' + grid.starts.length + ' of ' + chat.frames);
  const shows = said.map(([at]) => Math.ceil((at - chat.startMs) * fps / 1000 - 1e-6)).filter(f => f > 0);
  assert.deepEqual(changed(talk).map(i => grid.starts[i]), shows, 'each message appears on its own frame');
  console.log(JSON.stringify({ chat: chat.frames, stored: grid.starts.length, shows }));
  console.log(JSON.stringify({ frames, stored: starts.length, longest, seconds: Math.round((Date.now() - t0) / 1000), seen }));
  console.log('Still frames passed');
  failed = false;
} finally {
  await ctx.close().catch(() => {});
  if (failed || process.env.KEEP) console.log(dir); else await rm(dir, { recursive: true, force: true });
}
