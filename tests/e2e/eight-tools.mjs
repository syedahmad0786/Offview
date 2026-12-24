// The eight tools against the real parts, with a chat page: one MCP server from start to export, then a second one with
// the token after a "reconnect", then the command line marking an open tab. No display. Both browsers.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { restrictToUser } from '../../agent/winacl.mjs';

const browsers = [process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable', process.env.OFFVIEW_CHROME_FOR_TESTING || chromium.executablePath()];
let reply = '';
const site = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  if (req.url === '/reply') return res.end(reply);
  res.end(req.url === '/chat' ? `<title>Chat</title><p>Please order the bookshelf</p><p id="answer"></p>
    <script>setInterval(async()=>{answer.textContent=await(await fetch('/reply')).text()},500)</script>`
    : '<title>Shop</title><h1>Bookshelf</h1><button onclick="this.textContent=\'Ordered\'">Order</button>');
}).listen(0, '127.0.0.1');
await once(site, 'listening');
const base = `http://127.0.0.1:${site.address().port}`;

function server(env) {
  const child = spawn(process.execPath, ['agent/mcp.mjs'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map();
  let serial = 0;
  createInterface({ input: child.stdout }).on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); });
  const request = (method, params) => new Promise(resolve => {
    waiting.set(++serial, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: serial, method, params }) + '\n');
  });
  return {
    request,
    async tool(name, args = {}) {
      const { result, error } = await request('tools/call', { name: 'offview_' + name, arguments: args });
      assert.ok(result && !result.isError, name + ': ' + JSON.stringify(error || result));
      return JSON.parse(result.content[0].text);
    },
    async close() { const gone = once(child, 'exit'); child.stdin.end(); await gone; },
  };
}

