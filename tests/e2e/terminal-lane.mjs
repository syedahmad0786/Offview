// What an agent's commands print, recorded with the browser tab it works in, in Offview's own browser with no display:
// through the real commands, into the library, then Studio (beside the page, in Grid, on the timeline), a clean export,
// the take-away file, trim, a hidden conversation and Strict privacy. The agents are stand-ins (../terminal-fixture.mjs).
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { extensionURL, openBrowser } from '../../agent/browser.mjs';
import { extensionPage } from '../../agent/keeper.mjs';
import { closeLibrary, exportFile, libraryHost, libraryRoot, lockLibrary } from '../../agent/library.mjs';
import { permissionFile } from '../../agent/permission.mjs';
import { activeTasks, identity, privateDir, readRecord, taskRoot } from '../../agent/tasks.mjs';
import { connectWorker } from '../../agent/worker.mjs';
import { poll } from './agent-video-browser.mjs';
import { claudeStandIn, grokStandIn } from '../terminal-fixture.mjs';

for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'GROK_SESSION_ID', 'OFFVIEW_TASK_TOKEN', 'CLAUDECODE']) delete process.env[key];
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'term-')), shots = process.env.OFFVIEW_SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });
Object.assign(process.env, { OFFVIEW_AGENT_DIR: dir, OFFVIEW_EXPORT_DIR: path.join(dir, 'exports') });
const root = taskRoot(dir);
const allow = terminal => fs.writeFileSync(permissionFile(dir), JSON.stringify({ v: 1, agentBrowser: true, ...(terminal && { terminal: true }) }) + '\n', { mode: 0o600 });
const KEY = 'sk-madeup-A1b2C3d4E5f6G7h8I9j0K1l2', PERSON = 'dana.finch@example.test';

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><meta charset="utf-8"><title>Work</title><style>body{font:18px sans-serif}</style><h1>Work</h1><button style="width:160px;height:80px" onclick="this.textContent='confirmed'">Test</button>`);
});
server.listen(0);
await once(server, 'listening');
const site = `http://127.0.0.1:${server.address().port}`;
const cli = async (args, env = {}) => JSON.parse((await promisify(execFile)(process.execPath, ['agent/offview.mjs', ...args, '--agent-browser'], { timeout: 90000, env: { ...process.env, ...env } })).stdout);

async function work(start, run) {
  const driver = await chromium.connectOverCDP(start.address);
  try { await run(driver.contexts()[0].pages()[0]); } finally { await driver.close(); }
}
async function library(browser, run) {
  await poll(() => activeTasks(root).length === 0, 'the profile is free', 40000);
  await closeLibrary(dir);
  const unlock = await poll(() => { try { return lockLibrary(libraryRoot(dir)); } catch (e) { if (e.code !== 'busy') throw e; } }, 'library free', 40000);
  let b;
  try {
    b = await openBrowser({ root, folder: privateDir(path.join(libraryRoot(dir), 'profile.named')), browser });
    b.control = await connectWorker(b, dir, false, { host: libraryHost(dir) });
    return await run(b, await extensionPage(b, 'library.html'));
  } finally { await b?.close(); unlock(); }
}
const terms = (page, id) => page.evaluate(`import('./db.js').then(async db => (await db.getAllBySession(await db.openDB(), 'steps', ${JSON.stringify(id)})).filter(s => s.kind === 'term'))`);
const model = (page, id) => page.evaluate(`Promise.all([import('./db.js'), import('./core/session.js'), import('./core/terminal.js')]).then(async ([db, s, t]) => {
  const m = s.buildSession(await db.loadSession(await db.openDB(), ${JSON.stringify(id)}));
  return { start: m.start, end: m.end, steps: m.steps.map(x => x.kind), list: await Promise.all((m.terminals?.list || []).map(async r => ({ cmd: r.cmd, actor: r.actor, code: r.code, start: r.start, end: r.end, text: (await t.outputOf(r)).map(o => o.text).join('') }))) };
})`);

