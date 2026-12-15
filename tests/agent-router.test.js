import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../extension/agent/router.js';
import { validateRequest, coerceArgs, COMMANDS, BY_TOOL, BY_CLI } from '../extension/agent/protocol.js';
import { fakeDeps } from './agent-fakes.mjs';

const req = (cmd, args, extra = {}) => Object.assign({ v: 1, id: 'r1', cmd, args }, extra);

test('protocol: every command has a unique router name, MCP tool name and CLI verb', () => {
  assert.equal(new Set(COMMANDS.map((c) => c.name)).size, COMMANDS.length);
  assert.equal(BY_TOOL.size, COMMANDS.length);
  assert.equal(BY_CLI.size, COMMANDS.length);
  for (const c of COMMANDS) {
    assert.match(c.tool, /^[a-z_]{1,64}$/);
    assert.equal(c.args.type, 'object');
    assert.equal(c.args.additionalProperties, false);
  }
});

test('protocol: validation rejects bad envelopes and arguments', () => {
  assert.equal(validateRequest(null).error.code, 'bad_request');
  assert.equal(validateRequest({ cmd: 'nope' }).error.code, 'unknown_command');
  assert.equal(validateRequest({ v: 2, cmd: 'status' }).error.code, 'bad_request');
  assert.match(validateRequest({ cmd: 'start', args: { scope: 'everything' } }).error.message, /must be one of/);
  assert.match(validateRequest({ cmd: 'start', args: { tabIds: [1.5] } }).error.message, /integer/);
  assert.match(validateRequest({ cmd: 'mark', args: {} }).error.message, /label is required/);
  assert.match(validateRequest({ cmd: 'mark', args: { label: 'x'.repeat(201) } }).error.message, /longer than 200/);
  assert.match(validateRequest({ cmd: 'status', args: { extra: 1 } }).error.message, /not a known argument/);
  assert.match(validateRequest({ cmd: 'settings.set', args: { agentControl: { enabled: true } } }).error.message, /not a known argument/);
  assert.equal(validateRequest({ cmd: 'status', agent: 'x'.repeat(61) }).error.code, 'bad_request');
  assert.ok(validateRequest({ cmd: 'start', args: { scope: 'urls', urls: ['mail.google.com'], quality: 'lite', strict: true } }).ok);
});

test('protocol: string arguments are coerced by schema (query strings, CLI flags)', () => {
  assert.deepEqual(coerceArgs('start', { scope: 'tabs', tabIds: '11,12', strict: '', quality: 'lite' }), { scope: 'tabs', tabIds: [11, 12], strict: true, quality: 'lite' });
  assert.deepEqual(coerceArgs('recording.get', { id: '123', steps: 'false', limit: '5' }), { id: '123', steps: false, limit: 5 });
  assert.deepEqual(coerceArgs('start', { urls: '["a.com","b.com"]' }), { urls: ['a.com', 'b.com'] });
  assert.deepEqual(coerceArgs('settings.set', { cleanup: '{"maxAgeDays":7}' }), { cleanup: { maxAgeDays: 7 } });
});

test('router: everything except help is refused while agent control is off, and the refusal is logged', async () => {
  const { deps, db, log } = fakeDeps();
  db.agent = { enabled: false };
  const r = createRouter(deps);
  for (const cmd of ['status', 'start', 'recordings.list', 'settings.get']) {
    const res = await r.handle(req(cmd, {}), { via: 'native' });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'disabled');
    assert.match(res.error.hint, /Settings > Agent control/);
  }
  assert.equal(db.started.length, 0);
  assert.equal((await r.handle(req('help', {}))).ok, true);
  assert.equal(log.filter((e) => e.type === 'agent.cmd').length, 5);
  assert.deepEqual(log[0], { type: 'agent.cmd', cmd: 'status', via: 'native', agent: null, ok: false, code: 'disabled', ms: 0 });
});

