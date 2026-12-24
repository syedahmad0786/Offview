// The eight commands with stand-ins for the parts behind them, through the command line and the MCP server alike.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, toCommand } from '../agent/offview.mjs';
import { createServer, toolList } from '../agent/mcp.mjs';
import { EIGHT, EIGHT_TOOLS, PARTS, runCommand } from '../agent/commands.mjs';
import { Offview, OffviewError } from '../agent/client.mjs';
import { chromeAddress, chromeAsk, whileRecording } from '../agent/own-chrome.mjs';
import { identity } from '../agent/tasks.mjs';
import { createRouter } from '../extension/agent/router.js';
import { coerceFlags, validateRequest } from '../extension/agent/protocol.js';
import { fakeDeps } from './agent-fakes.mjs';

const INSTALL = 'offview install --yes';
const ID = 's1766457114000042', OTHER = 's1766457114000099', JOB = '0b6f5c0e9a3d4f12a7c1e2d3b4a59687';
const ownerOf = token => identity({ OFFVIEW_TASK_TOKEN: token }).owner;

const unix = { skip: process.platform === 'win32' };
function setup(t, { granted = true, person = false, reply } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov8-'));
  const saved = { ...process.env };
  for (const k of ['OFFVIEW_TASK_TOKEN', 'OFFVIEW_SESSION_KEY', 'OFFVIEW_AGENT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'CODEX_THREAD_ID', 'OFFVIEW_ADVANCED']) delete process.env[k];
  process.env.OFFVIEW_AGENT_DIR = dir;
  process.env.OFFVIEW_EXPORT_DIR = path.join(dir, '..', path.basename(dir) + '-exports');
  if (person) fs.writeFileSync(path.join(dir, 'token'), 'a'.repeat(64) + '\n', { mode: 0o600 });
  const s = {};
  const calls = [], personCalls = [], live = [], library = [], jobs = new Map();
  const mine = (row, who) => row && row.owner === who.owner;
  const missing = () => { throw new OffviewError('not_found', 'No recording with that ID for this task.'); };
  const get = who => { const row = library.find(r => r.id === who.id); return mine(row, who) ? row : missing(); };
  const note = (name, fn) => async (...args) => { calls.push([name, ...args]); return fn(...args); };
  const parts = {
    chromeAsk: async () => 'Press Allow.',
    asideCaller: async ({ agent }) => s.unknown ? null : /^aside/i.test(agent || ''),
    permission: async () => ({ granted, command: INSTALL }),
    startTask: note('startTask', (options, { ready }) => {
      fs.mkdirSync(path.join(dir, 'browsers'), { recursive: true });
      const id = live.length ? OTHER : ID;
      live.push({ id, owner: options.owner, state: 'recording', ageMs: 5 - live.length });
      const started = { id, recording: true, address: 'ws://127.0.0.1:1/secret' };
      ready(started);
      return started;
    }),
    taskStatus: note('taskStatus', who => ({ tasks: live.map(({ owner, ...task }) => ({ ...task, name: '[masked]', yours: owner === who.owner })) })),
    stopTask: note('stopTask', who => {
      const task = live.splice(live.findIndex(r => r.id === who.id), 1)[0];
      library.push({ ...task, startedAt: 1766457114000, endedAt: s.endedAt ?? Date.now() });
      fs.mkdirSync(path.join(dir, 'library', 'tasks'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'library', 'tasks', task.id + '.json'), '{}');
      return { id: task.id, state: 'saved' };
    }),
    callTask: note('callTask', (who, cmd, args) => ({ cmd, args })),
    callLibrary: note('callLibrary', (who, cmd) => { const { id, startedAt, endedAt } = get(who); return cmd === 'recording.export' ? { dump: { id }, redacted: true } : { recording: { id, startedAt, endedAt } }; }),
    appendChat: note('appendChat', (who, { whole }) => whole ? { linked: true, added: 3, chat: { saved: 'log' } } : { added: 0, chat: s.chat, endedAt: 1766457120000 }),
    savedRecord: async (d, id) => s.record && { ...s.record, owner: library.find(r => r.id === id)?.owner },
    wholeLog: note('wholeLog', ({ coding, whole }) => s.unreadable ? { code: 'slow' } : whole(coding.kind, { ok: true })),
    listRecordings: note('listRecordings', who => ({ recordings: library.filter(r => mine(r, who)).map(({ id, startedAt }) => ({ id, startedAt })), hidden: library.filter(r => !mine(r, who)).length })),
    openStudio: note('openStudio', () => ({ opened: true })),
    createJob: note('createJob', job => { get({ ...job, id: job.recording }); jobs.set(JOB, job); return { jobId: JOB, recording: job.recording, as: job.as, state: 'queued' }; }),
    readJob: note('readJob', who => (mine(jobs.get(who.jobId), who) ? { jobId: who.jobId, state: 'running' } : missing())),
    cancelJob: note('cancelJob', who => ({ jobId: who.jobId, state: 'cancelled' })),
    waitForJob: note('waitForJob', who => ({ jobId: who.jobId, state: 'done', result: { files: [] } })),
  };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(process.env.OFFVIEW_EXPORT_DIR || dir, { recursive: true, force: true });
    fs.rmSync(dir + '-exports', { recursive: true, force: true });
  });
  const original = Offview.prototype.call;
  Offview.prototype.call = async function (cmd, args) {
    const request = { ...args, ...(this.sessionKey && args.sessionKey === undefined && { sessionKey: this.sessionKey }) };
    personCalls.push([cmd, request]);
    const answer = reply?.(cmd, request);
    if (answer instanceof Error) throw answer;
    return answer ?? {};
  };
  t.after(() => { Offview.prototype.call = original; });

  async function cli(...argv) {
    const write = process.stdout.write, err = process.stderr.write;
    let out = '', errors = '';
    // The test runner reports earlier tests through the same stream, as bytes.
    process.stdout.write = (s, ...rest) => { if (typeof s !== 'string') return write.call(process.stdout, s, ...rest); out += s; return true; };
    process.stderr.write = s => { errors += s; return true; };
    let code;
    try { code = await main(argv, parts); } finally { process.stdout.write = write; process.stderr.write = err; }
    let json;
    try { json = JSON.parse(out); } catch { json = null; }
    return { code, out, errors, json };
  }
  function mcp(options) {
    const waiting = new Map();
    let n = 0;
    const server = createServer({ dir, parts, ...options, write: m => waiting.get(m.id)(m) });
    const request = (method, params) => new Promise(resolve => {
      waiting.set(++n, resolve);
      server.onLine(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }));
    });
    return {
      request,
      async tool(name, args = {}, meta) {
        const { result, error } = await request('tools/call', { name, arguments: args, ...(meta && { _meta: meta }) });
        if (error) return { error };
        return { ...JSON.parse(result.content[0].text), isError: result.isError };
      },
    };
  }
  return Object.assign(s, { dir, calls, personCalls, live, library, parts, cli, mcp });
}
const named = (calls, name) => calls.filter(c => c[0] === name).map(c => c.slice(1));

