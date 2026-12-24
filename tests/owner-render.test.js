import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { ownerExports } from '../extension/agent/owner-render.js';
import { validateRequest } from '../extension/agent/protocol.js';
import { callTool } from '../agent/mcp.mjs';
import { toRequest } from '../agent/offview.mjs';

test('only the no-export alias extends Stop JSON, including MCP; task keys and invalid options still fail validation', async () => {
  const args = { id: 's123', sessionKey: 'task', export: 'none' };
  const expected = { ...args, export: { video: false, sop: false } };
  assert.deepEqual(validateRequest({ cmd: 'stop', args }).args, expected);
  assert.deepEqual(toRequest(['stop', '--export', 'none']).args.export, expected.export);
  const calls = [];
  await callTool('offview_stop', args, { call(cmd, values) { calls.push([cmd, values]); return {}; } });
  assert.deepEqual(calls, [['stop', expected]]);
  for (const invalid of [{ export: 'video' }, { export: 'none,sop' }, { sessionKey: ':local-export' }, { owner: true }]) {
    assert.equal(validateRequest({ cmd: 'stop', args: { ...args, ...invalid } }).ok, false);
  }
  for (const cmd of ['owner.render', 'owner.status']) assert.equal(validateRequest({ cmd, args: {} }).ok, false);
  assert.equal(validateRequest({ cmd: 'media.render', args: { ownerRender: true } }).ok, false);
});

function fixture() {
  const runtime = { id: 'test', getURL: path => 'extension://' + path };
  const browser = { runtime, tabs: { async create({ active }) { assert.equal(active, false); return { id: 7 }; } } };
  const s = { id: 's123', startedBy: { keyed: true }, endedAt: 1000, sourceRevision: 'original' };
  const rendered = [];
  const api = ownerExports({ browser, settings: async () => ({ enabled: true, allowExport: true }),
    media: { stops: () => 0 }, getSession: async () => s, render: async session => { rendered.push(session.id); } });
  const send = (args, client = 'cli') => api.handle({ cmd: 'owner.render', args, client });
  const prompt = async (sender = {}) => {
    const port = {
      name: 'owner-export', sender: { id: runtime.id, frameId: 0, url: runtime.getURL('owner-export.html'), tab: { id: 7 }, ...sender },
      disconnect() { port.closed = true; }, postMessage(data) { port.data = data; },
      onDisconnect: { addListener(fn) { port.close = fn; } }, onMessage: { addListener(fn) { port.answer = fn; } },
    };
    await api.connect(port);
    return port;
  };
  return { api, s, rendered, send, prompt };
}

test('approval is one exact browser tab, not a client label, an agent page, another tab or a subframe', async () => {
  const { send, prompt, rendered } = fixture();
  const ids = ['s123'];
  assert.equal((await send({ ids }, 'mcp')).error.code, 'forbidden');
  for (const invalid of [{ ids: [] }, { ids: ['latest'] }, { ids: ['s123', 's123'] }, { ids, sessionKey: 'other' }, { ids, includeScreens: true }]) {
    assert.equal((await send(invalid)).error.code, 'bad_request');
  }
  const answer = send({ ids });
  await turn();
  for (const bad of [{ url: 'extension://agent.html' }, { frameId: 5 }, { tab: { id: 8 } }, { id: 'other' }]) {
    assert.equal((await prompt(bad)).closed, true);
  }
  const page = await prompt();
  assert.deepEqual(page.data, { ids });
  assert.equal((await send({ ids })).error.code, 'conflict');
  page.close();
  page.answer({ approve: true });
  assert.equal((await answer).error.code, 'forbidden');
  assert.deepEqual(rendered, []);
});

test('changed revisions, revocation, and stale decisions cannot release an owner export', async () => {
  const { api, s, send, prompt, rendered } = fixture();
  const ids = ['s123'];
  const first = send({ ids });
  await turn();
  const page = await prompt();
  s.sourceRevision = 'changed';
  page.answer({ approve: true });
  const { batch } = (await first).result;
  await turn();
  const status = batch => api.handle({ client: 'cli', cmd: 'owner.status', args: { batch } });
  assert.equal((await status('unknown')).error.code, 'not_found');
  assert.equal((await status(batch)).result.results[0].error.code, 'conflict');
  const next = send({ ids });
  await turn();
  page.answer({ approve: true });
  api.cancel();
  assert.equal((await next).error.code, 'forbidden');
  assert.equal((await status(batch)).error.code, 'not_found');
  assert.deepEqual(rendered, []);
});
