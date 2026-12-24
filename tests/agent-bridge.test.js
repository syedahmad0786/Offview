// The native messaging host and the Node client, end to end over a real Unix socket / named pipe, with this
// test standing in for the browser (native messaging on the host's stdio) and the router on fake deps.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { createRouter } from '../extension/agent/router.js';
import { encodeNative, nativeDecoder, lineDecoder, multipartReply, mac } from '../agent/wire.mjs';
import { endpoint, ensureDir, ensureToken, readToken } from '../agent/paths.mjs';
import { preparePrivateFile } from '../agent/files.mjs';
import { Offview, OffviewError } from '../agent/client.mjs';
import { toRequest } from '../agent/offview.mjs';
import { launcherText, hostManifest, expandBrowsers, parseArgs, install, powerShellCommand } from '../agent/install.mjs';
import { doctor, manifestMatches, registryDefaultMatches } from '../agent/doctor.mjs';
import { fakeDeps, stopProcs, removeDir } from './agent-fakes.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovx-'));
const procs = [];
const run = promisify(execFile);
after(async () => { await stopProcs(procs); removeDir(dir); });

// Fake browser: spawns the host the way Chrome does and answers its requests through the router.
function startHost({ partChars = 0, onReq = null, hostDir = dir, launcher = null } = {}) {
  const { deps, db } = fakeDeps();
  const router = createRouter(deps);
  const origin = 'chrome-extension://olplfnonafpagchbloonfimafnjienhj/';
  const proc = spawn(launcher || process.execPath, launcher ? [origin] : [path.join(root, 'agent/host.mjs'), origin], { env: Object.assign({}, process.env, { OFFVIEW_AGENT_DIR: hostDir }), stdio: ['pipe', 'pipe', 'inherit'] });
  procs.push(proc);
  const dec = nativeDecoder();
  const seen = [];
  const ready = new Promise((resolve, reject) => {
    proc.on('exit', (code) => reject(new Error('host exited with ' + code)));
    proc.on('error', reject);
    proc.stdout.on('data', async (c) => {
      for (const m of dec.push(c)) {
        seen.push(m);
        if (m.type === 'hello') resolve(m);
        if (m.type === 'req') {
          if (onReq && onReq(m) === false) continue;
          const res = await router.handle(m.req, { via: 'native' });
          const json = JSON.stringify(res);
          if (partChars && json.length > partChars) {
            const n = Math.ceil(json.length / partChars);
            for (let i = n - 1; i >= 0; i--) proc.stdin.write(encodeNative({ type: 'part', id: m.id, i, n, data: json.slice(i * partChars, (i + 1) * partChars) }));
          } else proc.stdin.write(encodeNative({ type: 'res', id: m.id, json }));
        }
      }
    });
  });
  proc.stdin.write(encodeNative({ type: 'hello', v: 1, version: 'test' }));
  ready.catch(() => {});
  return { proc, db, deps, seen, ready };
}

test('native framing round-trips, including split chunks', { timeout: 30000 }, () => {
  const d = nativeDecoder();
  const a = encodeNative({ a: 1, s: 'ü'.repeat(1000) });
  const b = encodeNative({ b: 2 });
  const all = Buffer.concat([a, b]);
  const out = [...d.push(all.subarray(0, 3)), ...d.push(all.subarray(3, 700)), ...d.push(all.subarray(700))];
  assert.deepEqual(out.map((x) => Object.keys(x)[0]), ['a', 'b']);
  assert.equal(out[0].s.length, 1000);
});

test('line framing preserves UTF-8 across every byte boundary, and enforces the budget before parsing', () => {
  const value = { text: 'ü€😀' };
  const body = Buffer.from(JSON.stringify(value));
  const line = Buffer.concat([body, Buffer.from('\n')]);
  for (let i = 0; i <= line.length; i++) {
    const seen = [];
    const feed = lineDecoder((s) => seen.push(JSON.parse(s)), body.length);
    feed(line.subarray(0, i));
    feed(line.subarray(i));
    assert.deepEqual(seen, [value], 'byte ' + i);
  }
  for (const newline of ['', '\n']) {
    const feed = lineDecoder(() => assert.fail('oversized line was delivered'), body.length - 1);
    assert.throws(() => feed(Buffer.concat([body, Buffer.from(newline)])), /line too long/);
  }
});

test('multipart replies count total characters, reject oversized or invalid parts, and preserve order', () => {
  const reply = multipartReply(5);
  assert.equal(reply.push({ i: 1, n: 2, data: '€😀' }), undefined);
  assert.equal(reply.chars, 3);
  assert.throws(() => reply.push({ i: 0, n: 2, data: 'üüü' }), /too large/);
  assert.throws(() => reply.push({ i: 0, n: 2, data: 'üü' }, 1), /too large/);
  assert.throws(() => reply.push({ i: 1, n: 2, data: 'x' }), /Invalid multipart/);
  assert.throws(() => reply.push({ i: 0, n: 2 ** 32, data: 'x' }), /Invalid multipart/);
  assert.equal(reply.push({ i: 0, n: 2, data: 'üü' }), 'üü€😀');
});