test('a default client sees eight small tools; the full list is one switch away, and older tools work unlisted', async t => {
  const s = setup(t, { reply: () => ({ tabs: [] }) });
  const c = s.mcp();
  const { tools } = (await c.request('tools/list')).result;
  assert.deepEqual(tools.map(x => x.name), ['start', 'status', 'say', 'stop', 'show', 'export', 'job', 'studio'].map(n => 'offview_' + n));
  const bytes = JSON.stringify(tools).length;
  assert.ok(bytes < 9000, bytes + ' bytes; the full list is ' + JSON.stringify(toolList(s.dir)).length);
  assert.ok((await c.request('initialize', { clientInfo: { name: 'x' } })).result.instructions.length < 900);
  assert.deepEqual((await c.tool('offview_tabs')).tabs, []);
  const all = (await s.mcp({ advanced: true }).request('tools/list')).result.tools;
  assert.equal(new Set(all.map(x => x.name)).size, all.length);
  for (const x of [...toolList(s.dir), ...EIGHT_TOOLS]) assert.ok(all.some(y => y.name === x.name), x.name);
});

test('someone already recording in their own browser sees the same tools, requests and answers until the question is answered', async t => {
  const s = setup(t, { granted: false, person: true, reply: cmd => ({ cmd }) });
  const c = s.mcp();
  assert.deepEqual((await c.request('tools/list')).result.tools, toolList(s.dir));
  for (const [argv, cmd, args] of [
    [['status'], 'status', {}],
    [['say', 'Hello', '--role', 'person'], 'say', { text: 'Hello', role: 'person' }],
    [['stop', '--export', 'none'], 'stop', { export: { video: false, sop: false } }],
    [['stop', 's1', '--open'], 'stop', { id: 's1', open: true }],
    [['show', 'latest', '--no-steps'], 'recording.get', { id: 'latest', steps: false }],
    [['job', '0b6f5c0e-9a3d-4f12-a7c1-e2d3b4a59687'], 'media.job', { jobId: '0b6f5c0e-9a3d-4f12-a7c1-e2d3b4a59687' }],
    [['list'], 'recordings.list', {}],
    [['open'], 'studio.open', {}],
  ]) {
    s.personCalls.length = 0;
    const r = await s.cli(...argv);
    assert.deepEqual(r.json, { cmd }, argv.join(' '));
    assert.deepEqual(s.personCalls, [[cmd, args]], argv.join(' '));
  }
  s.personCalls.length = 0;
  const start = await s.cli('start', '--tabs', '4', '--session-key', 'k');
  assert.deepEqual(start.json, { cmd: 'start', browser: 'person' });
  assert.deepEqual(s.personCalls, [['start', { scope: 'tabs', tabIds: [4], sessionKey: 'k' }]]);
  assert.equal(s.calls.length, 0, 'nothing of the agent browser is touched');
});

test('start picks the browser and always names it', async t => {
  await t.test('allowed: the agent browser, unless an option only fits the person’s', async t => {
    const s = setup(t, { person: true, reply: cmd => ({ cmd }) });
    const r = await s.cli('start', 'Order parts', '--chat', 'https://chat.example/1', '--profile', 'work', '--video', 'all', '--idle-timeout', '5', '--strict');
    assert.equal(r.json.browser, 'agent');
    assert.match(r.json.token, /^[a-f0-9]{64}$/);
    const [options] = named(s.calls, 'startTask')[0];
    assert.equal(options.owner, ownerOf(r.json.token));
    assert.deepEqual([options.name, options.chat, options.profile, options.video, options.idleMs, options.capture],
      ['Order parts', 'https://chat.example/1', 'work', 'all', 300000, { strict: true }]);
    assert.equal(s.personCalls.length, 0);
    for (const extra of [['--tabs', '1'], ['--window', '2'], ['--group', '3'], ['--url', 'a.example'], ['--screen', 'window'], ['--workspace'], ['--attach'], ['--connect']]) {
      assert.equal((await s.cli('start', ...extra)).json.browser, 'person', extra[0]);
    }
    assert.equal(named(s.calls, 'startTask').length, 1);
    const mixed = await s.cli('start', 'X', '--tabs', '1', '--profile', 'work');
    assert.equal(mixed.json.error.code, 'bad_request');
  });
  await t.test('not allowed, person’s browser set up: as before, with one line about the change', async t => {
    const s = setup(t, { granted: false, person: true, reply: cmd => ({ cmd }) });
    const r = await s.cli('start', 'Order parts');
    assert.equal(r.json.browser, 'person');
    assert.ok(r.json.notice.includes(INSTALL));
    assert.match(r.json.sessionKey, /^task-[a-f0-9]{32}$/);
    assert.deepEqual(s.personCalls, [['start', { name: 'Order parts', sessionKey: r.json.sessionKey }]]);
    for (const extra of [['--profile', 'work'], ['--chat', 'https://chat.example'], ['--show']]) {
      s.personCalls.length = 0;
      const refused = await s.cli('start', 'X', ...extra);
      assert.equal(refused.json.error.code, 'needs_person');
      assert.ok(refused.json.error.hint.includes(INSTALL));
      assert.equal(s.personCalls.length, 0, 'the person’s browser is not touched');
    }
  });
  await t.test('nothing set up: the install command', async t => {
    const s = setup(t, { granted: false });
    for (const r of [(await s.cli('start', 'X')).json, await s.mcp().tool('offview_start', { name: 'X' })]) {
      assert.equal(r.error.code, 'needs_person');
      assert.ok(r.error.hint.includes(INSTALL));
    }
    assert.equal(s.personCalls.length + s.calls.length, 0);
  });
  await t.test('an install for agent browsers only is not a set up personal browser', async t => {
    const s = setup(t, { granted: false, person: true });
    fs.writeFileSync(path.join(s.dir, 'install.json'), JSON.stringify({ targets: [] }));
    assert.equal((await s.cli('start', 'X')).json.error.code, 'needs_person');
  });
  await t.test('the older record command never changes', async t => {
    const s = setup(t, { person: true, reply: cmd => ({ cmd }) });
    await s.cli('record', 'Task', '--session-key', 'k');
    assert.equal(s.personCalls[0][0], 'start');
    assert.equal(s.calls.length, 0);
  });
});

