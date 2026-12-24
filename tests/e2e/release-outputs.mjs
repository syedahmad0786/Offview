// What leaves a recording, and whether it holds up: the chat page with its closing reply, the six exports, the recording
// file on a second computer without a network, a replay without a window, and planted secrets in all of it, pictures
// included. Used by release-path.mjs. Run directly, it is the second computer:
//   node tests/e2e/release-outputs.mjs --second-computer plan.json
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';

export const FORM = { note: 'copper lantern', heading: 'Lantern desk' };
export const CHAT = { request: 'Please count the paper lanterns.', reply: 'I am counting the shelves now.', closing: 'There are ninety lanterns in total.' };
const CLOSING_HOLD_MS = 2000;
const TAIL_MS = Array.from({ length: CLOSING_HOLD_MS / 100 + 1 }, (_, i) => CLOSING_HOLD_MS - i * 100);

const squash = (text) => String(text).toLowerCase().replace(/[^a-z0-9]/g, '');
const has = (text, words) => squash(text).includes(squash(words));

// ---------- the pages ----------
let messages = [];
const page = (title, body, style = '') => '<!doctype html><meta charset="utf-8"><title>' + title + '</title><style>body{font:36px sans-serif;margin:30px;background:#fff;color:#000}input{font:36px monospace;width:900px}'
  + '#bar{position:fixed;left:0;bottom:0;height:12px;background:#0a0}' + style + '</style>' + body
  + '<div id="bar"></div><script>{let w=0;setInterval(()=>{bar.style.width=(w=(w+7)%400)+"px"},100)}</script>';
export function outputPage(pathname) {
  if (pathname === '/messages') return { type: 'application/json', body: JSON.stringify(messages) };
  if (pathname === '/talk') {
    return { type: 'text/html', body: page('Talk', '<h1>Talk</h1><div id="list"></div><script>let shown="";setInterval(async()=>{const all=await(await fetch("/messages")).text();if(all===shown)return;shown=all;'
      + 'list.replaceChildren(...JSON.parse(all).map(m=>Object.assign(document.createElement("p"),{textContent:m.role+": "+m.text})))},150)</script>') };
  }
  if (pathname === '/work') return { type: 'text/html', body: page('Work', '<h1>Shelf work</h1><button id="go" style="font:36px sans-serif" onclick="this.textContent=\'Shelf confirmed\'">Count</button>') };
  if (pathname === '/form') {
    return { type: 'text/html', body: page('Form', '<h1>' + FORM.heading + '</h1><p>Note<br><input id="note"></p><p>Password<br><input id="pass" type="password" autocomplete="current-password"></p>'
      + '<p>Card number<br><input id="card" autocomplete="cc-number"></p><p id="echo"></p>') };
  }
  return null;
}

// ---------- reading pictures ----------
export function missingTools() {
  return ['ffmpeg', 'ffprobe', 'tesseract'].filter((tool) => spawnSync(tool, ['-version'], { stdio: 'ignore' }).error);
}
const runTool = promisify(execFile);
async function words(file) {
  const { stdout } = await runTool('tesseract', [file, 'stdout', '--psm', '11'], { env: { ...process.env, OMP_THREAD_LIMIT: '1' }, maxBuffer: 1 << 24 });
  return stdout;
}
// The text of every picture; equal pictures are read once.
async function readPictures(files) {
  const byHash = new Map();
  for (const file of files) {
    const hash = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (!byHash.has(hash)) byHash.set(hash, { file, same: [] });
    byHash.get(hash).same.push(file);
  }
  const queue = [...byHash.values()], text = new Map();
  await Promise.all([1, 2, 3, 4].map(async () => {
    for (let item; (item = queue.shift());) {
      const read = await words(item.file);
      for (const file of item.same) text.set(file, read);
    }
  }));
  return text;
}
export const seconds = (file) => Number(spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout) || 0;
const PER_SECOND = 2;
function pictures(video, folder) {
  fs.mkdirSync(folder, { recursive: true });
  const made = spawnSync('ffmpeg', ['-v', 'error', '-i', video, '-vf', 'fps=' + PER_SECOND, path.join(folder, '%05d.png')], { encoding: 'utf8' });
  if (made.status !== 0) throw new Error('Cannot read the pictures of ' + path.basename(video) + ': ' + made.stderr.slice(0, 200));
  return fs.readdirSync(folder).sort().map((name, i) => ({ file: path.join(folder, name), ms: i * 1000 / PER_SECOND }));
}

