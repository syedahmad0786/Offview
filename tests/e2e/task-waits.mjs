// The Task video without its waits: a task of 80 seconds in which little happens. The waits are left out and the picture
// says how much later it goes on, a tab keeps its last picture over a short page change and says so when a longer one
// has nothing to show, and one option keeps every second. With Studio in view and hidden.
//   node tests/e2e/task-waits.mjs [outDir]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { ffprobe, root, savedViewer, unfoldExport } from './export-lib.mjs';

const out = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'task-waits-'));
fs.mkdirSync(out, { recursive: true });
const start = Date.UTC(2026, 11, 1, 9), at = s => start + s * 1000, end = at(80);
const node = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const COLORS = { first: [0, 160, 80], second: [30, 90, 220], third: [200, 40, 160] };
const page = (s, name) => [
  { type: 4, timestamp: at(s), data: { href: `https://${name}.test/`, width: 1280, height: 800 } },
  { type: 2, timestamp: at(s) + 5, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: 1, childNodes: [{ type: 1, id: 2, name: 'html', publicId: '', systemId: '' }, node(3, 'html', {}, [node(4, 'head', {}, [node(8, 'style', {}, [{ type: 3, id: 9, isStyle: true, textContent: '@media (prefers-color-scheme: dark) { body { background: #000 !important } }' }])]),
    node(5, 'body', { style: `margin:0;height:800px;background:rgb(${COLORS[name]})` }, [node(6, 'h1', { style: 'margin:0;padding:24px' }, [{ type: 3, id: 7, textContent: name + ' place' }])])])] } } }];
const say = (s, role, intent, text) => ({ sessionId: 'waits', tabId: 0, kind: 'chat', ts: at(s), role, intent, text, src: 'aside', task: 1 });
const went = (s, name) => ({ sessionId: 'waits', tabId: 7, ts: at(s), kind: 'nav', label: `Went to ${name}.test`, url: `https://${name}.test/`, title: name + ' place' });
// Each page has a dark style that it did not show when it was recorded: a video must not show it either.
// The second page comes 2 s after the first was left, the third 5 s after the second.
const events = [...page(0, 'first'), ...page(42, 'second'), ...page(65, 'third'), { type: 3, timestamp: end - 20, data: { source: 1, positions: [{ x: 1270, y: 790, id: 5, timeOffset: 0 }] } }];
const dump = { format: 'afr-session', version: 1, session: { id: 'waits', name: 'Waits', startedAt: start, endedAt: end },
  tabs: [{ sessionId: 'waits', tabId: 7, url: 'https://third.test/', title: 'third place', status: 'live', openedAt: start }],
  chunks: [{ sessionId: 'waits', tabId: 7, pageId: 'p', t0: start, t1: end - 20, events }],
  steps: [say(0, 'person', 'instruction', 'Look at three places'), went(0, 'first'), went(40, 'second'), went(60, 'third'), say(76, 'agent', 'result', 'All three are open.')] };

const ext = process.env.ABX_EXT || path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'task-waits-prof-')), { channel: 'chromium', headless: true, viewport: null, colorScheme: null, acceptDownloads: true,
  args: ['--load-extension=' + ext, '--disable-extensions-except=' + ext, '--window-size=1600,1000'] });