test('one recording from start to export gives the same answers from the command line and the tools', async t => {
  const runs = [];
  for (const kind of ['cli', 'mcp']) {
    await t.test(kind, async t => {
      const s = setup(t);
      s.endedAt = 1766457302000;
      const c = s.mcp();
      const answers = [];
      const step = async (argv, name, args) => {
        const r = kind === 'cli' ? (await s.cli(...argv)).json : await c.tool(name, args);
        delete r.isError;
        if (r.token) { if (kind === 'cli') process.env.OFFVIEW_TASK_TOKEN = r.token; r.token = 'token'; }
        answers.push(r);
        return r;
      };
      await step(['start', 'Order parts'], 'offview_start', { name: 'Order parts' });
      await step(['say', 'Please order', '--role', 'person'], 'offview_say', { text: 'Please order', role: 'person' });
      const status = await step(['status'], 'offview_status', {});
      assert.ok(!JSON.stringify(status).includes('secret'));
      await step(['export', '--as', 'tabs'], 'offview_export', { as: 'tabs' });
      const stop = await step(['stop'], 'offview_stop', {});
      assert.match(stop.kept, new RegExp('offview export ' + ID + ' --as file'));
      await step(['say', 'late'], 'offview_say', { text: 'late' });
      await step(['stop', ID], 'offview_stop', { id: ID });
      await step(['show', '--no-steps'], 'offview_show', { steps: false });
      await step(['show', '--list'], 'offview_show', { list: true });
      await step(['export', '--as', 'walkthrough', '--with-video', '--zoom', 'false', '--fps', '30'], 'offview_export', { as: 'walkthrough', withVideo: true, zoom: false, fps: 30 });
      await step(['job', JOB], 'offview_job', { jobId: JOB });
      await step(['job', JOB, '--wait'], 'offview_job', { jobId: JOB, wait: true });
      await step(['job', JOB, '--cancel'], 'offview_job', { jobId: JOB, cancel: true });
      await step(['studio', ID], 'offview_studio', { id: ID });
      await step(['export'], 'offview_export', {});
      await step(['export', '--as', 'nothing'], 'offview_export', { as: 'nothing' });
      await step(['job', 'nonsense'], 'offview_job', { jobId: 'nonsense' });
      for (const r of answers) if (r.error) assert.ok(r.error.hint, JSON.stringify(r));
      const job = named(s.calls, 'createJob')[0][0];
      assert.deepEqual([job.recording, job.as, job.out, job.options], [ID, 'walkthrough', null, { withVideo: true, zoom: false, fps: 30 }]);
      assert.equal(new Set(s.calls.filter(x => x[1]?.owner).map(x => x[1].owner)).size, 1, 'one task throughout');
      runs.push(answers);
    });
  }
  assert.equal(runs[0].length, 17);
  assert.deepEqual(runs[0], runs[1]);
});

test('another task with only the ID can neither control nor read; its recordings are counted, not shown', async t => {
  const s = setup(t);
  const { token } = (await s.cli('start', 'Mine')).json;
  process.env.OFFVIEW_TASK_TOKEN = 'someone-else';
  for (const argv of [['stop', ID], ['say', 'x', '--id', ID], ['show', ID], ['stop'], ['say', 'x'], ['show']]) {
    const r = await s.cli(...argv);
    assert.notEqual(r.code, 0, argv.join(' '));
    assert.ok(r.json.error.hint);
  }
  assert.equal(named(s.calls, 'stopTask').length + named(s.calls, 'callTask').length, 0);
  process.env.OFFVIEW_TASK_TOKEN = token;
  assert.equal((await s.cli('stop')).json.state, 'saved');
  process.env.OFFVIEW_TASK_TOKEN = 'someone-else';
  const list = (await s.cli('show', '--list')).json;
  assert.deepEqual([list.recordings, list.hidden], [[], 1]);
  assert.match(list.note, /1 recording belongs to another task/);
  assert.equal((await s.cli('show', ID)).json.error.code, 'not_found');
  assert.equal((await s.cli('export', ID, '--as', 'file')).json.error.code, 'not_found');
});

test('the skill’s lines leave a task started inside Claude Code its own', unix, async t => {
  const s = setup(t), folder = fs.mkdtempSync(path.join(os.tmpdir(), 'key-')), file = path.join(folder, 'offview-task.json');
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  process.env.CLAUDE_CODE_SESSION_ID = 'made-up-session';
  const { json } = await s.cli('start', 'Mine', '--private', file);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).token, undefined);
  assert.match(json.next, /^The address is in this file.*needs no token/);
  // the line as the skill has it, and as it was: the word "undefined" is no other task's token
  const skill = fs.readFileSync(new URL('../agent/skills/offview/SKILL.md', import.meta.url), 'utf8');
  const line = /^export OFFVIEW_TASK_TOKEN=.*$/m.exec(skill)[0];
  for (const text of [line, line.replace(' || ""', '')]) {
    const r = spawnSync('/bin/sh', ['-c', text + '; printf %s "$OFFVIEW_TASK_TOKEN"'], { encoding: 'utf8', env: { ...process.env, HOME: folder, PATH: path.dirname(process.execPath) + ':' + process.env.PATH } });
    assert.equal(r.stdout, text === line ? '' : 'undefined', r.stderr);
    process.env.OFFVIEW_TASK_TOKEN = r.stdout;
    assert.equal((await s.cli('status')).json.recording, true);
  }
  await s.cli('say', 'x', '--role', 'person');
  assert.equal(named(s.calls, 'callTask').length, 1);
  assert.equal((await s.cli('stop')).json.state, 'saved');
  delete process.env.CLAUDE_CODE_SESSION_ID;
  assert.equal((await s.cli('show', ID)).json.error.code, 'not_found', 'another terminal is another task');
});