test('host caps outstanding requests per connection and globally, and releases capacity on completion', { timeout: 30000 }, async (t) => {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovl-'));
  const sockets = [];
  let count = 0;
  let reachedLimit;
  const atLimit = new Promise((resolve) => { reachedLimit = resolve; });
  const h = startHost({ hostDir, onReq: () => { if (++count === 32) reachedLimit(); return false; } });
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await stopProcs([h.proc]);
    removeDir(hostDir);
  });
  await h.ready;
  const token = ensureToken(hostDir);
  const connect = () => new Promise((resolve, reject) => {
    const sock = net.connect(endpoint(hostDir));
    sockets.push(sock);
    sock.on('error', reject);
    const send = (msg) => sock.write(JSON.stringify(msg) + '\n');
    const replies = [];
    const waiting = [];
    sock.on('data', lineDecoder((line) => {
      const m = JSON.parse(line);
      if (m.type === 'challenge') send({ type: 'auth', mac: mac(token, 'blackbox-client', m.nonce), cnonce: 'abcdefabcdefabcdef' });
      else if (m.type === 'ready') resolve({
        send: (id) => send({ type: 'req', id, req: { cmd: 'status' } }),
        next: () => replies.length ? Promise.resolve(replies.shift()) : new Promise((r) => waiting.push(r)),
      });
      else if (waiting.length) waiting.shift()(m); else replies.push(m);
    }));
  });
  const clients = await Promise.all(Array.from({ length: 5 }, connect));
  for (let i = 0; i < 9; i++) clients[0].send(i);
  const perClient = await clients[0].next();
  assert.equal(perClient.id, 8);
  assert.equal(perClient.res.error.code, 'unavailable');
  assert.equal(perClient.res.error.forwarded, false, 'the busy refusal says the request never reached Offview');
  for (const client of clients.slice(1, 4)) {
    for (let i = 0; i < 9; i++) client.send(i);
    assert.equal((await client.next()).id, 8);
  }
  clients[4].send(0);
  assert.equal((await clients[4].next()).res.error.code, 'unavailable');
  await atLimit;
  assert.equal(count, 32);

  const first = h.seen.find((m) => m.type === 'req');
  h.proc.stdin.write(encodeNative({ type: 'part', id: first.id, n: 2, i: 0, data: '{}' }));
  h.proc.stdin.write(encodeNative({ type: 'part', id: first.id, n: 2, i: 0, data: '{}' }));
  const failed = await clients[0].next();
  assert.equal(failed.id, 0);
  assert.equal(failed.res.error.code, 'internal');
  clients[4].send(1);
  clients[4].send(2);
  const fullAgain = await clients[4].next();
  assert.equal(fullAgain.id, 2);
  assert.equal(fullAgain.res.error.code, 'unavailable');
});

test('Unix token checks refuse loose permissions, symlinks and the wrong owner', { skip: process.platform === 'win32' }, (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ovt-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const store = path.join(folder, 'agent');
  fs.mkdirSync(store, { mode: 0o755 });
  const token = ensureToken(store);
  const tokenPath = path.join(store, 'token');
  assert.equal(fs.statSync(store).mode & 0o777, 0o700);
  assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(store), ['token']);
  assert.equal(ensureToken(store), token);
  fs.chmodSync(tokenPath, 0o644);
  assert.throws(() => ensureToken(store), /mode 0600/);
  assert.throws(() => readToken(store), /mode 0600/);
  fs.chmodSync(tokenPath, 0o600);
  const uid = process.getuid();
  const mock = t.mock.method(process, 'getuid', () => uid + 1);
  assert.throws(() => ensureDir(store), /owned by the current user/);
  assert.throws(() => readToken(store), /owned by you/);
  mock.mock.restore();
  const alias = path.join(folder, 'agent-link');
  fs.symlinkSync(store, alias);
  assert.throws(() => ensureDir(alias), /owned by the current user/);
  fs.renameSync(tokenPath, path.join(store, 'real-token'));
  fs.symlinkSync('real-token', tokenPath);
  assert.throws(() => ensureToken(store), /regular file/);
});