async function chatVideoTail(video, folder, lengthMs) {
  if (lengthMs < CLOSING_HOLD_MS) return [];
  const { stdout } = await runTool('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'json', video]);
  const times = JSON.parse(stdout).frames.map((frame) => Number(frame.best_effort_timestamp_time) * 1000);
  if (!times.length || times.some((t, i) => !Number.isFinite(t) || i && t < times[i - 1])) throw new Error('No ordered video timestamps in ' + path.basename(video));
  const samples = TAIL_MS.map((beforeEndMs) => {
    const at = lengthMs - beforeEndMs;
    return { beforeEndMs, at, n: times.findLastIndex((ts) => ts <= at) };
  });
  const wanted = [...new Set(samples.map(({ n }) => n).filter((n) => n >= 0))].sort((a, b) => a - b);
  if (!wanted.length) return [];
  fs.mkdirSync(folder, { recursive: true });
  const select = wanted.map((n) => 'eq(n\\,' + n + ')').join('+');
  await runTool('ffmpeg', ['-nostdin', '-v', 'error', '-i', video, '-vf', 'select=' + select, '-fps_mode', 'passthrough', path.join(folder, '%05d.png')]);
  const files = fs.readdirSync(folder).sort().map((name) => path.join(folder, name));
  if (files.length !== wanted.length) throw new Error('Not all requested closing frames were decoded.');
  const text = await readPictures(files);
  const byIndex = new Map(wanted.map((n, i) => [n, files[i]]));
  return samples.flatMap(({ beforeEndMs, at, n }) => {
    const file = byIndex.get(n);
    return file ? [{ beforeEndMs, at, file, text: text.get(file), readable: has(text.get(file), CHAT.closing) }] : [];
  });
}

function closingHoldProblem(samples) {
  const byTime = new Map((samples || []).map((row) => [row.beforeEndMs, row.readable]));
  if (!byTime.get(0)) return 'the closing reply was not readable at the end';
  let shown = 0;
  for (const time of [...TAIL_MS].reverse()) {
    if (!byTime.get(time)) break;
    shown = time;
  }
  return shown < CLOSING_HOLD_MS ? 'the closing reply was readable at the end, but not for the full 2 seconds (continuous tail samples cover ' + shown + ' ms)' : null;
}
function secretsSeen(text, secrets) {
  const flat = squash(text), out = [];
  if (flat.includes(squash(secrets.pass)) || flat.includes('pass8841')) out.push('password');
  if (/(?:4242){2}/.test(flat)) out.push('card number');
  return out;
}

// The page as a person sees it while each secret is on screen, in a browser nobody records. When the reader cannot find
// the secrets here, not finding them in a video means nothing.
export async function readerWorks({ chromium, executablePath, site, secrets, folder }) {
  fs.mkdirSync(folder, { recursive: true });
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const view = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await view.goto(site + '/form');
    await view.fill('#pass', secrets.pass);
    const shots = {};
    const shot = async (name) => { shots[name] = path.join(folder, name + '.png'); await view.screenshot({ path: shots[name] }); };
    await shot('masked');
    await view.evaluate('pass.type="text"'); await shot('shown'); await view.evaluate('pass.type="password"');
    await view.evaluate('echo.textContent="Your password is "+pass.value'); await shot('echoed'); await view.evaluate('echo.textContent=""');
    await view.fill('#card', secrets.card); await shot('card');
    const text = await readPictures(Object.values(shots));
    const seen = (name) => secretsSeen(text.get(shots[name]), secrets);
    const problems = [];
    if (seen('masked').length) problems.push('it sees a secret where none is shown');
    for (const [name, what] of [['shown', 'password'], ['echoed', 'password'], ['card', 'card number']]) if (!seen(name).includes(what)) problems.push('it does not find the ' + what + ' (' + name + ')');
    return problems;
  } finally { await browser.close(); }
}