test('the closing reply joins the recording for three minutes after Stop, then is refused', async t => {
  for (const [ago, saved] of [[1000, true], [181000, false]]) {
    const s = setup(t);
    process.env.OFFVIEW_TASK_TOKEN = 'mine';
    s.endedAt = Date.now() - ago;
    await s.cli('start', 'One');
    await s.cli('stop');
    const { json } = await s.cli('say', 'All ordered', '--kind', 'result');
    assert.equal(json.afterStop ?? json.error.code, saved || 'conflict');
    assert.deepEqual(named(s.calls, 'appendChat').map(([who, chat]) => [who.id, chat]), saved
      ? [[ID, { rows: [{ ts: s.endedAt, role: 'agent', text: 'All ordered', intent: 'result' }], src: 'post' }]] : []);
  }
});

test('an Aside task never gets a second browser, and a caller Offview cannot place is told so', async t => {
  const s = setup(t, { person: true });
  const check = (r, message) => {
    assert.equal(r.error.code, 'conflict');
    assert.match(r.error.message, message);
    assert.match(r.error.hint, /Record This skill/);
  };
  for (const [flags, args] of [[[], {}], [['--profile', 'work'], { profile: 'work' }], [['--chat', 'https://chat.example'], { chat: 'https://chat.example' }],
    [['--browser', '/bin/chrome'], { browser: '/bin/chrome' }], [['--tabs', '1'], { tabIds: [1] }]]) {
    check((await s.cli('start', 'X', '--agent', 'aside', ...flags)).json, /Aside records its own tabs/);
    check(await s.mcp({ agentEnv: 'aside' }).tool('offview_start', { name: 'X', ...args }), /Aside records its own tabs/);
    s.unknown = true;
    check((await s.cli('start', 'X', ...flags)).json, /cannot tell/);
    check(await s.mcp().tool('offview_start', { name: 'X', ...args }), /cannot tell/);
    s.unknown = false;
  }
  assert.equal(named(s.calls, 'startTask').length + s.personCalls.length, 0);

  process.env.OFFVIEW_TASK_TOKEN = 'mine';
  await s.cli('start', 'Another agent');
  await s.cli('stop');
  await s.cli('start', 'Another agent');
  s.calls.length = 0;
  for (const argv of [['status'], ['stop'], ['stop', ID], ['say', 'x'], ['show'], ['show', ID], ['show', '--list'], ['export', ID, '--as', 'guide'], ['job', JOB], ['studio'], ['studio', ID], ['studio', fileURLToPath(import.meta.url)]]) {
    await s.cli(...argv, '--agent', 'aside');
    assert.deepEqual(s.calls, [], argv.join(' ') + ' opens neither the agent browser nor the library');
  }
  s.unknown = true;
  for (const argv of [['show'], ['show', '--list'], ['export', ID, '--as', 'guide'], ['job', JOB], ['studio']]) {
    check((await s.cli(...argv)).json, /cannot tell/);
  }
  assert.equal((await s.cli('status')).json.tasks.length, 1);
  const own = await s.cli('stop');
  assert.equal(own.json.state, 'saved', 'another agent can always stop its own');
});

test('say marks an open tab as the chat page, and takes words or a page, not both', async t => {
  const s = setup(t);
  process.env.OFFVIEW_TASK_TOKEN = 'mine';
  await s.cli('start', 'One');
  assert.deepEqual((await s.cli('say', '--page', '7')).json, { cmd: 'chat.page', args: { tabId: 7 }, browser: 'agent' });
  assert.deepEqual(await s.mcp().tool('offview_say', { page: 7 }), { cmd: 'chat.page', args: { tabId: 7 }, browser: 'agent', isError: undefined });
  for (const argv of [['say'], ['say', 'Hello', '--page', '7'], ['say', '--page', '7', '--role', 'agent'], ['say', '--page', 'x']]) {
    const { error } = (await s.cli(...argv)).json;
    assert.equal(error.code, 'bad_request', argv.join(' '));
    assert.ok(error.hint);
  }
  assert.equal(named(s.calls, 'callTask').length, 2);
});

test('start says what to do when a site asks for a sign-in, and names the way out of a busy profile', async t => {
  const s = setup(t);
  assert.match((await s.cli('start', 'One')).json.signIn, /offview signin URL --profile NAME once, then start again with --profile NAME/);
  assert.match((await s.cli('start', 'Two', '--profile', 'work')).json.signIn, /offview signin URL --profile "work" again/);
  s.parts.startTask = async () => { throw new Error('Profile in use by recording ' + ID + '.'); };
  const { error } = (await s.cli('start', 'Three', '--profile', 'work')).json;
  assert.equal(error.code, 'conflict');
  assert.match(error.hint, /another --profile name/);
  if (process.platform !== 'linux') return;
  const screen = [process.env.DISPLAY, process.env.WAYLAND_DISPLAY];
  delete process.env.DISPLAY; delete process.env.WAYLAND_DISPLAY;
  try {
    const none = (await s.cli('signin', 'https://site.example', '--profile', 'work')).json;
    assert.match(none.error.message, /needs a screen/);
    assert.match(none.error.hint, /desktop/);
  } finally { ['DISPLAY', 'WAYLAND_DISPLAY'].forEach((k, i) => { if (screen[i] !== undefined) process.env[k] = screen[i]; }); }
});

