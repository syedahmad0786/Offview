import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { cloud, RENDER_REVIEW } from '../agent/cloud.mjs';
import { cloudCli } from '../agent/cloud-commands.mjs';
import { ensureToken } from '../agent/paths.mjs';
import { callTool, toolList } from '../agent/mcp.mjs';
import { requestTimeoutMs } from '../agent/wire.mjs';
import { cloudCall, cloudMessage, cloudRenderRequest } from '../extension/agent/cloud.js';
import { AgentError } from '../extension/agent/protocol.js';
import { createRouter } from '../extension/agent/router.js';

const endpoint = 'https://worker.example.invalid';
const recording = 's1734567890123';

async function paired(t, respond) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-render-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'bridge');
  ensureToken(dir);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/pair')) return Response.json({ token: randomBytes(32).toString('hex') });
    calls.push({ route: url.slice(endpoint.length), method: options.method, body: options.body });
    assert.equal(options.redirect, 'error');
    return respond(url.slice(endpoint.length), options);
  });
  await cloud('pair', { endpoint, code: randomBytes(16).toString('hex') }, { dir, browser: true });
  return { dir, calls };
}

test('render browser ops use /renders, bind the destination and options, and check status replies', async t => {
  const id = randomUUID(), video = randomUUID();
  const { dir, calls } = await paired(t, (route, { method }) => {
    if (route === '/renders') return Response.json({ id, partSize: 8 * 1024 ** 2 });
    if (route === `/renders/${id}/1`) return Response.json({ partNumber: 1, etag: 'e1' });
    if (route === `/renders/${id}/finish`) return Response.json({ id, bytes: 3 });
    if (route === `/renders/${id}`) return Response.json({ id, state: method === 'DELETE' ? 'cancelled' : 'done', progress: 100, videos: [video],
      error: 'x'.repeat(500), metrics: { frames: 900, note: 'page text', 'bad key': 1 } });
    return new Response('nope', { status: 404 });
  });
  const browser = { dir, browser: true };
  const options = { mode: 'walkthrough', fps: 15 };
  for (const args of [{ origin: 'https://elsewhere.invalid', bytes: 3, options, confirmOriginal: true }, { origin: endpoint, bytes: 3, options },
    { origin: endpoint, bytes: 3, options: { mode: 'walkthrough', fps: 24 }, confirmOriginal: true }, { origin: endpoint, bytes: 0, options, confirmOriginal: true }]) {
    await assert.rejects(cloud('renderBegin', args, browser));
  }
  await assert.rejects(cloud('renderStatus', { origin: 'https://elsewhere.invalid', id }, browser), /destination/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await cloud('renderBegin', { origin: endpoint, bytes: 3, options: { ...options, extra: 1 }, confirmOriginal: true }, browser), { id, partSize: 8 * 1024 ** 2 });
  assert.deepEqual(JSON.parse(calls[0].body), { bytes: 3, options, confirmOriginal: true });
  assert.deepEqual(await cloud('renderPart', { origin: endpoint, id, number: 1, data: Buffer.from('abc').toString('base64') }, browser), { partNumber: 1, etag: 'e1' });
  assert.deepEqual(await cloud('renderFinish', { origin: endpoint, id, parts: [{ partNumber: 1, etag: 'e1' }], bytes: 3 }, browser), { id, bytes: 3 });
  const status = await cloud('renderStatus', { origin: endpoint, id }, browser);
  assert.deepEqual(status, { id, state: 'done', progress: 100, videos: [video], error: 'x'.repeat(300), metrics: { frames: 900 } });
  assert.equal((await cloud('renderCancel', { origin: endpoint, id }, browser)).state, 'cancelled');
  assert.deepEqual(calls.map(c => [c.method, c.route]), [['POST', '/renders'], ['PUT', `/renders/${id}/1`], ['POST', `/renders/${id}/finish`], ['GET', `/renders/${id}`], ['DELETE', `/renders/${id}`]]);
  assert.equal((await cloud('render_status', { id }, { dir })).state, 'done');
  await assert.rejects(cloud('render_cancel', { id }, { dir }), /permission/);
  assert.equal((await cloud('render_cancel', { id, confirm: true }, { dir })).state, 'cancelled');
});