// ---------- the recording ----------
export async function recordWork(ctx, kind, file) {
  // the pages are served by this process, so it must not stand still while the browser loads them
  const { cliLive: cli, agentDir, connect, site, secrets } = ctx;
  messages = [{ role: 'You', text: CHAT.request }];
  const extra = kind === 'testing' ? { OFFVIEW_CHROME_FOR_TESTING: ctx.testingBinary } : {};
  const started = await cli(['start', 'Shared outputs', '--chat', site + '/talk', '--agent-browser', '--dir', agentDir, '--profile', 'shared-' + kind, '--browser', file, '--idle-timeout', '30'], extra);
  const start = started.body;
  if (!start?.id || !start.address) return { kind, refused: start?.error?.message || started.stderr || 'start returned no address' };
  const token = { OFFVIEW_TASK_TOKEN: start.token };
  const posted = [];
  const say = async (text, role, intent) => {
    const answer = await cli(['say', text, '--role', role, '--kind', intent, '--id', start.id, '--dir', agentDir], token);
    posted.push({ role, intent, status: answer.status, browser: answer.body?.browser, error: answer.body?.error?.message, output: answer.stdout + answer.stderr });
  };
  const moments = [];
  let before, after;
  const during = async (name, on, ms, off) => {
    await on();
    const from = Date.now();
    await delay(ms);
    moments.push({ name, from, to: Date.now() });
    await off();
    await delay(1200);
  };
  const client = await connect(start.address);
  try {
    const context = client.contexts()[0], work = context.pages()[0];
    await work.goto(site + '/work');
    await say(CHAT.request, 'person', 'instruction');
    let said = '';
    for (const word of CHAT.reply.split(' ')) {
      said += (said ? ' ' : '') + word;
      messages = [messages[0], { role: 'Agent', text: said }];
      await delay(120);
    }
    await say(CHAT.reply, 'agent', 'plan');
    await delay(1500);
    before = Date.now();
    await work.click('#go');
    await delay(1500);
    after = Date.now();
    const form = await context.newPage();
    await form.goto(site + '/form');
    await form.click('#note');
    await form.keyboard.type(FORM.note, { delay: 40 });
    await delay(1000);
    await form.click('#pass');
    await form.keyboard.type(secrets.pass, { delay: 40 });
    await delay(1000);
    await during('password shown in its field', () => form.evaluate('pass.type="text"'), 3000, () => form.evaluate('pass.type="password"'));
    await during('password repeated in the page', () => form.evaluate('echo.textContent="Your password is "+pass.value'), 3000, () => form.evaluate('echo.textContent=""'));
    await form.click('#card');
    await form.keyboard.type(secrets.card, { delay: 40 });
    await during('card number in its field', async () => {}, 3000, () => form.fill('#card', ''));
    await delay(1000);
  } finally { await client.close().catch(() => {}); }
  const stopAt = Date.now();
  const stopped = await cli(['stop', start.id, '--agent-browser', '--dir', agentDir], token);
  await delay(2500);
  messages = [...messages, { role: 'Agent', text: CHAT.closing }];
  await say(CHAT.closing, 'agent', 'result');
  const taskFile = path.join(agentDir, 'library', 'tasks', start.id + '.json');
  for (const until = Date.now() + 240000; Date.now() < until && !fs.existsSync(taskFile); await delay(1000));
  const status = await cli(['status', '--agent-browser', '--dir', agentDir], token);
  return { kind, id: start.id, token: start.token, address: start.address, started: start, stopped, status, posted, stopAt, moments, times: { before, after },
    saved: fs.existsSync(taskFile), startedAt: fs.existsSync(taskFile) ? JSON.parse(fs.readFileSync(taskFile, 'utf8').trim().split('\n').at(-1)).startedAt : null };
}