test('a recording that is still being saved is named as that, not as missing', async t => {
  const s = setup(t);
  process.env.OFFVIEW_TASK_TOKEN = 'mine';
  await s.cli('start', 'One');
  Object.assign(s.live[0], { state: 'saving', chat: { pending: { what: 'closing reply' } } });
  for (const argv of [['show'], ['show', ID], ['export', '--as', 'guide'], ['export', ID, '--as', 'file']]) {
    const { error } = (await s.cli(...argv)).json;
    assert.equal(error.code, 'conflict', argv.join(' '));
    assert.match(error.message, /still being saved and waits for the closing reply/);
    assert.match(error.hint, /offview status/);
  }
  assert.equal((await s.cli('say', 'Ordered', '--kind', 'result')).json.cmd, 'say', 'a closing reply still reaches it');
  s.calls.length = 0;
  s.live[0].state = 'failed';
  assert.match((await s.cli('show')).json.error.hint, new RegExp('offview stop ' + ID));
  assert.equal(named(s.calls, 'callTask').length + named(s.calls, 'createJob').length, 0);
});

test('words sent just as Stop finishes join the saved copy, whatever the three minutes say', async t => {
  const s = setup(t);
  process.env.OFFVIEW_TASK_TOKEN = 'mine';
  await s.cli('start', 'One');
  s.live[0].state = 'saving';
  s.endedAt = Date.now() - 200000;
  s.parts.callTask = async who => { await s.parts.stopTask(who); throw new OffviewError('conflict', 'The recording has stopped.'); };
  assert.equal((await s.cli('say', 'Ordered', '--kind', 'result')).json.afterStop, true);
  assert.equal(named(s.calls, 'appendChat')[0][1].rows[0].text, 'Ordered');
});

test('two recordings of one task: the command asks which and never guesses', async t => {
  const s = setup(t);
  process.env.OFFVIEW_TASK_TOKEN = 'mine';
  await s.cli('start', 'One');
  await s.cli('start', 'Two');
  for (const argv of [['stop'], ['say', 'x']]) {
    const { error } = (await s.cli(...argv)).json;
    assert.equal(error.code, 'conflict');
    assert.ok(error.message.includes(ID) && error.message.includes(OTHER));
  }
  assert.equal((await s.cli('stop', OTHER)).json.id, OTHER);
  assert.equal((await s.cli('stop')).json.id, ID);
});

test('--private keeps the address and token out of the printed answer, and is ready before the recording starts', unix, async t => {
  const s = setup(t);
  const file = path.join(s.dir + '-exports', 'task.json');
  assert.match((await s.cli('start', 'One', '--private', file)).json.error.message, /folder of .* does not exist/);
  fs.mkdirSync(path.dirname(file));
  const { json, out } = await s.cli('start', 'One', '--private', file);
  const kept = JSON.parse(fs.readFileSync(file));
  assert.equal(json.private, file);
  assert.equal(kept.id, json.id);
  assert.match(kept.token, /^[a-f0-9]{64}$/);
  for (const secret of [kept.token, kept.address]) assert.ok(!out.includes(secret));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const starts = named(s.calls, 'startTask').length;
  assert.match((await s.cli('start', 'Two', '--private', file)).json.error.message, /already exists/);
  assert.equal(named(s.calls, 'startTask').length, starts);
  const { startTask } = s.parts, folder = path.join(path.dirname(file), 'gone');
  fs.mkdirSync(folder);
  s.parts.startTask = async (...args) => { fs.rmSync(folder, { recursive: true }); return startTask(...args); };
  const printed = (await s.cli('start', 'Lost', '--private', path.join(folder, 'task.json'))).json;
  assert.match(printed.token, /^[a-f0-9]{64}$/, 'the token is never lost');
  assert.match(printed.note, /could not be written/);
  s.parts.startTask = async () => { throw new OffviewError('unavailable', 'no browser'); };
  await s.cli('start', 'Three', '--private', file + '2');
  assert.equal(fs.existsSync(file + '2'), false, 'a failed start leaves no file');
  assert.equal((await s.mcp().tool('offview_start', { name: 'x', private: 'y' })).error.code, 'bad_request');
});

test('start names the token also when the shell brought it, and an earlier recording of the task that still runs', async t => {
  const s = setup(t);
  const first = (await s.cli('start', 'One')).json;
  process.env.OFFVIEW_TASK_TOKEN = first.token;
  const second = (await s.cli('start', 'Two')).json;
  assert.equal(second.token, first.token);
  assert.deepEqual([first.alsoRecording, second.alsoRecording], [undefined, [first.id]]);
  assert.match(second.note, /already recording/);
});

test('a late Stop says that the recording stopped by itself and is saved', async t => {
  const s = setup(t);
  process.env.OFFVIEW_TASK_TOKEN = 'mine';
  assert.equal((await s.cli('stop')).json.error.code, 'conflict');
  await s.cli('start', 'One');
  await s.cli('stop');
  const { json, code } = await s.cli('stop');
  assert.deepEqual([json.id, json.state, json.saved, json.already, code], [ID, 'saved', true, true, 0]);
  assert.match(json.note, /already stopped/);
  assert.match((await s.cli('status')).json.note, /has ended: offview show/);
  const p = setup(t, { person: true });
  await p.cli('stop');
  assert.equal(p.personCalls.at(-1)[0], 'stop', 'one can still run in the person’s browser');
});

test('an MCP caller is recognised by its session, or by the token start gave it after a reconnect', async t => {
  const s = setup(t);
  const first = s.mcp();
  const { token } = await first.tool('offview_start', { name: 'One' });
  const again = s.mcp();
  assert.equal((await again.tool('offview_stop')).isError, true);
  assert.equal((await again.tool('offview_stop', { token })).state, 'saved');
  const codex = s.mcp({ agentEnv: 'codex' });
  const meta = { threadId: '0199a213-81c0-7800-8aa1-bbab2a035a53' };
  const start = await codex.tool('offview_start', { name: 'Two' }, meta);
  assert.equal(start.token, undefined, 'the client session already identifies the task');
  const { coding } = named(s.calls, 'startTask').at(-1)[0];
  assert.deepEqual([coding.kind, typeof coding.log], ['codex', 'string'], 'the chat log is found from the request, not the server');
  assert.equal((await s.mcp({ agentEnv: 'codex' }).tool('offview_stop', {}, meta)).state, 'saved');
});