test('long Unix socket paths prefer a private XDG runtime directory, then a private uid directory', { skip: process.platform === 'win32' }, (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ovw-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => folder);
  const previous = process.env.XDG_RUNTIME_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
  });
  const long = path.join(folder, 'ü'.repeat(60));
  process.env.XDG_RUNTIME_DIR = folder;
  const runtime = endpoint(long);
  assert.equal(path.dirname(runtime), folder);
  assert.match(path.basename(runtime), /^blackbox-[a-f0-9]{16}\.sock$/);
  process.env.XDG_RUNTIME_DIR = long;
  const fallback = path.dirname(endpoint(long));
  const tmpFallback = path.join(folder, 'blackbox-' + process.getuid());
  const tmpSocket = path.join(tmpFallback, 'blackbox-' + 'a'.repeat(16) + '.sock');
  const expected = Buffer.byteLength(tmpSocket) < 100 ? tmpFallback : path.join('/tmp', 'blackbox-' + process.getuid());
  assert.equal(fallback, expected);
  assert.equal(fs.statSync(fallback).mode & 0o777, 0o700);
  assert.equal(fs.statSync(fallback).uid, process.getuid());
});

test('host + client: status, start, mark, stop, list, and the command reaches the router with the agent name', { timeout: 30000 }, async () => {
  const h = startHost();
  const hello = await h.ready;
  assert.equal(hello.listening, true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dir, 'token')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(endpoint(dir)).mode & 0o777, 0o600);
  }
  const offview = new Offview({ dir, agent: 'codex' });
  assert.equal((await offview.status()).recording, false);
  const st = await offview.start({ scope: 'all' });
  assert.equal(st.sessionId, 's5000');
  assert.equal(h.db.started[0].scope, 'all');
  assert.deepEqual(h.db.started[0].startedBy, { agent: 'codex', via: 'native', keyed: false });
  assert.equal((await offview.mark('agent: starting invoice task')).label, 'agent: starting invoice task');
  await offview.stop();
  assert.equal((await offview.list()).recordings[0].id, 's5000');
  await assert.rejects(offview.call('stop'), (e) => e instanceof OffviewError && e.code === 'conflict');
  h.proc.kill();
});

test('host: responses in parts are reassembled; a wrong token is denied without a request reaching the browser', { timeout: 30000 }, async () => {
  const h = startHost({ partChars: 300 });
  await h.ready;
  const offview = new Offview({ dir });
  const r = await offview.call('recording.export', { id: 's1000' });
  assert.equal(r.redacted, true);
  assert.equal(r.dump.format, 'afr-session');
  const before = h.seen.filter((m) => m.type === 'req').length;
  const token = ensureToken(dir);
  const sock = net.connect(endpoint(dir));
  const lines = [];
  await new Promise((resolve) => {
    sock.on('data', lineDecoder((l) => {
      const m = JSON.parse(l);
      lines.push(m.type);
      if (m.type === 'challenge') sock.write(JSON.stringify({ type: 'auth', mac: mac('0'.repeat(64), 'blackbox-client', m.nonce), cnonce: 'abcdefabcdefabcdef' }) + '\n');
    }));
    sock.on('close', resolve);
  });
  assert.deepEqual(lines, ['challenge', 'denied']);
  assert.equal(h.seen.filter((m) => m.type === 'req').length, before);
  assert.ok(token.length === 64);
  h.proc.kill();
});

test('client: a squatter that cannot prove the token never receives the request', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovs-'));
  ensureToken(sdir);
  const got = [];
  const srv = net.createServer((s) => {
    s.write(JSON.stringify({ type: 'challenge', v: 1, nonce: 'n'.repeat(32) }) + '\n');
    s.on('data', lineDecoder((l) => { const m = JSON.parse(l); got.push(m.type); if (m.type === 'auth') s.write(JSON.stringify({ type: 'ready', mac: 'f'.repeat(64) }) + '\n'); }));
  });
  await new Promise((r) => srv.listen(endpoint(sdir), r));
  await assert.rejects(new Offview({ dir: sdir }).call('status'), (e) => e.code === 'forbidden');
  assert.deepEqual(got, ['auth']);
  srv.close();
  fs.rmSync(sdir, { recursive: true, force: true });
});

test('host stops on token rotation before forwarding an authenticated request or returning its response', { timeout: 60000 }, async (t) => {
  for (const stage of ['request', 'response']) {
    const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovrot-'));
    const rotate = () => fs.writeFileSync(path.join(hostDir, 'token'), 'b'.repeat(64) + '\n');
    const h = startHost({ hostDir, onReq: () => { if (stage === 'response') rotate(); } });
    t.after(async () => { await stopProcs([h.proc]); removeDir(hostDir); });
    await h.ready;
    const token = readToken(hostDir);
    const exit = once(h.proc, 'exit');
    const sock = net.connect(endpoint(hostDir));
    const closed = once(sock, 'close');
    const types = [];
    sock.on('data', lineDecoder((line) => {
      const m = JSON.parse(line);
      types.push(m.type);
      if (m.type === 'challenge') sock.write(JSON.stringify({ type: 'auth', mac: mac(token, 'blackbox-client', m.nonce), cnonce: 'abcdefabcdefabcdef' }) + '\n');
      if (m.type === 'ready') {
        if (stage === 'request') rotate();
        sock.write(JSON.stringify({ type: 'req', id: 1, req: { cmd: 'status' } }) + '\n');
      }
      if (m.type === 'res') assert.equal(m.res.ok, false, 'no result after rotation');
    }));
    await closed;
    assert.equal((await exit)[0], 0);
    assert.ok(types.includes('ready'));
    assert.equal(h.seen.filter((m) => m.type === 'req').length, stage === 'request' ? 0 : 1);
    const fresh = startHost({ hostDir });
    try {
      await fresh.ready;
      const status = await new Offview({ dir: hostDir }).call('status');
      assert.equal(typeof status.recording, 'boolean');
    } finally { await stopProcs([fresh.proc]); }
  }
});