async function studio(b, id) {
  const view = await extensionPage(b, 'viewer.html?session=' + id);
  await poll(() => view.evaluate('!!window.__abx?.stage && !document.body.classList.contains("loading-tabs")'), 'Studio');
  const { sessionId } = await b.pipe.send('Target.attachToTarget', { targetId: view.targetId, flatten: true });
  await b.pipe.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  await view.evaluate('__abx.stage.terminals.ready.then(() => true)');
  const at = async T => { await view.evaluate(`__abx.T = ${T}, __abx.stage.seek(${T})`); await delay(700); };
  const shot = async name => { if (shots) fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from((await b.pipe.send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64')); };
  return { view, at, shot };
}
const TILE = `(() => { const e = [...document.querySelectorAll('.term-tile')].find(e => !e.classList.contains('is-hidden')); if (!e) return null; const r = e.getBoundingClientRect(), p = document.querySelector('.tile.is-main, .tile.is-grid')?.getBoundingClientRect(); return { x: r.x, w: r.width, h: r.height, page: p && { x: p.x, right: p.right }, text: e.querySelector('.term-view').innerText, state: e.querySelector('.term-cap span').textContent }; })()`;

async function both(browser) {
  allow(true);
  const agent = claudeStandIn(fs.mkdtempSync(path.join(dir, 'a-')));
  const start = await cli(['start', 'Tab and terminal', '--browser', browser], agent.env);
  assert.deepEqual([start.terminal.agent, start.terminal.name, start.terminal.state], ['claude', 'Claude Code', 'recorded'], JSON.stringify(start.terminal));
  let build;
  await work(start, async page => {
    await page.goto(site + '/work');
    build = agent.run('./make.sh # ' + PERSON);
    build.write(`address ${start.address}\nkey ${KEY}\nmail ${PERSON}\n`);
    for (let i = 1; i <= 10; i++) { build.write(`\r\x1b[32m${'#'.repeat(i).padEnd(10, '.')}\x1b[0m ${i * 10}%`); await delay(200); }
    build.write('\nmake: \x1b[1;31mfailed\x1b[0m\n');
    await page.click('button');
    await delay(300);
    build.end(2);
    await delay(300);
    const helper = agent.run('ls', { helper: 'h1', launch: 'toolu_h1' });
    helper.write('one two\n');
    await delay(900);
    helper.end();
    await delay(500);
    const own = agent.run('cd /work && offview status --dir /work/made-up');
    own.write('{ "folder": "/home/danafinch/orbit" }\n');
    await delay(400);
    own.end();
    await delay(500);
  });
  const now = (await cli(['status'], agent.env)).tasks.find(t => t.id === start.id);
  assert.deepEqual([now.terminal.state, now.terminal.commands], ['recorded', 3]);
  const stop = await cli(['stop', start.id], agent.env);
  assert.equal(stop.state, 'saved', JSON.stringify(stop));
  assert.deepEqual([stop.terminal.state, stop.terminal.commands, stop.terminal.reason], ['recorded', 3, undefined]);

  const { owner } = identity(agent.env), file = path.join(dir, start.id + '.offview');
  await exportFile({ dir, owner, id: start.id, out: file });
  const bytes = fs.readFileSync(file);
  for (const s of [KEY, start.address, start.address.split('/').at(-1)]) assert.ok(!bytes.includes(s), 'not in the file');

  await tabsExport(start.id, agent.env);
  await library(browser, async (b, page) => {
    const raw = await terms(page, start.id), m = await model(page, start.id);
    assert.ok(!JSON.stringify([raw, m]).includes(KEY.slice(0, 12)) && !JSON.stringify(m).includes(start.address.split('/').at(-1)));
    assert.deepEqual(m.list.map(c => [c.cmd, c.actor, c.code]), [['./make.sh # ' + PERSON, 1, 2], ['ls', 2, 0], ['cd /work && offview status --dir /work/made-up', 1, 0]]);
    assert.match(m.list[2].text, /danafinch/, 'the recording keeps what is drawn folded');
    assert.match(m.list[0].text, /^address \[(?:secret|private)[^\n]*\nkey \[secret\]\nmail dana/);
    assert.ok(!m.steps.includes('term'), 'commands are not steps');
    const row = await page.evaluate(`import('./db.js').then(async db => db.get(await db.openDB(), 'sessions', ${JSON.stringify(start.id)}))`);
    assert.equal(row.stepCount, m.steps.length, 'nor are they counted as steps');

    const { view, at, shot } = await studio(b, start.id);
    await view.evaluate(`document.querySelector('#blur').click()`); // Studio starts with blur off
    await view.evaluate(`document.querySelector('.st-term').click()`);
    const make = m.list[0];
    await at(make.start + 1200);
    const half = await view.evaluate(TILE);
    assert.ok(half.x >= half.page.right - 1 && half.w > 300, JSON.stringify(half));
    assert.match(half.text, /#{3,8}\.+ \d0%/);
    assert.doesNotMatch(half.text, /failed|exit|100%/i, 'nothing from later');
    assert.equal(half.state, 'Running 1 s');
    assert.doesNotMatch(half.text, /dana\.finch/, 'the blur covers it');
    await shot('beside');
    await at(make.end + 100);
    assert.match((await view.evaluate(TILE)).text, /exit 2 · \d\.\d s\n[^]*100%\nmake: failed$/);
    const jumped = `(() => { const T = ${m.list[1].start + 100}; __abx.T = T; __abx.stage.frame(T); return ${TILE}; })()`;
    assert.match((await view.evaluate(jumped)).text, /^\$ ls/, 'right in the first frame after a jump, however late the next one comes');
    await at(m.list[1].start + 100);
    assert.match((await view.evaluate(TILE)).text, /^\$ ls/, 'the helper runs now, so its commands are the ones beside');
    await at(m.list[2].end + 50);
    const fold = 'document.querySelector(".term-tile:not(.is-hidden) .term-fold")';
    assert.match((await view.evaluate(TILE)).text, /failed\n\$ offview status\s*done · \d\.\d s$/, "Offview's own command is one line");
    await view.evaluate(fold + '.click()');
    assert.match((await view.evaluate(TILE)).text, /\$ cd \/work && offview status[^]*"folder": "\/home\/•+\/orbit"/, 'opened, with the name in the folder covered');
    assert.equal(await view.evaluate(fold + '.getAttribute("aria-expanded")'), 'true');
    await shot('unfolded');
    await view.evaluate(fold + '.click()');
    await at(make.start + 1200);
    assert.equal((await view.evaluate(TILE)).text, half.text, 'back again, the same picture');
    assert.equal(await view.evaluate(`(() => { const v = __abx.stage.terminals.lanes[0].view; return v.render(__abx.T, { small: false }) || v.render(__abx.T, { small: false }); })()`), false, 'and nothing is drawn twice');
    await view.evaluate(`document.querySelector('#blur, #blurToggle, [data-blur-toggle]')?.click()`);
    await view.evaluate(`document.querySelector('#mGrid').click()`);
    await at(m.end - 100);
    assert.equal(await view.evaluate(`document.querySelectorAll('.term-tile:not(.is-hidden)').length`), 2, 'one tile for the agent, one for its helper');
    await shot('grid');
    await view.evaluate(`document.querySelector('#tlToggle').click()`);
    await delay(300);
    assert.deepEqual(await view.evaluate(`[document.querySelectorAll('.tl-lane.term-row').length, document.querySelectorAll('.tl-run').length, document.querySelectorAll('.tl-run.failed').length]`), [2, 3, 1]);

    await view.evaluate(`document.querySelector('#mDirector').click()`);
    const index = await cleanExport(b, view);
    assert.deepEqual(index.lanes.filter(l => l.kind !== 'chat').map(l => [l.kind, l.file.replace(/^lane-\d\d-/, '')]).slice(-2), [['terminal', 'terminal-unblurred.mp4'], ['terminal', 'terminal-unblurred.mp4']], 'blur is off now, and the names say so');
    assert.equal(index.lanes.at(-2).label, 'Command output · Claude Code');

    // a cut to the last part of the first command
    await page.evaluate(`import('./db.js').then(async db => db.trimSession(await db.openDB(), ${JSON.stringify(start.id)}, { range: { from: ${make.start + 1200}, to: ${make.end} } }))`);
    const cut = await model(page, start.id);
    assert.deepEqual(cut.list.map(c => c.cmd), ['./make.sh # ' + PERSON]);
    assert.doesNotMatch(cut.list[0].text, /mail/, 'what was printed before the cut is gone');
    assert.doesNotMatch(cut.list[0].text, / 40%/, 'to the moment, also inside a saved row');
    assert.match(cut.list[0].text, / 80%[^]*failed/);
    await page.evaluate(`chrome.runtime.sendMessage({ cmd: 'session.chatHidden', id: ${JSON.stringify(start.id)}, hidden: true })`);
    assert.deepEqual((await model(page, start.id)).list, [], 'a hidden conversation hides it');
  });
  const hidden = path.join(dir, start.id + '-hidden.offview');
  const out = await exportFile({ dir, owner, id: start.id, out: hidden });
  assert.ok(JSON.stringify(out).includes('command'), JSON.stringify(out));
  assert.ok(!fs.readFileSync(hidden).includes('make.sh'));
  console.log('A tab and its commands: recorded, saved, beside each other, exported, cut and hidden:', path.basename(browser));
}

// How much the picture differs from itself in a few places: letters do, a cover and an empty picture do not.
const EMAIL = [[400, 64, 450], [190, 208, 440]]; // in the first command line and in its output
const WORDS = [[90, 64, 190], [180, 304, 130]];  // "./make.sh" and "failed", which nothing covers
function inkAt(file, places) {
  const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }));
  return places.map(([x, y, w]) => {
    const grey = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(Math.max(0, seconds - 0.4)), '-i', file, '-frames:v', '1', '-vf', `crop=${w}:20:${x}:${y},format=gray`, '-f', 'rawvideo', '-']);
    return Math.max(...grey) - Math.min(...grey);
  });
}

