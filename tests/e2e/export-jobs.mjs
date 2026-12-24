// Export jobs (agent/jobs.mjs) with no display, on stock Chrome and Chrome for Testing: every format from another shell
// after the agent's browser closed, two of a kind together, cancelling, a killed runner, a deleted and a changed
// recording, and another task that only knows the IDs.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { openBrowser } from '../../agent/browser.mjs';
import { createJob, readJob, waitForJob, cancelJob } from '../../agent/jobs.mjs';
import { extensionPage } from '../../agent/keeper.mjs';
import { callLibrary, closeLibrary } from '../../agent/library.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { readRecord, taskRoot } from '../../agent/tasks.mjs';
import { restrictToUser } from '../../agent/winacl.mjs';
import { poll } from './agent-video-browser.mjs';
import { libraryProfile } from './library-lib.mjs';

for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[name];
const stock = process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable';
const testing = process.env.OFFVIEW_CHROME_FOR_TESTING ||= chromium.executablePath();
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oj-')));
if (process.platform === 'win32') restrictToUser(base, { folder: true });
const exportsDir = process.env.OFFVIEW_EXPORT_DIR = path.join(base, 'exports');

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>${req.url.slice(1)}</title><body style="margin:0;font:32px sans-serif;background:#dde8f5"><h1>Page ${req.url.slice(1)}</h1>
    <button style="width:220px;height:90px" onclick="this.textContent='Confirmed'">Confirm</button>
    <p style="position:absolute;left:560px;top:0;margin:24px;font-size:28px">dana.finch@example.com</p><p id="t"></p><script>let n=0;setInterval(()=>{t.textContent='Step '+(++n)},60)</script>`); // it always changes, so a render takes long enough to be stopped
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const site = `http://127.0.0.1:${server.address().port}`;

const offview = (dir, args, token) => new Promise(resolve => execFile(process.execPath, ['agent/offview.mjs', ...args, '--dir', dir],
  { timeout: 300000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } }, (error, stdout) => resolve({ ok: !error, ...JSON.parse(stdout) })));

async function record(dir, browser, { tabs = 2, seconds = 8 } = {}) {
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  const start = await offview(dir, ['start', 'Job test', '--agent-browser', '--browser', browser]);
  assert.ok(start.id, JSON.stringify(start));
  const driver = await chromium.connectOverCDP(start.address);
  const ctx = driver.contexts()[0];
  for (let i = 0; i < tabs; i++) {
    const page = i ? await ctx.newPage() : ctx.pages()[0];
    await page.goto(`${site}/tab-${i}`);
    await delay(seconds * 500);
    await page.click('button');
    await delay(seconds * 500);
  }
  await driver.close();
  const stopped = await offview(dir, ['stop', start.id, '--agent-browser'], start.token);
  assert.equal(stopped.state, 'saved', JSON.stringify(stopped));
  return { id: start.id, token: start.token, owner: createHash('sha256').update('token:' + start.token).digest('hex') };
}

// what a done job promises: complete, private files whose bytes are the ones it names
function checkFiles(job) {
  assert.equal(job.state, 'done', JSON.stringify(job));
  for (const file of job.result.files) {
    const data = fs.readFileSync(file.path);
    assert.equal(data.length, file.bytes);
    assert.equal(createHash('sha256').update(data).digest('hex'), file.sha256);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file.path).mode & 0o777, 0o600);
  }
  return job.result.files.map(file => file.path);
}
const leftovers = folder => fs.readdirSync(folder, { recursive: true }).filter(name => /\.part|\.offview-/.test(name));
const videoSeconds = file => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }));

// Dark pixels in a part of a video's last picture: text that can be read. y counts from the top of the page, below the
// black bar that fills the picture when the window had another shape.
function ink(file, [x, y, w, h]) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(Math.max(0, videoSeconds(file) - 0.5)), '-i', file, '-frames:v', '1', '-vf', 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:-1:-1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 26 });
  let top = 0, dark = 0;
  while (raw[top * 1920 + 1900] < 150) top++;
  for (let row = top + y + 4; row < top + y + h; row++) for (let col = x; col < x + w; col++) dark += raw[row * 1920 + col] < 70;
  return dark;
}
const EMAIL = [860, 20, 520, 70], BUTTON = [100, 285, 140, 50];