// ---------- the exports ----------
export const KINDS = ['tabs', 'walkthrough', 'html', 'guide', 'skill', 'file'];
const over = (state) => ['done', 'incomplete', 'failed', 'cancelled'].includes(state);
// Every format asked for at once, and guide twice, so two of a kind wait in the queue.
export async function exportAll(ctx, rec) {
  const { cli, agentDir } = ctx, token = { OFFVIEW_TASK_TOKEN: rec.token };
  const problems = [], jobs = [];
  for (const as of [...KINDS, 'guide']) {
    const asked = cli(['export', rec.id, '--as', as, '--dir', agentDir], token);
    if (!asked.body?.jobId) problems.push(as + ': ' + (asked.body?.error?.message || asked.stderr || 'no job was made').slice(0, 200));
    else jobs.push({ as, jobId: asked.body.jobId, texts: [asked.stdout + asked.stderr] });
  }
  for (const until = Date.now() + 1200000; Date.now() < until && jobs.some((job) => !over(job.now?.state)); await delay(1000)) {
    for (const job of jobs) {
      if (over(job.now?.state)) continue;
      const asked = cli(['job', job.jobId, '--dir', agentDir], token);
      job.now = asked.body;
      job.texts.push(asked.stdout + asked.stderr);
    }
  }
  for (const job of jobs) {
    if (job.now?.state !== 'done') {
      const why = job.now?.missing || JSON.stringify(job.now?.reason || job.now?.error || {});
      problems.push(job.as + ' ended as ' + (job.now?.state || 'unknown') + ': ' + why);
      continue;
    }
    if (job.now.result.failed?.length) problems.push(job.as + ' did not render ' + job.now.result.failed.map(({ file, reason }) => file + ': ' + reason).join(', '));
    for (const file of job.now.result.files) {
      const data = fs.existsSync(file.path) ? fs.readFileSync(file.path) : null;
      if (!data) problems.push(job.as + ': a named file is not on disk');
      else if (data.length !== file.bytes || createHash('sha256').update(data).digest('hex') !== file.sha256) problems.push(job.as + ': a file differs from its result');
      else if (process.platform !== 'win32' && (fs.statSync(file.path).mode & 0o077)) problems.push(job.as + ': another account can read ' + path.basename(file.path));
    }
  }
  const completed = jobs.filter((job) => job.now?.state === 'done').map((job) => job.now).sort((a, b) => a.startedAt - b.startedAt);
  if (completed.some((job) => !job.startedAt || !job.endedAt)) problems.push('a completed job has no start or end time');
  if (completed.some((job, i) => i && job.startedAt < completed[i - 1].endedAt)) problems.push('job start/end times overlap');
  if (jobs.length === 7 && !completed.some((job, i) => i && job.createdAt < completed[i - 1].endedAt && job.startedAt >= completed[i - 1].endedAt)) {
    problems.push('no job was submitted while another was in progress and held until it finished');
  }
  const files = completed.flatMap((job) => job.result.files.map((file) => file.path));
  if (new Set(files).size !== files.length) problems.push('two exports share a file');
  const other = jobs[0] && cli(['job', jobs[0].jobId, '--dir', agentDir], { OFFVIEW_TASK_TOKEN: 'another-task' });
  if (other && other.body?.error?.code !== 'not_found') problems.push('another task could read a job');
  return { jobs, problems, files: (as) => jobs.filter((job) => job.as === as && job.now?.state === 'done').map((job) => job.now.result.files.map((file) => file.path)) };
}

// Opens each export and looks at what it shows. -> problems, the chat lane's own problems, and every picture with its text.
export async function openExports(ctx, rec, made, folder) {
  const problems = [], chat = [], frames = [];
  const { probe = true, ocr = true } = ctx;
  const add = async (label, video, startMs) => {
    const list = pictures(video, path.join(folder, 'frames-' + label.replace(/[^a-z0-9]+/gi, '-')));
    const text = await readPictures(list.map((item) => item.file));
    const own = list.map((item) => ({ label, file: item.file, text: text.get(item.file), at: startMs == null ? null : rec.startedAt + startMs + item.ms }));
    frames.push(...own);
    return own;
  };
  const [tabFiles] = made.files('tabs');
  let index = null;
  let subtitleCount = 0;
  if (tabFiles) {
    const indexFile = tabFiles.find((file) => path.basename(file) === 'index.json');
    if (!indexFile) throw new Error('The tabs job returned no index.json.');
    const byName = new Map(tabFiles.map((file) => [path.basename(file), file]));
    index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    if (index.failed?.length) problems.push('the tabs index reports ' + index.failed.length + ' failed file(s)');
    const subtitles = byName.get(index.chat?.subtitles);
    if (!subtitles) chat.push('the index does not name a saved chat subtitle file');
    else {
      subtitleCount = 1;
      const text = fs.readFileSync(subtitles, 'utf8');
      for (const turn of Object.values(CHAT)) if (!has(text, turn)) chat.push('the subtitles are missing a posted chat turn');
    }
    for (const lane of index.lanes) {
      const file = byName.get(lane.file);
      if (!file) { problems.push(lane.file + ' is in the index but not in the job result'); continue; }
      const length = probe ? seconds(file) * 1000 : null;
      if (length === 0) { problems.push(lane.file + ' has no playable video'); continue; }
      if (length != null && Math.abs(length - lane.videoMs) > 300) problems.push(lane.file + ' plays ' + Math.round(length) + ' ms and the index says ' + lane.videoMs);
      if (!ocr) continue;
      await add(lane.file, file, lane.startMs);
      if (lane.lane === 0) {
        const tail = await chatVideoTail(file, path.join(folder, 'tail-' + lane.file), length);
        const problem = closingHoldProblem(tail);
        if (problem) chat.push(lane.file + ': ' + problem);
        frames.push(...tail.map((frame) => ({ ...frame, label: lane.file, at: rec.startedAt + lane.startMs + frame.at })));
      }
    }
    const shown = (words) => frames.some((frame) => has(frame.text, words));
    const chatFile = index.pageBlur === 'off' ? 'lane-00-chat-unblurred.mp4' : 'lane-00-chat.mp4';
    if (!index.lanes.some((lane) => lane.file === chatFile)) chat.push('there is no ' + chatFile);
    if (index.chat?.saved !== 'page') chat.push('the index says the chat is ' + JSON.stringify(index.chat?.saved));
    if (index.lanes.filter((lane) => lane.kind === 'page').length !== 2) problems.push('the index has ' + index.lanes.filter((lane) => lane.kind === 'page').length + ' work tabs, expected 2');
    if (ocr && !shown('Shelf confirmed')) problems.push('no picture of the tabs export shows the clicked button');
    if (ocr && !shown(FORM.note)) problems.push('no picture of the tabs export shows the ordinary typed text');
  }
  const [walk] = made.files('walkthrough');
  if (walk) {
    if (walk.map((file) => path.extname(file)).join() !== '.mp4,.json,.md') problems.push('the walkthrough has ' + walk.map((file) => path.basename(file)).join(', '));
    if (probe && !seconds(walk[0])) problems.push('the walkthrough has no playable video');
    if (ocr) {
      const own = await add('walkthrough', walk[0], null);
      if (!own.some((frame) => has(frame.text, FORM.heading) || has(frame.text, 'Shelf work'))) problems.push('no picture of the walkthrough shows a work page');
    }
  }
  const [html] = made.files('html');
  if (html) {
    const browser = await ctx.chromium.launch({ executablePath: ctx.testingBinary || undefined, headless: true });
    try {
      const context = await browser.newContext({ offline: true, viewport: { width: 1280, height: 800 } });
      const view = await context.newPage(), errors = [];
      view.on('pageerror', (error) => errors.push(error.message));
      await view.goto(pathToFileURL(html[0]).href);
      await delay(2500);
      const shot = path.join(folder, 'html.png');
      await view.screenshot({ path: shot });
      const text = ocr ? await words(shot) : await view.locator('body').innerText();
      if (ocr) frames.push({ label: 'html', file: shot, text, at: null });
      if (errors.length) problems.push('the html export reports ' + errors[0]);
      if (squash(text).length < 20) problems.push('the html export shows no text when it is opened');
    } finally { await browser.close(); }
  }
  const guides = made.files('guide'), [skill] = made.files('skill'), [file] = made.files('file');
  for (const [guide] of guides) if (!/Count|Shelf/.test(fs.readFileSync(guide, 'utf8'))) problems.push('the guide does not name the clicked button');
  if (skill && !/^---\nname: offview-/.test(fs.readFileSync(skill[0], 'utf8'))) problems.push('the skill has no name block');
  if (file && fs.statSync(file[0]).size < 1000) problems.push('the recording file is almost empty');
  return { problems, chat, frames, index, subtitleCount };
}

