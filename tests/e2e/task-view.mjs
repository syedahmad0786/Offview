// The Task view, in Studio and as a video: a task of many tabs plays with every open tab in one picture, and exports
// as one MP4 from start to end with no cuts.
//   node tests/e2e/task-view.mjs [outDir] [recording.json]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { ffprobe, memSampler, root, savedViewer, unfoldExport } from './export-lib.mjs';
import { recordTask } from './task-view-lib.mjs';

const out = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'task-view-'));
fs.mkdirSync(out, { recursive: true });
const dump = process.argv[3] ? JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) : await recordTask({ tabs: 18, seconds: 40 });
const ext = process.env.ABX_EXT || path.join(root, 'extension');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'task-view-prof-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--load-extension=' + ext, '--disable-extensions-except=' + ext, '--window-size=1600,1000'] });
const ok = name => console.log('PASS ' + name);
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = await savedViewer(ctx, sw, dump), p = await ctx.newPage();
  await p.addInitScript(() => { window.__abxExportInStudio = true; });
  // an imported file never counts as an original with its typed text; this one stands for a real recording
  await p.goto(url);
  await p.evaluate(async id => { const { openDB, get } = await import('./db.js'); const db = await openDB(), row = await get(db, 'sessions', id);
    await new Promise((done, fail) => { const t = db.transaction('sessions', 'readwrite'); t.objectStore('sessions').put({ ...row, originalFields: true, imported: undefined }); t.oncomplete = done; t.onerror = fail; }); db.close(); }, new URL(url).searchParams.get('session'));
  await p.goto(url);
  await p.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: 300000 });
  await p.click('#mTask');
  assert.equal(await p.evaluate(() => !!window.__abx.replay), !!process.env.IN_PARTS, 'a long recording is loaded in parts');
  const seconds = await p.evaluate(() => (window.__abx.model.end - window.__abx.model.start) / 1000); // also a reply after Stop
  const see = f => p.evaluate(async f => {
    const a = window.__abx, m = a.model;
    a.T = m.start + (m.end - m.start) * f; a.stage.seek(a.T);
    await new Promise(r => setTimeout(r, 4000));
    const s = a.stage, open = m.tabs.filter(t => t.start <= a.T);
    const box = t => t.el.getBoundingClientRect(), shown = open.map(t => s.tiles.get(t.tabId)).filter(t => t.visible && t.r && !t.el.classList.contains('is-card'));
    const boxes = shown.map(box), overlap = boxes.some((x, i) => boxes.some((y, k) => k > i && x.left < y.right - 1 && y.left < x.right - 1 && x.top < y.bottom - 1 && y.top < x.bottom - 1));
    const host = s.host.getBoundingClientRect();
    return { open: open.length, shown: shown.length, overlap, outside: boxes.some(b => b.left < host.left - 1 || b.right > host.right + 1 || b.bottom > host.bottom + 1),
      large: shown.filter(t => t.slot).length, cells: s.layer.querySelectorAll('.tv-cell').length, unfinished: [...s.view.pane.feed.children].filter(r => r.shown !== 1).length, slotWidth: Math.min(...shown.filter(t => t.slot).map(t => t.el.offsetWidth / s.view.k)), text: s.layer.querySelector('.task-view').innerText, work: s.layer.querySelector('.cp-work')?.textContent };
  }, f);
  for (const f of [.05, .3, .6, .95]) {
    const v = await see(f);
    assert.equal(v.cells, v.open, `every tab opened so far has its small place at ${f}`);
    assert.ok(v.open > 18 || v.shown === v.open, `and its page is drawn: ${v.shown} of ${v.open}`);
    assert.deepEqual([v.overlap, v.outside], [false, false]);
    assert.ok(v.large >= 1 && v.large <= 3 && v.slotWidth >= 640, `${v.large} large tabs, ${v.slotWidth} wide`);
    assert.match(v.text, /Task view, drawn from the recording, not a film of the screen/);
    assert.ok(v.unfinished <= 1, 'after a jump every earlier message is whole');
    const m = /(?:(\d+)m )?(\d+)s/.exec(v.work || '');
    if (m) assert.ok(Number(m[1] || 0) * 60 + Number(m[2]) <= seconds * f + 1, 'the time worked is not ahead of the clock: ' + v.work);
  }
  ok('every open tab is in the picture, none overlaps, one to three are large enough to read, and nothing is ahead of the clock');

  const small = await p.evaluate(() => { const c = [...document.querySelectorAll('.tv-cell:not(.is-large)')][0]; c.click(); return Number(c.dataset.tab); });
  await p.waitForFunction(id => window.__abx.stage.tiles.get(id).slot?.picked, small);
  await p.click('.tv-follow');
  await p.waitForFunction(() => window.__abx.stage.pinned == null && !document.querySelector('.tv-follow'));
  ok('a clicked tab becomes the large one, and "Follow the work" goes back');

  const helper = (dump.session.agents || []).find(a => a.parentId != null);
  if (helper) {
    const look = () => p.evaluate(() => { const v = window.__abx.stage.view; return { who: v.who.innerText, lines: v.pane.feed.innerText, tabs: v.tabs.map(t => t.tabId), cells: document.querySelectorAll('.tv-cell').length, rows: v.rows.childElementCount, current: v.rows.querySelector('[aria-current]')?.dataset.agent }; });
    await see(.95);
    const all = await look();
    await p.click(`.tv-agent[data-agent="${helper.id}"]`);
    await p.waitForFunction(id => window.__abx.stage.view.rows.querySelector('[aria-current]')?.dataset.agent === String(id), helper.id);
    await p.screenshot({ path: path.join(out, 'subagent.png') });
    const own = await look(), used = dump.tabs.filter(t => t.agents?.some(a => a.id === helper.id)).map(t => t.tabId);
    assert.match(own.who, /Subagent of Main agent/);
    assert.deepEqual(own.tabs.toSorted(), used.toSorted(), 'only its own tabs');
    assert.equal(own.rows, all.rows, 'every agent stays listed');
    assert.notEqual(own.lines, all.lines);
    await p.click('.tv-agent:first-child');
    await p.waitForFunction(() => !window.__abx.stage.view.rows.querySelector('[aria-current]'));
    assert.equal((await look()).lines, all.lines);
    ok('a click on a subagent shows its own conversation and tabs, and a click on the main agent goes back');
  }

  await p.click('#export');
  assert.equal(await p.locator('[data-presentation="task"]').getAttribute('aria-pressed'), 'true', 'with the Task view on screen the export opens on it');
  await p.click('[data-presentation="task"]');
  await unfoldExport(p).catch(() => {});
  await p.check('#xdTaskWhole'); // every second; tests/e2e/task-waits.mjs has the video without the waits
  const mem = memSampler(profile), t0 = Date.now();
  const download = p.waitForEvent('download', { timeout: 3600000 });
  // hidden: Studio is behind another tab, so the video is made by the background renderer
  if (process.env.HIDDEN) { const other = await ctx.newPage(); await other.bringToFront(); await p.evaluate(() => document.querySelector('#insExport [data-go]').click()); }
  else await p.click('#insExport [data-go]');
  let done = false;
  const watch = (async () => { while (!done) { await mem.sample(); await new Promise(r => setTimeout(r, 2000)); } })();
  const file = path.join(out, 'task.mp4');
  const failed = p.waitForFunction(() => ['failed', 'error', 'cancelled'].includes(window.__abxLastExport?.status), null, { timeout: 0, polling: 500 }).then(() => p.evaluate(() => { throw new Error(JSON.stringify(window.__abxLastExport)); }));
  await (await Promise.race([download, failed])).saveAs(file);
  done = true; await watch; failed.catch(() => {});
  const ms = Date.now() - t0, info = await p.evaluate(() => { const { md, ...x } = window.__abxLastExport; return x; }), v = ffprobe(file);
  assert.equal(v.nb_frames, info.frames);
  // the last answer is held long enough to be read when the recording ends with it
  const answer = dump.steps.findLast(s => s.kind === 'chat' && s.role === 'agent' && !s.actor && s.intent === 'result'), held = Math.max(0, Math.min(4.5, 4.5 - seconds + (answer.ts - dump.session.startedAt) / 1000));
  assert.ok(Math.abs(v.duration - seconds - held) < .2, `the video lasts as long as the recording: ${v.duration} and ${seconds} + ${held}`);
  assert.equal(info.diag.taskHeld || 0, 0);
  ok(`one MP4, ${v.width}x${v.height}, ${v.duration.toFixed(1)} s for ${seconds.toFixed(1)} s of recording`);
  for (const [i, f] of [.1, .5, .95].entries()) execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(v.duration * f), '-i', file, '-frames:v', '1', path.join(out, `video-${i}.png`)]);
  // The picture itself: the paper to its corners, the conversation's panel, the main agent's mark over its tab, and the clock's line.
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(v.duration * .95), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 26 });
  const px = (x, y) => [...raw.subarray((y * 1920 + x) * 3, (y * 1920 + x) * 3 + 3)], near = (a, b) => a.every((c, i) => Math.abs(c - b[i]) < 16);
  for (const [name, x, y, color] of [['corner', 6, 6, [17, 17, 18]], ['far corner', 1914, 1074, [17, 17, 18]], ['conversation', 300, 104, [23, 23, 26]], ['main agent’s mark', 757, 96, [244, 243, 240]], ['Offview’s mark', 26, 33, [244, 243, 240]], ['progress line', 200, 63, [255, 106, 31]]]) {
    assert.ok(near(px(x, y), color), `${name} is ${px(x, y)}, not ${color}`);
  }
  ok('the video is the same picture as Studio, with nothing left in its corners');
  console.log(JSON.stringify({ frames: v.nb_frames, exportSeconds: ms / 1000, framesPerSecond: +(v.nb_frames / ms * 1000).toFixed(2), bytes: fs.statSync(file).size, mode: info.diag.restrict, snapshot: info.diag.snapshot, timing: info.diag.timing || info.diag.tm, memory: mem.samples?.at?.(-1) }));
} finally { await ctx.close(); }
