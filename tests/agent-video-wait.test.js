import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once, EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { toRequest } from '../agent/offview.mjs';
import { encodeNative, nativeDecoder } from '../agent/wire.mjs';
import { removeDir, stopProcs } from './agent-fakes.mjs';

const agent = name => fileURLToPath(new URL(`../agent/${name}.mjs`, import.meta.url));
const input = { id: 's1000', jobId: 'fb503b68-6b24-44e2-bcf2-da85c001d22a' };
const pending = { ...input, status: 'waiting_for_visibility' };
const done = { ...input, status: 'done', delivery: 'viewer-requested', bytes: 1000, frames: 15, mime: 'video/mp4' };
const exec = promisify(execFile);

async function bridge(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-wait-'));
  const env = { ...process.env, OFFVIEW_AGENT_DIR: dir };
  const procs = [];
  t.after(async () => { await stopProcs(procs); removeDir(dir); });
  const start = (name, args = []) => {
    const child = spawn(process.execPath, [agent(name), ...args], { env });
    procs.push(child);
    return child;
  };
  const host = start('host');
  host.stderr.resume();
  const events = new EventEmitter();
  const messages = [];
  let step = () => pending;
  const decode = nativeDecoder();
  host.stdout.on('data', data => {
    for (const message of decode.push(data)) {
      messages.push(message);
      events.emit(message.type, message);
      if (message.type !== 'req') continue;
      const result = step(message);
      if (result !== null) host.stdin.write(encodeNative({ type: 'res', id: message.id, json: JSON.stringify(
        result instanceof Error ? { ok: false, error: { code: 'not_found', message: result.message } } : { ok: true, result },
      ) }));
    }
  });
  await Promise.race([once(events, 'hello'), once(host, 'exit').then(() => { throw new Error('Native host exited'); })]);
  const cli = async (...args) => {
    const { stdout } = await exec(process.execPath, [agent('offview'), ...args], { env, timeout: 18000 })
      .catch(e => { if (e.stdout) return e; throw e; });
    return JSON.parse(stdout);
  };
  return { start, cli, messages, next: type => once(events, type), handle: f => { step = f; } };
}

test('CLI waits only with --wait and polls the same explicit job over native auth', { timeout: 20000 }, async t => {
  const b = await bridge(t);
  const args = ['video-status', input.id, input.jobId];
  assert.deepEqual(toRequest(['video-status', '--wait', input.id, input.jobId]).args, input);
  assert.throws(() => toRequest(['video', input.id, '--wait']), /applies only/);
  assert.equal((await b.cli(...args, '--wait', '--raw')).error.code, 'bad_request');
  assert.equal((await b.cli('video-status', 'latest', input.jobId, '--wait')).error.code, 'bad_request');
  assert.equal((await b.cli(...args, '--wait', '--timeout', '3601')).error.code, 'bad_request');
  assert.deepEqual(await b.cli(...args), pending);
  let tries = 0;
  b.handle(() => ++tries === 1 ? pending : done);
  assert.deepEqual(await b.cli(...args, '--wait'), done);
  assert.equal(tries, 2);
  b.handle(() => new Error('The job no longer exists.'));
  assert.deepEqual((await b.cli(...args, '--wait')).error, { code: 'not_found', message: 'The job no longer exists.' });
  b.handle(() => pending);
  const timeout = await b.cli(...args, '--wait', '--timeout', '0.2');
  assert.equal(timeout.error.code, 'timeout');
  assert.match(timeout.error.hint, /video was not cancelled/);
  assert.deepEqual(b.messages.slice(1).map(m => [m.type, m.req.cmd, m.req.args]),
    Array(5).fill(['req', 'video.status', input]));
});

test('Ctrl+C stops only the CLI observer', { skip: process.platform === 'win32', timeout: 10000 }, async t => {
  const b = await bridge(t);
  b.handle(() => null);
  const requested = b.next('req');
  const child = b.start('offview', ['video-status', input.id, input.jobId, '--wait']);
  let stdout = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.resume();
  const exited = once(child, 'close');
  await requested;
  child.kill('SIGINT');
  assert.equal((await exited)[0], 130);
  assert.equal(JSON.parse(stdout).error.code, 'cancelled');
  b.handle(() => done);
  assert.deepEqual(await b.cli('video-status', input.id, input.jobId), done);
  assert.ok(b.messages.every(m => m.type !== 'cancel'));
});

test('MCP status waits support cancellation and still reply after stdin half-close', { timeout: 15000 }, async t => {
  const b = await bridge(t);
  const child = b.start('mcp');
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  const replies = [];
  const rpc = new EventEmitter();
  lines.on('line', line => {
    const message = JSON.parse(line);
    replies.push(message);
    rpc.emit(String(message.id), message);
  });
  const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  const reply = async id => (await once(rpc, String(id)))[0];
  const request = (id, method, params) => { const result = reply(id); send(id, method, params); return result; };
  const name = 'offview_export_video_status';
  const call = args => ({ name, arguments: args });
  const result = r => JSON.parse(r.result.content[0].text);

  const schema = (await request(1, 'tools/list')).result.tools.find(t => t.name === name).inputSchema;
  assert.deepEqual(schema.required, ['id', 'jobId']);
  assert.equal(schema.properties.wait.type, 'boolean');
  assert.deepEqual(result(await request(2, 'tools/call', call(input))), pending);
  assert.deepEqual(result(await request(3, 'tools/call', call({ ...input, wait: false }))), pending);
  assert.equal(result(await request(4, 'tools/call', call({ ...input, wait: 'true' }))).error.code, 'bad_request');

  b.handle(() => null);
  const requested = b.next('req');
  send(5, 'tools/call', call({ ...input, wait: true }));
  await requested;
  const duplicate = reply(null);
  send(5, 'ping');
  assert.equal((await duplicate).error.code, -32600);
  send(undefined, 'notifications/cancelled', { requestId: 5 });

  b.handle(() => done);
  assert.deepEqual(result(await request(6, 'tools/call', call({ ...input, wait: true }))), done);
  assert.ok(!replies.some(m => m.id === 5));

  b.handle(() => pending);
  const finalPoll = b.next('req');
  const finalReply = reply(7);
  send(7, 'tools/call', call({ ...input, wait: true }));
  await finalPoll;
  const closed = once(child, 'close');
  child.stdin.end();
  b.handle(() => done);
  assert.deepEqual(result(await finalReply), done);
  assert.equal((await closed)[0], 0);
  assert.equal(replies.filter(m => m.id === 7).length, 1);
  assert.deepEqual(b.messages.slice(1).map(m => [m.type, m.req.cmd, m.req.args]),
    Array(6).fill(['req', 'video.status', input]));
});
