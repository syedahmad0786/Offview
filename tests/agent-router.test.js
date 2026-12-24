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
  res = await r.handle(req('start', { scope: 'all', quality: 'lite', strict: true, label: 'agent: invoices' }, { agent: 'claude-code' }), { via: 'native' });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(db.started[0], { quality: 'lite', strict: true, startedBy: { agent: 'claude-code', via: 'native', keyed: false }, scope: 'all' });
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
  // a tab that is open at the start is somebody's own: naming its number is refused, and the answer does not describe it
  for (const args of [{ tabIds: [12, 11, 12] }, { scope: 'tabs', tabIds: [11] }, { scope: 'tab', tabIds: [12] }, { sessionKey: 'k', tabIds: [11] }]) {
    const { deps, db } = fakeDeps();
    for (const ctx of [{ via: 'native' }, { via: 'page', callerTab: { id: 20 } }, { via: 'message' }]) {
      const res = await createRouter(deps).handle(req('start', args), ctx);
      assert.deepEqual([res.error.code, res.error.message], ['not_yours', 'This tab was open before the recording started, so it is not recorded.']);
      assert.match(res.error.hint, /new tab of your own/);
      assert.doesNotMatch(JSON.stringify(res), /https?:|google|highlevel/i);
    }
    assert.equal(db.started.length, 0, 'nothing starts');
  }
  // "the active tab" is whatever the person is looking at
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
  assert.doesNotMatch(text, /sara\.ahmed@northwind\.io/);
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
  assert.match(JSON.stringify(res.result), /sara\.ahmed@northwind\.io/);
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

test('router: only the agents\' own library makes files without blur, as the stored setting says or as the call asks', async () => {
  for (const [managed, on, args, covered] of [
    [true, false, { blurred: false }, false], [true, true, { blurred: false }, true], [true, false, {}, true], [true, false, { blurred: true }, true],
    [true, true, { unblurred: true }, false], [true, true, { blurred: false, unblurred: true }, false], [false, false, { blurred: false }, true], [false, false, { unblurred: true }, true]]) {
    const { deps, db } = fakeDeps({ managed: () => managed });
    db.settings = { ...db.settings, blur: { ...db.settings.blur, enabled: on } };
    const { ok, result } = await createRouter(deps).handle(req('recording.sop', { id: 's1000', ...args }));
    assert.deepEqual([ok, result?.redacted, /sara\.ahmed/.test(result?.markdown)], [true, covered, !covered], JSON.stringify([managed, on, args]));
  }
});

test('router: SOP and export are redacted by default; export masks every page text and attribute value', async (t) => {
  t.mock.method(Math, 'random', () => 0.5); // the export's salt: a random one can spell "msg" in a hashed name by chance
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
  assert.equal(db.settings.studioAmounts, true, 'the same switch Studio and agent exports read');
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
    // a recording whose list of typed words is full can still be read back, without anything that can hold a word
    for (const cmd of typed.overflow ? ['recording.sop', 'recording.export'] : ['recording.get', 'recording.sop', 'recording.export']) {
      const res = await router.handle(req(cmd, { id: 's1000' }));
      assert.equal(res.error?.code, 'forbidden', cmd);
      assert.doesNotMatch(JSON.stringify(res), /Fixture Title/);
      // after overflow the next step is not the person's settings: the answer says what still works
      if (typed.overflow) assert.equal(res.error.hint, 'More different words were typed than Offview can cover for sure, so this is not given out. The recording is complete; the person can open it with offview studio s1000. Exports without blur work.', cmd);
      else assert.equal(res.error.hint, undefined, cmd);
    }
    const list = await router.handle(req('recordings.list', {}));
    assert.ok(list.ok);
    assert.equal(list.result.recordings.find(s => s.id === 's1000').name, '[hidden]');
  }
});