test('a bad render status reply is refused', async t => {
  const id = randomUUID();
  const { dir } = await paired(t, () => Response.json({ id, state: 'exploded', progress: 5, videos: [] }));
  await assert.rejects(cloud('render_status', { id }, { dir }), /Unexpected render status/);
});

test('CLI and MCP render review first, then upload only with the approved confirmation', async t => {
  const { dir, calls } = await paired(t, () => new Response('none', { status: 500 }));
  const cloudId = randomUUID();
  const sent = [];
  const client = {
    dir,
    async call(cmd, args, opts) {
      sent.push({ cmd, args, timeoutMs: opts.timeoutMs });
      return args.confirm ? { id: cloudId, bytes: 1234 } : { origin: endpoint, bytes: 1234, confirm: 'c'.repeat(64), review: 'Recording from 10:00, 3 tabs.' };
    },
  };
  const review = await cloudCli(['render', recording], () => client);
  assert.equal(review.origin, endpoint);
  assert.ok(review.review.startsWith(RENDER_REVIEW));
  assert.match(review.review, /unblurred/);
  assert.match(review.review, /typed/);
  assert.match(review.review, /Window and screen video lanes are not uploaded/);
  assert.deepEqual([review.mode, review.fps, review.recording], ['walkthrough', 15, recording]);
  assert.deepEqual(sent[0], { cmd: 'cloud.render', args: { id: recording, mode: 'walkthrough', fps: 15 }, timeoutMs: 610000 });
  const done = await cloudCli(['render', recording, '--mode', 'full', '--fps', '30', '--confirm', 'c'.repeat(64)], () => client);
  assert.deepEqual(done, { render: cloudId, bytes: 1234, origin: endpoint, next: 'Check progress with render-status and this render ID.' });
  assert.deepEqual(sent[1].args, { id: recording, mode: 'full', fps: 30, confirm: 'c'.repeat(64) });
  for (const argv of [['render', 'latest'], ['render', recording, '--fps', '24'], ['render', recording, '--mode', 'raw'], ['render', recording, '--confirm', 'short'], ['render', recording, '--fps']]) {
    await assert.rejects(Promise.resolve().then(() => cloudCli(argv, () => client)));
  }
  assert.equal(sent.length, 2);
  const moved = { dir, call: async () => ({ origin: 'https://elsewhere.invalid', bytes: 1, confirm: 'c'.repeat(64) }) };
  await assert.rejects(cloud('render', { id: recording }, { dir, client: moved }), /destination changed/);
  assert.equal(calls.length, 0);

  const names = toolList(dir).map(x => x.name).filter(n => n.startsWith('offview_cloud_'));
  assert.deepEqual(names.slice(-3), ['offview_cloud_render', 'offview_cloud_render_status', 'offview_cloud_render_cancel']);
  const res = JSON.parse((await callTool('offview_cloud_render', { id: recording, fps: 30 }, client)).content[0].text);
  assert.equal(res.fps, 30);
  assert.equal(sent.at(-1).args.fps, 30);
  const bad = await callTool('offview_cloud_render', { id: recording, fps: 24 }, client);
  assert.equal(bad.isError, true);
  const refused = await callTool('offview_cloud_render', { id: recording }, { dir, call: async () => { throw Object.assign(new Error('Agent control is off in Offview'), { name: 'OffviewError' }); } });
  assert.match(refused.content[0].text, /Agent control is off/);
  assert.equal(requestTimeoutMs('cloud.render', {}), 600000);
  assert.equal(requestTimeoutMs('cloud.render', { confirm: 'x' }), 3600000);
});