// What an agent hands on when names must stay covered: offview export --as tabs --blurred.
async function tabsExport(id, env) {
  const job = JSON.parse((await promisify(execFile)(process.execPath, ['agent/offview.mjs', 'export', id, '--as', 'tabs', '--blurred', '--wait'], { timeout: 600000, env: { ...process.env, ...env } })).stdout);
  assert.equal(job.state, 'done', JSON.stringify(job));
  const files = job.result.files.map(f => f.path), index = JSON.parse(fs.readFileSync(files.find(f => f.endsWith('index.json')), 'utf8'));
  const lanes = index.lanes.filter(l => l.kind === 'terminal'), names = files.map(f => path.basename(f)).join();
  assert.deepEqual(lanes.map(l => [l.label, l.unblurred, l.file.replace(/^lane-\d\d-/, '')]), [['Command output · Claude Code', false, 'terminal.mp4'], ['Command output · Subagent 1', false, 'terminal.mp4']], names);
  assert.equal(index.pageBlur, 'on');
  assert.doesNotMatch(names, /unblurred/);
  assert.ok(!JSON.stringify([index, job]).includes(PERSON) && !JSON.stringify([index, job]).includes('make.sh'), 'no words of a command beside the videos');
  const file = files.find(f => path.basename(f) === lanes[0].file), ink = inkAt(file, EMAIL), words = inkAt(file, WORDS);
  assert.ok(words.every(n => n > 100), 'the terminal is in the picture: ' + words);
  if (shots) fs.copyFileSync(file, path.join(shots, 'tabs-' + lanes[0].file));
  assert.ok(ink.every(n => n < 40), 'the email is covered in the command and in its output: ' + ink);
}

