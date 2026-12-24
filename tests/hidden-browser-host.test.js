// What a hidden browser may ask of the computer it runs on: replies to its keeper and its own task's chat log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectWorker } from '../agent/worker.mjs';
import { EXTENSION_ID } from '../extension/agent/protocol.js';
import { callToken } from '../agent/task-text.mjs';
import { fixtureLog, key, thread, writeLog } from './coding-fixture.mjs';

const agent = name => fileURLToPath(new URL('../agent/' + name, import.meta.url));

function imports(entry) {
  const seen = new Set(), queue = [entry];
  for (const file of queue) {
    if (seen.has(file)) continue;
    seen.add(file);
    if (!fs.existsSync(file)) continue;
    for (const [, target] of fs.readFileSync(file, 'utf8').matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.[^'"]+)['"]/g)) queue.push(path.resolve(path.dirname(file), target));
  }
  return [...seen].map(file => path.basename(file));
}

async function connect(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const pipe = new EventEmitter();
  pipe.send = async () => ({});
  const replies = [], requests = [];
  const evaluate = async expression => {
    if (expression.includes('connectKeeper')) return true;
    const message = JSON.parse(expression.slice(expression.indexOf('{'), expression.lastIndexOf('}') + 1));
    if (message.type !== 'req') return void replies.push(message);
    requests.push(message);
    say({ type: 'res', id: message.id, json: JSON.stringify({ ok: true, result: { recording: true } }) });
  };
  const say = message => pipe.emit('event', { method: 'Runtime.bindingCalled', sessionId: 1, params: { name: 'offviewHost', payload: JSON.stringify(message) } });
  const control = await connectWorker({ pipe, evaluate, worker: 1 }, dir);
  return { dir, control, say, replies, requests };
}

test('the code behind a hidden browser has no way to backups, the Cloud account, Aside or exports', () => {
  const personal = ['host-run.mjs', 'backup.mjs', 'cloud.mjs', 'aside-import.mjs', 'aside-dialog.mjs', 'narration.mjs', 'skill-file.mjs', 'media-store.mjs'];
  assert.deepEqual(imports(agent('worker.mjs')).filter(name => personal.includes(name)), []);
});

test('a hidden browser cannot list, read, write or delete the backup folder, nor reach any other personal service', async t => {
  const { dir, say, replies } = await connect(t);
  const exportsDir = path.join(dir, 'exports'), before = process.env.OFFVIEW_EXPORT_DIR;
  process.env.OFFVIEW_EXPORT_DIR = exportsDir;
  t.after(() => { if (before === undefined) delete process.env.OFFVIEW_EXPORT_DIR; else process.env.OFFVIEW_EXPORT_DIR = before; });
  const name = 'r-' + 'a'.repeat(64);
  const folder = path.join(dir, 'recording-backups', name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 's-000001.abx'), 'made-up personal recording');
  const args = { dir: name, file: 's-000001.abx' };
  for (const [id, message] of [
    { type: 'backup', op: 'info' }, { type: 'backup', op: 'list' }, { type: 'backup', op: 'get', args }, { type: 'backup', op: 'stat', args },
    { type: 'backup', op: 'put', args: { dir: name, file: 'm.abx', offset: 0, data: 'AAAA' } }, { type: 'backup', op: 'remove', args: { dir: name } },
    { type: 'cloud', op: 'status' }, { type: 'aside-import' }, { type: 'aside-record', from: Date.now() - 1000, to: Date.now(), detail: true },
    { type: 'narration', op: 'voices' }, { type: 'skill-export', skill: { name: 'x', text: 'x' } }, { type: 'window-parent' }, { type: 'screen' },
    { type: 'file', op: 'open', xfer: '11111111-1111-4111-8111-111111111111', recording: 's1', name: 'a.json' },
    { type: 'constructor' }, { type: 'toString' }, { type: ['backup'], op: 'list' },
  ].entries()) say({ ...message, id });
  await delay(500);
  assert.deepEqual(replies, []);
  assert.deepEqual(fs.readdirSync(folder), ['s-000001.abx']);
  assert.deepEqual(fs.readdirSync(dir), ['recording-backups']);
});

test('a hidden browser reads the chat log of the task that started it, and no other', async t => {
  const { dir, control, say, replies, requests } = await connect(t);
  const env = { CLAUDE_CONFIG_DIR: path.join(dir, 'chat') }, before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
  t.after(() => { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before; });
  const startedAt = Date.now() - 60000, sessionId = 's' + startedAt;
  await writeLog(env, 'claude', fixtureLog('claude', { recording: true, reused: false, startedAt, sessionId }));
  const request = { type: 'coding-record', kind: 'claude', log: callToken(thread), key, recording: sessionId, from: startedAt, to: startedAt + 30000 };
  const ask = async message => {
    const count = replies.length;
    say(message);
    for (let i = 0; i < 100 && replies.length === count; i++) await delay(20);
    return replies.at(-1);
  };
  assert.equal((await ask({ ...request, id: 1 })).code, 'unavailable', 'nothing was started yet');
  await control.client(key, { client: 'cli', env: { CLAUDE_CODE_SESSION_ID: thread } }).start({ scope: 'all' });
  assert.equal(requests[0].req.coding.log, request.log);
  for (const other of [{ log: callToken('another') }, { log: undefined }, { kind: 'codex' }, { key: 'another-key' }]) {
    const reply = await ask({ ...request, ...other, id: 2 });
    assert.deepEqual([reply.type, reply.id, reply.ok, reply.code, reply.messages], ['coding-record', 2, false, 'unavailable', []]);
  }
  const reply = await ask({ ...request, id: 3 });
  assert.equal(reply.ok, true, reply.code);
  assert.ok(reply.messages.length);
});
