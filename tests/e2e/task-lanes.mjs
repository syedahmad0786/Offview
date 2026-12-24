// A clean export with the Task view: beside one video per tab it holds the whole task and each subagent alone, on the
// recording's clock, and an index that says who worked where.
//   node tests/e2e/task-lanes.mjs [outDir] [recording.json]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { ffprobe, gridFrames, root, savedViewer, unfoldExport } from './export-lib.mjs';
import { recordTask } from './task-view-lib.mjs';

const out = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'task-lanes-'));
fs.mkdirSync(out, { recursive: true });
const dump = process.argv[3] ? JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) : await recordTask({ tabs: 9, seconds: 30 });
// one tab that the main agent lends to the first subagent for a while
const lent = !process.argv[3] && dump.tabs[4], at = s => dump.session.startedAt + s * 1000, loan = [14, 18];
if (lent) lent.agents = [{ id: 1, from: lent.agents[0].from, to: at(loan[0]) }, { id: 2, from: at(loan[0]), to: at(loan[1]) }, { id: 1, from: at(loan[1]), to: at(30) }];
const ext = process.env.ABX_EXT || path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'task-lanes-prof-')), { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--load-extension=' + ext, '--disable-extensions-except=' + ext, '--window-size=1600,1000'] });
const ok = name => console.log('PASS ' + name);
try {
  const url = await savedViewer(ctx, ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker'), dump), p = await ctx.newPage();
  await p.addInitScript(() => { window.__abxExportInStudio = true; });
  await p.goto(url);
  await p.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: 60000 });
  await p.click('#export');
  await p.click('[data-presentation="clean"]');
  await unfoldExport(p).catch(() => {});
  assert.match(await p.locator('label:has(#xdCleanTasks)').innerText(), /Include the Task view and one video for each of 2 subagents/);
  if (process.env.SHOT) await p.screenshot({ path: path.join(out, 'choice.png') });
  // hidden tabs are in no Task video either
  if (process.env.HIDDEN) { const other = await ctx.newPage(); await other.bringToFront(); }
  const download = p.waitForEvent('download', { timeout: 3600000 }), t0 = Date.now();
  const failed = p.waitForFunction(() => ['failed', 'error', 'cancelled'].includes(window.__abxLastExport?.status), null, { timeout: 0, polling: 500 }).then(() => p.evaluate(() => { throw new Error(JSON.stringify(window.__abxLastExport).slice(0, 2000)); }));
  await p.evaluate(() => document.querySelector('#insExport [data-go]').click());
  const zip = path.join(out, 'clean.zip');
  await (await Promise.race([download, failed])).saveAs(zip);
  failed.catch(() => {});
  const seconds = (Date.now() - t0) / 1000, folder = path.join(out, 'files');
  fs.rmSync(folder, { recursive: true, force: true });
  execFileSync('unzip', ['-q', '-o', zip, '-d', folder]);
  const index = JSON.parse(fs.readFileSync(path.join(folder, 'index.json'), 'utf8'));
  const tasks = index.lanes.filter(l => l.kind === 'task');
  assert.deepEqual(index.lanes.slice(-3), tasks, 'after every other lane');
  assert.deepEqual(tasks.map(l => [l.file, l.part, l.agent]), [['task-unblurred.mp4', 'whole', undefined], ['agent-01-trains-and-fares-unblurred.mp4', 'agent', 2], ['agent-02-dinner-for-38-unblurred.mp4', 'agent', 3]]);
  assert.deepEqual(index.agents.map(a => [a.id, a.parentId, a.title]), [[1, null, 'Plan the Porto offsite'], [2, 1, 'Trains and fares'], [3, 1, 'Dinner for 38']]);
  for (const l of index.lanes) {
    const v = ffprobe(path.join(folder, l.file));
    assert.equal(gridFrames(path.join(folder, l.file), index.fps).frames, l.frames, l.file);
    assert.ok(Math.abs(v.duration * 1000 - l.durationMs) < 100, `${l.file} is uncut: ${v.duration} s and ${l.durationMs} ms`);
  }
  for (const l of tasks) {
    assert.ok(l.large.length && l.large.every(s => s.fromMs >= l.startMs && s.toMs <= l.endMs && index.lanes.some(x => x.lane === s.lane && x.kind === 'page')), JSON.stringify(l.large));
    if (l.part === 'agent') assert.ok(l.large.every(s => s.agent === l.agent && index.lanes.find(x => x.lane === s.lane).agents.some(a => a.id === l.agent)), 'only its own tabs');
  }
  if (lent) for (const l of tasks) for (const s of l.large.filter(s => index.lanes.find(x => x.lane === s.lane).tabId === lent.tabId)) {
    const inside = s.fromMs >= loan[0] * 1000 - 5 && s.toMs <= loan[1] * 1000 + 5, outside = s.toMs <= loan[0] * 1000 + 5 || s.fromMs >= loan[1] * 1000 - 5;
    assert.ok(s.agent === 2 ? inside : outside, `a lent tab is large for the one who has it: ${JSON.stringify([l.file, s])}`);
  }
  ok('the ZIP holds the whole task and each subagent, uncut, after the tabs, and says which tabs are large when');

  // the pictures: the Task view on its dark ground, the tabs alone without it, and each subagent's own mark
  const px = (file, at, x, y) => [...execFileSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', path.join(folder, file), '-frames:v', '1', '-vf', `format=rgb24,crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])];
  const near = (a, b) => a.every((c, i) => Math.abs(c - b[i]) < 24);
  for (const l of index.lanes.filter(x => x.kind === 'page' || x.kind === 'task')) assert.equal(near(px(l.file, l.durationMs / 2000, 732, 540), [17, 17, 18]), l.kind === 'task', `${l.file} is ${l.kind}`);
  for (const [l, color] of [[tasks[1], [98, 179, 255]], [tasks[2], [183, 156, 255]]]) assert.ok(near(px(l.file, l.durationMs / 2000, 58, 104), color), `${l.file} has the mark of its agent: ${px(l.file, l.durationMs / 2000, 58, 104)}`);
  // the list of agents: the whole task names all three, a subagent's own video itself alone
  const listed = (l, y) => { const raw = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(l.durationMs / 2000), '-i', path.join(folder, l.file), '-frames:v', '1', '-vf', `format=rgb24,crop=340:50:1545:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']); let n = 0; for (let i = 0; i < raw.length; i += 3) if (raw[i] > 90) n++; return n; };
  for (const l of tasks) for (const y of [120, 185, 250]) assert.equal(listed(l, y) > 100, l.part === 'whole' || y === 120, `${l.file} at ${y}: ${listed(l, y)}`);
  ok('each video shows its own part, and a subagent’s names no other agent');
  console.log(JSON.stringify({ exportSeconds: seconds, files: index.lanes.map(l => [l.file, Math.round(l.durationMs / 1000)]) }));
} finally { await ctx.close(); }