// ---------- replay without a window ----------
async function until(run, ms, what) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(200)) { const got = await run(); if (got) return got; }
  throw new Error('Timed out waiting for ' + what);
}
async function libraryBrowser({ modules, agentDir }, run) {
  const root = modules.library.libraryRoot(agentDir);
  await modules.library.endLibrary(agentDir);
  const unlock = await until(() => { try { return modules.library.lockLibrary(root); } catch (e) { if (e.code !== 'busy') throw e; } }, 30000, 'the library to be free');
  let opened;
  try {
    opened = await modules.browser.openBrowser({ root: modules.tasks.taskRoot(agentDir), folder: modules.tasks.privateDir(path.join(root, 'profile.named')) });
    return await run(opened);
  } finally { await opened?.close(); unlock(); }
}
// Studio in the library's own browser with no window: pictures of the replay at the given times.
export async function replay(ctx, id, times, folder) {
  fs.mkdirSync(folder, { recursive: true });
  return libraryBrowser(ctx, async (opened) => {
    const open = async (tab) => {
      const target = await ctx.modules.keeper.extensionPage(opened, 'viewer.html?session=' + id + (tab == null ? '' : '&t=0&tab=' + tab));
      await until(() => target.evaluate('!!window.__abx?.stage && !document.body.classList.contains("loading-tabs")'), 40000, 'Studio');
      const { sessionId } = await opened.pipe.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
      await opened.pipe.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false }, sessionId);
      return { ...target, sessionId };
    };
    const close = (target) => opened.pipe.send('Target.closeTarget', { targetId: target.targetId });
    const overview = await open();
    const { work, chat } = await overview.evaluate(`({
      work: __abx.model.tabs.find(t => t.firstUrl?.endsWith('/work'))?.tabId,
      chat: __abx.stage.talk?.tabId,
    })`);
    await close(overview);
    if (work == null || chat == null) throw new Error('Studio could not open both the work tab and the chat tab.');
    const shots = {};
    const shot = async (view, name, clip) => {
      const { data } = await opened.pipe.send('Page.captureScreenshot', { format: 'png', ...(clip && { clip }) }, view.sessionId);
      shots[name] = path.join(folder, name + '.png');
      fs.writeFileSync(shots[name], Buffer.from(data, 'base64'));
    };
    const seek = async (view, tab, at, selector, painted = false) => {
      await view.evaluate(`__abx.T = ${at}, __abx.stage.seek(__abx.T, { exact: true })`);
      return until(() => view.evaluate(`(() => {
        const tile = __abx.stage.tiles.get(${tab});
        const frame = tile?.r?.iframe, doc = frame?.contentDocument;
        if (!doc?.body || tile.refreshedAt !== ${at} || tile.catchUp || !tile.el.checkVisibility()) return null;
        const rect = tile.el.getBoundingClientRect();
        const box = frame.getBoundingClientRect();
        const shows = (el) => {
          if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
          if (!${painted}) return true;
          const range = doc.createRange();
          range.selectNodeContents(el);
          const lines = [...range.getClientRects()].filter(r => r.width && r.height);
          return lines.length && lines.every(r => {
            const dx = Math.min(1, r.width / 2), dy = Math.min(1, r.height / 2);
            return [r.left + dx, r.right - dx].every(x => [r.top + dy, r.bottom - dy].every(y => {
              const hit = doc.elementFromPoint(x, y);
              const outer = document.elementFromPoint(box.left + (frame.clientLeft + x) * box.width / frame.offsetWidth,
                box.top + (frame.clientTop + y) * box.height / frame.offsetHeight);
              return hit && el.contains(hit) && (outer === frame || outer === frame.parentElement);
            }));
          });
        };
        return {
          text: [...doc.querySelectorAll(${JSON.stringify(selector)})].filter(shows).map(el => el.innerText),
          clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 2 },
        };
      })()`), 5000, 'the selected Studio page to render at the seek time');
    };
    const button = {};
    const workView = await open(work);
    for (const [name, at] of [['before', times.before], ['after', times.after]]) {
      const page = await seek(workView, work, at, '#go');
      button[name] = page.text[0];
      await shot(workView, name);
    }
    await close(workView);
    const chatView = await open(chat);
    const { start, end } = await chatView.evaluate('({ start: __abx.model.start, end: __abx.model.end })');
    const tail = [];
    for (const beforeEndMs of TAIL_MS) {
      if (end - beforeEndMs < start) continue;
      const page = await seek(chatView, chat, end - beforeEndMs, '#list p', true);
      tail.push({ beforeEndMs, readable: page.text.some((text) => has(text, CHAT.closing)) });
      if (!beforeEndMs) await shot(chatView, 'closing', page.clip);
    }
    return { shots, button, tail };
  });
}
export function replayProblems({ button, tail }) {
  const problems = [];
  if (button?.before !== 'Count') problems.push('before the click the button is not shown as it was');
  if (button?.after !== 'Shelf confirmed') problems.push('after the click the changed button is not shown');
  const problem = closingHoldProblem(tail);
  if (problem) problems.push('Studio: ' + problem);
  return { problems };
}

