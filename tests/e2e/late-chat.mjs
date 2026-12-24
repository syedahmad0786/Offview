// A computer too busy to read the agent's log at Stop: Stop answers as always, and the whole chat is read again until it
// is in the saved recording. With a log that takes 30 seconds and more than three minutes to find, in Offview's own
// browser and in a person's.
//   node tests/e2e/late-chat.mjs [short]      short: 12 seconds only
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { finalText, fixtureLog, key, lateText, prompt, thread, writeLog } from '../coding-fixture.mjs';
import { poll } from './agent-video-browser.mjs';

if (process.platform === 'win32') process.exit(0);
for (const k of ['WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN', 'CLAUDECODE']) delete process.env[k];
const short = process.argv.includes('short');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-')), slow = path.join(dir, 'slow'), own = path.join(dir, 'own');
fs.mkdirSync(own, { mode: 0o700 });
const slowness = ms => fs.writeFileSync(slow, String(ms));
slowness(0);
Object.assign(process.env, { SLOW_LOG: slow, NODE_OPTIONS: '--import=' + new URL('../slow-log.mjs', import.meta.url), CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), OFFVIEW_AGENT_DIR: own, OFFVIEW_MEDIA_DIR: path.join(dir, 'media') });
const { permissionFile, permissionRecord } = await import('../../agent/permission.mjs');
const { exportFile } = await import('../../agent/library.mjs');
const { activeTasks, readRecord, taskRoot } = await import('../../agent/tasks.mjs');
const { memoryReader, scan } = await import('../../extension/core/safe-format.js');
const cli = async (args, env) => JSON.parse((await promisify(execFile)(process.execPath, ['agent/offview.mjs', ...args], { timeout: 600000, env: { ...process.env, ...env } })).stdout);
const LATER = 'A request made after the recording';
// The agent's log: its answer to Stop comes after it, and then the person asks for something else.
async function logs(answer, late) {
  const rows = fixtureLog('claude', answer, { cli: true, sessionKey: key, ...(late && { late }) }).map(r => JSON.parse(JSON.stringify(r).replaceAll(' --session-key ' + key, '')));
  if (late) rows.push({ type: 'user', sessionId: thread, uuid: 'later', timestamp: new Date(answer.startedAt + late + 10).toISOString(), message: { role: 'user', content: LATER } });
  await writeLog(process.env, 'claude', rows);
}

