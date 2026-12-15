import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { detailMessages } from '../agent/aside-record.mjs';
import { codingEvents } from '../agent/coding-events.mjs';
import { saveSkill } from '../agent/skill-file.mjs';
import { toRequest } from '../agent/offview.mjs';
import { callTool } from '../agent/mcp.mjs';
import { asideRows } from '../extension/agent/aside-chat.js';
import { createRouter } from '../extension/agent/router.js';
import { agentTrace } from '../extension/core/agent-trace.js';
import { traceProblems } from '../extension/core/trace-problems.js';
import { buildSession } from '../extension/core/session.js';
import { buildSkill } from '../extension/core/skill.js';
import { studioSkill } from '../extension/core/studio-sop.js';
import { skillEditPrompt } from '../extension/viewer-ai-edit.js';
import { fakeDeps } from './agent-fakes.mjs';
import { traceFixture } from './trace-fixture.mjs';
import { skillTaskFixture } from './skill-task-fixture.mjs';

const D = globalThis.ABX.detect;
const skill = (model, extra) => buildSkill(model, { D, opts: {}, ...extra });
const chat = rows => ({ session: {}, tabs: [], steps: [], chat: rows.map(([intent, text, task = 1, trace], ts) =>
  ({ ts, text, task, role: intent === 'instruction' ? 'person' : 'agent', src: 'codex', intent, trace })) });
function recorded(src, rows) {
  const steps = asideRows(rows).map(m => ({ kind: 'chat', src, task: m.task, role: m.role, text: m.text, intent: m.kind, ts: m.at, trace: m.trace }));
  return buildSession({ session: { id: 'linked', startedAt: 1, endedAt: 500 }, tabs: [], chunks: [], steps });
}

