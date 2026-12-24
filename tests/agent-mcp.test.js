// MCP handshake over stdio against the real chain: agent/mcp.mjs -> client -> agent/host.mjs -> fake browser.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRouter } from '../extension/agent/router.js';
import { encodeNative, nativeDecoder } from '../agent/wire.mjs';
import { COMMANDS } from '../extension/agent/protocol.js';
import { fakeDeps, stopProcs, removeDir } from './agent-fakes.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovm-'));
const exportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovmx-'));
const env = Object.assign({}, process.env, { OFFVIEW_AGENT_DIR: dir, OFFVIEW_EXPORT_DIR: path.join(exportDir, 'exports') });
delete env.OFFVIEW_AGENT;
const procs = [];
after(async () => {
  await stopProcs(procs);
  removeDir(dir);
  removeDir(exportDir);
});

function fakeBrowser({ delay = 0 } = {}) {
  const { deps, db, log } = fakeDeps();
  const router = createRouter(deps);
  const host = spawn(process.execPath, [path.join(root, 'agent/host.mjs')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  procs.push(host);
  const dec = nativeDecoder();
  const requests = [];
  const ready = new Promise((resolve, reject) => { host.on('exit', (code) => reject(new Error('host exited with ' + code))); host.on('error', reject); host.stdout.on('data', async (c) => {
    for (const m of dec.push(c)) {
      if (m.type === 'hello') resolve();
      if (m.type === 'req') {
        requests.push(m.req);
        if (delay) await new Promise((r) => setTimeout(r, delay));
        host.stdin.write(encodeNative({ type: 'res', id: m.id, json: JSON.stringify(await router.handle(m.req, { via: 'native' })) }));
      }
    }
  }); });
  ready.catch(() => {});
  return { ready, db, deps, log, requests, host };
}

function mcpClient(cwd = root) {
  const p = spawn(process.execPath, [path.join(root, 'agent/mcp.mjs')], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  procs.push(p);
  const waiting = new Map();
  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const w = waiting.get(m.id);
      if (w) { waiting.delete(m.id); w(m); }
    }
  });
  let id = 0;
  return {
    p,
    request(method, params) { const n = ++id; p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); return new Promise((r) => waiting.set(n, r)); },
    notify(method, params) { p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); },
  };
}