test('Doctor distinguishes verified, not private, unknown and failed pipe access with an authenticated synthetic bridge', { timeout: 60000 }, async (t) => {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovpipe-'));
  const h = startHost({ hostDir });
  t.after(async () => { await stopProcs([h.proc]); removeDir(hostDir); });
  await h.ready;
  const sid = 'S-1-5-21-1001';
  const file = `OWNER|${sid}\nCOUNT|1\nPROTECTED|True\nACE|${sid}|Allow|FullControl|False`;
  const desc = `OWNER|${sid}\nCOUNT|2\nPROTECTED|True\nACE|S-1-5-2|Deny|FullControl|False\nACE|${sid}|Allow|FullControl|False`;
  const everyone = desc.replace('COUNT|2', 'COUNT|3') + '\nACE|S-1-1-0|Allow|Read, Synchronize|False';
  for (const [descriptor, state] of [[desc, 'verified'], [everyone, 'not_private'], [file, 'not_private'], ['', 'unknown'], [desc.replace('OWNER|' + sid, 'OWNER|S-1-5-21-1002'), 'failed']]) {
    const exec = (file, args) => file.endsWith('whoami.exe') ? `"test","${sid}"` :
      args.at(-1).includes(endpoint(hostDir)) ? descriptor : file;
    const d = await doctor({ dir: hostDir, win: true, exec });
    assert.ok(d.checks.find((c) => c.name === 'connected').ok);
    const check = d.checks.find((c) => c.name === 'access: pipe');
    assert.equal(check.state, state);
    assert.equal(check.ok, state === 'verified');
    assert.equal(d.ok, state === 'verified' && d.checks.every((c) => c.ok));
    if (state === 'not_private') assert.match(check.detail, /; not private: /);
    assert.equal('fix' in check, state === 'not_private' || state === 'failed');
  }
});

test('Windows disposable fixture: inspect the live pipe of a synthetic host without registration', { skip: process.platform !== 'win32', timeout: 60000 }, async (t) => {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovpipe-native-'));
  const h = startHost({ hostDir });
  t.after(async () => { await stopProcs([h.proc]); removeDir(hostDir); });
  await h.ready;
  const d = await doctor({ dir: hostDir });
  assert.ok(d.checks.find((c) => c.name === 'connected').ok);
  const p = d.checks.find((c) => c.name === 'access: pipe');
  assert.equal(p.state, 'verified', `${p.state}: ${p.detail}`);
  t.diagnostic(p.detail);
});

test('client: no bridge running gives "unavailable" with a hint; no token gives an install hint', { timeout: 30000 }, async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ove-'));
  await assert.rejects(new Offview({ dir: empty }).call('status'), (e) => e.code === 'unavailable' && /install/.test(e.hint));
  ensureToken(empty);
  await assert.rejects(new Offview({ dir: empty }).call('status'), (e) => e.code === 'unavailable' && /Agent control/.test(e.hint));
  fs.rmSync(empty, { recursive: true, force: true });
});

test('host: the endpoint is released when the browser closes the connection', { timeout: 30000 }, async () => {
  const h = startHost();
  await h.ready;
  const ep = endpoint(dir);
  h.proc.stdin.end();
  await new Promise((r) => h.proc.on('exit', r));
  if (process.platform !== 'win32') assert.equal(fs.existsSync(ep), false);
});