test('show answers for a recording that says overflow, with times, counts and sites and nothing that can hold a typed word', async () => {
  const { deps, db } = fakeDeps();
  const router = createRouter(deps);
  const s = db.sessions.get('s1000');
  Object.assign(s, { typed: { h: ['tag'], overflow: true }, name: 'Fixture Title', asideReport: { chat: { reply: 'Fixture Reply' } } });
  db.steps.get('s1000').push({ sessionId: 's1000', tabId: 11, ts: 4000, kind: 'chat', role: 'agent', text: 'Fixture Message' }, { sessionId: 's1000', tabId: 11, ts: 5000, kind: 'gap', reason: 'paused', from: 5000, to: 9000 });
  for (const args of [{ id: 's1000' }, { id: 's1000', steps: false }]) {
    const res = await router.handle(req('recording.get', args));
    assert.ok(res.ok, JSON.stringify(res));
    const { recording, notice, typedOverflow, steps } = res.result;
    assert.equal(notice, 'More different words were typed than Offview can cover for sure, so titles, steps and text are left out here. The recording is complete; the person can open it with offview studio s1000. Exports without blur work.');
    assert.equal(typedOverflow, true);
    assert.equal(steps, undefined, 'no steps are listed');
    assert.deepEqual([recording.id, recording.name, recording.startedAt, recording.endedAt, recording.tabs, recording.capturedTabs, recording.clicks, recording.messages, recording.gaps],
      ['s1000', '', 1000, 61000, 2, 2, 1, 1, 1]);
    assert.ok(recording.steps >= 1 && Number.isFinite(recording.durationMs));
    assert.deepEqual(recording.sites.map(x => Object.keys(x).sort().join()), recording.sites.map(() => 'host,interactions,tabs'), 'a site is its host name and two counts');
    assert.ok(recording.sites.some(x => x.host === 'mail.google.com'));
    // nothing a person typed, read or was sent: no title, address, step, message or name of a site
    assert.doesNotMatch(JSON.stringify(res), /Fixture|sara|northwind|Reply|Phone|Inbox|https?:|#inbox|Gmail/i);
  }
  // with the person's leave for raw output it is the whole recording as before
  db.agent.allowRaw = true;
  const raw = await router.handle(req('recording.get', { id: 's1000', raw: true }));
  assert.equal(raw.result.recording.name, 'Fixture Title');
  assert.equal(raw.result.notice, undefined);
});

// "The recording is complete; the person can open it ... Exports without blur work." is said only where it is true.
const LEFT_OUT = 'More different words were typed than Offview can cover for sure, so titles, steps and text are left out here.';
const COMPLETE = / The recording is complete; the person can open it with offview studio s1000\. Exports without blur work\.$/;
const overflowed = (more = {}) => {
  const { deps, db } = fakeDeps();
  Object.assign(db.sessions.get('s1000'), { typed: { h: ['tag'], overflow: true }, name: 'Fixture Title', ...more });
  return { router: createRouter(deps), db };
};

test('show after overflow, while it still records: it does not say complete, nor that Studio opens it', async () => {
  const { router, db } = overflowed({ endedAt: null });
  db.state = { recording: true, sessionId: 's1000' };
  const res = await router.handle(req('recording.get', { id: 's1000' }));
  assert.ok(res.ok, JSON.stringify(res));
  assert.equal(res.result.notice, LEFT_OUT);
  assert.equal(res.result.recording.endedAt ?? null, null);
  const ended = await overflowed().router.handle(req('recording.get', { id: 's1000' }));
  assert.match(ended.result.notice, COMPLETE, 'an ended, whole one says it');
});

test('show after overflow, of a damaged recording: it does not say complete', async () => {
  const res = await overflowed({ damaged: { chunks: 3, all: false } }).router.handle(req('recording.get', { id: 's1000' }));
  assert.equal(res.result.notice, LEFT_OUT);
  assert.deepEqual(res.result.recording.damaged, { chunks: 3, all: false }, 'the damage is still said');
  // the refusal of a covered export of it does not say so either
  const sop = await overflowed({ damaged: { chunks: 3, all: false } }).router.handle(req('recording.sop', { id: 's1000' }));
  assert.equal(sop.error.hint, 'More different words were typed than Offview can cover for sure, so this is not given out.');
});

test('show after overflow, of a recording a crash ended: it does not say complete', async () => {
  const res = await overflowed({ stopReason: 'interrupted', interrupted: { at: 70000, keptUntil: 60000 } }).router.handle(req('recording.get', { id: 's1000' }));
  assert.equal(res.result.notice, LEFT_OUT);
  assert.deepEqual(res.result.recording.interrupted, { at: 70000, keptUntil: 60000 }, 'the interruption is still said');
});

test('show after overflow, with a typed password that was not cleaned out: that is said first, and nothing promises an export', async () => {
  const res = await overflowed({ cleaning: 'run:1', sourceRevision: 'r1' }).router.handle(req('recording.get', { id: 's1000' }));
  assert.ok(res.ok, JSON.stringify(res));
  assert.equal(res.result.notice, 'A password was typed in this recording and its clean-up has not finished, so the recording may still show that password. Only the person can export it, from Studio or the Library, after reading this. ' + LEFT_OUT);
  assert.doesNotMatch(res.result.notice, /Exports without blur work|is complete/);
});

test('show after overflow leaves out what an automatic export said', async () => {
  const res = await overflowed({ autoExport: { video: { status: 'failed', reason: 'Fixture Reason from an error', delivery: 'Fixture Delivery' } } }).router.handle(req('recording.get', { id: 's1000' }));
  assert.ok(res.ok, JSON.stringify(res));
  assert.equal(res.result.recording.autoExport, undefined);
  assert.equal(res.result.autoExport, undefined);
  assert.doesNotMatch(JSON.stringify(res), /Fixture/);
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

test('router: status of a caller without a live recording reads no icons of the stored recordings, and its last recording by id', async () => {
  const asked = [], byId = [];
  const { deps, db, addSession } = fakeDeps();
  const key = 'k'.repeat(32);
  addSession('s2000', { startedAt: 2000, endedAt: 3000, startedBy: { agent: 'aside', via: 'native', callerKey: key } });
  addSession('s3000', { startedAt: 4000, endedAt: 5000, startedBy: { agent: 'aside', via: 'native', callerKey: key } });
  // as the worker gives them: a listing without icons has no favicon in its sites
  deps.listSessions = async (options) => { asked.push(options); return [...db.sessions.values()].map((s) => (options?.icons === false ? { ...s, hosts: (s.hosts || []).map(({ favicon, ...h }) => h) } : s)); };
  const getSession = deps.getSession;
  deps.getSession = async (id) => { byId.push(id); return getSession(id); };
  const r = createRouter(deps);
  // a helper of a task: its key has no recording at all
  const helper = await r.handle(req('status', { sessionKey: 'h'.repeat(32) }), { via: 'native' });
  assert.equal(helper.ok, true, JSON.stringify(helper));
  assert.equal(helper.result.recording, false);
  assert.equal(helper.result.last, null);
  // the task itself after Stop: its newest recording is answered with, read whole by its id
  const task = await r.handle(req('status', { sessionKey: key }), { via: 'native' });
  assert.equal(task.ok, true, JSON.stringify(task));
  assert.equal(task.result.last?.id, 's3000');
  assert.ok(asked.length >= 2 && asked.every((o) => o?.icons === false), 'every listing was asked without icons: ' + JSON.stringify(asked));
  assert.deepEqual(byId.filter((id) => id === 's3000').length >= 1, true, 'the recording answered with was read by its id');
  assert.ok(!byId.includes('s2000') && !byId.includes('s1000'), 'no other recording was read: ' + byId);
});
