// The person asks something while an Aside task works, the task stops its recording first and answers in a turn of its own:
// the answer is in the recording, the closing reply is there before it, and what is asked after Stop is not.
// Synthetic Aside file, real extension and native host. node tests/e2e/aside-late-answer.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';

if (process.platform === 'win32') process.exit(0);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-late-answer-')), profile = path.join(tmp, 'profile'), ext = path.resolve('extension');
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'agent'), OFFVIEW_MEDIA_DIR: path.join(tmp, 'media'), OFFVIEW_ASIDE_DB: path.join(tmp, 'bayside.sqlite') };
const db = new DatabaseSync(env.OFFVIEW_ASIDE_DB), T = 'taskASKED001';
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
const insert = db.prepare('INSERT INTO bayside_events VALUES (?,?,0,?,?,?)');
let seq = 0;
const row = (kind, body = {}, when = Date.now()) => { insert.run(T, ++seq, when, kind, JSON.stringify({ kind, ...body })); return seq; };
const asks = (text, requestId, mode, when) => row('input', { requestId, mode, message: { role: 'user', content: [{ type: 'text', text }] } }, when);
const says = text => row('message', { message: { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop' } });
const begin = (turnId, requestId, inputSeq, when) => row('turnStart', { turnId, requestId, inputSeq }, when);
const end = turnId => row('turnEnd', { turnId, status: 'done' });
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<!doctype html><title>work</title><h1>Tides</h1>'); });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const page = 'http://127.0.0.1:' + server.address().port + '/tides';
fs.mkdirSync(profile);
execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', profile], { env });
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = p => new URL('/' + p, sw.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(url('settings.html#agent'));
  await settings.waitForSelector('#aside-chat');
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false } }));
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } }));
  await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected', null, { timeout: 30000 });
  const command = async q => {
    const p = await ctx.newPage();
    await p.goto(url('agent.html?agent=aside&key=late-answer&' + q));
    await p.waitForFunction(() => window.offviewResult, null, { timeout: 60000 });
    const r = await p.evaluate(() => window.offviewResult);
    await p.close();
    assert.ok(r.ok, JSON.stringify(r.error));
    return r.result;
  };
  begin('t1', 'r1', asks('Read both pages', 'r1', 'prompt', Date.now() - 3000), Date.now() - 2900);
  const work = await ctx.newPage();
  await work.goto(url(`agent.html?cmd=open&agent=aside&key=late-answer&asideTask=${T}&start=true&screen=off&url=${encodeURIComponent(page)}`));
  await work.waitForURL(page);
  const { sessionId } = await command('cmd=status');
  await sleep(1500);
  const question = asks('Which page came first?', 'r2', 'followUp');
  await sleep(2500);
  await command('cmd=stop&export=none');
  const read = () => settings.evaluate(id => import('./db.js').then(async d => {
    const s = await d.loadSession(await d.openDB(), id);
    return { endedAt: s.session.endedAt, reply: s.session.asideReport?.chat?.reply, chat: s.steps.filter(x => x.kind === 'chat').map(x => ({ text: x.text, ts: x.ts, intent: x.intent })) };
  }), sessionId);
  const until = async (what, test) => {
    for (const from = Date.now(); Date.now() - from < 40000; await sleep(500)) { const now = await read(); if (test(now)) return now; }
    assert.fail(what + ': ' + JSON.stringify(await read()));
  };
  const has = text => s => s.chat.some(m => m.text === text);
  says('Result: both pages are read');
  end('t1');
  begin('t2', 'r2', question);
  const first = await until('the closing reply, while the answer is on its way', has('Result: both pages are read'));
  assert.equal(first.reply, 'pending');
  says('The tide page came first');
  end('t2');
  begin('t3', 'r3', asks('Now something else', 'r3', 'prompt'));
  says('Something else is done');
  end('t3');
  const all = await until('the answer', s => has('The tide page came first')(s) && s.reply !== 'pending');
  await sleep(7000);
  const last = await read();
  assert.deepEqual(last.chat.map(m => m.text), ['Read both pages', 'Which page came first?', 'Result: both pages are read', 'The tide page came first']);
  assert.deepEqual([last.reply, last.chat[2].intent, last.endedAt], ['saved', 'result', all.endedAt]);
  assert.ok(last.chat[3].ts > last.endedAt);
  console.log('ok: the answer that came', last.chat[3].ts - last.endedAt, 'ms after Stop is in the recording; the next request is not');
} finally {
  await ctx.close();
  server.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