test('CLI: schema and help answer locally, without a bridge or an install', { timeout: 30000 }, () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-'));
  const r = spawnSync(process.execPath, [path.join(root, 'agent/offview.mjs'), 'schema'], { env: Object.assign({}, process.env, { OFFVIEW_AGENT_DIR: empty }), encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.protocol, 1);
  assert.ok(j.commands.some((c) => c.name === 'start' && c.tool === 'offview_start'));
  const h = spawnSync(process.execPath, [path.join(root, 'agent/offview.mjs'), 'help'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(h.status, 0);
  assert.match(h.stdout, /^Usage: offview/);
  fs.rmSync(empty, { recursive: true, force: true });
});

test('CLI: words and flags become typed commands', { timeout: 30000 }, () => {
  const c = (s) => { const r = toRequest(s); return { cmd: r.cmd, args: r.args }; };
  assert.deepEqual(c(['start', '--tabs', '11,12', '--quality', 'lite', '--strict']), { cmd: 'start', args: { scope: 'tabs', tabIds: [11, 12], quality: 'lite', strict: true } });
  assert.deepEqual(c(['start', '--url', 'mail.google.com', '--url', '*.gohighlevel.com']), { cmd: 'start', args: { scope: 'urls', urls: ['mail.google.com', '*.gohighlevel.com'] } });
  assert.deepEqual(c(['start', '--window']), { cmd: 'start', args: { scope: 'window' } });
  assert.deepEqual(c(['start', '--tab']), { cmd: 'start', args: { scope: 'tab' } });
  assert.deepEqual(c(['start', '--tab', '9']), { cmd: 'start', args: { scope: 'tab', tabIds: [9] } });
  assert.deepEqual(c(['start', '--window', '7']), { cmd: 'start', args: { scope: 'window', windowId: 7 } });
  assert.deepEqual(c(['start', '--all', '--label', 'agent: go']), { cmd: 'start', args: { scope: 'all', label: 'agent: go' } });
  assert.deepEqual(c(['mark', 'agent:', 'starting', 'invoice', 'task']), { cmd: 'mark', args: { label: 'agent: starting invoice task' } });
  assert.deepEqual(c(['mark', 'agent: x', '--tab-id', '5']), { cmd: 'mark', args: { label: 'agent: x', tabId: 5 } });
  assert.deepEqual(c(['show', 'latest', '--no-steps']), { cmd: 'recording.get', args: { id: 'latest', steps: false } });
  assert.deepEqual(c(['keep', 's1', '--off']), { cmd: 'recording.keep', args: { id: 's1', keep: false } });
  assert.deepEqual(c(['delete', 's1', '--force']), { cmd: 'recording.delete', args: { id: 's1', force: true } });
  assert.deepEqual(c(['settings', 'set', 'quality=lite', 'strictPrivacy=true', 'exclusions=bank.com,x.com', 'blur.amounts=true']), { cmd: 'settings.set', args: { quality: 'lite', strictPrivacy: true, exclusions: ['bank.com', 'x.com'], blur: { amounts: true } } });
  assert.deepEqual(c(['call', 'recording.get', '{"id":"latest","steps":false}']), { cmd: 'recording.get', args: { id: 'latest', steps: false } });
  assert.equal(toRequest(['export', 's1', '--out', 'x.json']).client.out, 'x.json');
  assert.throws(() => toRequest(['export', 's1']), /--out/);
  assert.throws(() => toRequest(['frobnicate']), /Unknown command/);
  assert.equal(toRequest([]).help, true);
});

test('CLI and SDK exports write private files, refuse implicit overwrite, links and the agent folder', { timeout: 30000 }, async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ovf-'));
  const hostDir = path.join(folder, 'agent');
  const h = startHost({ hostDir });
  t.after(async () => {
    await stopProcs([h.proc]);
    removeDir(folder);
  });
  await h.ready;
  const offview = new Offview({ dir: hostDir });
  const cli = (...args) => run(process.execPath, [path.join(root, 'agent/offview.mjs'), '--dir', hostDir, ...args]);
  const sdkFile = path.join(folder, 'sdk.json');
  assert.equal((await offview.exportTo(sdkFile, 's1000')).redacted, true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(sdkFile).mode & 0o777, 0o600);
  fs.writeFileSync(sdkFile, 'existing SDK file');
  await assert.rejects(offview.exportTo(sdkFile, 's1000'), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(sdkFile, 'utf8'), 'existing SDK file');
  await offview.exportTo(sdkFile, 's1000', { overwrite: true });
  assert.equal(JSON.parse(fs.readFileSync(sdkFile, 'utf8')).format, 'afr-session');

  const cliFile = path.join(folder, 'cli.json');
  await cli('export', 's1000', '--out', cliFile);
  if (process.platform !== 'win32') assert.equal(fs.statSync(cliFile).mode & 0o777, 0o600);
  fs.writeFileSync(cliFile, 'existing CLI file');
  await assert.rejects(cli('export', 's1000', '--out', cliFile), /EEXIST/);
  assert.equal(fs.readFileSync(cliFile, 'utf8'), 'existing CLI file');
  await cli('export', 's1000', '--out', cliFile, '--force');
  assert.equal(JSON.parse(fs.readFileSync(cliFile, 'utf8')).format, 'afr-session');

  const token = path.join(hostDir, 'token');
  const secret = fs.readFileSync(token);
  await assert.rejects(offview.exportTo(token, 's1000', { overwrite: true }), /agent folder/);
  await assert.rejects(cli('export', 's1000', '--out', token, '--force'), /agent folder/);
  if (process.platform !== 'win32') {
    const finalLink = path.join(folder, 'file-link');
    fs.symlinkSync(token, finalLink);
    await assert.rejects(offview.exportTo(finalLink, 's1000'), { code: 'EEXIST' });
    await assert.rejects(cli('export', 's1000', '--out', finalLink, '--force'), /not a regular file/);
    fs.symlinkSync(hostDir, path.join(folder, 'folder-link'));
    await assert.rejects(offview.exportTo(path.join(folder, 'folder-link', 'other'), 's1000'), /agent folder/);
  }
  assert.ok(fs.readFileSync(token).equals(secret));
});

test('CLI: handoff and call write HTML privately and never send the path or print the contents', { timeout: 30000 }, async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ovh-'));
  const hostDir = path.join(folder, 'agent'), file = path.join(folder, 'review.html');
  const h = startHost({ hostDir, partChars: 16 });
  t.after(async () => { await stopProcs([h.proc]); removeDir(folder); });
  const html = '<!doctype html><p>Résumé – check</p>';
  const id = 's1000', sessionKey = 'my-task';
  h.db.sessions.get(id).startedBy = { callerKey: sessionKey };
  h.deps.buildHandoff = async () => html;
  await h.ready;
  const cli = (...args) => run(process.execPath, [path.join(root, 'agent/offview.mjs'), '--dir', hostDir, '--session-key', sessionKey, ...args]);
  for (const cmd of [['handoff'], ['call', 'recording.handoff']]) {
    for (const out of [[], ['--out', '-'], ['--out', 'review.txt']]) assert.throws(() => toRequest([...cmd, ...out]), /--out FILE\.html/);
    assert.throws(() => toRequest([...cmd, '--out', file, '--raw']), /redacted/);
  }
  const { stdout } = await cli('handoff', id, '--out', file);
  assert.deepEqual(JSON.parse(stdout), { id, file, bytes: Buffer.byteLength(html), redacted: true });
  assert.deepEqual(h.seen.find(m => m.type === 'req').req.args, { id, sessionKey });
  assert.equal(fs.readFileSync(file, 'utf8'), html);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await assert.rejects(cli('handoff', '--out', file), /EEXIST/);
  await assert.rejects(cli('handoff', '--out', path.join(hostDir, 'no.html')), /agent folder/);
  fs.writeFileSync(file, 'old');
  const forced = await cli('call', 'recording.handoff', '--out', file, '--force');
  assert.deepEqual(JSON.parse(forced.stdout), JSON.parse(stdout));
  assert.equal(fs.readFileSync(file, 'utf8'), html);
});

