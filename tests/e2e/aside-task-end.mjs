// A "Record this" recording its Aside task left running: once the task's turn ended (a turnEnd row in Aside's own
// file, read by the real bridge) and no new turn began for a minute, Offview stops it with reason task_ended. A task
// whose turn is still running keeps recording. Synthetic Aside file, real extension and native host.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';

if (process.platform === 'win32') process.exit(0);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-task-end-'));
const profile = path.join(tmp, 'profile'), ext = path.resolve('extension');
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'agent'), OFFVIEW_MEDIA_DIR: path.join(tmp, 'media'), OFFVIEW_ASIDE_DB: path.join(tmp, 'bayside.sqlite') };
const db = new DatabaseSync(env.OFFVIEW_ASIDE_DB);
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
const insert = db.prepare('INSERT INTO bayside_events VALUES (?,?,0,?,?,?)');
let seq = 0;
const marker = (task, kind, at = Date.now()) => insert.run(task, ++seq, at, kind, JSON.stringify({ kind, turnId: 't' + seq, ...(kind === 'turnEnd' && { status: 'done' }) }));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>work</title><h1>Work ' + req.url + '</h1>'); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + server.address().port;
fs.mkdirSync(profile);
execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', profile], { env });
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = p => new URL('/' + p, worker.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(url('settings.html#agent'));
  await settings.waitForSelector('#aside-chat');
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false } }));
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } }));
  await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected', null, { timeout: 30000 });
  const command = async (key, q) => {
    const p = await ctx.newPage();
    await p.goto(url(`agent.html?agent=aside&key=${key}&${q}`));
    await p.waitForFunction(() => window.offviewResult, null, { timeout: 60000 });
    const r = await p.evaluate(() => window.offviewResult);
    await p.close();
    assert.ok(r.ok, JSON.stringify(r.error));
    return r.result;
  };
  const start = async (key, task, page) => {
    marker(task, 'turnStart', Date.now() - 2000);
    const p = await ctx.newPage();
    await p.goto(url(`agent.html?cmd=open&agent=aside&key=${key}&asideTask=${task}&start=true&screen=off&url=${encodeURIComponent(base + page)}`));
    await p.waitForURL(base + page);
    const s = await command(key, 'cmd=status');
    assert.ok(s.recording);
    return s;
  };
  const done = await start('forgot-stop', 'taskDONE0001', '/done');
  const busy = await start('still-working', 'taskBUSY0002', '/busy');
  await sleep(1500);
  const endedAt = Date.now();
  marker('taskDONE0001', 'turnEnd', endedAt);
  await sleep(30000);
  assert.ok((await command('forgot-stop', 'cmd=status')).recording, 'still recording inside the grace minute');
  let stopped;
  for (let i = 0; i < 30 && !stopped; i++) {
    await sleep(3000);
    const s = await command('forgot-stop', 'cmd=status');
    if (!s.recording) stopped = s;
  }
  assert.ok(stopped, 'stopped after the task ended its turn');
  assert.equal(stopped.stopped.reason, 'task_ended');
  assert.match(stopped.stopped.note, /finished its turn without stopping the recording/);
  const lag = (await command('forgot-stop', `cmd=recording.get&id=${done.sessionId}&steps=false`)).recording.endedAt - endedAt;
  assert.ok(lag >= 60000 && lag < 100000, 'about a minute after the turn ended: ' + lag);
  const other = await command('still-working', 'cmd=status');
  assert.ok(other.recording && other.sessionId === busy.sessionId, 'a task whose turn still runs keeps recording');
  await command('still-working', 'cmd=stop&export=none');
  console.log('PASS a task that ended its turn without Stop is stopped after', lag, 'ms (task_ended); a running task keeps recording');
} finally {
  await ctx.close();
  server.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