test('router: start with scopes, startedBy, marker; idempotent per caller; conflicts on stop/mark when idle', async () => {
  const { deps, db, log } = fakeDeps();
  const r = createRouter(deps);
  let res = await r.handle(req('stop', {}), { via: 'native' });
  assert.equal(res.error.code, 'conflict');
  res = await r.handle(req('mark', { label: 'x' }), { via: 'native' });
  assert.equal(res.error.code, 'conflict');
  // URL patterns are a rule, and only a keyed recording has rules: without a key they are refused, nothing starts
  res = await r.handle(req('start', { scope: 'urls', urls: ['mail.google.com'] }, { agent: 'claude-code' }), { via: 'native' });
  assert.equal(res.error.code, 'bad_request');
  assert.match(res.error.hint, /sessionKey/);
  assert.equal((await r.handle(req('start', { follow: ['mail.google.com'] }, { agent: 'claude-code' }), { via: 'native' })).error.code, 'bad_request');
  assert.equal(db.started.length, 0);
  res = await r.handle(req('start', { scope: 'tabs', tabIds: [11], quality: 'lite', strict: true, label: 'agent: invoices' }, { agent: 'claude-code' }), { via: 'native' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(db.started[0], { quality: 'lite', strict: true, startedBy: { agent: 'claude-code', via: 'native', keyed: false }, scope: 'tabs', tabIds: [11] });
  assert.equal(res.result.sessionId, 's5000');
  assert.equal(res.result.reused, false);
  assert.equal(db.steps.get('s5000').at(-1).label, 'agent: invoices');
  res = await r.handle(req('start', {}, { agent: 'claude-code' }), { via: 'native' });
  assert.equal(res.ok, true);
  assert.equal(res.result.sessionId, 's5000');
  assert.equal(res.result.reused, true);
  assert.equal(db.started.length, 1, 'the same caller does not start a second recording');
  res = await r.handle(req('mark', { label: 'agent: step 2' }, { agent: 'claude-code' }), { via: 'native' });
  assert.equal(res.ok, true);
  assert.equal(res.result.t, 2000);
  assert.equal(db.steps.get('s5000').at(-1).agent, 'claude-code');
  res = await r.handle(req('mark', { label: 'x', tabId: 99 }, { agent: 'claude-code' }), { via: 'native' });
  assert.equal(res.error.code, 'not_found');
  res = await r.handle(req('mark', { label: 'x' }, { agent: 'other' }), { via: 'native' });
  assert.equal(res.error.code, 'conflict', 'another agent name cannot mark this recording');
  res = await r.handle(req('status', {}, { agent: 'claude-code' }), { via: 'native' });
  assert.equal(res.result.recording, true);
  assert.deepEqual(res.result.startedBy, { agent: 'claude-code', via: 'native' });
  res = await r.handle(req('status', {}, { agent: 'other' }), { via: 'native' });
  assert.equal(res.result.recording, false);
  assert.equal(res.result.last, null);
  res = await r.handle(req('stop', {}, { agent: 'claude-code' }), { via: 'native' });
  assert.equal(res.ok, true);
  assert.equal(res.result.studioOpened, false);
  assert.equal(db.opened.length, 0);
  assert.ok(log.some((e) => e.cmd === 'start' && e.agent === 'claude-code' && e.ok));
});

test('router: start scope variants and their errors', async () => {
  const cases = [
    [{}, { scope: 'tabs', tabIds: [], claimOnly: true, windowId: undefined, groupId: undefined, follow: undefined }],
    [{ scope: 'all' }, { scope: 'all', claimOnly: undefined }],
    [{ scope: 'window', windowId: 2 }, { scope: 'window', windowId: 2 }],
    [{ scope: 'window' }, { scope: 'window', windowId: null }],
    [{ tabIds: [12, 11, 12] }, { scope: 'tabs', tabIds: [12, 11], claimOnly: undefined }],
    [{ scope: 'tab', tabIds: [12, 11] }, { scope: 'tab', tabIds: [12] }],
    // URL patterns (keyed only) are a rule for tabs opened later: no open tab is handed to the recorder
    [{ sessionKey: 'k-urls', scope: 'urls', urls: ['nowhere.example'], follow: ['mail.google.com'] }, { scope: 'tabs', tabIds: [], claimOnly: true, follow: ['mail.google.com', 'nowhere.example'] }],
    [{ sessionKey: 'k-urls', urls: ['mail.google.com'] }, { scope: 'tabs', tabIds: [], claimOnly: true, follow: ['mail.google.com'] }],
  ];
  for (const [args, want] of cases) {
    const { deps, db } = fakeDeps();
    const res = await createRouter(deps).handle(req('start', args));
    assert.equal(res.ok, true, JSON.stringify(res));
    for (const [k, v] of Object.entries(want)) assert.deepEqual(db.started[0][k], v, k);
    // an open tab matches the pattern (11, mail.google.com): the caller is told it was not taken
    if (args.urls?.includes('mail.google.com')) assert.match(res.result.hint, /already open were not taken/);
  }
  const { deps } = fakeDeps();
  const r = createRouter(deps);
  assert.equal((await r.handle(req('start', { tabIds: [404] }))).error.code, 'not_found');
  assert.equal((await r.handle(req('start', { scope: 'tabs' }))).error.code, 'bad_request');
  // "the active tab" is whatever the person is looking at: an agent recording takes an open tab only by its id
  const active = await r.handle(req('start', { scope: 'tab' }));
  assert.equal(active.error.code, 'bad_request');
  assert.match(active.error.message, /tab id/);
  // and the recorder's own refusal of it reaches the caller the same way
  const refusing = fakeDeps();
  refusing.deps.start = async () => ({ ok: false, code: 'needs-tab-id', error: 'An agent recording takes an open tab only by its id.' });
  assert.equal((await createRouter(refusing.deps).handle(req('start', { scope: 'window' }))).error.code, 'bad_request');
});

test('router: list, get and status redact emails, phones and blur terms; raw needs flag and setting', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  // Gmail is a suggested "Blur all text on this site" site: its titles are hidden and its steps generic
  let res = await r.handle(req('recording.get', { id: 'latest' }));
  assert.equal(res.error.code, 'not_found', '"latest" never selects a recording this caller did not start');
  res = await r.handle(req('recording.get', { id: 's1000' }));
  assert.equal(res.result.tabs[0].private, true);
  assert.equal(res.result.tabs[0].title, '');
  assert.deepEqual(res.result.steps.map((x) => [x.text, x.private]), [['Clicked an item', true], ['Typed a value in a field', true]]);
  assert.doesNotMatch(JSON.stringify(res.result), /northwind|Invoice|#inbox/i);
  db.settings.privateSuggested = false;
  res = await r.handle(req('recording.get', { id: 's1000' }));
  assert.equal(res.ok, true);
  const text = JSON.stringify(res.result);
  assert.doesNotMatch(text, /sara\.ahmed@northwind\.test/);
  assert.doesNotMatch(text, /300 1234567/);
  assert.match(text, /\[email\]/);
  assert.equal(res.result.steps.length, 2);
  assert.equal(res.result.steps[0].t, 1000);
  assert.equal(res.result.redacted, true);
  res = await r.handle(req('recording.get', { id: 's1000', raw: true }));
  assert.equal(res.error.code, 'forbidden');
  assert.match(res.error.hint, /unredacted/);
  db.agent.allowRaw = true;
  res = await r.handle(req('recording.get', { id: 's1000' }));
  assert.doesNotMatch(JSON.stringify(res.result), /sara\.ahmed@/, 'setting alone does not unredact');
  res = await r.handle(req('recording.get', { id: 's1000', raw: true }));
  assert.match(JSON.stringify(res.result), /sara\.ahmed@northwind\.test/);
  assert.equal(res.result.redacted, false);
  res = await r.handle(req('recording.get', { id: 'nope' }));
  assert.equal(res.error.code, 'not_found');
  res = await r.handle(req('recordings.list', { limit: 1 }));
  assert.equal(res.result.recordings.length, 1);
  assert.equal(res.result.recordings[0].id, 's1000');
  res = await r.handle(req('tabs.list', {}));
  assert.doesNotMatch(JSON.stringify(res.result), /sara\.ahmed@/);
  assert.deepEqual(res.result.tabs.map((t) => [t.tabId, t.recordable]), [[11, true], [12, true], [13, false]]);
});

test('router: SOP and export are redacted by default; export masks every page text and attribute value', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  let res = await r.handle(req('recording.sop', { id: 's1000' }));
  assert.equal(res.ok, true);
  assert.match(res.result.markdown, /\[email\]/);
  assert.doesNotMatch(res.result.markdown, /sara\.ahmed/);
  res = await r.handle(req('recording.export', { id: 's1000' }));
  assert.equal(res.ok, true);
  const s = JSON.stringify(res.result.dump);
  for (const secret of ['Dear Jane', 'Second secret', 'Added secret', 'From Jane Secret', 'New title text', 'Invoice 4411', 'sara.ahmed', 'Jane Secret', 'Northwind', 'bank.com', 'photo.jpg', 'q=invoice', '#inbox/abc']) assert.ok(!s.includes(secret), 'leaked ' + secret);
  assert.match(s, /\.h[0-9a-z]+\{color:blue\}/, 'safe CSS kept with hashed class names');
  assert.match(s, /\.h[0-9a-z]+\{color:red\}/, 'safe _cssText kept with hashed class names');
  assert.ok(!/msg/.test(s), 'class names hashed');
  assert.ok(!s.includes('googleusercontent'), 'image addresses dropped');
  assert.equal(res.result.dump.session.redacted.projection, 1);
  assert.equal(res.result.dump.format, 'afr-session');
  db.sessions.get('s1000').endedAt = null;
  res = await r.handle(req('recording.export', { id: 's1000' }));
  assert.equal(res.error.code, 'conflict');
});

test('router: handoffs require the native bridge, export permission, ownership and a stopped, protected recording', async () => {
  const built = [];
  const html = '<!doctype html><p>Review the result</p>';
  const { deps, db, addSession, log } = fakeDeps({ buildHandoff: async id => { built.push(id); return html; } });
  const router = createRouter(deps);
  const id = 'owned', sessionKey = 'handoff-task';
  const s = addSession(id, { startedBy: { agent: 'codex', callerKey: sessionKey } });
  const call = (args, via = 'native') => router.handle(req('recording.handoff', args, { agent: 'codex' }), { via });
  db.agent.allowRaw = true;
  for (const via of ['page', 'message', 'test']) assert.equal((await call({ id, sessionKey }, via)).error.code, 'forbidden');
  for (const extra of [{ raw: true }, { raw: false }, { unredacted: true }, { out: 'not-for-browser.html' }]) {
    assert.equal((await call({ id, sessionKey, ...extra })).error.code, 'bad_request');
  }
  db.agent.allowExport = false;
  assert.match((await call({ id, sessionKey })).error.message, /Agents can export/);
  db.agent.allowExport = true;
  assert.equal((await call({ id })).error.code, 'not_found');
  assert.equal((await call({ id, sessionKey: 'different' })).error.code, 'not_found');
  s.endedAt = null;
  assert.equal((await call({ sessionKey })).error.code, 'conflict');
  s.endedAt = 61000;
  for (const typed of [{ h: ['tag'] }, { overflow: true }]) {
    s.typed = typed;
    assert.equal((await call({ id, sessionKey })).error.code, 'forbidden');
  }
  assert.deepEqual(built, []);
  delete s.typed;
  assert.deepEqual((await call({ sessionKey })).result, { id, html, redacted: true });
  assert.deepEqual((await call({ id: 's1000' })).result, { id: 's1000', html, redacted: true });
  assert.deepEqual(built, [id, 's1000']);
  assert.doesNotMatch(JSON.stringify(log), /handoff-task|Review the result/);
});

test('router: delete respects Keep and the running recording; keep, open, video, settings', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  db.sessions.get('s1000').keep = true;
  let res = await r.handle(req('recording.delete', { id: 's1000' }));
  assert.equal(res.error.code, 'conflict');
  assert.match(res.error.hint, /force/);
  res = await r.handle(req('recording.delete', { id: 's1000', force: true }));
  assert.equal(res.ok, true);
  assert.deepEqual(db.deleted, ['s1000']);
  await r.handle(req('start', {}));
  res = await r.handle(req('recording.delete', { id: 's5000' }));
  assert.equal(res.error.code, 'conflict');
  res = await r.handle(req('recording.keep', { id: 's5000' }));
  assert.deepEqual(res.result, { id: 's5000', keep: true });
  res = await r.handle(req('studio.open', {}));
  assert.equal(res.result.view, 'library');
  res = await r.handle(req('stop', { open: true }));
  assert.equal(res.result.studioOpened, true);
  res = await r.handle(req('settings.get', {}));
  assert.equal(res.result.settings.blur.termsCount, 1);
  assert.ok(!JSON.stringify(res.result).includes('Northwind'));
  res = await r.handle(req('settings.set', { quality: 'lite', blur: { amounts: true }, exclusions: ['bank.com'] }));
  assert.deepEqual(res.result.changed, ['quality', 'exclusions', 'blur']);
  assert.equal(db.settings.quality, 'lite');
  assert.equal(db.settings.blur.amounts, true);
  assert.deepEqual(db.settings.blur.terms, ['Northwind'], 'terms survive a blur patch');
  res = await r.handle(req('settings.set', {}));
  assert.equal(res.error.code, 'bad_request');
  res = await r.handle(req('settings.set', { exclusions: ['bank.com', 'https://www.Chase.com/login?x=1', 'chase.com/login'] }));
  assert.deepEqual(db.settings.exclusions, ['bank.com', 'chase.com/login'], 'patterns normalised and deduped like the Settings page');
  res = await r.handle(req('settings.set', { strictSites: ['not a site'] }));
  assert.equal(res.error.code, 'bad_request');
  res = await r.handle(req('settings.set', { presets: ['banking', 'nope'] }));
  assert.match(res.error.message, /unknown list nope/);
});