test('two tasks that attach under one agent name never share a recording', async t => {
  const s = setup(t, { person: true, reply: cmd => ({ cmd }) });
  const keys = [];
  for (const start of [() => s.cli('start', 'One', '--attach').then(r => r.json), () => s.cli('start', '--attach').then(r => r.json)]) {
    const { sessionKey, sessionKeyEnv } = await start();
    assert.equal(sessionKeyEnv, 'OFFVIEW_SESSION_KEY');
    assert.equal(s.personCalls.at(-1)[1].sessionKey, sessionKey);
    keys.push(sessionKey);
  }
  for (const c of [s.mcp(), s.mcp()]) {
    const { sessionKey } = await c.tool('offview_start', { name: 'One', attach: true });
    keys.push(sessionKey);
    await c.tool('offview_say', { text: 'Hello' });
    assert.equal(s.personCalls.at(-1)[1].sessionKey, sessionKey, 'the server keeps the key for the task');
    await c.tool('offview_tabs');
    assert.equal(s.personCalls.at(-1)[1].sessionKey, sessionKey);
  }
  assert.equal(new Set(keys).size, 4);
  assert.equal((await s.cli('start', 'Mine', '--attach', '--session-key', 'own')).json.sessionKey, undefined);
  assert.equal(s.personCalls.at(-1)[1].sessionKey, 'own');
});

test('an export follows the recording’s blur; --blurred and --unblurred choose for one export', async t => {
  const s = setup(t);
  process.env.OFFVIEW_TASK_TOKEN = 'mine';
  await s.cli('start', 'One');
  await s.cli('stop');
  const options = () => named(s.calls, 'createJob').at(-1)[0].options;
  for (const as of ['tabs', 'walkthrough', 'html', 'guide', 'skill', 'file']) {
    await s.cli('export', '--as', as);
    assert.deepEqual(options(), {}, as);
    await s.cli('export', '--as', as, '--unblurred');
    assert.deepEqual(options(), { unblurred: true }, as);
    await s.mcp().tool('offview_export', { as, unblurred: true });
    assert.deepEqual(options(), { unblurred: true }, as);
    const made = named(s.calls, 'createJob').length;
    const answers = [(await s.cli('export', '--as', as, '--blurred')).json, await s.mcp().tool('offview_export', { as, blurred: true })];
    if (as === 'file') assert.deepEqual([answers.map(a => a.error.code), named(s.calls, 'createJob').length], [['bad_request', 'bad_request'], made]);
    else assert.deepEqual(options(), { blurred: true });
  }
  for (const flags of [['--as', 'tabs', '--blurred', '--unblurred'], ['--blurred', '--out', 'x.json']]) assert.equal((await s.cli('export', ...flags)).json.error.code, 'bad_request');
  const p = setup(t, { granted: false, person: true, reply: () => ({}) });
  assert.equal((await p.cli('export', 's1000', '--as', 'tabs', '--unblurred')).json.error.code, 'forbidden');
  assert.equal((await p.cli('export', 's1000', '--as', 'tabs', '--blurred')).json.error.code, 'bad_request');
  for (const as of ['walkthrough', 'html', 'guide', 'skill']) {
    const refused = (await p.cli('export', 's1000', '--as', as, '--unblurred')).json.error, covered = (await p.cli('export', 's1000', '--as', as, '--blurred')).json.error;
    assert.equal(refused.code, 'forbidden');
    assert.doesNotMatch(refused.hint, /Then export again/, 'an agent gets it blurred whatever the person sets');
    assert.match(covered.message, /always blurred/);
  }
  assert.deepEqual(p.personCalls, []);
});

test('a finished export names the files that could not be made', async t => {
  const s = setup(t);
  const result = { files: [{ path: '/x/tabs/index.json' }, { path: '/x/tabs/a.mp4' }], failed: [{ file: 'b.mp4', reason: 'The tab holds too much.' }] };
  s.parts.readJob = s.parts.waitForJob = async ({ jobId }) => ({ jobId, state: 'done', result });
  for (const argv of [['job', JOB], ['job', JOB, '--wait']]) {
    const { json, code } = await s.cli(...argv);
    assert.deepEqual([json.result, code], [result, 0]);
  }
  const { state, result: seen, isError } = await s.mcp().tool('offview_job', { jobId: JOB });
  assert.deepEqual([state, seen, !!isError], ['done', result, false]);
});

test('--connect records nothing yet: it names what the person must click and what the helper starts afterwards', async t => {
  const s = setup(t, { person: true, reply: cmd => ({ cmd }) });
  for (const start of [() => s.cli('start', 'One', '--connect', '--quality', 'lite').then(r => r.json), () => s.mcp().tool('offview_start', { name: 'One', connect: true, quality: 'lite' })]) {
    const { recording, browser, sessionKey, connect } = await start();
    assert.deepEqual([recording, browser, connect.ask, connect.start], [false, 'person', 'Press Allow.', { name: 'One', quality: 'lite' }]);
    assert.match(sessionKey, /^task-[a-f0-9]{32}$/);
    assert.match(connect.module, /own-chrome\.mjs$/);
  }
  assert.deepEqual(s.personCalls, [], 'Offview was not asked to record');
  assert.equal((await s.cli('start', 'Mine', '--connect', '--session-key', 'own')).json.connect.start.sessionKey, undefined);
  assert.equal((await s.cli('start', 'One', '--connect', '--tabs', '4')).json.error.code, 'bad_request');
  assert.equal((await s.cli('start', 'One', '--connect', '--agent', 'aside')).json.error.code, 'conflict');
  fs.writeFileSync(path.join(s.dir, 'install.json'), JSON.stringify({ targets: [] }));
  const none = (await s.cli('start', 'Three', '--connect')).json.error;
  assert.equal(none.code, 'needs_person');
  assert.match(none.hint, /install --browsers chrome/);
});