async function everyFormat(dir, rec) {
  const began = Date.now();
  const kinds = ['tabs', 'walkthrough', 'tabs', 'walkthrough', 'html', 'guide', 'skill', 'file'];
  const jobs = [];
  for (const as of kinds) jobs.push(await offview(dir, ['export', rec.id, '--as', as], rec.token));
  assert.ok(jobs.every(job => job.state === 'queued' && job.jobId), JSON.stringify(jobs));
  const other = await offview(dir, ['job', jobs[0].jobId], 'someone-else');
  assert.equal(other.error.code, 'not_found');
  assert.equal((await offview(dir, ['job', jobs[0].jobId, '--cancel'], 'someone-else')).error.code, 'not_found');
  assert.equal((await offview(dir, ['export', rec.id, '--as', 'guide'], 'someone-else')).error.code, 'not_found');
  const done = [];
  for (const job of jobs) done.push(await offview(dir, ['job', job.jobId, '--wait'], rec.token));
  const files = done.map(checkFiles);
  const runs = (await Promise.all(jobs.map(job => readJob({ dir, owner: rec.owner, jobId: job.jobId })))).sort((a, b) => a.startedAt - b.startedAt);
  assert.ok(runs.every(run => run.startedAt > 0 && run.endedAt >= run.startedAt), 'every job says when it ran');
  assert.ok(runs.every((run, k) => !k || run.startedAt >= runs[k - 1].endedAt), 'one export at a time: ' + JSON.stringify(runs.map(r => [r.startedAt, r.endedAt])));
  assert.equal(new Set(files.flat()).size, files.flat().length, 'two of a kind get their own files');
  const [index, ...lanes] = files[0], names = lanes.map(file => path.basename(file)), about = JSON.parse(fs.readFileSync(index, 'utf8')), rows = about.lanes;
  assert.deepEqual(names.map(name => name.slice(0, 8)), ['lane-01-', 'lane-02-'], names.join());
  assert.match(path.basename(path.dirname(index)), /^tabs-unblurred-/);
  assert.ok(names.every(name => name.endsWith('-unblurred.mp4')) && rows.every(row => row.unblurred), names.join());
  assert.deepEqual([done[0].result.blurred, done[0].result.rawPixels, about.rawPixels, about.pageBlur, about.notIncluded], [false, true, true, 'off', undefined]);
  assert.match(done[0].result.tellPerson, /^Names and emails are visible in these files\./);
  assert.deepEqual(rows.map(row => [row.lane, row.file, row.kind]), names.map((name, i) => [i + 1, name, 'page']));
  assert.ok(ink(lanes[0], EMAIL) > 200 && ink(lanes[0], BUTTON) > 100, 'nothing on the page is covered');
  assert.equal(about.version, 2);
  const clicks = about.events.filter(e => e.what === 'click');
  assert.deepEqual(clicks.map(e => [e.lane, e.text]), [[1, 'Clicked Confirm'], [2, 'Clicked Confirm']], 'each click names the file that shows it');
  assert.ok(clicks.every(({ atMs, visibleMs, lane }) => visibleMs > atMs && visibleMs < atMs + 1000 && visibleMs <= rows[lane - 1].endMs), 'and when the picture changed: ' + JSON.stringify(clicks));
  assert.deepEqual(about.events.filter(e => e.what === 'page').map(e => [e.lane, e.path]), [[1, '/[id]'], [2, '/[id]']], 'a part with a number may be a code');
  assert.ok(about.events.every((e, i) => !i || e.atMs >= about.events[i - 1].atMs) && rows.every(row => Array.isArray(row.still)));
  assert.deepEqual(rows.map(row => [row.title, row.path]), [['tab-0', '/[id]'], ['tab-1', '/[id]']]);
  const videos = rows.filter(hasVideo);
  assert.ok(videos.length >= 1, names.join());
  for (const { shows, startMs, endMs, width, height } of videos) {
    // the encoder of a Mac or a graphics card may write a stream that cannot be copied: the file is then drawn
    if (process.platform === 'linux' || width != null) assert.ok(width === 1280 && height <= 720, 'the recorded video was taken over as it is, in its own size: ' + [width, height]);
    assert.ok(shows.every((part, i) => part.startMs === (i ? shows[i - 1].endMs : startMs)) && shows.at(-1).endMs === endMs, 'every moment of the file is named: ' + JSON.stringify(shows));
  }
  lanes.forEach((file, i) => assert.ok(Math.abs(videoSeconds(file) * 1000 - rows[i].durationMs) < 200, 'every file is as long as its tab was recorded'));
  assert.ok(done.every(job => typeof job.result.blurred === 'boolean' && job.result.blurred === !job.result.tellPerson), 'every export says what it shows');
  assert.ok(videoSeconds(files[1][0]) > 1);
  assert.deepEqual(files[1].map(file => path.extname(file)), ['.mp4', '.json', '.md']);
  assert.ok(fs.readFileSync(files[1][2], 'utf8').includes(path.basename(files[1][0])), 'the report names the final video');
  assert.match(fs.readFileSync(files[4][0], 'utf8'), /<html/i);
  assert.match(fs.readFileSync(files[5][0], 'utf8'), /Confirm|tab-0/);
  assert.match(fs.readFileSync(files[6][0], 'utf8'), /^---\nname: offview-/);
  assert.equal(path.extname(files[7][0]), '.offview');
  assert.equal(done[7].result.rawPixels, true);
  assert.deepEqual(leftovers(exportsDir).concat(leftovers(path.join(dir, 'library'))), []);
  console.log(`  every format, two of a kind, in ${Math.round((Date.now() - began) / 1000)} s`);
}

