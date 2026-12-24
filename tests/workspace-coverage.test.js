import test from 'node:test';
import assert from 'node:assert/strict';
import { configureAgent } from '../agent/install-agents.mjs';
import { toolList } from '../agent/mcp.mjs';
import { toRequest } from '../agent/offview.mjs';
import { recordingResult } from '../extension/agent/recording-alert.js';
import { createRouter } from '../extension/agent/router.js';
import { modelWindowReceipt, windowReceipt, workspaceNotice } from '../extension/core/window-coverage.js';
import { fakeDeps } from './agent-fakes.mjs';
import { opened } from './e2e/aside-addresses.mjs';

test('installed task instructions request the task window and keep explicit pages only', async () => {
  const skill = configureAgent('aside', null, null);
  assert.match(skill, /Only when it prints `"recording":true`, say once: “Offview is recording this task: its pages, this chat, and this window if window video is on\.”/);
  const page = /^chrome-extension:\/\/olplfnonafpagchbloonfimafnjienhj\/agent\.html\?agent=aside&key=([a-z0-9]{32})&cmd=(.+)$/;
  const asked = async session => (await opened(session)).map(address => address.match(page).slice(1));
  const [[key, start], [sameKey, stop]] = await asked({ id: 'taskMAIN01' });
  assert.deepEqual([start, stop, sameKey], ['start&asideTask=taskMAIN01&screen=window&workspace=true', 'stop&export=none', key]);
  for (const none of [undefined, null, {}, { id: null }, { id: '' }]) assert.equal((await asked(none))[0][1], 'choose-task&screen=window&workspace=true', 'without a task ID the person chooses');
  assert.match(skill, /If it prints `"waiting":true`, Aside gave no task ID\. Ask once/);
  assert.match(skill, /A tab that was open before the start is not recorded/);
  assert.match(skill, /If only the window video is off or missing, say so in a few words, not as a fault/);
  assert.doesNotMatch(skill, /start&scope=tabs|tabs\.add|screen=off&workspace=true/);
  assert.match(skill, /Do not start a second time/);
  assert.equal(toolList().find(t => t.name === 'offview_start').inputSchema.properties.workspace.type, 'boolean');
  assert.deepEqual(toRequest(['record', '--workspace', 'Task']).args, { name: 'Task', workspace: true,
    screen: 'off', autopilot: { exportVideo: false, exportSop: false } });
});

test('no warning is shown just because window video was not asked for, from the agent page or the command line', async () => {
  for (const via of ['page', 'native']) {
    const { deps, db } = fakeDeps();
    const router = createRouter(deps);
    const args = { sessionKey: 'owner', workspace: true, screen: 'off' };
    const run = (cmd, args) => router.handle({ cmd, args, agent: 'aside' }, { via, callerTab: { id: 11, windowId: 1 } });
    const { result } = await run('start', args);
    assert.equal(result.windowRequest, via === 'page' ? 'not_requested' : undefined);
    assert.equal(result.workspaceCoverage, 'pages');
    for (const cmd of ['start', 'status', 'stop']) assert.equal(recordingResult(cmd, args, result).recordingAlert, undefined);
    assert.equal((await run('start', { ...args, screen: 'window' })).ok, false);
    assert.equal(db.live.size, 1);
  }
});