test('Aside recording: actual page route replaces recorder setup, mixed REPL titles and post-Stop chores only in the skill', () => {
  const model = buildSession(skillTaskFixture());
  const history = structuredClone(model.traceRows);
  const trace = agentTrace(model);
  const problems = traceProblems(model);
  assert.equal(model.end - model.start, 220000);
  assert.equal(model.session.endedAt - model.start, 46000);
  assert.equal(problems.filter(p => p.kind === 'error').length, 3);
  assert.ok(trace.steps.some(s => s.title === 'Start a temporary player'));
  const draft = skill(model);
  assert.equal(draft.steps, 4);
  assert.equal(draft.checks, 0);
  assert.match(draft.markdown, /# compare the moons of Venus and Mars\. Keep the Mars source open\./);
  assert.match(draft.markdown, /1\. Open `https:\/\/search\.example\/find`[\s\S]*2\. Open `https:\/\/atlas\.example\/venus`[\s\S]*3\. Open `https:\/\/search\.example\/find`[\s\S]*4\. Open `https:\/\/atlas\.example\/mars`/);
  assert.match(draft.markdown, /## Recorded context[\s\S]*not verified steps[\s\S]*Inspect the first source[\s\S]*Look up the second planet[\s\S]*Check the second source/);
  assert.doesNotMatch(draft.markdown.split('## Recorded context')[0], /Inspect the first source|Look up the second planet|Check the second source/);
  assert.match(draft.markdown, /No result was recorded/);
  assert.doesNotMatch(draft.markdown, /record this:|skill\.md|repl|walkthrough|export|preview|playback|player|after stop|pitfalls|retry|recorded reply/i);
  assert.deepEqual(model.traceRows, history);
  assert.deepEqual(agentTrace(model), trace);
  assert.deepEqual(traceProblems(model), problems);
});

test('Aside recording: explicit late evidence is not a procedure, retry or inferred final answer', () => {
  const dump = skillTaskFixture();
  const add = (ms, intent, text, trace, task = 1) => dump.steps.push({ kind: 'chat', ts: dump.session.startedAt + ms, tabId: 0,
    src: 'aside', task, role: 'agent', intent, text, trace });
  const a = 'a'.repeat(24), b = 'b'.repeat(24), c = 'c'.repeat(24), d = 'd'.repeat(24);
  add(35000, 'action', 'Verify the playback and export tools', { tool: 'bash', call: a });
  add(35000, 'command', 'ffmpeg -version', { call: a });
  add(36000, 'output', 'Tool version 7', { call: a, succeeded: true });
  add(45000, 'command', 'node --version', { tool: 'bash', call: b });
  add(46000, 'command', 'python --version', { tool: 'bash', call: c });
  add(46100, 'output', 'Python 3.14', { call: c, succeeded: true });
  add(46200, 'output', 'Unrelated output', { call: c, succeeded: true }, 2);
  add(46300, 'action', 'Error', { call: b, outcome: 'error' });
  add(53000, 'command', 'node --version', { tool: 'bash', call: d });
  add(53300, 'output', 'Node 24.0 HiddenBrand', { call: d, succeeded: true });
  add(54000, 'output', 'No linked success', { call: 'e'.repeat(24), succeeded: true });
  add(54100, 'output', 'All passed');
  add(222000, '', 'Unverified progress');
  const withoutReply = skill(buildSession(dump), { opts: { terms: ['HiddenBrand'] } });
  assert.doesNotMatch(withoutReply.markdown, /Unverified progress|Recorded reply/);
  add(223000, 'result', 'The comparison is ready.');
  const model = buildSession(dump);
  const draft = skill(model, { opts: { terms: ['HiddenBrand'] } });
  const [procedure, late] = draft.markdown.split('## After Stop');
  assert.match(procedure, /Verify the playback and export tools[\s\S]*ffmpeg -version[\s\S]*python --version[\s\S]*Tool version 7/);
  assert.match(procedure, /No matching retry/);
  assert.doesNotMatch(procedure, /Node 24|node --version|Python 3\.14|The comparison is ready/);
  assert.match(late, /evidence only[\s\S]*Python 3\.14[\s\S]*Node 24\.0[\s\S]*Recorded reply: The comparison is ready/i);
  assert.doesNotMatch(draft.markdown, /HiddenBrand|Unrelated output|No linked success|All passed|keeps the retry|player|walkthrough/);
  const range = { from: model.start, to: dump.session.endedAt };
  assert.doesNotMatch(skill(model, { range }).markdown, /After Stop|Python 3\.14|Node 24|comparison is ready/);
});

test('recorder tools and linked skill reads are not tasks, but unrelated skills, commands and named sources stay', () => {
  const read = '1'.repeat(24), control = '2'.repeat(24), other = '3'.repeat(24);
  const model = chat([
    ['instruction', 'Check the sample export and preview tools.'],
    ['trace', 'Used read_file', 1, { tool: 'read_file', call: read }],
    ['action', 'Used offview-walkthrough skill', 1, { skill: 'offview-walkthrough', call: read }],
    ['action', 'Used offview_stop', 1, { tool: 'offview_stop', call: control }],
    ['action', 'Error', 1, { call: control, outcome: 'error' }],
    ['action', 'Used mcp__offview__offview_export_video', 1, { tool: 'mcp__offview__offview_export_video' }],
    ['command', 'offview stop --export walkthrough'],
    ['output', 'Recording finished'],
    ['action', 'Used a skill', 2, { skill: 'media-preview', call: read }],
    ['action', 'Check video playback', 1, { tool: 'repl', sources: [{ kind: 'page', value: 'https://atlas.example/preview' }] }],
    ['command', 'offview doctor', 1, { tool: 'bash', call: other }],
    ['output', 'Ready', 1, { call: other, succeeded: true }],
    ['result', 'The preview is ready.'],
  ]);
  const draft = skill(model);
  assert.deepEqual([draft.steps, draft.checks], [3, 2]);
  assert.match(draft.markdown, /media-preview[\s\S]*Check video playback[\s\S]*atlas\.example\/preview[\s\S]*offview doctor[\s\S]*Ready/);
  assert.doesNotMatch(draft.markdown, /offview-walkthrough|offview_stop|offview stop|Recording finished|offview_export_video|read_file|Pitfalls/);
});

test('successful post-Stop terminal records stay separate without losing an actual command or clearing a failed call', () => {
  const call = (id, command) => ({ type: 'toolCall', id, name: 'bash', arguments: { title: 'Check the local preview', command } });
  const output = (toolCallId, text, isError) => ({ role: 'toolResult', toolName: 'bash', toolCallId, content: text, isError });
  const events = [
    [100, { role: 'assistant', content: [call('work', 'node --version && echo preview')] }],
    [110, output('work', 'v22.0', false)],
    [600, { role: 'assistant', content: [call('one', 'probe-one'), call('two', 'probe-two'), call('three', 'probe-three')] }],
    [620, output('two', 'Second observation', false)],
    [630, output('three', 'Failed diagnostic', true)],
    [640, output('one', 'First observation', false)],
  ];
  const rows = events.flatMap(([at, message]) => detailMessages({ kind: 'message', body: JSON.stringify({ message }) }, at, 1, at, true, true));
  const model = recorded('aside', rows);
  const draft = skill(model);
  const [main, late] = draft.markdown.split('## After Stop');
  assert.deepEqual([draft.steps, draft.checks], [1, 1]);
  assert.match(main, /Check the local preview[\s\S]*node --version && echo preview[\s\S]*v22\.0/);
  assert.doesNotMatch(main, /observation/);
  assert.match(late, /Second observation[\s\S]*First observation/);
  assert.doesNotMatch(draft.markdown, /probe-|Failed diagnostic|Pitfalls|retry/);
});

test('Sky Atlas: one portable draft in recorded order, with matched facts and no reasoning, hidden fields or model calls', async () => {
  const model = buildSession(traceFixture());
  const draft = await studioSkill({ model }, {}, { D, isPrivate: () => false });
  assert.deepEqual(draft, skill(model));
  const { name, markdown, steps } = draft;
  assert.equal(steps, 10);
  assert.ok(name.length <= 64 && /^offview-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name));
  assert.ok(markdown.startsWith(`---\nname: ${name}\ndescription: "`));
  const ordered = ['Check the moon counts', 'sky-atlas/SKILL.md', 'Skill: `Sky Atlas`', 'Inspect the Venus page',
    'Click Show moons on `https://atlas.example/venus`', 'Search for `moons of Mars and Venus`', 'web_fetch',
    'Click Show moons on `https://atlas.example/mars`', 'Command: `echo 2`', 'Recorded output: `2`', 'Venus has 0 moons and Mars has two'];
  let offset = 0;
  for (const value of ordered) {
    const index = markdown.indexOf(value, offset);
    assert.notEqual(index, -1, value);
    offset = index + value.length;
  }
  assert.doesNotMatch(markdown, /not-a-source|abcdef123|source conventions|listed separately|toolCallId|sessionId/);
  const prompt = skillEditPrompt('Clarify checks.', markdown);
  assert.ok(prompt.endsWith(markdown));
  assert.doesNotMatch(prompt, /editHandle|sessionKey|offview_direct/);
});

test('a multi-file change names its confirmed targets, not generic recorder labels, code or an unproven retry', () => {
  const edit = (op, file) => ({ op, file, hunks: [{ lines: ['+OMIT-CODE'] }] });
  const rows = [
    { role: 'person', intent: 'instruction', text: 'Correct the commuter fares.' },
    { text: 'Used apply_patch', trace: { tool: 'apply_patch' } },
    { text: 'Error', trace: { outcome: 'error' } },
    { text: 'Used apply_patch', trace: { tool: 'apply_patch' }, change: edit('update', 'weekday.mjs') },
    { text: 'Changed a file', change: edit('add', 'overnight.mjs') },
  ];
  const dump = { session: { startedAt: 1, endedAt: 500 }, tabs: [], chunks: [], steps: rows.map((row, i) =>
    ({ kind: 'chat', src: 'codex', task: 1, role: 'agent', intent: 'action', ts: Math.min(i + 1, 4) * 50, ...row })) };
  const model = buildSession(dump);
  const { markdown } = skill(model);
  assert.match(markdown, /1\. Update `weekday\.mjs`[\s\S]*2\. Add `overnight\.mjs`/);
  assert.doesNotMatch(markdown, /Changed a file|OMIT-CODE|keeps the retry/);
  assert.match(markdown, /## Pitfalls[\s\S]*No matching retry/);
  const clip = skill(model, { range: { from: 200, to: 500 }, opts: { terms: ['overnight'] } });
  assert.match(clip.markdown, /Update `weekday\.mjs`/);
  assert.doesNotMatch(clip.markdown, /overnight|OMIT-CODE/);
  dump.session.codeHidden = true;
  assert.doesNotMatch(skill(buildSession(dump)).markdown, /weekday|overnight|OMIT-CODE/);
});

test('tool retries: failed attempts become one pitfall, not procedure or evidence; unrelated tasks are separate', () => {
  const run = { tool: 'exec_command' };
  const draft = skill(chat([
    ['instruction', 'Run the unit tests.'],
    ['action', 'Run tests', 1, run], ['command', 'npm run old'], ['output', 'Error: wrong script'],
    ['action', 'Run tests', 2, run], ['command', 'npm test second', 2], ['output', 'Passed second', 2],
    ['action', 'Run tests', 1, run], ['command', 'npm test'], ['output', 'All tests passed.'],
    ['result', 'Both packages passed.'],
  ]));
  const [route, notes] = draft.markdown.split('## Pitfalls');
  assert.deepEqual([draft.steps, draft.checks], [2, 3]);
  assert.doesNotMatch(route, /npm run old|wrong script/);
  assert.match(route, /npm test second[\s\S]*npm test`[\s\S]*All tests passed/);
  assert.match(notes, /Run tests.*failed.*retry/);
  const failed = skill(chat([['instruction', 'Review'], ['action', 'Open file'], ['action', 'Error']]));
  assert.equal(failed.steps, 0);
  assert.match(failed.markdown, /No matching retry/);
  assert.doesNotMatch(failed.markdown, /successfully/);
});

test('overlapping Codex calls attach each command and check to its own tool, not the last one', () => {
  const call = (call_id, cmd) => ({ type: 'function_call', name: 'exec_command', call_id, arguments: JSON.stringify({ cmd }) });
  const output = (call_id, output) => ({ type: 'function_call_output', call_id, output });
  const rows = [call('first', 'node --test broken'), call('second', 'npm test'), output('first', 'Error: missing module'),
    output('second', '1 test passed'), call('third', 'npm run lint'), call('fourth', 'git status'),
    output('third', 'Wall time: 1 seconds\nProcess exited with code 2\nOutput:\nOMIT'), output('fourth', 'clean')];
  const events = codingEvents('codex', rows.map((payload, i) => ({ type: 'response_item', timestamp: new Date(10 + i).toISOString(), payload })));
  const model = recorded('codex', events.map(m => ({ ...m, task: 1, role: 'agent' })));
  assert.equal(agentTrace(model).steps.length, 4);
  const draft = skill(model);
  assert.deepEqual([draft.steps, draft.checks], [2, 2]);
  assert.match(draft.markdown, /Command: `npm test`[\s\S]*Command: `git status`[\s\S]*1 test passed[\s\S]*`clean`[\s\S]*missing module/);
  assert.doesNotMatch(draft.markdown, /broken|npm run lint|keeps the retry|OMIT|[a-f0-9]{24}/);
});

test('Aside: untitled bash, separate title, late refusal and previous file read stay distinct', () => {
  const tool = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
  const result = (toolCallId, text, isError = false) => ({ role: 'toolResult', toolCallId, toolName: 'bash', content: [{ type: 'text', text }], isError });
  const messages = [{ role: 'assistant', content: [tool('read', 'read_file', { path: 'src/main.js' }),
    tool('a', 'bash', { command: 'npm test' }), tool('b', 'bash', { command: 'npm run old', title: 'Run the old script' })] },
  result('b', 'Permission denied', true), result('a', 'Passed today')];
  const rows = messages.flatMap((message, i) => detailMessages({ kind: 'message', body: JSON.stringify({ message }) }, 10 + i, 1, 10 + i, true, true));
  const model = recorded('aside', rows);
  assert.equal(agentTrace(model).steps.length, 3);
  const draft = skill(model);
  assert.deepEqual([draft.steps, draft.checks], [2, 1]);
  assert.match(draft.markdown, /1\. Read `src\/main\.js`[\s\S]*2\. Run the tests[\s\S]*Command: `npm test`[\s\S]*Passed today[\s\S]*Pitfalls[\s\S]*Refused/);
  assert.doesNotMatch(draft.markdown, /npm run old|Permission denied/);
});

test('a legacy recording without unique links warns rather than dropping either overlapping command', () => {
  const draft = skill(chat([['command', 'npm test'], ['command', 'git status'], ['output', 'Error: missing data'],
    ['output', 'all passed'], ['instruction', 'Continue']]));
  assert.equal(draft.steps, 2);
  assert.equal(draft.checks, 0);
  assert.match(draft.markdown, /could not be matched/);
});

test('explicit successful exits take precedence over a logged error line', () => {
  const output = 'Running checks…\nError: expected failure logged\n1 test passed';
  const rows = [
    { type: 'function_call', call_id: 'first', name: 'exec_command', arguments: '{"cmd":"npm test"}' },
    { type: 'function_call_output', call_id: 'first', output: 'Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n' + output },
    { type: 'function_call', call_id: 'second', name: 'exec_command', arguments: '{"cmd":"npm run smoke"}' },
    { type: 'function_call_output', call_id: 'second', output },
    { type: 'exec_command_end', call_id: 'second', exit_code: 0 },
  ];
  const events = codingEvents('codex', rows.map((payload, i) => ({
    type: payload.type === 'exec_command_end' ? 'event_msg' : 'response_item', timestamp: new Date(10 + i).toISOString(), payload,
  })));
  const draft = skill(recorded('codex', events.map(m => ({ ...m, task: 1, role: 'agent' }))));
  assert.deepEqual([draft.steps, draft.checks], [2, 2]);
  assert.match(draft.markdown, /npm test[\s\S]*npm run smoke[\s\S]*1 test passed/);
  assert.doesNotMatch(draft.markdown, /Pitfalls/);
});

test('an older Aside failure after its terminal output removes that attempt and its check', () => {
  const run = { tool: 'bash' };
  const draft = skill(chat([['action', 'Read the report', 1, run], ['command', 'cat old'],
    ['output', 'cat: old: No such file or directory'], ['action', 'Error'],
    ['action', 'Read the report', 1, run], ['command', 'cat new'], ['output', 'Complete']]));
  assert.deepEqual([draft.steps, draft.checks], [1, 1]);
  assert.match(draft.markdown, /cat new[\s\S]*Complete[\s\S]*keeps the retry/);
  assert.doesNotMatch(draft.markdown, /cat old|No such file|could not be matched/);
});

test('a legacy output does not reclaim the next error after another tool intervened', () => {
  const draft = skill(chat([['action', 'Verify', 1, { tool: 'bash' }], ['command', 'npm test'],
    ['action', 'Check widget', 1, { tool: 'repl' }], ['output', '1 test passed'], ['action', 'Error']]));
  assert.deepEqual([draft.steps, draft.checks], [2, 1]);
  assert.match(draft.markdown, /npm test[\s\S]*Check widget[\s\S]*1 test passed[\s\S]*could not be matched/);
  assert.doesNotMatch(draft.markdown, /an attempt failed/);
});

test('terminal text keeps shell whitespace, quotes and line boundaries through protection and failure detection', () => {
  const draft = skill(chat([['command', 'npm ci\nnpm test'], ['output', 'Running checks…\n   Error: missing package'],
    ['command', 'npm ci\nnpm test -- "a  b"'], ['output', 'Verified SecretBrand\n1 test passed'],
    ['command', 'echo "```"\n  echo "**keep**"']]), { opts: { terms: ['SecretBrand'] } });
  assert.deepEqual([draft.steps, draft.checks], [2, 1]);
  assert.match(draft.markdown, /Command:\n     ```\n     npm ci\n     npm test -- "a  b"\n     ```/);
  assert.match(draft.markdown, /Command:\n     ````\n     echo "```"\n       echo "\*\*keep\*\*"\n     ````/);
  assert.match(draft.markdown, /Verified .*\n  1 test passed[\s\S]*## Pitfalls[\s\S]*missing package/);
  assert.doesNotMatch(draft.markdown, /SecretBrand|npm ci npm test/);
});

test('typed tags, user terms, private pages, addresses, paths and absent detector fail closed across text, filenames and metadata', () => {
  const key = D.newTypedKey(), h = D.typedHashes(key, 'secrettyped');
  const model = buildSession(traceFixture());
  model.session.typed = { h };
  model.traceRows[0].text = 'Check secrettyped and HiddenBrand for test@example.com using /home/OMIT/private';
  model.traceRows.push({ ts: model.end, role: 'agent', intent: 'action', text: 'Read data', trace: { tool: 'Read', sources: [
    { kind: 'page', value: 'https://public.example/secret%74yped?token=OMIT' }, { kind: 'search', value: 'HiddenBrand secrettyped' },
  ] } });
  assert.throws(() => skill(model), /typed-text/);
  const opts = { typed: { key, h: new Set(h) }, terms: ['HiddenBrand'] };
  const result = skill(model, { opts, isPrivate: url => url?.startsWith('https://atlas.example') });
  assert.doesNotMatch(JSON.stringify(result), /secrettyped|secret%74yped|HiddenBrand|test@example|OMIT|Show moons|atlas\.example\/mars/i);
  assert.match(result.markdown, /Click an item/);
  assert.throws(() => skill(model, { D: null, opts }), /protection/);
  model.session.typed.overflow = true;
  assert.throws(() => skill(model, { opts }), /exceeded/);
});

test('failed pages and repeated errors are pitfalls; a plan is not proof of execution', () => {
  const fixture = traceFixture();
  fixture.steps.push({ ts: fixture.session.startedAt + 1600, tabId: 41, kind: 'loaderror', status: 503 });
  const draft = skill(buildSession(fixture));
  assert.match(draft.markdown, /## Pitfalls[\s\S]*venus.*HTTP 503/);
  assert.doesNotMatch(draft.markdown, /Click Show moons on `https:\/\/atlas.example\/venus`/);
  const repeated = skill(chat([['command', 'node --test old'], ['output', 'Error: failed'],
    ['command', 'node --test current'], ['output', 'Error: failed again'],
    ['command', 'node --test'], ['output', '0 tests failed.']]));
  assert.equal(repeated.steps, 1);
  assert.equal(repeated.checks, 1);
  assert.equal(repeated.markdown.match(/an attempt failed/g).length, 1);
  assert.match(repeated.markdown, /keeps the retry/);
  const plan = skill(chat([['plan', 'Verify the report']]));
  assert.equal(plan.steps, 0);
  assert.equal(plan.checks, 0);
  assert.match(plan.markdown, /not a verified action: Verify the report/);
});

test('steps alone, hidden chat, a selected range and a request without evidence never invent a result', () => {
  const m = buildSession(traceFixture());
  m.session.chatHidden = true;
  const all = skill(m);
  assert.doesNotMatch(all.markdown, /Check the moon counts|SKILL\.md|echo 2|web_search|Recorded reply/);
  assert.match(all.markdown, /No request was recorded/);
  const result = skill({ ...m, chat: [] }, { range: { from: m.start + 9000, to: m.end } });
  assert.equal(result.steps, 2);
  assert.doesNotMatch(result.markdown, /venus/i);
  assert.match(result.markdown, /No result was recorded/);
  const one = skill(chat([['instruction', 'Inspect the result.']]));
  assert.match(one.markdown, /No repeatable actions/);
  assert.throws(() => skill(chat([])), /No visible/);
});

test('CLI/MCP skill honors existing recording ownership, export consent, stopped state and no raw option', async () => {
  const { deps, db } = fakeDeps({ buildSkill: async () => skill(buildSession(traceFixture())) });
  const session = db.sessions.get('s1000');
  const router = createRouter(deps);
  const cmd = toRequest(['skill', 's1000']);
  assert.equal(cmd.cmd, 'recording.skill');
  const request = args => router.handle({ v: 1, id: 1, cmd: cmd.cmd, args: { ...cmd.args, ...args } }, { via: 'native' });
  assert.equal((await request({ raw: true })).error.code, 'bad_request');
  db.agent.allowExport = false;
  assert.equal((await request()).error.code, 'forbidden');
  db.agent.allowExport = true;
  session.startedBy = { callerKey: 'private' };
  assert.equal((await request()).error.code, 'not_found');
  assert.equal((await request({ sessionKey: 'private' })).result.redacted, true);
  session.endedAt = null;
  assert.equal((await request({ sessionKey: 'private' })).error.code, 'conflict');
});

test('saving writes exactly one private skill file, does not replace edits or accept a different path', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-'));
  const prior = process.env.OFFVIEW_EXPORT_DIR;
  process.env.OFFVIEW_EXPORT_DIR = path.join(fs.realpathSync.native(home), 'exports');
  t.after(() => {
    if (prior === undefined) delete process.env.OFFVIEW_EXPORT_DIR;
    else process.env.OFFVIEW_EXPORT_DIR = prior;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const draft = skill(buildSession(traceFixture()));
  const result = await callTool('offview_skill', { id: 'sky-trace' }, { call: async () => draft });
  assert.ok(!result.isError, result.content[0].text);
  const { file, folder, name } = JSON.parse(result.content[0].text);
  assert.equal(file, path.join(process.env.OFFVIEW_EXPORT_DIR, name, 'SKILL.md'));
  assert.deepEqual(fs.readdirSync(folder), ['SKILL.md']);
  assert.equal(fs.readFileSync(file, 'utf8'), draft.markdown);
  assert.equal(saveSkill(draft).file, file);
  fs.writeFileSync(file, 'My edits');
  assert.throws(() => saveSkill(draft), /already exists/);
  assert.throws(() => saveSkill({ ...draft, name: '../other' }), /Invalid/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'My edits');
});