async function named(dir, rec) {
  const out = path.join(base, 'named-' + path.basename(dir) + '.md'), made = out.replace('.md', '-unblurred.md');
  const args = ['export', rec.id, '--as', 'guide', '--out', out, '--wait'];
  assert.deepEqual(checkFiles(await offview(dir, args, rec.token)), [made]);
  const again = await offview(dir, args, rec.token);
  assert.equal(again.error.code, 'bad_request');
  const gone = await offview(dir, ['export', rec.id, '--as', 'guide', '--out', path.join(base, 'none', 'a.md')], rec.token);
  assert.equal(gone.error.code, 'bad_request');
}

// What the person does with this recording in the library's Studio.
async function inStudio(dir, rec, act) {
  await closeLibrary(dir);
  const library = await openBrowser({ root: taskRoot(dir), folder: libraryProfile(dir), notify() {} });
  try {
    const page = await extensionPage(library, 'viewer.html?session=' + rec.id);
    await poll(() => page.evaluate(`!!window.__abx?.stage && !document.body.classList.contains('loading-tabs')`), 'Studio');
    return await act(page);
  } finally { await library.close(); }
}

const hasVideo = row => row.shows.some(part => part.kind === 'video' || part.kind === 'still');
const setBlur = async (dir, rec, enabled) => {
  const saved = await inStudio(dir, rec, page => page.evaluate(`import('./db.js').then(async db => {
    const session = await db.get(await db.openDB(), 'sessions', '${rec.id}');
    return chrome.runtime.sendMessage({ cmd: 'session.pageBlur', id: session.id, pageBlur: { ...session.pageBlur, enabled: ${enabled}, chosen: true } });
  })`));
  assert.equal(saved.saved, true, JSON.stringify(saved));
};