async function cleanExport(b, view) {
  await view.evaluate(`document.querySelector('#export').click()`);
  await poll(() => view.evaluate(`!!document.querySelector('[data-kind="video"]')`), 'export pane');
  await view.evaluate(`document.querySelector('[data-kind="video"]').click()`);
  await poll(() => view.evaluate(`!!document.querySelector('[data-presentation="clean"]')`), 'clean choice');
  await view.evaluate(`document.querySelector('[data-presentation="clean"]').click()`);
  await poll(() => view.evaluate(`(() => { const go = document.querySelector('#insExport [data-go]'); return go && !go.disabled; })()`), 'clean export ready');
  await view.evaluate(`window.__abxLastExport = null, document.querySelector('#insExport [data-go]').click()`);
  const job = await poll(async () => {
    const j = (await b.control.evaluate(`chrome.storage.local.get('abxExportJobs').then(r => r.abxExportJobs)`))?.at(-1);
    return j && !['queued', 'running', 'delivering'].includes(j.status) && j;
  }, 'clean export', 600000);
  assert.equal(job.status, 'done', JSON.stringify(job));
  const out = fs.mkdtempSync(path.join(dir, 'zip-'));
  execFileSync('unzip', ['-q', job.where, '-d', out]);
  const index = JSON.parse(fs.readFileSync(path.join(out, 'index.json'), 'utf8'));
  for (const lane of index.lanes.filter(l => l.kind === 'terminal')) {
    const file = path.join(out, lane.file);
    const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' }));
    assert.ok(Math.abs(seconds * 1000 - lane.durationMs) < 200, `${seconds} s for ${lane.durationMs} ms`);
    const picture = path.join(shots || out, lane.file.replace('.mp4', '.png'));
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(Math.max(0, seconds - 0.4)), '-i', file, '-frames:v', '1', picture]);
    assert.ok(fs.statSync(picture).size > 6000, 'the lane has a picture');
    // the page's light button (its lane comes before this one) would stand out on the dark ground
    const light = execFileSync('ffmpeg', ['-v', 'error', '-i', picture, '-vf', 'crop=iw/3:ih/5:0:ih/9,scale=1:1:flags=area,format=gray', '-f', 'rawvideo', '-'])[0];
    assert.ok(light < 60, 'nothing of the page is drawn into the terminal: ' + light);
    if (shots) fs.copyFileSync(file, path.join(shots, lane.file));
  }
  const ink = inkAt(path.join(out, index.lanes.find(l => l.kind === 'terminal').file), [...EMAIL, ...WORDS]);
  assert.ok(ink.every(n => n > 100), 'with blur off the email can be read where the tabs export covers it: ' + ink);
  return index;
}