test('an Aside task opens Studio only where Aside is the one connected browser', async t => {
  const s = setup(t, { granted: false, person: true, reply: cmd => ({ cmd }) });
  const studio = async (targets, agent) => {
    fs.writeFileSync(path.join(s.dir, 'install.json'), JSON.stringify({ targets: targets.map(browser => ({ browser })) }));
    return (await s.cli('studio', '--agent', agent)).json;
  };
  assert.match((await studio(['chrome'], 'aside')).error.message, /does not open another browser/);
  assert.match((await studio(['aside', 'chrome'], 'aside')).error.message, /does not open another browser/);
  assert.deepEqual(s.personCalls, []);
  const { platform } = process;
  try {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    assert.match((await studio(['aside'], 'aside')).error.message, /does not open another browser/, 'Chrome can hold the connection there');
    assert.deepEqual(s.personCalls, []);
    Object.defineProperty(process, 'platform', { value: 'linux' });
    assert.equal((await studio(['aside'], 'aside')).cmd, 'studio.open');
  } finally { Object.defineProperty(process, 'platform', { value: platform }); }
  assert.equal((await studio(['chrome'], 'codex')).cmd, 'studio.open');
});

test('Chrome’s address comes only from the browsers Offview was set up in, never Aside, and only while it listens', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let plain = 404;
  const server = http.createServer((req, res) => res.writeHead(plain).end()).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const target = browser => ({ browser, file: path.join(dir, browser, 'NativeMessagingHosts', 'x.json') });
  for (const b of ['chrome', 'aside']) {
    fs.mkdirSync(path.join(dir, b));
    fs.writeFileSync(path.join(dir, b, 'DevToolsActivePort'), port + '\n/devtools/browser/' + b);
  }
  const set = targets => fs.writeFileSync(path.join(dir, 'install.json'), JSON.stringify({ targets }));
  set([target('aside')]);
  assert.equal(await chromeAddress(dir), null);
  set([target('aside'), target('chrome')]);
  assert.equal(await chromeAddress(dir), `ws://127.0.0.1:${port}/devtools/browser/chrome`);
  assert.match(await chromeAsk(dir), /presses Allow when Chrome asks for this connection/);
  plain = 200;
  assert.match(await chromeAsk(dir), /started with a debugging port, so it does not ask/);
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  assert.match(await chromeAsk(dir), /chrome:\/\/inspect\/#remote-debugging/);
  assert.equal(await chromeAddress(dir), null, 'a file left by a closed Chrome is not an address');
});

test('the connection to Chrome ends with the recording, also when Offview stops answering', { timeout: 5000 }, async () => {
  let open = 0;
  const ends = (answers, more) => {
    let asked = 0;
    return new Promise(resolve => {
      const stop = whileRecording(signal => answers[Math.min(asked++, answers.length - 1)](signal), () => resolve(asked), { everyMs: 5, answerMs: 20, ...more });
      if (more?.stopAfter) setTimeout(() => { stop(); setTimeout(() => resolve('kept'), 60); }, more.stopAfter);
    });
  };
  const yes = async () => true, no = async () => false, silent = signal => new Promise((_, reject) => { open++; signal.addEventListener('abort', () => { open--; reject(signal.reason); }); }), broken = async () => { throw new Error('no bridge'); };
  assert.equal(await ends([yes, yes, no]), 3);
  assert.equal(await ends([yes, silent]), 6, 'five missing answers in a row');
  assert.equal(await ends([broken]), 5);
  assert.equal(await ends([broken, broken, silent, broken, yes, broken]), 10, 'one answer starts the count again');
  assert.equal(await ends([yes], { stopAfter: 60 }), 'kept', 'closed by the agent itself');
  assert.equal(await ends([yes, silent], { stopAfter: 60, answerMs: 60000 }), 'kept');
  assert.equal(open, 0, 'no question outlives the connection');
});

test('exports from the person’s browser use its own permissions; the older session file stays', async t => {
  const long = 's1000', { direct } = Offview.prototype;
  t.after(() => { Offview.prototype.direct = direct; });
  const s = setup(t, { granted: false, person: true, reply: cmd => cmd === 'recording.export' ? { id: long, dump: { format: 'afr-session' }, redacted: true }
    : cmd === 'recording.sop' ? { id: long, markdown: '# Guide', redacted: true } : cmd === 'media.direct' ? { jobId: 'j', status: 'queued' }
    : cmd === 'recording.handoff' ? new OffviewError('forbidden', 'Agents cannot export.') : undefined });
  const out = path.join(s.dir + '-exports', 'x.json');
  fs.mkdirSync(path.dirname(out));
  const old = await s.cli('export', long, '--out', out);
  assert.deepEqual([old.json.file, JSON.parse(fs.readFileSync(out)).format], [out, 'afr-session']);
  assert.deepEqual(s.personCalls.at(-1), ['recording.export', { id: long }]);
  const guide = (await s.cli('export', long, '--as', 'guide')).json;
  assert.equal(fs.readFileSync(guide.result.files[0].path, 'utf8'), '# Guide');
  const again = (await s.cli('export', long, '--as', 'guide')).json;
  assert.deepEqual([guide, again].map(job => path.basename(job.result.files[0].path)), ['offview-s1000.md', 'offview-s1000-2.md'], 'an earlier export stays');
  const named = path.join(path.dirname(out), 'guide.md');
  for (const more of [[], ['--force']]) assert.equal((await s.cli('export', long, '--as', 'guide', '--out', named, ...more)).code, 0);
  const taken = (await s.cli('export', long, '--as', 'guide', '--out', named)).json.error;
  assert.deepEqual([taken.code, /--force/.test(taken.hint)], ['bad_request', true], 'the option it names works, see above');
  assert.equal((await s.cli('export', long, '--as', 'walkthrough')).json.jobId, 'j');
  assert.equal(s.personCalls.at(-1)[1].presentation, 'plain');
  for (const status of ['failed', 'cancelled', 'done']) {
    Offview.prototype.direct = async () => ({ jobId: 'j', status });
    const cli = await s.cli('export', long, '--as', 'walkthrough', '--wait');
    const tool = await s.mcp().tool('offview_export', { id: long, as: 'walkthrough', wait: true });
    assert.deepEqual([cli.json.state, cli.code, !!tool.isError], [status, status === 'done' ? 0 : 1, status !== 'done']);
  }
  Offview.prototype.direct = direct;
  await s.cli('export', long, '--as', 'file');
  assert.deepEqual(s.personCalls.at(-1), ['recording.export', { id: long, raw: true }]);
  const refused = await s.cli('export', long, '--as', 'html');
  assert.equal(refused.json.error.code, 'forbidden');
  assert.ok(refused.json.error.hint);
});