test('the extension prepares and submits through the shared module and returns only plain review fields', async () => {
  const logs = [];
  const seen = [];
  const cloudRender = {
    async prepare(id, options) { seen.push(['prepare', id, options]); return { origin: endpoint, bytes: 99, confirm: 'k'.repeat(64), review: 'ok', revision: 7, dump: { events: ['typed secret'] } }; },
    async submit(id, options, confirm, { signal }) { seen.push(['submit', id, options, confirm, signal instanceof AbortSignal]); return { id: randomUUID(), bytes: 99, extra: 'x' }; },
  };
  const authorized = [];
  const deps = { settings: async () => ({ enabled: true }), cloudRender, authorize: async r => { authorized.push(r.args.id); }, approve: async () => true, signal: new AbortController().signal, log: (type, fields) => logs.push([type, fields]) };
  const req = (args, client = 'cli') => ({ id: 'r1', cmd: 'cloud.render', client, args: { id: recording, mode: 'walkthrough', fps: 15, ...args } });
  const prep = await cloudRenderRequest(req({}), deps);
  assert.deepEqual(prep.result, { origin: endpoint, bytes: 99, confirm: 'k'.repeat(64), review: 'ok', revision: 7 });
  const sub = await cloudRenderRequest(req({ confirm: 'k'.repeat(64) }, 'mcp'), deps);
  assert.deepEqual(Object.keys(sub.result), ['id', 'bytes']);
  assert.deepEqual(seen, [['prepare', recording, { mode: 'walkthrough', fps: 15 }], ['submit', recording, { mode: 'walkthrough', fps: 15 }, 'k'.repeat(64), true]]);
  for (const r of [req({ fps: 24 }), req({ id: 'latest' }), req({ extra: 1 }), req({}, null), req({ confirm: 'bad!' })]) assert.equal((await cloudRenderRequest(r, deps)).error.code, 'bad_request');
  assert.equal((await cloudRenderRequest(req({}), { ...deps, settings: async () => ({ enabled: false }) })).error.code, 'disabled');
  assert.equal((await cloudRenderRequest(req({}), { ...deps, cloudRender: null })).error.code, 'unavailable');
  assert.deepEqual(authorized, [recording, recording]);
  const refuse = async () => { throw new AgentError('forbidden', 'The person turned off "Agents can export".'); };
  assert.equal((await cloudRenderRequest(req({}), { ...deps, authorize: refuse })).error.code, 'forbidden');
  assert.equal((await cloudRenderRequest(req({ confirm: 'k'.repeat(64) }), { ...deps, authorize: refuse })).error.code, 'forbidden');
  assert.equal(seen.length, 2);
  let release;
  const slow = { ...cloudRender, submit: () => new Promise(r => { release = r; }) };
  const first = cloudRenderRequest(req({ confirm: 'k'.repeat(64) }), { ...deps, cloudRender: slow });
  assert.equal((await cloudRenderRequest(req({ confirm: 'k'.repeat(64) }), deps)).error.code, 'conflict');
  release({ id: randomUUID(), bytes: 1 });
  assert.equal((await first).ok, true);
  assert.equal(seen.length, 2);
  assert.ok(logs.every(([type, fields]) => type === 'cloud.render' && Object.keys(fields).join() === 'step,ok'));
  assert.doesNotMatch(JSON.stringify(logs), /s1734|https|kkkk/);
});

test('pages cannot reach render ops; the service worker helper can reach only render ops', async () => {
  const runtime = { id: 'offview', getURL: name => 'chrome-extension://offview/' + name };
  const requests = [];
  const bridge = { connected: () => true, asideRequest: async (r) => { requests.push(r); return { result: 'accepted' }; } };
  for (const page of ['settings.html', 'viewer.html', 'export.html', 'agent.html']) {
    for (const op of ['renderBegin', 'renderPart', 'renderFinish', 'renderStatus', 'renderCancel']) {
      assert.ok((await cloudMessage({ op }, { id: runtime.id, url: runtime.getURL(page), frameId: 0 }, bridge, runtime)).error);
    }
  }
  assert.equal(requests.length, 0);
  assert.equal(await cloudCall('renderStatus', { id: 'x' }, bridge), 'accepted');
  assert.deepEqual(requests, [{ type: 'cloud', op: 'renderStatus', args: { id: 'x' } }]);
  for (const op of ['pair', 'disconnect', 'begin', 'library']) await assert.rejects(cloudCall(op, {}, bridge), /Only Offview/);
  await assert.rejects(cloudCall('renderBegin', {}, { connected: () => false }), /Connect the local bridge/);
  await assert.rejects(cloudCall('renderBegin', {}, { connected: () => true, asideRequest: async () => ({ error: 'Device revoked.' }) }), /Device revoked/);
});