// A blurred copy, because the agent asks for one or because the person switched blur on for this recording. A video
// cannot be blurred, so the real ones stay out and are named.
async function blurredCopy(dir, rec, options) {
  const target = { dir, owner: rec.owner }, { jobId } = await createJob({ ...target, recording: rec.id, as: 'tabs', options });
  const job = await waitForJob({ ...target, jobId }), [index, ...files] = checkFiles(job), names = files.map(file => path.basename(file));
  const about = JSON.parse(fs.readFileSync(index, 'utf8'));
  assert.ok(![path.basename(path.dirname(index)), ...names].some(name => /video|unblurred/.test(name)), names.join());
  assert.deepEqual([job.result.blurred, job.result.tellPerson, job.result.rawPixels, about.rawPixels, about.pageBlur], [true, undefined, false, false, 'on']);
  assert.ok(about.notIncluded.length >= 1, 'the index names the real videos that were left out');
  for (const left of about.notIncluded) {
    assert.deepEqual([left.kind, left.reason], ['tab-video', 'not-blurred']);
    assert.ok(about.lanes.some(row => row.tabId === left.tabId), 'by the tab they belong to');
    assert.match(left.note, /cannot be blurred/);
  }
  assert.equal(job.result.omitted.length, about.notIncluded.length);
  assert.match(job.result.omitted[0], /^Real video of tab \d+: A video cannot be blurred/);
  assert.deepEqual(about.lanes.map(row => [row.kind, row.unblurred, hasVideo(row)]), [['page', false, false], ['page', false, false]]);
  assert.equal(ink(files[0], EMAIL), 0, 'the address on the page is covered');
  files.forEach((file, i) => assert.ok(Math.abs(videoSeconds(file) * 1000 - about.lanes[i].durationMs) < 200, 'every file is as long as its tab was recorded'));
}
async function blurredCopies(dir, rec) {
  await blurredCopy(dir, rec, { blurred: true });
  console.log('  a blurred copy when asked for');
  await setBlur(dir, rec, true); // drawn pages also take long enough to be stopped below; recorded video does not
  await blurredCopy(dir, rec, {});
  console.log('  and for a recording whose blur the person switched on');
  for (const as of ['tabs', 'guide']) {
    const job = await offview(dir, ['export', rec.id, '--as', as, '--unblurred', '--wait'], rec.token), files = checkFiles(job);
    assert.deepEqual([job.result.blurred, !!job.result.tellPerson], [false, true], as);
    if (as === 'tabs') assert.ok(ink(files[1], EMAIL) > 200 && ink(files[1], BUTTON) === 0, 'readable, but for what the person hid by hand');
  }
  console.log('  which --unblurred leaves out for one export');
}

// What the person hid by hand stays hidden, also without blur. A tab that shows it has only its rebuilt page.
async function markedByHand(dir, rec) {
  const saved = await inStudio(dir, rec, page => page.evaluate(`import('./db.js').then(async db => {
    const { chunks } = await db.loadSession(await db.openDB(), '${rec.id}');
    const find = node => node.tagName === 'button' ? node : (node.childNodes || []).map(find).find(Boolean);
    const { tabId, nodeId } = chunks.flatMap(c => (c.events || JSON.parse(c.json)).filter(e => e.type === 2).map(e => ({ tabId: c.tabId, nodeId: find(e.data.node)?.id }))).find(b => b.nodeId);
    return chrome.runtime.sendMessage({ cmd: 'session.blurNodes', id: '${rec.id}', blurNodes: [{ tabId, nodeId, text: 'Confirmed' }] });
  })`));
  assert.ok(saved && !saved.error, JSON.stringify(saved));
  const job = await offview(dir, ['export', rec.id, '--as', 'tabs', '--wait'], rec.token);
  const [index, ...files] = checkFiles(job), about = JSON.parse(fs.readFileSync(index, 'utf8'));
  assert.deepEqual([job.result.blurred, about.pageBlur, about.rawPixels, job.result.rawPixels], [false, 'off', false, false]);
  assert.match(about.hiddenByHand, /still hidden/);
  assert.ok(about.notIncluded.length >= 1 && about.notIncluded.every(l => l.kind === 'tab-video' && l.reason === 'hidden-by-hand'), JSON.stringify(about.notIncluded));
  for (const file of files) {
    assert.equal(ink(file, BUTTON), 0, 'what the person marked stays hidden');
    assert.ok(ink(file, EMAIL) > 200, 'and the rest is not blurred');
  }
  console.log('  without blur, what the person hid by hand is still hidden');
}