// foreground: the command that started the recording ends with it, and the chat still comes
async function ownBrowser(ms, foreground = false) {
  const env = { CLAUDE_CODE_SESSION_ID: thread };
  slowness(0);
  let command, start;
  if (foreground) {
    command = spawn(process.execPath, ['agent/offview.mjs', 'start', 'Planets', '--agent-browser', '--foreground'], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env } });
    let out = '';
    command.stdout.on('data', data => { out += data; });
    start = await poll(() => { try { return JSON.parse(out); } catch {} }, 'the start in the foreground', 60000);
  } else start = await cli(['start', 'Planets', '--agent-browser'], env);
  assert.equal(start.chat.source, 'log', JSON.stringify(start));
  const { task, folder } = activeTasks(taskRoot(own)).find(t => t.task.id === start.id), answer = { ...start, startedAt: task.startedAt };
  await delay(1500);
  await logs(answer);
  slowness(ms);
  const asked = Date.now(), stop = await cli(['stop', start.id], env), took = Date.now() - asked;
  assert.equal(stop.state, 'saved', JSON.stringify(stop));
  assert.equal(stop.chat.saved, 'none');
  assert.equal(stop.chat.pending.what, 'chat');
  assert.match(stop.chat.missing.join(' '), /too busy to read Claude Code’s chat log/);
  await logs(answer, asked - task.startedAt + took);
  if (foreground) await poll(() => command.exitCode === 0, 'the command in the foreground ends with its recording', 15000);
  // while the chat is read, the browser is gone and the next recording can begin
  assert.throws(() => process.kill(task.browserPid, 0));
  if (!foreground) {
    slowness(0);
    const next = await cli(['start', 'The next one', '--agent-browser'], { OFFVIEW_AGENT: 'another' });
    assert.equal((await cli(['stop', next.id], { OFFVIEW_TASK_TOKEN: next.token })).state, 'saved');
    slowness(ms);
  }
  const result = path.join(folder, task.instance + '.json');
  const done = await poll(() => { const r = readRecord(result); return r?.chat && !r.chat.pending && r; }, 'the chat after Stop', ms * 3 + 60000);
  assert.equal(done.chat.saved, 'log', JSON.stringify(done.chat));
  assert.equal(done.chat.missing, undefined, JSON.stringify(done.chat));
  const out = path.join(dir, start.id + '.offview');
  await exportFile({ dir: own, owner: task.owner, id: start.id, out });
  const bytes = fs.readFileSync(out), said = [];
  await scan(memoryReader(new Uint8Array(bytes)), bytes.length, h => { h = h.header || h; if (h.t === 'step' && h.v.kind === 'chat') said.push([h.v.role, h.v.intent, h.v.text]); });
  check(said);
  console.log(`Own browser${foreground ? ', in the foreground' : ''}, log ${ms / 1000} s late: Stop took ${(took / 1000).toFixed(1)} s, the chat was in ${Math.round((Date.now() - asked) / 1000)} s after it`);
}
function check(said) {
  const words = JSON.stringify(said);
  assert.ok(said.some(([role, , text]) => role === 'person' && text === prompt), words);
  assert.equal(said.filter(([, , text]) => text === finalText).length, 1, 'once: ' + words);
  assert.ok(!words.includes(LATER), 'nothing after the turn of Stop');
  assert.ok(!words.includes('OMIT'));
  assert.equal(said.filter(([, , text]) => text === lateText).length, 1, 'the closing reply: ' + words);
}

async function personBrowser(ms) {
  const person = path.join(dir, 'person'), env = { CLAUDE_CODE_SESSION_ID: thread, OFFVIEW_AGENT_DIR: person };
  process.env.OFFVIEW_AGENT_DIR = person;
  const { createRig, waitFor } = await import('./crash-safe-lib.mjs');
  slowness(0);
  const rig = await createRig();
  try {
    execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', rig.profile]);
    await rig.restart();
    await rig.send({ cmd: 'agent.consent', set: { enabled: true, claudeChat: true } });
    await waitFor(() => rig.control.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'native bridge');
    const run = verb => cli(['--session-key', key, verb], env), start = await run('start'), id = start.sessionId;
    await delay(1500);
    await logs(start);
    slowness(ms);
    const asked = Date.now();
    await run('stop');
    const took = Date.now() - asked, rows = async () => (await rig.data(id)).rows;
    assert.equal((await rows()).steps.filter(s => s.kind === 'chat').length, 0, 'it was not read in time');
    await logs(start, asked - start.startedAt + took);
    let said;
    await poll(async () => { said = (await rows()).steps.filter(s => s.kind === 'chat').map(s => [s.role, s.intent, s.text]); return said.some(([, , text]) => text === lateText); }, 'the chat after Stop', ms * 3 + 90000);
    check(said);
    console.log(`Person’s browser, log ${ms / 1000} s late: Stop took ${(took / 1000).toFixed(1)} s, the chat was in ${Math.round((Date.now() - asked) / 1000)} s after it`);
  } finally { await rig.close?.(); }
}

try {
  if (!process.argv.includes('own')) await personBrowser(short ? 12000 : 30000);
  if (!process.argv.includes('own') && !short) await personBrowser(200000);
  process.env.OFFVIEW_AGENT_DIR = own;
  fs.writeFileSync(permissionFile(own), permissionRecord(), { mode: 0o600 });
  await ownBrowser(short ? 12000 : 30000);
  await ownBrowser(12000, true);
  if (!short) await ownBrowser(200000);
} finally {
  slowness(0);
}