test('cloud render uses the export gates: Agents can export, only a recording this caller may name, stopped', async () => {
  let allowExport = true;
  const sessions = {
    s1: { id: 's1', endedAt: 2 },
    s2: { id: 's2', endedAt: 2, startedBy: { agent: 'other', keyed: true, keyTag: 't' } },
    s3: { id: 's3', endedAt: 2, startedBy: { agent: 'claude', keyed: false } },
    s4: { id: 's4' },
  };
  const router = createRouter({ agentSettings: async () => ({ enabled: true, allowExport }), getSession: async id => sessions[id] || null });
  const ask = (id, agent = 'claude') => router.cloudAuthorize({ agent, args: { id } });
  assert.equal(await ask('s1'), 's1');
  assert.equal(await ask('s3'), 's3');
  await assert.rejects(ask('s3', 'codex'), e => e.code === 'not_found');
  await assert.rejects(ask('s2'), e => e.code === 'not_found');
  await assert.rejects(ask('s9'), e => e.code === 'not_found');
  await assert.rejects(ask('s4'), e => e.code === 'not_found' || e.code === 'conflict');
  allowExport = false;
  await assert.rejects(ask('s1'), e => e.code === 'forbidden');
});

// The cloud render bundle as the service worker builds it, from a synthetic recording held in memory.
async function renderFixture({ session = {}, settings = {}, viewer = {}, record = {}, calls = [], fail, partSize = 1 << 20 } = {}) {
  await import('../extension/shared/privacy.js');
  const { createCloudRender } = await import('../extension/core/cloud-render.js');
  const ev = (href, text) => [{ type: 4, timestamp: 1, data: { href } }, { type: 2, timestamp: 2, data: { text } }];
  const dump = {
    format: 'afr-session', version: 2,
    session: { id: recording, startedAt: 1000, endedAt: 61000, ...session },
    tabs: [{ tabId: 1, url: 'https://shop.example.test/cart' }, { tabId: 2, url: 'https://mail.example.test/inbox' }],
    chunks: [{ tabId: 1, pageId: 'p1', seq: 0, events: ev('https://shop.example.test/cart', 'VISIBLE-PAGE') },
      { tabId: 2, pageId: 'p2', seq: 0, events: ev('https://mail.example.test/inbox', 'HIDDEN-TAB-SECRET') }],
    steps: [
      { ts: 1500, tabId: 1, kind: 'click', url: 'https://shop.example.test/cart' },
      { ts: 1600, tabId: 2, kind: 'type', url: 'https://mail.example.test/inbox', text: 'HIDDEN-TAB-STEP' },
      { ts: 1700, kind: 'chat', role: 'agent', intent: 'thinking', text: 'REASONING-SECRET' },
      { ts: 1800, kind: 'chat', role: 'agent', intent: 'checklist', text: 'CHECKLIST-SECRET' },
      { ts: 1850, kind: 'chat', role: 'agent', task: 1, src: 'codex', intent: 'action', text: 'Edited a file', change: { op: 'update', file: 'CODE-CHANGE.js', hidden: 'unavailable' } },
      { ts: 1900, kind: 'chat', role: 'agent', intent: 'command', text: 'COMMAND-WORDS' },
      { ts: 1950, kind: 'chat', role: 'agent', intent: 'output', text: 'OUTPUT-WORDS', src: 'codex', task: 2,
        actor: { id: 2, parentId: 1, kind: 'codex', call: 'a'.repeat(24), extra: 'ACTOR-SECRET' } },
      { ts: 2000, kind: 'chat', role: 'person', intent: 'instruction', text: 'INSTRUCTION-WORDS' },
    ],
  };
  const store = {
    dumpSession: async () => structuredClone(dump),
    get: async (_, name) => name === 'sessions' ? { id: recording, sourceRevision: 'rev1', ...record } : name === 'abxEchoKeys' ? 'ECHO-KEY' : null,
  };
  const call = async (op, args) => {
    calls.push({ op, args });
    if (fail?.(op)) throw new Error('stop');
    return op === 'status' ? { origin: endpoint } : op === 'renderBegin' ? { id: randomUUID(), partSize } : op === 'renderPart' ? { partNumber: args.number, etag: 'e' } : {};
  };
  const render = createCloudRender({ db: async () => ({}), settings: async () => ({ blur: { enabled: true, terms: ['Acme'] }, privateSites: ['mail.example.test', 'bank.example.test'], ...settings }),
    viewer: async () => viewer, call, store });
  const { gunzipSync } = await import('node:zlib');
  const sent = () => JSON.parse(gunzipSync(Buffer.concat(calls.filter(c => c.op === 'renderPart').map(c => Buffer.from(c.args.data, 'base64')))));
  return { render, calls, sent };
}