test('MCP: initialize, tools/list, tools/call (status, mark, sop) and errors', { timeout: 30000 }, async () => {
  const b = fakeBrowser();
  await b.ready;
  const c = mcpClient();
  const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.0.0' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'offview');
  assert.ok(init.result.capabilities.tools);
  assert.match(init.result.instructions, /offview_mark/);
  c.notify('notifications/initialized');
  const old = await c.request('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'claude-code' } });
  assert.equal(old.result.protocolVersion, '2025-06-18');

  const list = await c.request('tools/list', {});
  const tools = list.result.tools;
  assert.equal(tools.length, COMMANDS.length + 1, 'every command plus the owner-approved offview_clean_export');
  const byName = new Map(tools.map((t) => [t.name, t]));
  assert.deepEqual(byName.get('offview_clean_export').inputSchema.required, ['ids']);
  for (const n of ['offview_status', 'offview_start', 'offview_stop', 'offview_mark', 'offview_list', 'offview_get', 'offview_sop', 'offview_export', 'offview_delete', 'offview_keep', 'offview_open_studio', 'offview_export_video', 'offview_settings_get', 'offview_settings_set', 'offview_diagnostics']) assert.ok(byName.has(n), n);
  assert.deepEqual(byName.get('offview_mark').inputSchema.required, ['label']);
  assert.deepEqual(byName.get('offview_export').inputSchema.required, ['out'], 'no id: this caller\'s own recording');
  assert.equal(byName.get('offview_delete').annotations.destructiveHint, true);
  assert.equal(byName.get('offview_status').annotations.readOnlyHint, true);
  for (const name of ['offview_export', 'offview_sop', 'offview_diagnostics']) {
    assert.equal(byName.get(name).annotations.readOnlyHint, false);
    assert.match(byName.get(name).description, /OFFVIEW_EXPORT_DIR/);
  }

  const st = await c.request('tools/call', { name: 'offview_status', arguments: {} });
  assert.equal(st.result.isError, undefined);
  assert.equal(JSON.parse(st.result.content[0].text).recording, false);

  const start = await c.request('tools/call', { name: 'offview_start', arguments: { scope: 'all' } });
  assert.equal(JSON.parse(start.result.content[0].text).startedBy.agent, 'claude-code');
  const mark = await c.request('tools/call', { name: 'offview_mark', arguments: { label: 'agent: starting invoice task' } });
  assert.equal(JSON.parse(mark.result.content[0].text).label, 'agent: starting invoice task');
  const sop = await c.request('tools/call', { name: 'offview_sop', arguments: { id: 's1000' } });
  assert.match(sop.result.content[0].text, /^# /);
  assert.doesNotMatch(sop.result.content[0].text, /sara\.ahmed/);
  const out = path.join(env.OFFVIEW_EXPORT_DIR, 'x.json');
  const ex = await c.request('tools/call', { name: 'offview_export', arguments: { id: 's1000', out } });
  assert.equal(JSON.parse(ex.result.content[0].text).redacted, true);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).format, 'afr-session');

  const bad = await c.request('tools/call', { name: 'offview_mark', arguments: {} });
  assert.equal(bad.result.isError, true);
  assert.equal(JSON.parse(bad.result.content[0].text).error.code, 'bad_request');
  const vid = await c.request('tools/call', { name: 'offview_export_video', arguments: { id: 'latest' } });
  assert.equal(vid.result.isError, true);
  assert.equal(JSON.parse(vid.result.content[0].text).error.code, 'bad_request');
  const rendered = await c.request('tools/call', { name: 'offview_export_video', arguments: { id: 's1000' } });
  assert.equal(JSON.parse(rendered.result.content[0].text).delivery, 'viewer-requested');
  const unknown = await c.request('tools/call', { name: 'nope', arguments: {} });
  assert.equal(unknown.error.code, -32602);
  const nf = await c.request('resources/list', {});
  assert.equal(nf.error.code, -32601);
  assert.ok(b.log.some((e) => e.type === 'agent.cmd' && e.cmd === 'mark' && e.agent === 'claude-code' && e.via === 'native'));
  const before = b.requests.length;
  for (const [name, args] of [
    ['offview_status', { out: 'status.json' }],
    ['offview_status', JSON.parse('{"__proto__":{}}')],
    ['offview_status', null],
    ['offview_mark', { label: 12 }],
    ['offview_export', { id: 's1000' }],
    ['offview_export', { id: 's1000', out: 12 }],
  ]) {
    const invalid = await c.request('tools/call', { name, arguments: args });
    assert.equal(invalid.result.isError, true);
    assert.equal(JSON.parse(invalid.result.content[0].text).error.code, 'bad_request');
  }
  assert.equal(b.requests.length, before);
  assert.equal(fs.existsSync(path.join(env.OFFVIEW_EXPORT_DIR, 'status.json')), false);

  b.host.stdin.end();
  await once(b.host, 'exit');
});

test('MCP: exports stay in their allowed folders and never overwrite', { timeout: 30000 }, async () => {
  const b = fakeBrowser();
  await b.ready;
  const cwd = fs.mkdtempSync(path.join(exportDir, 'cwd-'));
  const c = mcpClient(cwd);
  const call = async (out) => {
    const { result } = await c.request('tools/call', { name: 'offview_export', arguments: { id: 's1000', out } });
    return JSON.parse(result.content[0].text);
  };
  for (const [out, file] of [['relative.json', path.join(env.OFFVIEW_EXPORT_DIR, 'relative.json')], [path.join(cwd, 'absolute.json'), path.join(cwd, 'absolute.json')]]) {
    assert.equal(fs.realpathSync((await call(out)).file), fs.realpathSync(file));
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).format, 'afr-session');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.writeFileSync(file, 'existing');
    assert.equal((await call(out)).error.code, 'bad_request');
    assert.equal(fs.readFileSync(file, 'utf8'), 'existing');
  }
  if (process.platform !== 'win32') assert.equal(fs.statSync(env.OFFVIEW_EXPORT_DIR).mode & 0o777, 0o700);
  const before = b.requests.length;
  for (const out of ['../escape.json', path.join(exportDir, 'outside.json'), path.join(cwd, '..') + path.sep + 'outside.json']) {
    const res = await call(out);
    assert.equal(res.error.code, 'bad_request');
    assert.ok(res.error.hint.includes(cwd) && res.error.hint.includes(env.OFFVIEW_EXPORT_DIR));
  }
  if (process.platform !== 'win32') {
    fs.symlinkSync(exportDir, path.join(env.OFFVIEW_EXPORT_DIR, 'outside-link'));
    fs.symlinkSync(dir, path.join(env.OFFVIEW_EXPORT_DIR, 'agent-link'));
    assert.equal((await call('outside-link/escape.json')).error.code, 'bad_request');
    assert.equal((await call('agent-link/token')).error.code, 'bad_request');
  }
  assert.equal(b.requests.length, before);
  assert.equal(fs.existsSync(path.join(exportDir, 'escape.json')), false);
  assert.equal(fs.existsSync(path.join(exportDir, 'outside.json')), false);

  const agentCwd = mcpClient(dir);
  const blocked = await agentCwd.request('tools/call', { name: 'offview_diagnostics', arguments: { out: path.join(dir, 'must-not-write') } });
  assert.match(JSON.parse(blocked.result.content[0].text).error.message, /agent folder/);
  assert.equal(fs.existsSync(path.join(dir, 'must-not-write')), false);
  b.host.stdin.end();
  await once(b.host, 'exit');
});