test('installer: Unix launcher quotes paths; manifest allows the fixed id; Aside maps to Chromium + Chrome keys', { timeout: 30000 }, () => {
  const sh = launcherText({ node: '/usr/bin/node', host: "/home/a/it's/agent/host.mjs", dir: '/tmp/d', customDir: true });
  assert.equal(sh, "#!/bin/sh\nOFFVIEW_AGENT_DIR='/tmp/d'; export OFFVIEW_AGENT_DIR\nexec '/usr/bin/node' '/home/a/it'\\''s/agent/host.mjs' \"$@\"\n");
  const m = hostManifest('/x/offview-host', ['abcdefghijklmnopabcdefghijklmnop']);
  assert.deepEqual(m.allowed_origins, ['chrome-extension://olplfnonafpagchbloonfimafnjienhj/', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/']);
  assert.equal(m.name, 'com.blackbox.agent');
  assert.equal(m.type, 'stdio');
  assert.deepEqual(expandBrowsers(['aside']), ['chromium', 'chrome']);
  assert.deepEqual(expandBrowsers(null), ['chrome', 'chromium', 'edge']);
  assert.throws(() => parseArgs(['--extension-id', 'nope']), /Not an extension id/);
});

test('installer: writes token, launcher, manifest and install.json into a test profile, and uninstalls', { timeout: 30000 }, () => {
  if (process.platform === 'win32') return;
  const adir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovi-'));
  const prof = fs.mkdtempSync(path.join(os.tmpdir(), 'ovp-'));
  const r = install(Object.assign(parseArgs(['--dir', adir, '--profile-dir', prof]), { quiet: true }));
  const mf = JSON.parse(fs.readFileSync(path.join(prof, 'NativeMessagingHosts', 'com.blackbox.agent.json'), 'utf8'));
  assert.equal(mf.path, path.join(adir, 'offview-host'));
  assert.equal(fs.statSync(mf.path).mode & 0o777, 0o700);
  assert.match(fs.readFileSync(mf.path, 'utf8'), /OFFVIEW_AGENT_DIR=/);
  assert.match(fs.readFileSync(path.join(adir, 'token'), 'utf8'), /^[0-9a-f]{64}\n$/);
  assert.ok(r.lines.some((l) => l.startsWith('Claude Code:  claude mcp add --scope user offview -- ')));
  install(Object.assign(parseArgs(['--dir', adir, '--profile-dir', prof, '--uninstall']), { quiet: true }));
  assert.equal(fs.existsSync(path.join(prof, 'NativeMessagingHosts', 'com.blackbox.agent.json')), false);
  assert.equal(fs.existsSync(path.join(adir, 'token')), true);
  fs.rmSync(adir, { recursive: true, force: true });
  fs.rmSync(prof, { recursive: true, force: true });
});

test('installed host hello matches the installer’s Codex and Claude commands', { skip: process.platform === 'win32', timeout: 30000 }, async (t) => {
  const node = path.join(dir, 'custom node');
  fs.symlinkSync(process.execPath, node);
  const { launcher, lines } = install(parseArgs(['--quiet', '--node', node, '--dir', path.join(dir, 'agent dir'), '--profile-dir', path.join(dir, 'test profile')]));
  const host = startHost({ launcher });
  t.after(() => host.proc.stdin.end());
  const hello = await host.ready;
  assert.equal(hello.listening, true);
  assert.equal(hello.setup?.codex, lines.find((line) => line.startsWith('Codex:')).replace(/^Codex:\s+/, ''));
  assert.equal(hello.setup?.claude, lines.find((line) => line.startsWith('Claude Code:')).replace(/^Claude Code:\s+/, ''));
});

test('installer preserves the shared bridge until the last recorded browser registration is removed', { skip: process.platform === 'win32' }, (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ovj-'));
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = folder;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    fs.rmSync(folder, { recursive: true, force: true });
  });
  const adir = path.join(folder, 'agent');
  const conf = (...args) => install({ ...parseArgs(['--dir', adir, ...args]), quiet: true });
  const browsers = process.platform === 'darwin' ? ['chrome', 'edge'].map((b) => path.join(folder, b)) : null;
  const target = (i) => browsers ? ['--profile-dir', browsers[i]] : ['--browsers', ['chrome', 'edge'][i]];
  const first = conf(...target(0));
  const second = conf(...target(1));
  const infoFile = path.join(adir, 'install.json');
  const readTargets = () => JSON.parse(fs.readFileSync(infoFile, 'utf8')).targets;
  assert.deepEqual(readTargets(), [first.targets[0], second.targets[0]]);
  conf(...target(0), '--uninstall', '--dry-run');
  assert.equal(readTargets().length, 2);
  conf(...target(0), '--uninstall');
  assert.equal(fs.existsSync(first.targets[0].file), false);
  assert.equal(fs.existsSync(second.targets[0].file), true);
  assert.deepEqual(readTargets(), second.targets);
  for (const file of [first.launcher, first.manifestPath, infoFile]) assert.equal(fs.existsSync(file), true);
  conf(...target(1), '--uninstall');
  for (const file of [second.targets[0].file, first.launcher, first.manifestPath, infoFile]) assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.join(adir, 'token')), true);
});