// A site the person excludes after the recording is in no file any more, also not in the tab's own video.
async function excludedLater(dir, rec) {
  const exclude = sites => inStudio(dir, rec, page => page.evaluate(`chrome.storage.local.get('abxSettings').then(({ abxSettings: s = {} }) => chrome.storage.local.set({ abxSettings: { ...s, exclusions: ${JSON.stringify(sites)} } }))`));
  await exclude(['127.0.0.1']);
  const job = await offview(dir, ['export', rec.id, '--as', 'tabs', '--wait'], rec.token);
  assert.ok(['done', 'failed'].includes(job.state), JSON.stringify(job));
  for (const { path: file } of job.result?.files || []) if (file.endsWith('.mp4')) for (const part of [EMAIL, BUTTON]) assert.equal(ink(file, part), 0, 'nothing of the excluded page: ' + path.basename(file));
  await exclude([]);
  console.log('  nothing of a site that was excluded after the recording');
}

async function cancelling(dir, rec) {
  const target = { dir, owner: rec.owner };
  const running = await createJob({ ...target, recording: rec.id, as: 'tabs' });
  const queued = await createJob({ ...target, recording: rec.id, as: 'walkthrough' });
  assert.notEqual((await offview(dir, ['job', queued.jobId, '--cancel'], rec.token)).state, 'done');
  await poll(async () => (await readJob({ ...target, jobId: running.jobId })).progress.text.startsWith('Rendering file'), 'rendering', 60000);
  const stopped = new AbortController();
  const wait = assert.rejects(waitForJob({ ...target, jobId: running.jobId }, { signal: stopped.signal }), { code: 'cancelled' });
  stopped.abort();
  await wait;
  assert.equal((await readJob({ ...target, jobId: running.jobId })).state, 'running', 'a wait that stops leaves the job alone');
  const before = fs.readdirSync(exportsDir, { recursive: true }).length;
  // asked for here and not by a new command: on a fast computer the export would be over before that has started
  assert.equal((await cancelJob({ ...target, jobId: running.jobId })).state, 'cancelled');
  assert.equal((await waitForJob({ ...target, jobId: queued.jobId })).state, 'cancelled');
  assert.equal(fs.readdirSync(exportsDir, { recursive: true }).length, before);
  assert.deepEqual(leftovers(path.join(dir, 'library')), []);
  console.log('  running and queued jobs cancelled, nothing written');
}