test('the cloud render bundle leaves out Studio-only rows, hidden words, hidden tabs and unvisited private sites, and the review lists it', async () => {
  const { render, calls, sent } = await renderFixture({ session: { chatHidden: true }, viewer: { 'exportHidden:s1734567890123': [2] }, record: { typed: { h: ['t1'] } } });
  const options = { mode: 'full', fps: 15 };
  const review = await render.prepare(recording, options);
  await render.submit(recording, options, review.confirm);
  const bundle = sent();
  const text = JSON.stringify(bundle);
  for (const secret of ['REASONING-SECRET', 'CHECKLIST-SECRET', 'COMMAND-WORDS', 'INSTRUCTION-WORDS', 'CODE-CHANGE', 'HIDDEN-TAB-SECRET', 'HIDDEN-TAB-STEP', 'bank.example.test']) {
    assert.ok(!text.includes(secret), secret + ' left the machine');
  }
  assert.ok(text.includes('VISIBLE-PAGE'));
  assert.deepEqual(bundle.dump.tabs.map(t => t.tabId), [1]);
  assert.deepEqual(bundle.settings.privateSites, undefined);
  assert.equal(bundle.typed.key, 'ECHO-KEY');
  assert.deepEqual(bundle.render, { format: '16x9', speed: 1, style: { captions: true, camera: true, trail: true, notes: true }, imported: false, privatePages: [], selected: false });
  assert.match(review.review, /1 page tab \(1 hidden or unticked tab left out\)/);
  assert.match(review.review, /no conversation/);
  assert.match(review.review, /typed-text protection key/);
  assert.match(review.review, /0 pages marked private/);
  assert.match(review.review, /2 Studio-only rows/);
  assert.match(review.review, new RegExp('Destination: ' + endpoint));
  assert.equal(calls.filter(c => c.op === 'renderBegin').length, 1);
});

test('the cloud render carries visible words, visited private sites, provenance and the supported choices; it refuses others', async () => {
  const { render, sent } = await renderFixture({ settings: { privateSites: ['shop.example.test', 'bank.example.test'] }, record: { imported: true } });
  const options = { mode: 'walkthrough', fps: 30, format: '9x16', speed: 2, style: { captions: false } };
  const review = await render.prepare(recording, options);
  assert.equal(review.format, '9x16');
  await render.submit(recording, options, review.confirm);
  const bundle = sent();
  assert.deepEqual(bundle.settings.privateSites, undefined);
  assert.deepEqual(bundle.render, { format: '9x16', speed: 2, style: { captions: false, camera: true, trail: true, notes: true }, imported: true, privatePages: [0], selected: false });
  assert.ok(JSON.stringify(bundle).includes('INSTRUCTION-WORDS'));
  assert.ok(JSON.stringify(bundle).includes('CODE-CHANGE.js'));
  assert.ok(!JSON.stringify(bundle).includes('REASONING-SECRET'));
  assert.equal(bundle.typed, null);
  for (const bad of [{ format: '1x1' }, { speed: 3 }, { include: ['x'] }, { style: { voice: true } }]) {
    await assert.rejects(render.prepare(recording, { mode: 'full', fps: 15, ...bad }));
  }
  const words = await renderFixture({ settings: { chatInVideo: false } });
  await words.render.submit(recording, { mode: 'full', fps: 15 }, (await words.render.prepare(recording, { mode: 'full', fps: 15 })).confirm);
  assert.ok(!JSON.stringify(words.sent()).includes('INSTRUCTION-WORDS'));
});