test('doctor requires the Windows default REG_SZ path and a manifest for the existing launcher and fixed ID', (t) => {
  const manifestPath = 'C:\\Users\\Alex\\Offview Agent\\com.blackbox.agent.json';
  const key = 'HKEY_CURRENT_USER\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.blackbox.agent';
  const output = '\r\n' + key + '\r\n    (Default)    REG_SZ    ' + manifestPath + '\r\n\r\n';
  assert.equal(registryDefaultMatches(output, manifestPath), true);
  assert.equal(registryDefaultMatches(output, manifestPath.toLowerCase()), true);
  assert.equal(registryDefaultMatches(output.replace('Offview Agent', 'Other'), manifestPath), false);
  assert.equal(registryDefaultMatches(output.replace('REG_SZ', 'REG_EXPAND_SZ'), manifestPath), false);
  assert.equal(registryDefaultMatches(key, manifestPath), false);
  assert.equal(powerShellCommand('C:\\Program Files\\node.exe', 'C:\\$logs\\offview.mjs'), '& "C:\\Program Files\\node.exe" "C:\\`$logs\\offview.mjs"');
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ovd-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const launcher = path.join(folder, 'offview-host');
  const file = path.join(folder, 'com.blackbox.agent.json');
  fs.writeFileSync(launcher, 'test');
  const manifest = hostManifest(launcher, []);
  fs.writeFileSync(file, JSON.stringify(manifest));
  assert.equal(manifestMatches(file, launcher), true);
  fs.writeFileSync(file, JSON.stringify({ ...manifest, allowed_origins: ['chrome-extension://other/'] }));
  assert.equal(manifestMatches(file, launcher), false);
  fs.writeFileSync(file, JSON.stringify({ ...manifest, path: file }));
  assert.equal(manifestMatches(file, launcher), false);
  fs.writeFileSync(file, JSON.stringify(manifest));
  fs.unlinkSync(launcher);
  assert.equal(manifestMatches(file, launcher), false);
});

