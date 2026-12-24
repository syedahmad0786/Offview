import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { cloud } from '../agent/cloud.mjs';
import { ensureToken } from '../agent/paths.mjs';
import { toolList } from '../agent/mcp.mjs';
import { cloudMessage } from '../extension/agent/cloud.js';

test('cloud is off by default, and pairing, preview and confirmation are separate actions', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-cloud-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'bridge');
  ensureToken(dir);
  const browser = { dir, browser: true };
  const endpoint = 'https://worker.example.invalid';
  const code = randomBytes(16).toString('hex');
  const token = randomBytes(32).toString('hex');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options.method]);
    assert.equal(options.redirect, 'error');
    if (url.endsWith('/pair')) return Response.json({ token });
    return new Response('private response', { status: 403 });
  });
  assert.equal(toolList(dir).some(t => t.name.startsWith('offview_cloud_')), false);
  for (const op of ['upload', 'list', 'delete', 'get', 'link']) await assert.rejects(cloud(op, {}, { dir }), /Pair this device/);
  assert.equal((await cloud('status', {}, browser)).origin, null);
  await assert.rejects(cloud('pair', { endpoint: 'http://unsafe.invalid', code }, browser));
  assert.deepEqual(calls, []);
  assert.deepEqual(await cloud('pair', { endpoint, code }, browser), { origin: endpoint, render: true });
  calls.length = 0;
  assert.deepEqual(await cloud('status', {}, browser), { origin: endpoint, render: true });
  const video = path.join(root, 'test.mp4');
  fs.writeFileSync(video, '0000ftypMP4-test');
  fs.writeFileSync(path.join(root, 'test.json'), JSON.stringify({ format: 'offview-video', frames: 30, durationMs: 1000, fps: 30, recording: 'local-id' }));
  const { confirm } = await cloud('upload', { video }, { dir });
  await assert.rejects(cloud('upload', { video, confirm }, { dir, mcp: true }), /media folder/);
  await assert.rejects(cloud('begin', { origin: 'https://elsewhere.invalid' }, browser), /destination changed/);
  await assert.rejects(cloud('delete', { id: '123' }, { dir }));
  assert.equal(toolList(dir).filter(t => t.name.startsWith('offview_cloud_')).length, 8);
  fs.appendFileSync(video, 'changed');
  await assert.rejects(cloud('upload', { video, confirm }, { dir }), /Review/);
  assert.deepEqual(calls, []);
  const next = await cloud('upload', { video }, { dir });
  await assert.rejects(cloud('upload', { video, confirm: next.confirm }, { dir }), /fresh link/);
  assert.deepEqual(calls, [[endpoint + '/videos', 'POST']]);
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(dir, 'cloud.json'), 0o644);
    await assert.rejects(cloud('list', {}, { dir }), /owner-only/);
    assert.equal(calls.length, 1);
    fs.chmodSync(path.join(dir, 'cloud.json'), 0o600);
  }
  assert.deepEqual(await cloud('disconnect', {}, browser), { origin: null, revoked: false });
  await assert.rejects(cloud('list', {}, { dir }), /Pair this device/);
  assert.equal(calls.length, 2);
});

test('recorded pages, frames and agent messages cannot pair or upload via the browser', async () => {
  const runtime = { id: 'offview', getURL: name => 'chrome-extension://offview/' + name };
  const bridge = { connected: () => true, asideRequest: async () => ({ result: 'accepted' }) };
  const call = (page, op, frameId = 0) => cloudMessage({ op }, { id: runtime.id, url: runtime.getURL(page), frameId }, bridge, runtime);
  assert.equal(await call('settings.html#cloud', 'pair'), 'accepted');
  assert.equal(await call('viewer.html?session=test', 'begin'), 'accepted');
  assert.ok((await call('viewer.html', 'pair')).error);
  assert.ok((await call('settings.html', 'begin')).error);
  assert.ok((await call('settings.html', 'pair', 1)).error);
  assert.ok((await call('agent.html', 'begin')).error);
  assert.ok((await cloudMessage({ op: 'begin' }, { id: runtime.id, frameId: 0, url: 'https://example.com/viewer.html' }, bridge, runtime)).error);
});