test('the person’s browser counts recordings of other tasks without naming them', async () => {
  const { deps, db } = fakeDeps();
  db.sessions.set('s7', { id: 's7', name: 'Private', startedAt: 7, endedAt: 8, startedBy: { callerKey: 'theirs' } });
  const { result } = await createRouter(deps).handle({ v: 1, id: 1, cmd: 'recordings.list', args: { sessionKey: 'mine' }, agent: 'x' }, { via: 'native' });
  assert.equal(result.hidden, 1);
  assert.ok(!JSON.stringify(result).includes('s7'));
});

test('help fits one screen, every command explains itself, and the full list is behind --advanced', async t => {
  const s = setup(t);
  const { out } = await s.cli('help');
  assert.ok(out.split('\n').length < 30);
  for (const { name } of EIGHT) {
    assert.match(out, new RegExp('^  ' + name + ' ', 'm'));
    assert.match((await s.cli('help', name)).out, new RegExp('^Usage: offview ' + name));
    assert.equal((await s.cli(name, '--help')).code, 0);
  }
  assert.doesNotMatch(out, /takeover|storyboard/);
  assert.match((await s.cli('help', '--advanced')).out, /storyboard/);
  const bad = await s.cli('stop', '--nonsense', '1');
  assert.ok(bad.json.error.hint);
  assert.notEqual(bad.code, 0);
});

test('every command line in the skill is valid, and it names no older command it does not need', () => {
  const skill = fs.readFileSync(new URL('../agent/skills/offview/SKILL.md', import.meta.url), 'utf8');
  assert.deepEqual(fs.readdirSync(new URL('../agent/skills/', import.meta.url)), ['offview']);
  assert.match(skill, /wait for their yes[\s\S]*^npx --yes offview@1 install --yes --terminal$[\s\S]*Never add either answer without asking/m);
  assert.match(skill, /without terminals, write `--no-terminal` in place of\n`--terminal`, in every line/, 'leaving it out would keep an earlier yes');
  assert.match(skill, /Terminals too[\s\S]*leave this part out[\s\S]*yes, without terminals/);
  const lines = [...skill.matchAll(/^offview (.+)$/gm)].map(m => m[1].match(/"[^"]*"|\S+/g).map(w => w.replace(/^"|"$/g, '')));
  assert.ok(lines.length >= 8);
  for (const argv of lines) {
    const { name, args } = toCommand(argv);
    assert.ok(EIGHT.some(c => c.name === name));
    for (const key of Object.keys(args)) assert.ok(key in EIGHT.find(c => c.name === name).properties, key);
  }
  assert.doesNotMatch(skill, /docs\/|screen=/);
  const flat = skill.replace(/\s+/g, ' ');
  for (const rule of [/word for word/, /each later message from the person before acting on it/, /your final answer \*\*before\*\* Stop/, /only what was really said, once/, /Never a password, a code or a value typed into a page/]) assert.match(flat, rule);
});

test('show says whether the recording is saved, while it records and once it is in the library', async t => {
  const s = setup(t);
  process.env.OFFVIEW_TASK_TOKEN = (await s.cli('start', 'Order parts')).json.token;
  const live = (await s.cli('show', ID)).json;
  assert.deepEqual([live.state, live.saved], ['recording', false]);
  await s.cli('stop', ID);
  const saved = (await s.cli('show', ID)).json;
  assert.deepEqual([saved.state, saved.saved, saved.recording.id], ['saved', true, ID]);
});

test('show reads a chat again that could not be read at Stop, and only then', async t => {
  const s = setup(t);
  process.env.OFFVIEW_TASK_TOKEN = (await s.cli('start', 'Order parts')).json.token;
  await s.cli('stop', ID);
  s.record = { key: 'k', startedAt: 1766457114000, chat: { source: 'log', log: { kind: 'claude', log: 'a'.repeat(24) } } };
  const read = () => s.calls.filter(c => c[0] === 'wholeLog').length, show = async chat => { s.chat = chat; return (await s.cli('show', ID)).json; };
  assert.equal((await show({ saved: 'none', pending: { what: 'chat', until: 1 } })).chat.pending.what, 'chat', 'it is still being read');
  assert.equal((await show({ saved: 'log' })).chat.saved, 'log');
  assert.equal(read(), 0);
  assert.equal((await show({ saved: 'none' })).chat.saved, 'log');
  const [, asked] = s.calls.findLast(c => c[0] === 'wholeLog');
  assert.deepEqual([asked.coding, asked.id, asked.key, asked.from, asked.to], [s.record.chat.log, ID, 'k', 1766457114000, 1766457120000]);
  s.unreadable = true;
  assert.deepEqual((await show({ saved: 'none', missing: ['x'] })).chat, { saved: 'none', missing: ['x'] }, 'and says so when it still cannot');
  s.record.chat.source = 'posted';
  assert.equal((await show({ saved: 'none' })).chat, undefined);
  assert.equal(read(), 2);
});

test('the shared argument rules still hold', async () => {
  assert.deepEqual(coerceFlags({ n: { type: 'number' }, b: { type: 'boolean' } }, { n: '0.5', b: '', other: 'x' }), { n: 0.5, b: true, other: 'x' });
  assert.equal(validateRequest({ cmd: 'start', args: { profile: 'x' } }).ok, false, 'the browser’s own contract is unchanged');
  await assert.rejects(runCommand('start', { chat: 'file:///etc/passwd' }, {}), { code: 'bad_request' });
  assert.deepEqual(Object.keys(PARTS).length, 18);
});