// Every stored picture of the real tab video, a quarter of a second apart at least.
async function storedPictures(ctx, id, folder) {
  fs.mkdirSync(folder, { recursive: true });
  return libraryBrowser(ctx, async (opened) => {
    const view = await ctx.modules.keeper.extensionPage(opened, 'library.html');
    const groups = await view.evaluate('import("./screen/store.js").then(async s => { const db = await s.openScreenDB(); const out = []; for (const l of await s.getLanes(db, ' + JSON.stringify(id) + ')) for (const t of await s.gopTimes(db, ' + JSON.stringify(id) + ', l.laneId)) out.push([l.laneId, t]); return out; })');
    const out = [];
    for (const [lane, t0] of groups) {
      const list = await view.evaluate('import("./screen/store.js").then(async s => { const db = await s.openScreenDB(); const g = await s.getGop(db, ' + JSON.stringify(id) + ', ' + lane + ', ' + t0 + ');'
        + 'const out = [], canvas = new OffscreenCanvas(g.w, g.h), x = canvas.getContext("2d"); let last = -1e9, work = Promise.resolve();'
        + 'const d = new VideoDecoder({ output: f => { const t = f.timestamp / 1000; if (t - last < 250) return f.close(); last = t; const copy = f.clone(); f.close(); work = work.then(async () => { x.drawImage(copy, 0, 0); copy.close(); const b = new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.92 })).arrayBuffer()); let s = ""; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768)); out.push([t, btoa(s)]); }); }, error: e => { throw e; } });'
        + 'd.configure({ codec: g.codec, codedWidth: g.w, codedHeight: g.h, ...g.decoderConfig }); let at = 0;'
        + 'for (let i = 0; i < g.n; i++) { d.decode(new EncodedVideoChunk({ type: g.keys[i] ? "key" : "delta", timestamp: Math.round(g.ts[i] * 1000), data: g.data.subarray(at, at += g.sizes[i]) })); if (i % 8 === 7) { await new Promise(r => setTimeout(r, 5)); await work; } }'
        + 'await d.flush(); d.close(); await work; return out; })');
      for (const [t, data] of list) {
        const file = path.join(folder, lane + '-' + Math.round(t) + '.jpg');
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        out.push({ file, at: t, lane });
      }
    }
    return out;
  });
}

