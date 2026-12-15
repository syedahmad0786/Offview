import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toRequest } from '../agent/offview.mjs';
import { toolList } from '../agent/mcp.mjs';
import { createRouter } from '../extension/agent/router.js';
import { fakeDeps } from './agent-fakes.mjs';
import { mergeConsent } from '../extension/agent/consent.js';
import { installScreen, screenCommand, startShare } from '../extension/screen/sw-screen.js';

test('native video needs its own switch and survives unrelated consent changes', () => {
  const original = mergeConsent({}, { enabled: true, asideChat: true });
  assert.equal(original.windowVideo, undefined);
  const enabled = mergeConsent(original, { windowVideo: true });
  assert.equal(mergeConsent(enabled, { allowFrames: false }).windowVideo, true);
  assert.equal(mergeConsent(enabled, { windowVideo: false }).windowVideo, false);
});

test('agent starts default to off, and neither Start nor Open can silently reuse a different screen choice', async () => {
  const { deps, db } = fakeDeps();
  const receipt = { frames: 0, state: 'unavailable', apps: [] };
  deps.windowCapture = async () => receipt;
  const router = createRouter(deps);
  const run = (cmd, args) => router.handle({ id: 1, v: 1, cmd, args, agent: 'aside' }, { via: 'page', callerTab: { id: 11, windowId: 1 } });
  const sessionKey = 'choice';
  const open = { sessionKey, url: 'https://example.org/', start: true };
  assert.deepEqual(toRequest(['start', '--screen', 'off']).args, { screen: 'off' });
  assert.deepEqual(toRequest(['takeover', 'Calculator', '--share']).args, { app: 'Calculator', share: true });
  assert.deepEqual(toolList().find(t => t.name === 'offview_start').inputSchema.properties.screen.enum, ['off', 'window', 'app']);
  assert.equal((await run('start', { sessionKey, screen: 'monitor' })).ok, false);
  assert.equal((await run('start', { sessionKey })).result.screen, 'off');
  assert.equal((await run('open', { ...open, screen: 'window' })).error.code, 'conflict');
  assert.equal(db.openedTabs.length, 0);
  await run('stop', { sessionKey });
  assert.equal((await run('open', { ...open, screen: 'window' })).ok, true);
  assert.equal((await run('status', { sessionKey })).result.windowCapture.state, 'unavailable');
  assert.equal((await run('start', { sessionKey, screen: 'window' })).result.reused, true);
  assert.equal((await run('start', { sessionKey })).error.code, 'conflict');
  assert.equal((await run('open', { ...open, screen: 'off' })).error.code, 'conflict');
  assert.equal(db.openedTabs.length, 1);
  assert.deepEqual((await run('stop', { sessionKey })).result.windowCapture, receipt);
});

test('armed and late personal shares stay personal even beside a window request', async t => {
  const original = globalThis.chrome;
  t.after(() => { globalThis.chrome = original; });
  const calls = [];
  globalThis.chrome = {
    runtime: { getURL: s => s, sendMessage: async m => { calls.push(m.share); return { armed: true }; } },
    tabs: {}, windows: { getAll: async () => [] }, storage: { onChanged: { addListener() {} } },
  };
  const live = [{ sessionId: 'personal' }, { sessionId: 'old', via: 'agent' },
    ...['off', 'window', 'app'].map(screen => ({ sessionId: screen, startedBy: { screen } }))];
  installScreen({ active: () => live });
  await startShare({ ...live[2], capture: { windowId: 5 } });
  await startShare(live[3]);
  assert.ok(!calls.includes('start'));
  const grant = await screenCommand({ cmd: 'screen.granted' }, { url: 'screen/share.html' });
  assert.deepEqual(grant.sessions.map(s => s.sessionId), ['personal']);
});

test('CLI, MCP and the agent page name a desktop app and operate only on a live owned recording', async () => {
  const { deps } = fakeDeps();
  const calls = [];
  deps.takeover = async request => { calls.push(request); return request.release ? 'released' : 'requested'; };
  const router = createRouter(deps);
  const run = (cmd, args, via = 'native') => router.handle({ id: 1, v: 1, cmd, args, agent: 'aside' }, { via });
  const app = 'Local fixture';
  const cli = toRequest(['takeover', app, '--release']);
  assert.equal(cli.cmd, 'takeover');
  assert.deepEqual(cli.args, { app, release: true });
  assert.deepEqual(toolList().find(t => t.name === 'offview_takeover').inputSchema.required, ['app']);
  const sessionKey = 'first';
  const { sessionId: id } = (await run('start', { sessionKey })).result;
  assert.equal((await run('takeover', { id, sessionKey: 'second', app })).ok, false);
  assert.equal((await run('takeover', { sessionKey, app: ' ' })).ok, false);
  assert.equal((await run('takeover', { sessionKey, app }, 'page')).result.sharing, 'requested');
  assert.equal((await run(cli.cmd, { sessionKey, ...cli.args })).result.sharing, 'released');
  await run('stop', { sessionKey });
  assert.equal((await run('takeover', { sessionKey, app })).ok, false);
  assert.deepEqual(calls.map(r => [r.sessionId, r.name, r.release]), [[id, app, false], [id, app, true]]);
});