test('manifest: the fixed key gives EXTENSION_ID, and it asks for no more than PRIVACY.md explains', { timeout: 30000 }, async () => {
  const crypto = await import('node:crypto');
  const { EXTENSION_ID } = await import('../extension/agent/protocol.js');
  const m = JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8'));
  const hex = crypto.createHash('sha256').update(Buffer.from(m.key, 'base64')).digest('hex').slice(0, 32);
  assert.equal([...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join(''), EXTENSION_ID);
  assert.ok(m.permissions.includes('nativeMessaging'));
  const explained = [...fs.readFileSync(path.join(root, 'PRIVACY.md'), 'utf8').matchAll(/^\| `([\w.]+)` \|/gm)].map((x) => x[1]);
  assert.deepEqual([...m.permissions].sort(), explained.sort());
  assert.equal(m.externally_connectable, undefined, 'web pages cannot message the extension');
  assert.equal(m.web_accessible_resources, undefined, 'web pages cannot load agent.html');
});

test('export paths compare real folders and refuse a link that leaves them', { skip: process.platform === 'win32' }, (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ovf-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ovo-'));
  t.after(() => {
    fs.rmSync(folder, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });
  const exports = path.join(folder, 'exports');
  fs.mkdirSync(exports, { mode: 0o700 });
  const previous = process.env.OFFVIEW_EXPORT_DIR;
  const cwd = process.cwd();
  process.env.OFFVIEW_EXPORT_DIR = exports;
  t.after(() => {
    if (previous === undefined) delete process.env.OFFVIEW_EXPORT_DIR;
    else process.env.OFFVIEW_EXPORT_DIR = previous;
    process.chdir(cwd);
  });
  process.chdir(folder);
  const allowed = preparePrivateFile(path.join(folder, 'inside.json'), { mcp: true, dir: path.join(folder, 'agent') });
  assert.equal(fs.realpathSync(path.dirname(allowed.file)), fs.realpathSync(folder));
  fs.symlinkSync(outside, path.join(exports, 'escape'));
  assert.throws(() => preparePrivateFile('escape/out.json', { mcp: true, dir: path.join(folder, 'agent') }), /outside the allowed folders/);
});

test('a long temporary socket folder falls back to a private short folder and refuses an unsafe one', { skip: process.platform === 'win32' }, (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ovs-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => folder);
  const previous = process.env.XDG_RUNTIME_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
  });
  delete process.env.XDG_RUNTIME_DIR;
  const long = path.join(folder, 'ü'.repeat(60));
  const short = path.join('/tmp', 'blackbox-' + process.getuid());
  const socket = endpoint(long);
  if (Buffer.byteLength(path.join(folder, 'blackbox-' + process.getuid(), path.basename(socket))) >= 100) {
    assert.equal(path.dirname(socket), short);
    assert.equal(fs.statSync(short).mode & 0o777, 0o700);
    const unsafe = path.join(folder, 'unsafe-socket-dir');
    fs.symlinkSync(folder, unsafe);
    assert.throws(() => ensureDir(unsafe), /directory owned by the current user/);
    assert.equal(fs.lstatSync(short).isDirectory(), true);
  } else {
    assert.equal(path.dirname(socket), path.join(folder, 'blackbox-' + process.getuid()));
  }
});

test('the browser hears that an agent’s connection ended, also when the agent was killed', { timeout: 30000 }, async () => {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovh-'));
  const host = startHost({ hostDir, onReq: m => {
    if (m.req.cmd !== 'agent.here') return true;
    host.proc.stdin.write(encodeNative({ type: 'res', id: m.id, json: JSON.stringify({ ok: true, result: { sessionId: 's1' } }) }));
    return false;
  } });
  await host.ready;
  const code = `import { Offview } from ${JSON.stringify(new URL('../agent/client.mjs', import.meta.url).href)};
    await new Offview({ dir: ${JSON.stringify(hostDir)} }).call('agent.here', { sessionKey: 'k' }, { stay: () => console.log('here') });
    setInterval(() => {}, 1000);`;
  const agent = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  procs.push(agent);
  await once(agent.stdout, 'data');
  await new Promise(resolve => setTimeout(resolve, 200));
  const asked = host.seen.find(m => m.req?.cmd === 'agent.here');
  assert.equal(host.seen.some(m => m.type === 'gone'), false, 'not while it is connected');
  agent.kill('SIGKILL');
  for (let i = 0; i < 100 && !host.seen.some(m => m.type === 'gone'); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(host.seen.filter(m => m.type === 'gone'), [{ type: 'gone', id: asked.id }]);
  await stopProcs([host.proc]);
  removeDir(hostDir);
});