const children = pid => execFileSync('ps', ['-e', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map(line => line.trim().split(/\s+/).map(Number))
  .filter(([, parent]) => parent === pid).map(([child]) => child);
const runnerPid = dir => readRecord(path.join(dir, 'library', 'controller.json')).pid;

async function killed(dir, rec) {
  const target = { dir, owner: rec.owner };
  const { jobId } = await createJob({ ...target, recording: rec.id, as: 'tabs' });
  await poll(async () => (await readJob({ ...target, jobId })).progress.text.startsWith('Rendering file 2 of '), 'the second file', 120000);
  const { parts } = readRecord(path.join(dir, 'library', 'jobs', jobId + '.json'));
  assert.equal(parts.files.length, 1);
  const pid = runnerPid(dir), browsers = children(pid);
  for (const id of [pid, ...browsers]) process.kill(id, 'SIGKILL');
  await delay(500);
  const job = await offview(dir, ['job', jobId, '--wait'], rec.token);
  checkFiles(job);
  assert.equal(job.result.files[1].sha256, parts.files[0].sha256, 'the finished file was not made again');
  assert.equal(job.attempt, 2);
  assert.deepEqual(leftovers(path.join(dir, 'library')), []);
  console.log('  library and its browser killed: the next command finished the job on attempt 2');
  const again = await createJob({ ...target, recording: rec.id, as: 'tabs' });
  await poll(async () => (await readJob({ ...target, jobId: again.jobId })).progress.text.startsWith('Rendering file'), 'rendering', 60000);
  await closeLibrary(dir);
  const restarted = await waitForJob({ ...target, jobId: again.jobId });
  checkFiles(restarted);
  assert.equal(restarted.attempt, 2);
  console.log('  library browser closed and opened again: the job started again by itself');
}

async function duringJob(dir, rec, as, act) {
  const target = { dir, owner: rec.owner };
  const { jobId } = await createJob({ ...target, recording: rec.id, as });
  await poll(async () => /^Rendering/.test((await readJob({ ...target, jobId })).progress.text), 'rendering', 60000);
  await act();
  return waitForJob({ ...target, jobId });
}

async function changedAndDeleted(dir, rec) {
  const files = () => fs.readdirSync(exportsDir, { recursive: true }).length;
  const target = { dir, owner: rec.owner, id: rec.id };
  const reply = () => callLibrary(target, 'chat.import', { messages: [{ role: 'agent', text: 'The late last reply' }] });
  const changed = await duringJob(dir, rec, 'tabs', reply);
  checkFiles(changed);
  assert.equal(changed.attempt, 2, 'a late chat reply starts the export again');
  const [index, ...lanes] = changed.result.files.map(file => file.path), words = lanes.pop();
  const about = JSON.parse(fs.readFileSync(index, 'utf8')), rows = about.lanes;
  assert.deepEqual([path.basename(words), about.chat.subtitles], ['chat.srt', 'chat.srt'], 'the index names the subtitles beside it');
  assert.match(fs.readFileSync(words, 'utf8'), /The late last reply/);
  assert.equal(path.basename(lanes[0]), 'lane-00-chat.mp4', 'and the chat is a file of its own');
  assert.deepEqual(rows.map(row => [row.file, row.lane]), lanes.map((file, i) => [path.basename(file), i]));
  assert.equal(rows[0].kind, 'chat');
  assert.ok(Math.abs(videoSeconds(lanes[0]) * 1000 - rows[0].durationMs) < 200);
  const before = files();
  const drop = () => callLibrary(target, 'recording.delete');
  for (const as of ['tabs']) {
    const job = await duringJob(dir, rec, as, drop);
    assert.equal(job.state, 'failed');
    assert.equal(job.reason.code, 'recording_gone');
  }
  assert.equal(files(), before);
  await assert.rejects(createJob({ dir, owner: rec.owner, recording: rec.id, as: 'walkthrough' }), { code: 'not_found' });
  console.log('  a changed recording exports again, a deleted one stops its job');
}

for (const browser of [stock, testing]) {
  const dir = path.join(base, browser === stock ? 'stock' : 'testing');
  fs.mkdirSync(dir, { mode: 0o700 });
  if (process.platform === 'win32') restrictToUser(dir, { folder: true });
  console.log(execFileSync(browser, ['--version'], { encoding: 'utf8' }).trim());
  const rec = await record(dir, browser);
  rec.key = readRecord(path.join(dir, 'library', 'tasks', rec.id + '.json')).key;
  await everyFormat(dir, rec);
  await named(dir, rec);
  await excludedLater(dir, rec);
  await markedByHand(dir, rec);
  await blurredCopies(dir, rec);
  await cancelling(dir, rec);
  if (process.platform !== 'win32') await killed(dir, rec);
  await changedAndDeleted(dir, rec);
  for (const name of fs.readdirSync(path.join(dir, 'library', 'jobs')).filter(n => n.endsWith('.json'))) {
    const text = fs.readFileSync(path.join(dir, 'library', 'jobs', name), 'utf8');
    assert.ok(!text.includes(rec.key) && !text.includes(rec.token) && !text.includes('127.0.0.1') && !text.includes('Job test'), 'a job record holds no key, token, address or name');
  }
}
server.close();
server.closeAllConnections();
await poll(() => { try { fs.rmSync(base, { recursive: true, force: true }); return true; } catch { return false; } }, 'clean up');
console.log('Export jobs passed');