test('video export requires consent, the native bridge or agent page, and a specific ended recording; accepts no raw options', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  const call = (args, via = 'native') => r.handle(req('video.export', args), { via });
  const id = 's1000';
  assert.equal((await call({ id }, 'message')).error.code, 'forbidden');
  assert.equal((await call({ id }, 'test')).error.code, 'forbidden');
  assert.equal((await call({ id }, 'page')).result.status, 'done');
  assert.equal((await call({ id: 'latest' })).error.code, 'bad_request');
  db.agent.allowRaw = true;
  assert.equal((await call({ id, raw: true })).error.code, 'bad_request');
  db.agent.enabled = false;
  assert.equal((await call({ id })).error.code, 'disabled');
  db.agent.enabled = true;
  db.sessions.get(id).endedAt = null;
  assert.equal((await call({ id })).error.code, 'conflict');
  db.sessions.get(id).endedAt = 61000;
  assert.deepEqual((await call({ id })).result, { id, status: 'done', bytes: 123, frames: 2, mime: 'video/mp4', delivery: 'viewer-requested' });
  assert.deepEqual(db.opened, []);
});

test('missing or overflowed typed protection refuses protected output without blocking summary status', async () => {
  const { deps, db } = fakeDeps();
  const router = createRouter(deps);
  for (const typed of [{ h: ['tag'] }, { h: [], overflow: true }]) {
    Object.assign(db.sessions.get('s1000'), { typed, name: 'Fixture Title' });
    for (const cmd of ['recording.get', 'recording.sop', 'recording.export']) {
      const res = await router.handle(req(cmd, { id: 's1000' }));
      assert.equal(res.error?.code, 'forbidden', cmd);
      assert.doesNotMatch(JSON.stringify(res), /Fixture Title/);
    }
    const list = await router.handle(req('recordings.list', {}));
    assert.ok(list.ok);
    assert.equal(list.result.recordings.find(s => s.id === 's1000').name, '[hidden]');
  }
});

test('raw agent export does not remove the canvas capture warning from a portable file', async () => {
  const { deps, db } = fakeDeps();
  db.agent.allowRaw = true;
  db.sessions.get('s1000').settings = { recordCanvas: true };
  const res = await createRouter(deps).handle(req('recording.export', { id: 's1000', raw: true }));
  assert.equal(res.error?.code, 'forbidden');
  assert.match(res.error.message, /Library/);
});

test('router: a failing dependency becomes an internal error, not a throw', async () => {
  const { deps } = fakeDeps({ listSessions: async () => { throw new Error('IDB gone'); } });
  const res = await createRouter(deps).handle(req('recordings.list', {}));
  assert.deepEqual(res.error, { code: 'internal', message: 'IDB gone' });
  assert.equal(res.id, 'r1');
});