test('unchecked lanes, code and unused echo keys never enter an approved upload', async () => {
  const options = { mode: 'full', fps: 15, include: [1] };
  const f = await renderFixture({ session: { codeHidden: true }, record: { typed: { h: ['unused'] }, pageBlur: { enabled: false } } });
  const review = await f.render.prepare(recording, options);
  await assert.rejects(f.render.submit(recording, { ...options, include: [2] }, review.confirm), /changed/);
  await f.render.submit(recording, options, review.confirm);
  assert.doesNotMatch(JSON.stringify(f.sent()), /CODE-CHANGE|HIDDEN-TAB|ECHO-KEY|unused|ACTOR-SECRET/);
  assert.match(JSON.stringify(f.sent()), /COMMAND-WORDS/);
  assert.equal(f.sent().dump.steps.find(s => s.text === 'OUTPUT-WORDS')?.actor?.id, 2);
  assert.equal(f.sent().render.selected, true);
  assert.match(JSON.stringify(f.sent()), /INSTRUCTION-WORDS/);
});

test('cloud renderer requires a verified complete file, positive timing and a non-partial terminal job', async t => {
  const { verifiedVideo } = await import('../cloud/render/server.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verified-render-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const where = path.join(dir, 'video');
  fs.writeFileSync(where, 'abc');
  const job = { where, delivery: 'download-verified', status: 'done', bytes: 3, frames: 15, durationMs: 1000, partial: false };
  for (const patch of [{ partial: true }, { status: 'background' }, { status: 'cancelled' }, { status: 'failed' }, { bytes: 4 },
    { frames: 0 }, { durationMs: undefined }, { delivery: 'download' }, { where: path.join(dir, '..', 'other') }]) {
    assert.throws(() => verifiedVideo({ ...job, ...patch }, 15, dir));
  }
  assert.deepEqual(verifiedVideo(job, 15, dir).timing, { format: 'offview-video', version: 1, fps: 15, frames: 15, durationMs: 1000 });
});

test('an agent cloud render uploads nothing before the owner approves exactly the reviewed bundle, and stops on revocation', async () => {
  const options = { mode: 'full', fps: 15 };
  const denied = await renderFixture();
  const review = await denied.render.prepare(recording, options);
  const asked = [];
  await assert.rejects(denied.render.submit(recording, options, review.confirm, { approve: async r => { asked.push(r); return false; } }), /did not approve/);
  assert.deepEqual(denied.calls.map(c => c.op), ['status', 'status']);
  assert.equal(asked[0].confirm, review.confirm);
  assert.equal(asked[0].review, review.review);
  assert.equal(asked[0].origin, endpoint);
  await assert.rejects(denied.render.submit(recording, options, 'x'.repeat(64), { approve: async () => true }), /changed/);
  assert.equal(denied.calls.filter(c => c.op.startsWith('render')).length, 0);

  let on = true;
  const revoked = await renderFixture({ fail: op => { if (op === 'renderPart') on = false; return false; } });
  const r2 = await revoked.render.prepare(recording, options);
  await assert.rejects(revoked.render.submit(recording, options, r2.confirm, { approve: async () => true, allowed: async () => on }));
  assert.deepEqual(revoked.calls.map(c => c.op).filter(op => op.startsWith('render')), ['renderBegin', 'renderPart', 'renderCancel']);
  const off = await renderFixture();
  const r3 = await off.render.prepare(recording, options);
  await assert.rejects(off.render.submit(recording, options, r3.confirm, { approve: async () => true, allowed: async () => false }), /cancelled/);
  assert.equal(off.calls.filter(c => c.op.startsWith('render')).length, 0);
});

test('an agent submit needs the owner approval path; keyed tasks name their recording by sessionKey', async () => {
  const seen = [];
  const cloudRender = { async prepare() { return { origin: endpoint, bytes: 9, confirm: 'k'.repeat(64) }; },
    async submit(id, options, confirm, extra) { seen.push(extra); return { id: randomUUID(), bytes: 9 }; } };
  const approvals = [];
  const deps = { settings: async () => ({ enabled: true, allowExport: true }), cloudRender, authorize: async () => {}, signal: new AbortController().signal };
  const req = args => ({ id: 'r', cmd: 'cloud.render', client: 'mcp', args: { id: recording, mode: 'full', fps: 15, ...args } });
  assert.equal((await cloudRenderRequest(req({ confirm: 'k'.repeat(64) }), deps)).error.code, 'bad_request');
  assert.equal(seen.length, 0);
  const res = await cloudRenderRequest(req({ confirm: 'k'.repeat(64), sessionKey: 'task-1' }), { ...deps, approve: async (r, signal) => { approvals.push(signal); return true; } });
  assert.equal(res.ok, true);
  assert.equal(typeof seen[0].approve, 'function');
  assert.equal(await seen[0].allowed(), true);
  await seen[0].approve({});
  assert.equal(approvals[0], deps.signal);
  const denied = { ...cloudRender, submit: async () => { throw Object.assign(new Error('The owner did not approve this cloud upload. Nothing was uploaded.'), { code: 'forbidden' }); } };
  assert.equal((await cloudRenderRequest(req({ confirm: 'k'.repeat(64) }), { ...deps, cloudRender: denied, approve: async () => false })).error.code, 'forbidden');

  const sessions = { s2: { id: 's2', endedAt: 2, startedBy: { agent: 'other', keyed: true, keyTag: 'tag-1' } } };
  const router = createRouter({ agentSettings: async () => ({ enabled: true, allowExport: true }), getSession: async id => sessions[id] || null,
    keyTag: async key => key === 'task-1' ? 'tag-1' : 'tag-x' });
  assert.equal(await router.cloudAuthorize({ agent: 'other', args: { id: 's2', sessionKey: 'task-1' } }), 's2');
  await assert.rejects(router.cloudAuthorize({ agent: 'other', args: { id: 's2', sessionKey: 'task-2' } }), e => e.code === 'not_found');
  await assert.rejects(router.cloudAuthorize({ agent: 'other', args: { id: 's2', sessionKey: 'bad key!' } }), e => e.code === 'bad_request');
});

test('the owner approves an agent cloud render in an Offview tab that shows the reviewed upload', async () => {
  const { ownerExports } = await import('../extension/agent/owner-render.js');
  const runtime = { id: 'test', getURL: path => 'extension://' + path };
  const browser = { runtime, tabs: { async create({ active }) { assert.equal(active, false); return { id: 7 }; } } };
  let consent = { enabled: true, allowExport: true };
  const api = ownerExports({ browser, settings: async () => consent, media: { stops: () => 0 }, getSession: async () => null, render: async () => {} });
  const port = () => {
    const p = { name: 'owner-export', sender: { id: runtime.id, frameId: 0, url: runtime.getURL('owner-export.html'), tab: { id: 7 } },
      disconnect() { p.closed = true; }, postMessage(data) { p.data = data; }, onDisconnect: { addListener(fn) { p.close = fn; } }, onMessage: { addListener(fn) { p.answer = fn; } } };
    return p;
  };
  const review = { id: recording, origin: endpoint, bytes: 4096, mode: 'full', fps: 15, format: '16x9', speed: 1, durationMs: 60000, review: 'Included: 1 page tab', confirm: 'abcdef0123456789'.repeat(4) };
  const asked = api.approveCloud(review, new AbortController().signal);
  await new Promise(r => setImmediate(r));
  await assert.rejects(api.approveCloud(review), e => e.code === 'conflict');
  const page = port();
  await api.connect(page);
  assert.deepEqual(page.data, { ids: [recording], cloud: { origin: endpoint, bytes: 4096, mode: 'full', fps: 15, format: '16x9', speed: 1, durationMs: 60000, review: 'Included: 1 page tab', digest: 'abcdef012345' } });
  page.answer({ approve: true });
  assert.equal(await asked, true);
  const no = api.approveCloud(review);
  await new Promise(r => setImmediate(r));
  const second = port();
  await api.connect(second);
  second.answer({ approve: false });
  assert.equal(await no, false);
  const revoked = api.approveCloud(review);
  await new Promise(r => setImmediate(r));
  api.cancel();
  assert.equal(await revoked, false);
  consent = { enabled: true, allowExport: false };
  assert.equal(await api.approveCloud(review), false);
});