test('MCP: handoff requires a new local HTML file and returns only its metadata', { timeout: 30000 }, async () => {
  const b = fakeBrowser();
  const html = '<!doctype html><p>Prêt</p>';
  const id = 's1000', sessionKey = 'my-task', out = 'offline.html';
  b.db.sessions.get(id).startedBy = { callerKey: sessionKey };
  b.deps.buildHandoff = async () => html;
  await b.ready;
  const c = mcpClient();
  const name = 'offview_handoff';
  const tool = (await c.request('tools/list', {})).result.tools.find(t => t.name === name);
  assert.deepEqual(tool.inputSchema.required, ['out']);
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['blurred', 'id', 'out', 'sessionKey', 'unblurred']);
  assert.equal(tool.annotations.readOnlyHint, false);
  const call = async args => (await c.request('tools/call', { name, arguments: { sessionKey, ...args } })).result;
  for (const invalid of [{}, { out: '-' }, { out: 'review.txt' }, { out: '../outside.html' }, { out, raw: true }, { out, unredacted: true }]) {
    const r = await call(invalid);
    assert.equal(r.isError, true);
    assert.equal(JSON.parse(r.content[0].text).error.code, 'bad_request');
  }
  assert.equal(b.requests.length, 0);
  const r = await call({ out });
  assert.equal(r.content.length, 1);
  assert.deepEqual(b.requests[0].args, { sessionKey });
  const file = fs.realpathSync(path.join(env.OFFVIEW_EXPORT_DIR, out));
  assert.deepEqual(JSON.parse(r.content[0].text), { id, file, bytes: Buffer.byteLength(html), redacted: true });
  assert.equal(fs.readFileSync(file, 'utf8'), html);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal((await call({ out })).isError, true);
  b.host.stdin.end();
  await once(b.host, 'exit');
});

test('MCP: split UTF-8 survives and EOF waits for outstanding tool output', { timeout: 30000 }, async () => {
  const b = fakeBrowser({ delay: 50 });
  await b.ready;
  const c = mcpClient();
  const { p } = c;
  const started = await c.request('tools/call', { name: 'offview_start', arguments: { scope: 'all' } });
  assert.equal(started.result.isError, undefined);
  const lines = [];
  p.stdout.on('data', (chunk) => lines.push(chunk));
  const closed = once(p, 'close');
  const request = (id, name, args) => Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }) + '\n');
  const label = 'ü€😀';
  const mark = request(1, 'offview_mark', { label });
  const split = mark.indexOf(Buffer.from(label)) + 1;
  p.stdin.write(mark.subarray(0, split));
  await new Promise((r) => setTimeout(r, 25));
  p.stdin.write(mark.subarray(split));
  p.stdin.end(request(2, 'offview_status', {}));
  assert.deepEqual(await closed, [0, null]);
  const responses = new Map(lines.join('').trim().split('\n').map(JSON.parse).map((m) => [m.id, JSON.parse(m.result.content[0].text)]));
  assert.equal(responses.size, 2);
  assert.equal(responses.get(1).label, label);
  assert.equal(responses.get(2).recording, true);
  b.host.stdin.end();
  await once(b.host, 'exit');
});