// Each ends with the reason in Stop, and nothing of the terminal in the recording.
async function refused(browser) {
  const agent = grokStandIn(fs.mkdtempSync(path.join(dir, 'g-')));
  const token = {};
  const once = async (name, env) => {
    const start = await cli(['start', name, '--browser', browser], env);
    if (start.token) token.OFFVIEW_TASK_TOKEN = start.token;
    const run = agent.run('echo ' + name);
    run.write(name + ' output\n');
    await work(start, async page => { await page.goto(site + '/work'); await page.click('button'); await delay(1500); });
    run.end();
    const stop = await cli(['stop', start.id], { ...env, ...token });
    assert.equal(stop.saved, true, JSON.stringify(stop));
    return { id: start.id, start, stop };
  };
  allow(false);
  const off = await once('not allowed', agent.env);
  assert.deepEqual([off.stop.terminal.state, off.stop.terminal.reason], ['not_recorded', 'permission']);
  assert.match(off.stop.terminal.note, /^Live terminal output not recorded for Grok Build\. Nobody has allowed terminals/);
  allow(true);
  const unknown = await once('unknown', {});
  assert.deepEqual([unknown.stop.terminal.state, unknown.stop.terminal.reason], ['not_recorded', 'unknown_agent']);
  const good = await once('allowed', agent.env);
  assert.deepEqual([good.stop.terminal.state, good.stop.terminal.commands], ['recorded', 1]);
  await library(browser, async (b, page) => {
    assert.deepEqual(await terms(page, off.id), []);
    assert.deepEqual(await terms(page, unknown.id), []);
    assert.deepEqual((await model(page, good.id)).list.map(c => [c.cmd, c.text]), [['echo allowed', 'allowed output\n']]);
  });
  console.log('Without the second yes, or without a known agent, nothing is recorded and Stop says why:', path.basename(browser));
}

// The keeper is killed: what was saved stays, and the agent's command never notices.
async function killed(browser) {
  allow(true);
  const agent = grokStandIn(fs.mkdtempSync(path.join(dir, 'k-'))), start = await cli(['start', 'Killed', '--browser', browser], agent.env), token = { ...agent.env, OFFVIEW_TASK_TOKEN: start.token };
  const run = agent.run('long');
  run.write('early\n');
  await work(start, async page => { await page.goto(site + '/work'); await page.click('button'); await delay(2500); });
  const [{ task }] = activeTasks(root);
  process.kill(task.pid, 'SIGKILL');
  run.write('later\n');
  await delay(1500);
  const { recovered } = await cli(['status'], token);
  assert.equal(recovered?.[0].state, 'interrupted', JSON.stringify(recovered));
  assert.deepEqual([recovered[0].terminal.state, recovered[0].terminal.reason], ['recorded', 'stopped'], JSON.stringify(recovered));
  await library(browser, async (b, page) => {
    const m = await model(page, start.id);
    assert.deepEqual(m.list.map(c => [c.cmd, c.text, c.end]), [['long', 'early\n', null]]);
  });
  console.log('A keeper that is killed leaves what the commands had printed until then:', path.basename(browser));
}

const only = process.argv[2];
try {
  for (const browser of [process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable', process.env.OFFVIEW_CHROME_FOR_TESTING || chromium.executablePath()]) {
    if (!fs.existsSync(browser)) { console.log('Not run: browser not installed at', browser); continue; }
    // a profile stays with the browser that made it, so each browser under test starts a library of its own
    await (await openBrowser({ root, folder: privateDir(path.join(libraryRoot(dir), 'profile.named')), browser })).close();
    for (const [name, run] of Object.entries({ both, refused, killed })) if (!only || only === name) await run(browser);
    await closeLibrary(dir);
    await poll(() => { try { lockLibrary(libraryRoot(dir))(); return true; } catch (e) { if (e.code !== 'busy') throw e; } }, 'library free', 40000);
    fs.rmSync(libraryRoot(dir), { recursive: true, force: true, maxRetries: 5 });
  }
} finally {
  server.close();
  server.closeAllConnections();
  for (const { task } of activeTasks(root)) if (task.pid) try { process.kill(task.pid, 'SIGTERM'); } catch {}
  if (!process.env.OFFVIEW_KEEP) fs.rmSync(dir, { recursive: true, force: true });
}