async function run(browser) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ov-')));
  if (process.platform === 'win32') restrictToUser(dir, { folder: true });
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_EXPORT_DIR: path.join(dir, 'exports') };
  for (const k of ['DISPLAY', 'WAYLAND_DISPLAY', 'OFFVIEW_AGENT', 'OFFVIEW_TASK_TOKEN', 'OFFVIEW_SESSION_KEY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE']) delete env[k];
  const cli = (args, token) => {
    const r = spawnSync(process.execPath, ['agent/offview.mjs', ...args], { env: { ...env, ...(token && { OFFVIEW_TASK_TOKEN: token }) }, encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, args.join(' ') + '\n' + r.stdout);
    return JSON.parse(r.stdout);
  };
  const until = async (fn, what, ms = 60000) => {
    for (const end = Date.now() + ms; Date.now() < end; await delay(500)) { const r = await fn(); if (r) return r; }
    throw new Error('Timed out: ' + what);
  };
  try {
    const setup = spawnSync(process.execPath, ['agent/offview.mjs', 'install', '--yes', '--agents', 'none'], { env, encoding: 'utf8', timeout: 120000 });
    assert.equal(setup.status, 0, setup.stderr);
    reply = '';
    let mcp = server(env);
    await mcp.request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'any-agent', version: '1' } });
    assert.equal((await mcp.request('tools/list')).result.tools.length, 8);
    const start = await mcp.tool('start', { name: 'Order a bookshelf', chat: base + '/chat', browser });
    assert.deepEqual([start.browser, start.chat.source], ['agent', 'page']);
    await mcp.tool('say', { text: 'Please order the bookshelf', role: 'person', kind: 'instruction' });
    const client = await chromium.connectOverCDP(start.address);
    const pages = client.contexts()[0].pages();
    assert.equal(pages.length, 1, 'the chat page is not in the agent’s tab list');
    await pages[0].goto(base + '/shop');
    await delay(1500);
    await pages[0].click('button');
    await delay(1500);
    const status = await mcp.tool('status');
    assert.ok(!JSON.stringify(status).includes(start.address) && !JSON.stringify(status).includes(start.token));
    await client.close();
    const stop = await mcp.tool('stop', { id: start.id });
    assert.equal(stop.state, 'saving');
    assert.ok(stop.chat.pending, 'Stop waits for the closing reply on the chat page');
    await mcp.close();
    reply = 'The bookshelf is ordered.';

    mcp = server(env);
    const saved = await until(async () => {
      const list = await mcp.tool('show', { list: true, token: start.token });
      return list.recordings.find(r => r.id === start.id);
    }, 'the recording is saved after the reply', 220000);
    assert.equal(saved.name, 'Order a bookshelf');
    assert.equal((await mcp.tool('show', { list: true })).hidden, 1, 'without the token it is only counted');
    const shown = await mcp.tool('show', { id: start.id, token: start.token });
    assert.ok(shown.steps.some(s => s.kind === 'click'));
    assert.equal(shown.steps.filter(s => s.kind === 'chat')[0].text, 'Please order the bookshelf');
    const { jobId } = await mcp.tool('export', { id: start.id, as: 'tabs', token: start.token });
    const job = await mcp.tool('job', { jobId, wait: true, token: start.token });
    assert.equal(job.state, 'done');
    const made = job.result.files.map(f => { assert.equal(fs.statSync(f.path).size, f.bytes); return fs.readFileSync(f.path).includes('lane-00-chat') || path.basename(f.path).includes('lane-00-chat'); });
    assert.ok(made.some(Boolean), 'the chat is lane 00');
    const index = JSON.parse(fs.readFileSync(job.result.files.find(f => f.path.endsWith('index.json')).path, 'utf8')), task = index.lanes.at(-1), short = index.lanes.find(l => l.part === 'short');
    assert.deepEqual([task.file, task.kind, task.part, task.lane], [short ? 'task-full-unblurred.mp4' : 'task-unblurred.mp4', 'task', 'whole', index.lanes.length - 1], 'the whole task is a file of its own');
    const { watch } = job.result;
    assert.ok(path.basename(watch.path) === 'task-unblurred.mp4' && job.result.files.some(f => f.path === watch.path), JSON.stringify(watch));
    assert.match(watch.note, short ? /^Watch this one first: .* without the waits\. task-full-unblurred\.mp4 has every second\.$/ : /^Watch this one first: the whole task in \d+:\d\d\.$/);
    assert.ok(task.large.length && task.large.every(s => index.lanes.find(l => l.lane === s.lane)?.kind === 'page'), 'it names the tabs it shows large by their files: ' + JSON.stringify(task.large));
    assert.ok(index.agents.length, 'and says who worked');
    await mcp.close();

    reply = '';
    const mark = cli(['start', 'Mark the chat', '--browser', browser]);
    const again = await chromium.connectOverCDP(mark.address);
    await again.contexts()[0].pages()[0].goto(base + '/chat');
    await delay(1500);
    const [tab] = cli(['show'], mark.token).tabs;
    assert.equal(cli(['say', '--page', String(tab.tabId)], mark.token).chat.source, 'page');
    await delay(1500);
    await again.close();
    const ended = cli(['stop'], mark.token);
    assert.equal(ended.state, 'saving');
    assert.equal(ended.chat.source, 'page', JSON.stringify(ended.chat));
    cli(['say', 'It is on its way.', '--kind', 'result'], mark.token);
    reply = 'It is on its way.';
    const kept = await until(() => cli(['show', '--list'], mark.token).recordings.find(r => r.id === mark.id), 'the reply ends the wait early', 60000);
    assert.ok(cli(['show', kept.id], mark.token).steps.some(s => s.kind === 'chat' && s.text === 'It is on its way.'));
    console.log(start.version, 'eight tools, a chat page with its closing reply, a reconnect, a tabs export with the chat, and a marked tab with a reply posted while Stop waited');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 60, retryDelay: 1000 });
  }
}

try { for (const browser of browsers) await run(browser); }
finally { site.close(); site.closeAllConnections(); }
