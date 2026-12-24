import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { callToken } from '../../agent/task-text.mjs';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

if (process.platform === 'win32') process.exit(0);
const home = await mkdtemp(path.join(os.tmpdir(), 'offview-intro-'));
Object.assign(process.env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  OFFVIEW_AGENT_DIR: path.join(home, 'bridge'), OFFVIEW_ASIDE_DB: path.join(home, 'bayside.sqlite') });
const db = new DatabaseSync(process.env.OFFVIEW_ASIDE_DB), state = new DatabaseSync(path.join(home, 'state.db'));
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
state.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, parent_id TEXT, trigger TEXT)');
state.exec('CREATE TABLE session_tabs(id TEXT PRIMARY KEY, session_id TEXT, target_id TEXT, url TEXT)');
const add = db.prepare('INSERT INTO bayside_events VALUES(?,?,?,?,?)');
let seq = 0;
const event = (session, at, kind, message) => add.run(session, ++seq, at, kind, JSON.stringify({ message }));
const say = (session, at, content, model) => event(session, at, 'message', { role: 'assistant', content, model });
const root = 'ReportParent', branches = [
  ['HelperNorth', 'claude-code/claude-sonnet-5-5', 'North offer'],
  ['HelperSouth', 'openai-codex/gpt-6.2-sol', 'South offer'],
];
const rig = await createRig();
const url = name => new URL('/' + name, rig.worker.url()).href;
try {
  execFileSync(process.execPath, ['agent/offview.mjs', 'install', '--profile-dir', rig.profile, '--agents', 'none']);
  await rig.restart();
  await rig.send({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } });
  await waitFor(() => rig.control.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'connected bridge');
  const agent = await rig.browser.newPage();
  await agent.goto(url('agent.html'));
  const sessionKey = randomUUID();
  const call = async (cmd, args) => {
    const reply = await agent.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, { sessionKey, ...args }]);
    assert.ok(reply.ok, reply.error?.message);
    return reply.result;
  };
  const { sessionId, startedAt: start } = await call('start', { asideTask: root, screen: 'off' });
  const at = start + 100;
  event(root, start - 400, 'input', { role: 'user', content: 'Record this comparison.' });
  event(root, start - 300, 'turnStart');
  for (let i = 0; i < 22; i++) say(root, start - 100 + i, i < 20 ? `Preparing comparison ${i}` : 'OMIT-clipped');
  say(root, at, branches.map(([id, model]) => ({ type: 'toolCall', id: 'launch-' + id, name: 'subagent',
    arguments: { action: 'spawn', model, prompt: 'OMIT-prompt' } })));
  for (const [id, model, label] of branches) {
    state.prepare('INSERT INTO sessions VALUES(?,?,?)').run(id, root, JSON.stringify({ type: 'subagent', toolCallId: 'launch-' + id }));
    const stream = `${root}/${id}`;
    event(stream, at, 'input', { role: 'user', content: 'OMIT-instruction' });
    say(stream, at + 30, [{ type: 'toolCall', name: 'repl', id: 'check', arguments: { title: label, code: 'OMIT-code' } }], model);
    say(stream, at + 90, label + ' checked.', model);
    say(`OtherTask/${id}`, at + 120, 'OMIT-unrelated', model);
  }
  say(root, at + 180, 'Result: Both offers checked.');
  await sleep(400);
  const stopped = await call('stop', { id: sessionId, export: { video: false, sop: false } });
  assert.ok(stopped.saved);
  assert.match(stopped.recordingAlert, /^No page is in this recording/); // the task opened no tab
  const end = stopped.recordingSummary.endedAt;
  say(root, end + 10, 'Saved the comparison.');
  say(`${root}/${branches[1][0]}`, end + 20, 'OMIT-late');
  event(root, end + 30, 'turnEnd');
  const rows = async () => (await rig.data(sessionId)).rows.steps.filter(s => s.kind === 'chat');
  await waitFor(async () => (await rows()).some(r => r.text === 'Saved the comparison.'), 'parent closing turn', 20000);
  const checked = await call('recording.get', { id: sessionId, steps: false });
  assert.equal(checked.recordingAlert, undefined);
  await rig.restart();
  const stored = await rows();
  assert.ok(stored.some(r => r.opening && r.role === 'person' && r.text === 'Record this comparison.' && r.ts === start));
  assert.equal(stored.filter(r => r.actor).length, 4);
  assert.doesNotMatch(JSON.stringify(stored), /OMIT|HelperNorth|HelperSouth|launch-|ReportParent/);
  const studio = await rig.browser.newPage();
  await studio.setViewportSize({ width: 1440, height: 900 });
  await studio.goto(url('viewer.html?session=' + sessionId));
  await studio.click('#insTabTrace');
  const trace = studio.locator('#insTrace');
  const filter = trace.locator('[data-agent-filter]');
  await filter.waitFor();
  assert.deepEqual(await studio.locator('.tl-lab.chat-row').allTextContents(), ['Main agent', 'Subagent 1', 'Subagent 2']);
  await studio.locator('#convList').getByText('Record this comparison.', { exact: true }).waitFor({ state: 'visible', timeout: 5000 });
  if (process.argv[2]) await studio.screenshot({ path: path.join(process.argv[2], 'opening.png') });
  for (const [i, [id, model, label]] of branches.entries()) {
    const lane = stored.filter(r => r.task === i + 2);
    assert.equal(lane.length, 2);
    for (const row of lane) {
      assert.deepEqual(row.actor, { id: i + 2, parentId: 1, kind: 'aside', call: callToken('launch-' + id) });
      assert.equal(row.trace.usage.model, model);
    }
    await filter.selectOption(String(i + 2));
    await trace.getByText(label, { exact: true }).first().waitFor({ timeout: 5000 });
    const text = await trace.innerText();
    assert.ok(text.includes(model));
    assert.ok(!text.includes(branches[1 - i][1]));
    if (process.argv[2]) await studio.screenshot({ path: path.join(process.argv[2], `helper-${i + 1}.png`) });
  }
  console.log('PASS 22 introduction events, two simultaneous signed-format fixture branches, parent tail, 4/4 stored actor rows and both isolated model filters after restart.');
} finally {
  await rig.close();
  db.close();
  state.close();
  await rm(home, { recursive: true, force: true });
}