test('workspace intent cannot name a window, broaden scope, replace a running choice or change owners', async () => {
  const { deps, db } = fakeDeps();
  const router = createRouter(deps);
  const run = (cmd, args) => router.handle({ cmd, args, agent: 'aside' }, { via: 'page', callerTab: { id: 11, windowId: 1 } });
  const key = { sessionKey: 'owner' }, request = { ...key, workspace: true, screen: 'off' };
  const open = { ...request, url: 'https://example.org/', start: true };
  for (const extra of [{ screen: 'app' }, { screen: 'window', windowId: 1 }, { screen: 'window', scope: 'window' }, { follow: ['example.org'] }, { scope: 'all' }, { sessionKey: undefined }]) {
    assert.equal((await run('start', { ...request, ...extra })).error.code, 'bad_request');
  }
  for (const ctx of [{ via: 'bridge' }, { via: 'message' }, { via: 'page' }]) {
    assert.equal((await router.handle({ cmd: 'start', args: { ...request, screen: 'window' }, agent: 'aside' }, ctx)).error.code, 'bad_request');
  }
  assert.equal(db.live.size, 0);
  assert.equal(db.openedTabs.length, 0);
  const started = (await run('open', open)).result;
  assert.equal(started.workspaceCoverage, 'pages');
  assert.equal((await run('start', request)).result.reused, true);
  assert.equal((await run('start', key)).error.code, 'conflict');
  assert.equal((await run('open', { ...open, workspace: false })).error.code, 'conflict');
  assert.equal((await run('open', { ...key, url: open.url })).result.workspaceCoverage, 'pages');
  const id = started.sessionId;
  assert.equal((await run('recording.get', { id, sessionKey: 'other' })).error.code, 'not_found');
  for (const cmd of ['status', 'stop', 'recording.get']) {
    const r = (await run(cmd, cmd === 'recording.get' ? { ...key, id } : key)).result;
    assert.equal(r.screen, 'off');
    assert.equal(r.windowCapture, undefined);
    assert.doesNotMatch(recordingResult(cmd, {}, r).recordingAlert || '', /workspace coverage|window/i);
  }
  assert.equal((await run('start', key)).result.workspaceCoverage, undefined);
  assert.equal((await run('start', request)).error.code, 'conflict');
});

test('from the agent page a workspace task may film its own window, and its receipt replaces the blanket warning only with frames', async () => {
  const lane = { source: 'session-share', native: true, surface: 'window', state: 'live', frames: 3, firstFrameAt: 5100, lastFrameAt: 5400 };
  const request = { sessionKey: 'owner', workspace: true, screen: 'window' };
  for (const [name, lanes, missed, coverage, alert] of [
    ['recorded', [lane], null, 'window', null],
    ['gap', [{ ...lane, gaps: [{ from: 5200, to: 5300, reason: 'minimized' }] }], null, 'partial', /1 minimized gap, 0\.1 s without video/],
    ['setting off', [], 'off', 'partial', /Partial workspace coverage.*Window video is off in Settings/],
    ['no helper', [], 'helper', 'partial', /Partial workspace coverage.*helper was not connected/],
    ['no window', [], 'window', 'partial', /Partial workspace coverage.*could not be identified/],
  ]) {
    const { deps, db } = fakeDeps();
    let started;
    const start = deps.start;
    deps.start = async opts => { started = opts; return start(opts); };
    deps.windowCapture = async id => windowReceipt({ ...db.sessions.get(id), ...(missed && { windowMissed: missed }) }, lanes);
    const router = createRouter(deps);
    const run = (cmd, args) => router.handle({ cmd, args, agent: 'aside' }, { via: 'page', callerTab: { id: 11, windowId: 1 } });
    const opened = (await run('open', { ...request, url: 'https://example.org/', start: true })).result;
    assert.deepEqual([started.startedBy.screen, started.startedBy.workspace, started.callerTab.windowId, started.windowId], ['window', true, 1, undefined], name);
    assert.equal(opened.screen, 'window');
    assert.equal(opened.workspaceCoverage, coverage, name);
    assert.equal((await run('start', { ...request, screen: 'off' })).error.code, 'conflict');
    const health = (await run('health', { sessionKey: 'owner', check: 'pages' })).result;
    assert.equal(health.problems?.some(p => p.code.startsWith('window_')) || false, name === 'gap', name);
    for (const cmd of ['status', 'stop']) {
      const r = (await run(cmd, { sessionKey: 'owner' })).result;
      assert.equal(r.windowCapture.reason, missed || undefined);
      const text = recordingResult(cmd, {}, r).recordingAlert || '';
      if (alert) assert.match(text, alert, name); else assert.doesNotMatch(text, /workspace coverage|window/i, name);
    }
  }
});

test('Studio reports no missing window video when none was asked for, and a video that was asked for and missed is still said once', () => {
  for (const workspace of [true, undefined]) assert.equal(modelWindowReceipt({ session: { startedBy: { screen: 'off', workspace } }, tabs: [] }), null);
  const windowCapture = windowReceipt({ startedBy: { screen: 'window', workspace: true }, windowMissed: 'off' }, []);
  const health = recordingResult('health', {}, { workspaceCoverage: 'partial', windowCapture, state: 'ok', tabs: [] });
  for (const cmd of ['start', 'status']) {
    const r = recordingResult(cmd, {}, health);
    assert.match(r.recordingAlert, /No task page/);
    assert.equal(r.recordingAlert.split(workspaceNotice).length, 2);
  }
});