const ok = name => console.log('PASS ' + name);
try {
  const url = await savedViewer(ctx, ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker'), dump), p = await ctx.newPage();
  await p.addInitScript(() => { window.__abxExportInStudio = true; });
  await p.goto(url);
  await p.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await p.click('#mTask');
  const spans = await p.evaluate(async () => {
    const { taskPlan } = await import('./core/task-waits.js'), m = window.__abx.model;
    return taskPlan(m, { range: { from: m.start, to: m.end }, fps: 15 }).scenes[0].spans.map(s => ({ ...s, from: (s.from - m.start) / 1000, to: (s.to - m.start) / 1000 }));
  });
  assert.ok(spans.length >= 3, JSON.stringify(spans));
  const outAt = T => { let n = 0; for (const s of spans) { if (T >= s.from && T <= s.to) return n + T - s.from; n += s.frames / 15; } throw new Error(`${T} s was cut: ${JSON.stringify(spans)}`); };
  const seconds = spans.reduce((n, s) => n + s.frames, 0) / 15;

  const video = async (hidden, whole) => {
    await p.bringToFront();
    if (!await p.locator('#insExport[data-open]').count()) await p.click('#export');
    await p.click('[data-presentation="task"]');
    await unfoldExport(p).catch(() => {});
    await p.setChecked('#xdTaskWhole', whole);
    const download = p.waitForEvent('download', { timeout: 300000 });
    if (hidden) { const other = await ctx.newPage(); await other.bringToFront(); }
    await p.evaluate(() => document.querySelector('#insExport [data-go]').click());
    const file = path.join(out, `${whole ? 'whole' : 'cut'}-${hidden ? 'hidden' : 'visible'}.mp4`);
    await (await download).saveAs(file);
    assert.equal(await p.evaluate(() => window.__abxLastExport?.diag?.restrict), hidden ? 'dom-serialised' : 'dom-subtree');
    return { seconds: ffprobe(file).duration, raw: s => execFileSync('ffmpeg', ['-v', 'error', '-ss', s.toFixed(3), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 26 }) };
  };
  const px = (f, x, y) => [...f.subarray((y * 1920 + x) * 3, (y * 1920 + x) * 3 + 3)], near = (a, b) => a.every((c, i) => Math.abs(c - b[i]) < 24);
  // the pill: warm ground left of the clock
  const pill = f => { let n = 0; for (let x = 1500; x < 1790; x++) { const [r, , b] = px(f, x, 22); if (r > b + 25) n++; } return n; };
  const shows = f => px(f, 1700, 500); // one agent and one tab: the page stands here
  for (const hidden of [false, true]) {
    const kind = hidden ? 'hidden' : 'visible', v = await video(hidden, false);
    assert.ok(Math.abs(v.seconds - seconds) < .2 && v.seconds < 45, `${v.seconds} s, planned ${seconds}`);
    let n = 0;
    for (const [i, s] of spans.entries()) {
      const first = pill(v.raw(n + .5));
      if (i) assert.ok(first > 40, `the pill stands beside the clock after cut ${i}: ${first}`); else assert.equal(first, 0);
      if (i && s.frames > 45) assert.equal(pill(v.raw(n + 2.6)), 0, 'and is gone again');
      n += s.frames / 15;
    }
    ok(`${kind}: 80 s of recording in ${v.seconds.toFixed(1)} s, and every cut says how much later it is`);
    for (const T of [39.8, 40.3, 41, 41.8]) assert.ok(near(shows(v.raw(outAt(T))), COLORS.first), `${T} s: the first page stays: ${shows(v.raw(outAt(T)))}`);
    assert.ok(near(shows(v.raw(outAt(42.5))), COLORS.second), 'then the second page is there');
    assert.ok(near(shows(v.raw(outAt(59.8))), COLORS.second));
    const none = shows(v.raw(outAt(60.5)));
    assert.ok(none.every(c => c < 60), 'a page that takes 5 s is not held, from the first moment: ' + none);
    assert.ok(near(shows(v.raw(outAt(66))), COLORS.third));
    ok(`${kind}: a short page change keeps the last picture, a long one says that the page is loading`);
  }
  const all = await video(true, true);
  assert.ok(Math.abs(all.seconds - 80) < 5 && all.seconds >= 79.8, 'every second is kept: ' + all.seconds);
  assert.equal(pill(all.raw(40)), 0);
  ok('"Keep every second" gives the whole recording');

  // a clean export has both: the film to watch, and the uncut one beside it
  await p.bringToFront();
  if (!await p.locator('#insExport[data-open]').count()) await p.click('#export');
  await p.click('[data-presentation="clean"]');
  await unfoldExport(p).catch(() => {});
  assert.match(await p.locator('label:has(#xdCleanTasks)').innerText(), /Include the Task view, without its waits and uncut/);
  const zipped = p.waitForEvent('download', { timeout: 600000 }), front = await ctx.newPage();
  await front.bringToFront();
  await p.evaluate(() => document.querySelector('#insExport [data-go]').click());
  const zip = path.join(out, 'clean.zip'), folder = path.join(out, 'clean');
  await (await zipped).saveAs(zip);
  fs.rmSync(folder, { recursive: true, force: true });
  execFileSync('unzip', ['-q', zip, '-d', folder]);
  const index = JSON.parse(fs.readFileSync(path.join(folder, 'index.json'))), [film, full] = index.lanes.filter(l => l.kind === 'task');
  assert.deepEqual([film.file, film.part, film.uncut, full.file, full.part], ['task-unblurred.mp4', 'short', 'task-full-unblurred.mp4', 'task-full-unblurred.mp4', 'whole']);
  const lasts = file => ffprobe(path.join(folder, file)).duration, frame = (file, s) => execFileSync('ffmpeg', ['-v', 'error', '-ss', s.toFixed(3), '-i', path.join(folder, file), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 26 });
  assert.ok(Math.abs(lasts(film.file) - film.videoMs / 1000) < .1 && Math.abs(lasts(film.file) - seconds) < .3, `${lasts(film.file)} s, the index says ${film.videoMs}`);
  assert.ok(Math.abs(lasts(full.file) - 80) < 5);
  // every part shows the same moment as the uncut file, where the index says it does
  for (const part of film.parts) for (const at of [.3, .7]) {
    const into = (part.toMs - part.fromMs) * at, one = frame(film.file, (part.videoMs + into) / 1000), two = frame(full.file, (part.fromMs + into - full.startMs) / 1000);
    assert.ok(near(shows(one), shows(two)), `${part.fromMs + into} ms: ${shows(one)} and ${shows(two)}`);
  }
  assert.ok(film.parts.slice(1).every(part => pill(frame(film.file, part.videoMs / 1000 + .5)) > 40) && pill(frame(full.file, 45)) === 0);
  ok(`a clean export has the film of ${(film.videoMs / 1000).toFixed(1)} s beside the uncut one, and the index maps its time to the recording's`);
} finally { await ctx.close(); }