// ---------- the second computer ----------
export async function secondComputer(ctx, rec, file, folder) {
  if (process.platform !== 'linux' || spawnSync('sudo', ['-n', 'unshare', '--net', 'true']).status !== 0) {
    return { notRun: 'No isolated offline profile was run; this test requires a Linux network namespace.' };
  }
  fs.mkdirSync(folder, { recursive: true });
  const clean = path.join(folder, 'home'), plan = path.join(folder, 'plan.json'), out = path.join(folder, 'result.json');
  fs.mkdirSync(clean);
  const carried = path.join(clean, 'carried.offview'), pack = path.join(clean, path.basename(ctx.packFile));
  fs.copyFileSync(file, carried);
  fs.copyFileSync(ctx.packFile, pack);
  fs.writeFileSync(plan, JSON.stringify({ home: clean, file: carried, pack, archiveRoot: ctx.archiveRoot, npx: ctx.npx, id: rec.id, out, folder, times: rec.times }));
  const env = ['env', '-i', 'HOME=' + clean, 'PATH=' + process.env.PATH, 'LANG=C.UTF-8', 'OFFVIEW_TELEMETRY=0', 'DO_NOT_TRACK=1'];
  const child = spawnSync('sudo', ['-n', 'unshare', '--net', 'sh', '-c', 'ip link set lo up && exec runuser -u "$0" -- "$@"', process.env.USER || 'user', ...env, process.execPath, fileURLToPath(import.meta.url), '--second-computer', plan],
    { encoding: 'utf8', timeout: 400000 });
  if (!fs.existsSync(out)) return { problems: ['the second computer did not finish: ' + (child.stderr || child.stdout || child.error?.message || '').slice(-400)] };
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}
async function beSecondComputer(plan) {
  const dir = path.join(plan.home, 'agent'), problems = [], notes = [];
  const url = (name) => pathToFileURL(path.join(plan.archiveRoot, name)).href;
  const modules = { tasks: await import(url('agent/tasks.mjs')), browser: await import(url('agent/browser.mjs')), keeper: await import(url('agent/keeper.mjs')), library: await import(url('agent/library.mjs')) };
  const ctx = { modules, agentDir: dir };
  const online = await fetch('https://www.google.com', { signal: AbortSignal.timeout(4000) }).then(() => true, () => false);
  if (online) problems.push('the second computer still had a network');
  const cli = (args, env = {}) => spawnSync(plan.npx[0], [...plan.npx.slice(1), '--offline', '--yes', './' + path.basename(plan.pack), ...args], { cwd: plan.home, encoding: 'utf8', timeout: 120000, env: { ...process.env, ...env } });
  const install = cli(['install', '--yes', '--dir', dir, '--agents', 'none']);
  if (install.status !== 0) problems.push('install failed: ' + (install.stderr || install.stdout).slice(-300));
  const shots = {};
  // the public command opens a window, so it gets a screen of its own that only this computer has
  const screen = spawn('Xvfb', [':97', '-screen', '0', '1600x1000x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  screen.on('error', () => {});
  await delay(1500);
  if (screen.exitCode === null && screen.pid) {
    const studio = cli(['studio', plan.file, '--dir', dir], { DISPLAY: ':97' });
    let body = {};
    try { body = JSON.parse(studio.stdout); } catch { /* said below */ }
    if (!body.opened || body.id !== plan.id) problems.push('offview studio FILE did not open the recording: ' + (studio.stdout + studio.stderr).slice(-300));
    else {
      await delay(9000);
      shots.window = path.join(plan.folder, 'studio-window.png');
      spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'x11grab', '-video_size', '1600x1000', '-i', ':97', '-frames:v', '1', shots.window]);
      notes.push('offview studio FILE opened it in a window');
    }
    await modules.library.endLibrary(dir).catch((e) => problems.push('the library did not close: ' + e.message));
    screen.kill();
  } else {
    notes.push('no virtual screen here, so the file was added without a window');
    await modules.library.openStudio({ dir, file: plan.file, window: false });
  }
  let played;
  try {
    played = await replay(ctx, plan.id, plan.times, path.join(plan.folder, 'replay'));
    Object.assign(shots, played.shots);
  } catch (e) { problems.push('replay: ' + e.message); }
  let stored = [];
  try { stored = await storedPictures(ctx, plan.id, path.join(plan.folder, 'stored')); } catch (e) { problems.push('stored pictures: ' + e.message); }
  const own = JSON.stringify(fs.existsSync(path.join(dir, 'library', 'tasks')) ? fs.readdirSync(path.join(dir, 'library', 'tasks')) : []);
  if (own.includes(plan.id)) problems.push('an opened file became a recording of this computer');
  fs.writeFileSync(plan.out, JSON.stringify({ problems, notes, shots, stored, played }));
}

// ---------- secrets ----------
function unpacked(data, depth = 0) {
  const out = [];
  for (const open of [gunzipSync, inflateSync, inflateRawSync]) { try { out.push(open(data)); break; } catch { /* not packed this way */ } }
  return out.concat(depth < 2 ? out.flatMap((inner) => unpacked(inner, depth + 1)) : []);
}
// Every byte sequence an output holds: the file, base64 parts of it, and what is packed inside.
async function layers(ctx, file) {
  const data = fs.readFileSync(file), out = [data];
  if (/\.(?:html|json|md|log|txt)$/i.test(file) || data.length < 1 << 20) {
    for (const [part] of data.toString('latin1').matchAll(/[A-Za-z0-9+/]{400,}={0,2}/g)) { const inner = Buffer.from(part, 'base64'); out.push(inner, ...unpacked(inner)); }
  }
  if (file.endsWith('.offview')) {
    const { memoryReader, scan } = await import(pathToFileURL(path.join(ctx.archiveRoot, 'extension/core/safe-format.js')).href);
    const read = await scan(memoryReader(data), data.length, ({ header, payload }) => { out.push(Buffer.from(JSON.stringify(header))); if (payload.length) out.push(Buffer.from(payload), ...unpacked(Buffer.from(payload))); });
    if (!read.ended || read.damaged) throw new Error('The recording file cannot be read to its end.');
  }
  return out;
}
export async function searchSecrets(ctx, rec, { files, texts, frames }) {
  const { secrets } = ctx, hits = [];
  const spaced = secrets.card.replace(/(\d{4})(?=\d)/g, '$1 ');
  const task = JSON.parse(fs.readFileSync(path.join(ctx.agentDir, 'library', 'tasks', rec.id + '.json'), 'utf8').trim().split('\n').at(-1));
  const needles = [['password', secrets.pass], ['card number', secrets.card], ['card number', spaced], ['task token', rec.token], ['task key', task.key], ['private address', rec.address.split('/').at(-1)]];
  const forms = needles.flatMap(([what, value]) => [[what, value], [what, encodeURIComponent(value)], [what, Buffer.from(value).toString('base64').replace(/=+$/, '').slice(0, -1)]]).filter(([, value]) => value.length >= 8);
  const look = (label, data) => { for (const [what, value] of forms) if (data.includes(value) && !hits.includes(what + ' in ' + label)) hits.push(what + ' in ' + label); };
  for (const file of files) for (const data of await layers(ctx, file)) look(path.basename(file), data);
  for (const [label, text] of texts) look(label, text);
  const formLanes = new Set(frames.filter((frame) => frame.at !== null && has(frame.text, FORM.heading)).map((frame) => frame.label));
  const during = Object.fromEntries(rec.moments.map((moment) => [moment.name, 0]));
  for (const frame of frames) {
    const moment = frame.at != null && rec.moments.find((m) => frame.at >= m.from && frame.at <= m.to);
    if (moment && formLanes.has(frame.label)) during[moment.name]++;
    for (const what of secretsSeen(frame.text, secrets)) {
      const label = what + ' readable in a picture of ' + frame.label + (moment ? ' while the ' + moment.name : '');
      if (!hits.includes(label)) hits.push(label);
    }
  }
  return { hits, during };
}
export async function readStored(stored) {
  const text = await readPictures(stored.map((item) => item.file));
  return stored.map((item) => ({ label: 'the recording file’s video lane ' + item.lane, file: item.file, text: text.get(item.file), at: item.at }));
}
export { readPictures };

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--second-computer') {
  await beSecondComputer(JSON.parse(fs.readFileSync(process.argv[3], 'utf8')));
  process.exit(0);
}
