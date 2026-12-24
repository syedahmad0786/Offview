// Opt-in usage analytics (extension/core/telemetry.js, telemetry-sender.js, agent/offview.mjs telemetry):
// off by default and silent while off; when on, only the allow-listed events and fields leave, through one fetch
// to the configured host; the allow-list rejects anything else by construction.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TOKEN, HOST, PATH, STATE_KEY, LOG_KEY, LOG_MAX, EVENTS, FIELDS, SURFACES, TABS, DURATIONS, EXPORT_KINDS, ERROR_CODES,
  fromDiag, buildEvent, eventProblem, payloadProblem, tabsBucket, durationBucket, errorCode, browserFamily, osFamily,
} from '../extension/core/telemetry.js';
import { createTelemetry } from '../extension/core/telemetry-sender.js';
import { Offview, telemetryForcedOff } from '../agent/client.mjs';
import { toRequest } from '../agent/offview.mjs';
import { endpoint, ensureToken } from '../agent/paths.mjs';
import { lineDecoder, mac } from '../agent/wire.mjs';
import { ERROR_CODES as AGENT_ERRORS } from '../extension/agent/protocol.js';

const ID = '3b241101-e2bb-4255-8caf-4136c566a962';
const CTX = { installId: ID, version: '1.0.0', browser: 'chrome', os: 'linux' };
// The documented list (docs/TELEMETRY.md), written out here on its own so a change to the code's allow-list
// has to be made twice, on purpose.
const DOCUMENTED = {
  common: ['app_version', 'browser_family', 'os_family', 'surface', '$process_person_profile', '$geoip_disable'],
  events: {
    analytics_enabled: [],
    recording_started: ['tabs'],
    recording_stopped: ['duration'],
    export_finished: ['export_kind', 'ok', 'error_code', 'duration'],
    agent_error: ['error_code'],
  },
};
// Strings that must never leave: page addresses, hosts, titles, typed text, notes, ids, paths, names.
const SECRETS = ['https://mail.google.com/mail/u/0/#inbox', 'mail.google.com', 'Quarterly Fjord Report', 'zebra-typed-4417',
  'Call Sara about the invoice', 's1700000000000', 'C:\\Users\\sara\\Videos\\run.mp4', '/home/sara/run.mp4', 'sara.ahmed', 'SARA-LAPTOP', 'bbk_9f8e7d'];

test('telemetry: the code allow-list is exactly the documented list', () => {
  assert.deepEqual(Object.keys(EVENTS).sort(), Object.keys(DOCUMENTED.events).sort());
  for (const [name, fields] of Object.entries(DOCUMENTED.events)) assert.deepEqual([...EVENTS[name].fields].sort(), [...fields].sort(), name);
  assert.deepEqual(Object.keys(FIELDS).sort(), [...new Set([...DOCUMENTED.common, ...Object.values(DOCUMENTED.events).flat()])].sort());
  for (const e of Object.values(EVENTS)) assert.ok(typeof e.when === 'string' && e.when.length > 10);
  assert.ok(Object.keys(AGENT_ERRORS).every((c) => ERROR_CODES.includes(c)), 'every agent error code is a listed word');
  assert.equal(HOST, 'https://us.i.posthog.com');
  assert.equal(PATH, '/batch/');
  assert.match(TOKEN, /^(phc_[A-Za-z0-9]{20,80})?$/, 'the token is a public project key, or empty (inert)');
});

test('telemetry: buckets are coarse and closed', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 6, 7, 10, 11, 20, 21, 500].map(tabsBucket), ['0', '1', '2-3', '2-3', '4-6', '4-6', '7-10', '7-10', '11-20', '11-20', '21+', '21+']);
  assert.deepEqual([0, 9999, 10000, 59999, 60000, 299999, 300000, 899999, 900000, 3599999, 3600000, 14399999, 14400000, 9e9].map(durationBucket),
    ['<10s', '<10s', '10s-1m', '10s-1m', '1-5m', '1-5m', '5-15m', '5-15m', '15-60m', '15-60m', '1-4h', '1-4h', '4h+', '4h+']);
  for (const bad of [-1, NaN, Infinity, '5', null, undefined]) { assert.equal(tabsBucket(bad), null); assert.equal(durationBucket(bad), null); }
  assert.equal(errorCode('window-hidden'), 'window_hidden');
  assert.equal(errorCode('needs_person'), 'needs_person');
  assert.equal(errorCode('https://evil.example/x'), 'other', 'anything that is not a listed word becomes "other"');
  assert.equal(errorCode('zebra-typed-4417'), 'other');
  assert.equal(errorCode(''), null);
});

test('telemetry: a URL, title, typed value or any unlisted field makes an event invalid (allow-list, not block-list)', () => {
  const good = buildEvent({ event: 'recording_started', props: { surface: 'panel', tabs: '2-3' } }, CTX);
  assert.equal(eventProblem(good), null);
  const variants = [
    ['url', 'https://mail.google.com/mail/u/0/#inbox'], ['$current_url', 'https://x.test/'], ['title', 'Quarterly Fjord Report'],
    ['value', 'zebra-typed-4417'], ['host', 'mail.google.com'], ['recordingId', 's1700000000000'], ['path', '/home/sara/run.mp4'],
    ['note', 'Call Sara'], ['agent', 'claude-code'], ['user', 'sara'], ['hostname', 'SARA-LAPTOP'], ['tabId', 12], ['$ip', '10.0.0.1'],
    ['$set', { email: 'sara@x.test' }], ['anything_new', true],
  ];
  for (const [k, v] of variants) {
    const e = structuredClone(good);
    e.properties[k] = v;
    assert.match(String(eventProblem(e)), /not allowed/, k + ' must be refused');
  }
  // a listed field holding free text is refused too
  for (const [k, v] of [['surface', 'https://x.test'], ['tabs', '3'], ['tabs', 3], ['app_version', '1.0.0 (Sara)'], ['browser_family', 'Chrome 131 on SARA-LAPTOP'], ['$geoip_disable', false], ['$process_person_profile', true]]) {
    const e = structuredClone(good);
    e.properties[k] = v;
    assert.match(String(eventProblem(e)), /value that is not allowed/, k + '=' + v);
  }
  assert.match(String(eventProblem({ ...good, timestamp: '2026-12-11T10:00:00Z' })), /unknown key/);
  assert.match(String(eventProblem({ ...good, distinct_id: 'sara@x.test' })), /install id/);
  assert.match(String(eventProblem({ ...good, event: '$pageview' })), /unknown event/);
  const missing = structuredClone(good); delete missing.properties.$geoip_disable;
  assert.match(String(eventProblem(missing)), /missing/);
  assert.equal(payloadProblem({ api_key: 'phc_' + 'a'.repeat(40), batch: [good] }), null);
  assert.match(String(payloadProblem({ api_key: 'phc_' + 'a'.repeat(40), batch: [good], $ip: null })), /unknown key/);
  assert.match(String(payloadProblem({ api_key: 'phc_' + 'a'.repeat(40), batch: [] })), /1 to 50/);
});

test('telemetry: diagnostics entries map to the listed events and copy no string from the entry', () => {
  const cases = [
    [{ type: 'recording.start', src: 'sw', via: 'popup', tabs: 3, scope: 'tabs', quality: 'full', origin: 'https://mail.google.com' }, 'recording_started', { surface: 'panel', tabs: '2-3' }],
    [{ type: 'recording.start', src: 'sw', via: 'agent', tabs: 1 }, null],
    [{ type: 'recording.stop', src: 'sw', via: 'popup', ms: 125000, error: false }, 'recording_stopped', { surface: 'panel', duration: '1-5m' }],
    [{ type: 'recording.stop', src: 'sw', via: 'agent', ms: 5000, error: false, reason: 'idle' }, 'recording_stopped', { surface: 'auto', duration: '<10s' }],
    [{ type: 'recording.stop', src: 'sw', via: 'agent', ms: 5000, error: false, reason: 'agent' }, 'recording_stopped', { surface: 'agent', duration: '<10s' }],
    [{ type: 'recording.stop', src: 'sw', via: 'max_duration', keyed: true, ms: 9e6, error: false }, 'recording_stopped', { surface: 'auto', duration: '1-4h' }],
    [{ type: 'recording.stop', src: 'sw', via: 'person', keyed: true, ms: 70000, error: false }, 'recording_stopped', { surface: 'panel', duration: '1-5m' }],
    [{ type: 'recording.stop', src: 'sw', via: 'error', ms: 70000, error: true }, 'recording_stopped', { surface: 'auto', duration: '1-5m' }],
    [{ type: 'export.done', src: 'viewer', kind: 'sop', ms: 4000, bytes: 1234, mime: 'text/markdown' }, 'export_finished', { surface: 'panel', export_kind: 'sop', ok: true, duration: '<10s' }],
    [{ type: 'export.failed', src: 'viewer', kind: 'video', ms: 40000, reason: 'window-hidden', message: 'Quarterly Fjord Report failed' }, 'export_finished', { surface: 'panel', export_kind: 'video', ok: false, error_code: 'window_hidden', duration: '10s-1m' }],
    [{ type: 'export.cancelled', src: 'viewer', kind: 'video', ms: 1000, reason: 'user' }, 'export_finished', { surface: 'panel', export_kind: 'video', ok: false, error_code: 'user', duration: '<10s' }],
    [{ type: 'export.done', src: 'viewer', kind: 'video', ms: 1000, agent: true }, null],
    [{ type: 'export.done', src: 'viewer', kind: 'video', via: 'agent-native', frames: 10 }, 'export_finished', { surface: 'agent', export_kind: 'video', ok: true }],
    [{ type: 'export.done', src: 'content', kind: 'video', ms: 1 }, null],
    [{ type: 'autoexport', src: 'sw', kind: 'sop', state: 'done' }, 'export_finished', { surface: 'auto', export_kind: 'sop', ok: true }],
    [{ type: 'autoexport', src: 'sw', kind: 'sop', state: 'failed', code: 'unredacted' }, 'export_finished', { surface: 'auto', export_kind: 'sop', ok: false, error_code: 'other' }],
    [{ type: 'autoexport', src: 'sw', kind: 'video', state: 'failed', code: 'export_failed' }, 'export_finished', { surface: 'auto', export_kind: 'video', ok: false, error_code: 'export_failed' }],
    [{ type: 'autoexport', src: 'sw', kind: 'video', state: 'needs_person', job: true }, null, null, 'running'],
    [{ type: 'autoexport', src: 'sw', kind: 'video', state: 'running', job: false }, null, null, 'running'],
    [{ type: 'autoexport', src: 'sw', kind: 'video', state: 'needs_person', code: 'forbidden', job: false }, 'export_finished', { surface: 'auto', export_kind: 'video', ok: false, error_code: 'needs_person' }],
    [{ type: 'autoexport', src: 'sw', kind: 'video', state: 'skipped', code: 'disabled' }, 'export_finished', { surface: 'auto', export_kind: 'video', ok: false, error_code: 'skipped' }],
    [{ type: 'agent.cmd', src: 'sw', cmd: 'start', via: 'native', client: 'mcp', agent: 'claude-code', ok: true, ms: 40 }, 'recording_started', { surface: 'mcp' }],
    [{ type: 'agent.cmd', src: 'sw', cmd: 'start', via: 'page', agent: 'browser', ok: true, ms: 40 }, 'recording_started', { surface: 'agent_page' }],
    [{ type: 'agent.cmd', src: 'sw', cmd: 'recording.export', via: 'native', client: 'cli', ok: true, ms: 15000 }, 'export_finished', { surface: 'cli', export_kind: 'session', ok: true, duration: '10s-1m' }],
    [{ type: 'agent.cmd', src: 'sw', cmd: 'recording.sop', via: 'native', ok: true, ms: 100 }, 'export_finished', { surface: 'sdk', export_kind: 'sop', ok: true, duration: '<10s' }],
    [{ type: 'agent.cmd', src: 'sw', cmd: 'status', via: 'native', client: 'cli', ok: true, ms: 3 }, null],
    [{ type: 'agent.cmd', src: 'sw', cmd: 'stop', via: 'native', client: 'cli', ok: false, code: 'conflict', ms: 3 }, 'agent_error', { surface: 'cli', error_code: 'conflict' }],
    [{ type: 'agent.cmd', src: 'sw', cmd: 'start', via: 'test', ok: true }, null],
    [{ type: 'style.fetch', src: 'sw', origin: 'https://mail.google.com' }, null],
    [{ type: 'error', src: 'viewer', message: 'zebra-typed-4417' }, null],
  ];
  for (const [entry, event, props, autoVideo] of cases) {
    const m = fromDiag(entry);
    if (autoVideo) { assert.deepEqual(m, { event: null, autoVideo }); continue; }
    if (!event) { assert.equal(m, null, JSON.stringify(entry)); continue; }
    assert.equal(m.event, event, JSON.stringify(entry));
    assert.deepEqual(m.props, props, JSON.stringify(entry));
    assert.equal(eventProblem(buildEvent(m, CTX)), null);
  }
});

test('telemetry: entries stuffed with page content, addresses, titles and typed text still send none of it', () => {
  const types = ['recording.start', 'recording.stop', 'export.done', 'export.failed', 'export.cancelled', 'autoexport', 'agent.cmd'];
  const srcs = ['sw', 'viewer'];
  const vias = ['popup', 'agent', 'native', 'page', 'idle', 'agent-native', ...SECRETS];
  let built = 0;
  for (const type of types) for (const src of srcs) for (const via of vias) for (const secret of SECRETS) {
    const entry = { type, src, via, kind: Math.random() < 0.5 ? 'video' : 'sop', ms: 1000 * Math.floor(Math.random() * 99999), tabs: Math.floor(Math.random() * 30),
      state: 'failed', code: secret, reason: secret, cmd: 'start', ok: false, client: secret, agent: secret, url: secret, origin: secret, title: secret, text: secret, value: secret, label: secret, message: secret, sessionId: secret, id: secret, file: secret };
    const m = fromDiag(entry);
    if (!m || !m.event) continue;
    const e = buildEvent(m, CTX);
    assert.equal(eventProblem(e), null);
    const json = JSON.stringify(e);
    for (const s of SECRETS) assert.ok(!json.includes(s), type + ' leaked ' + s);
    built++;
  }
  assert.ok(built > 100, 'the stuffed entries did produce events: ' + built);
});

test('telemetry: browser and OS families come from fixed words', () => {
  assert.equal(browserFamily({ userAgentData: { brands: [{ brand: 'Chromium' }, { brand: 'Google Chrome' }] } }), 'chrome');
  assert.equal(browserFamily({ userAgentData: { brands: [{ brand: 'Microsoft Edge' }] } }), 'edge');
  assert.equal(browserFamily({ userAgentData: { brands: [{ brand: 'Chromium' }] } }), 'chromium');
  assert.equal(browserFamily({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36' }), 'chromium');
  assert.equal(browserFamily(undefined), 'other');
  assert.equal(osFamily({ userAgentData: { platform: 'Windows' } }), 'windows');
  assert.equal(osFamily({ userAgentData: { platform: 'macOS' } }), 'macos');
  assert.equal(osFamily({ userAgentData: { platform: 'Chrome OS' } }), 'chromeos');
  assert.equal(osFamily({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' }), 'linux');
  assert.equal(osFamily({}), 'other');
  for (const b of ['chrome', 'edge', 'chromium', 'other']) assert.ok(FIELDS.browser_family(b));
});

// ---------- the sender ----------
function harness(over = {}, initial = {}) {
  const store = structuredClone(initial);
  const fetches = [];
  const timers = new Map();
  let seq = 0, clock = 1_800_000_000_000;
  const storage = {
    get: async (keys) => { const out = {}; for (const k of [].concat(keys)) if (k in store) out[k] = structuredClone(store[k]); return out; },
    set: async (o) => { const changes = {}; for (const [k, v] of Object.entries(o)) { changes[k] = { oldValue: store[k], newValue: v }; store[k] = structuredClone(v); } listeners.forEach((f) => f(changes, 'local')); },
  };
  const listeners = [];
  let respond = () => ({ status: 200 });
  const fetch = (url, init) => {
    fetches.push({ url, init, body: JSON.parse(init.body), text: init.body });
    const r = respond(url, init);
    return r instanceof Promise ? r : Promise.resolve(r);
  };
  const t = createTelemetry({
    storage, fetch, version: '1.0.0', nav: { userAgentData: { brands: [{ brand: 'Google Chrome' }], platform: 'Linux' } },
    now: () => clock, uuid: () => ID, setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; }, clearTimer: (id) => timers.delete(id), ...over,
  });
  listeners.push((c, a) => t.onChanged(c, a));
  const runTimers = async () => { for (const [id, x] of [...timers]) { timers.delete(id); x.fn(); } await new Promise((r) => setTimeout(r, 5)); };
  return { t, store, fetches, timers, runTimers, storage, setRespond: (f) => { respond = f; }, advance: (ms) => { clock += ms; } };
}
const START = { type: 'recording.start', src: 'sw', via: 'popup', tabs: 2, t: 1 };
const STOP = { type: 'recording.stop', src: 'sw', via: 'popup', ms: 61000, error: false };

test('sender: off by default: nothing is mapped, queued, timed or fetched, and no install id exists', async () => {
  const h = harness();
  await h.t.ready;
  for (let i = 0; i < 200; i++) assert.equal(h.t.observe(i % 2 ? START : STOP), false);
  assert.equal(h.timers.size, 0, 'no flush is scheduled');
  await h.t.flush();
  await h.runTimers();
  assert.equal(h.fetches.length, 0);
  const s = await h.t.status();
  assert.equal(s.enabled, false);
  assert.equal(s.installId, null);
  assert.equal(s.waiting, 0);
  assert.deepEqual(s.sent, []);
  assert.deepEqual(Object.keys(h.store), [], 'nothing was written');
});

test('sender: before its state is read from storage it treats the switch as off', async () => {
  const h = harness({}, { [STATE_KEY]: { enabled: true, installId: ID } });
  assert.equal(h.t.observe(START), false);
  await h.t.ready;
  assert.equal(h.t.observe(START), true);
});

test('sender: on: one batched POST of allow-listed events, no cookies or referrer, logged verbatim', async () => {
  const h = harness();
  const on = await h.t.set(true, 'panel');
  assert.equal(on.enabled, true);
  assert.equal(on.installId, ID);
  assert.equal(h.store[STATE_KEY].installId, ID);
  assert.equal(h.t.observe(START), true);
  assert.equal(h.t.observe(STOP), true);
  assert.equal(h.t.observe({ type: 'style.fetch', src: 'sw', origin: 'https://x.test' }), false);
  assert.equal(h.fetches.length, 0, 'batched, not sent at once');
  assert.equal(h.timers.size, 1);
  assert.equal([...h.timers.values()][0].ms, 5000);
  await h.runTimers();
  assert.equal(h.fetches.length, 1);
  const f = h.fetches[0];
  assert.equal(f.url, HOST + PATH);
  assert.equal(f.init.method, 'POST');
  assert.equal(f.init.credentials, 'omit');
  assert.equal(f.init.referrerPolicy, 'no-referrer');
  assert.equal(f.init.redirect, 'error');
  assert.ok(f.init.signal, 'every request can be aborted');
  assert.equal(payloadProblem(f.body), null);
  assert.deepEqual(f.body.batch.map((e) => e.event), ['analytics_enabled', 'recording_started', 'recording_stopped']);
  assert.deepEqual(f.body.batch[0].properties, { app_version: '1.0.0', browser_family: 'chrome', os_family: 'linux', surface: 'panel', $process_person_profile: false, $geoip_disable: true });
  const s = await h.t.status();
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].body, f.text, 'the log holds the exact request body');
  assert.equal(s.sent[0].status, 200);
});

test('sender: twenty events go at once; the log keeps the last few payloads only', async () => {
  const h = harness();
  await h.t.set(true, 'panel');
  for (let i = 0; i < 19; i++) h.t.observe(START);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.fetches.length, 1, 'the 20th event (with analytics_enabled) sends the batch');
  assert.equal(h.fetches[0].body.batch.length, 20);
  assert.equal(h.fetches[0].body.batch[0].properties.surface, 'panel');
  for (let i = 0; i < LOG_MAX + 5; i++) { h.t.observe(STOP); await h.t.flush(); }
  assert.equal((await h.t.status()).sent.length, LOG_MAX);
});

test('sender: switching off drops what waits, aborts a request in flight, deletes the install id, and sends nothing more', async () => {
  const h = harness();
  await h.t.set(true, 'panel');
  let aborted = false;
  h.setRespond((url, init) => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }); }));
  h.t.observe(START);
  await h.runTimers();
  assert.equal(h.fetches.length, 1, 'a request is in flight');
  h.t.observe(STOP);
  const off = await h.t.set(false, 'panel');
  assert.equal(aborted, true, 'the request in flight was aborted');
  assert.equal(off.enabled, false);
  assert.equal(off.installId, null);
  assert.equal(off.waiting, 0);
  assert.deepEqual(h.store[STATE_KEY], { enabled: false, changedAt: 1_800_000_000_000, changedFrom: 'panel' }, 'no install id is kept');
  assert.equal(h.timers.size, 0);
  for (let i = 0; i < 50; i++) assert.equal(h.t.observe(START), false);
  await h.runTimers();
  await h.t.flush();
  assert.equal(h.fetches.length, 1);
  await new Promise((r) => setTimeout(r, 10));
  assert.match(String((await h.t.status()).sent.at(-1).status), /cancelled/);
});

test('sender: switching off aborts every request still running, not only the latest', async () => {
  const h = harness({ batchMax: 2 });
  await h.t.set(true, 'panel');
  const aborted = [];
  h.setRespond((url, init) => new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => { aborted.push(url); reject(new Error('aborted')); }); }));
  h.t.observe(START);
  await new Promise((r) => setTimeout(r, 5));
  h.t.observe(START);
  h.t.observe(STOP);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(h.fetches.length, 2, 'two batches are in flight at once');
  await h.t.set(false, 'panel');
  assert.equal(aborted.length, 2, 'both were aborted');
});

test('sender: an automatic video is counted once, from its own record; other agent videos still count', async () => {
  const h = harness();
  await h.t.set(true, 'panel');
  const studio = { type: 'export.done', src: 'viewer', kind: 'video', via: 'agent-native', frames: 10 };
  const auto = (state, code) => ({ type: 'autoexport', src: 'sw', kind: 'video', state, ...(code ? { code } : {}) });
  const sent = () => h.t.status().then((s) => s.waiting);
  assert.equal(h.t.observe(studio), true, 'an agent video with no automatic video running');
  assert.equal(h.t.observe(auto('running')), false, 'running is not an event');
  assert.equal(h.t.observe(studio), false, "Studio's result of the automatic video");
  assert.equal(h.t.observe(auto('done')), true, 'its record is the one counted');
  h.advance(5000);
  assert.equal(h.t.observe(studio), false, "Studio's result arriving a little after the record");
  h.advance(15001);
  assert.equal(h.t.observe(studio), true, 'a later agent video counts');
  assert.equal(h.t.observe(auto('failed', 'conflict')), true, 'an automatic failure Studio never reported counts');
  h.advance(15001);
  assert.equal(h.t.observe(studio), true, 'and does not swallow the next agent video');
  assert.equal(h.t.observe({ ...auto('needs_person'), job: true }), false, 'needs_person with a job waits for Studio');
  assert.equal(h.t.observe(studio), false, 'meanwhile Studio results are the automatic video\'s');
  assert.equal(h.t.observe(auto('done')), true);
  h.advance(15001);
  assert.equal(h.t.observe({ ...auto('needs_person', 'forbidden'), job: false }), true, 'needs_person without a job is final and counted');
  h.advance(15001);
  assert.equal(h.t.observe(studio), true, 'and closes the window: the next agent video counts');
  assert.equal(await sent(), 9, 'analytics_enabled and the eight counted above');
});

test('sender: turned off in another context (storage change) stops at once; a flush re-reads the switch first', async () => {
  const h = harness();
  await h.t.set(true, 'panel');
  h.t.observe(START);
  // another worker instance or the CLI writes the switch off without this sender's onChanged (worker restarted)
  const raw = h.store; raw[STATE_KEY] = { enabled: false };
  await h.runTimers();
  assert.equal(h.fetches.length, 0, 'the flush saw the switch off in storage and sent nothing');
  assert.equal(h.t.enabled, false);
  const h2 = harness();
  await h2.t.set(true, 'panel');
  h2.t.observe(START);
  await h2.storage.set({ [STATE_KEY]: { enabled: false } });
  assert.equal(h2.timers.size, 0);
  assert.equal((await h2.t.status()).waiting, 0);
  await h2.runTimers();
  assert.equal(h2.fetches.length, 0);
});

test('sender: a failing or hanging network never throws, never retries, and is timed out', async () => {
  const h = harness({ timeoutMs: 20, setTimer: setTimeout, clearTimer: clearTimeout, flushMs: 1 });
  await h.t.set(true, 'panel');
  h.setRespond(() => { throw new Error('offline'); });
  h.t.observe(START);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.fetches.length, 1);
  assert.equal((await h.t.status()).sent.at(-1).status, 'network error');
  h.setRespond((url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
  h.t.observe(STOP);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(h.fetches.length, 2, 'no retry');
  assert.equal((await h.t.status()).sent.at(-1).status, 'timeout');
  assert.doesNotThrow(() => h.t.observe(null));
  assert.doesNotThrow(() => h.t.observe({ get type() { throw new Error('x'); } }));
});

test('sender: an empty token keeps analytics inert even with the switch on', async () => {
  const h = harness({ token: '' });
  await h.t.set(true, 'panel');
  assert.equal(h.t.observe(START), false);
  await h.runTimers();
  await h.t.flush();
  assert.equal(h.fetches.length, 0);
  assert.equal((await h.t.status()).inert, true);
});

test('sender: while a do-not-track agent command runs, nothing it causes is counted', async () => {
  const h = harness();
  await h.t.set(true, 'panel');
  const release = h.t.hold();
  assert.equal(h.t.observe(START), false);
  release();
  release();
  assert.equal(h.t.observe(START), true);
});

test('sender: agent errors are sent at most once per caller kind and code every ten minutes', async () => {
  const h = harness();
  await h.t.set(true, 'panel');
  const err = (code, client = 'cli') => ({ type: 'agent.cmd', src: 'sw', cmd: 'video.status', via: 'native', client, ok: false, code });
  assert.equal(h.t.observe(err('conflict')), true);
  assert.equal(h.t.observe(err('conflict')), false);
  assert.equal(h.t.observe(err('conflict', 'mcp')), true);
  assert.equal(h.t.observe(err('timeout')), true);
  h.advance(600001);
  assert.equal(h.t.observe(err('conflict')), true);
});

test('sender: neither stored nor live preferences can redirect requests, even to loopback', async () => {
  const h = harness({}, { abxTelemetryTestHost: 'http://127.0.0.1:4318' });
  await h.t.set(true, 'panel');
  await h.runTimers();
  assert.equal(h.fetches[0].url, HOST + PATH);
  await h.storage.set({ abxTelemetryTestHost: 'http://localhost:4319' });
  h.t.observe(START);
  await h.runTimers();
  assert.equal(h.fetches[1].url, HOST + PATH);
  assert.equal((await h.t.status()).host, HOST);
});

test('sender: only Settings may opt in', async () => {
  const h = harness();
  await assert.rejects(h.t.set(true, 'cli'), /Settings/);
  await assert.rejects(h.t.set(true), /Settings/);
  assert.equal((await h.t.status()).enabled, false);
  assert.equal(h.fetches.length, 0);
});

test('sender: turning on twice keeps one install id and one analytics_enabled', async () => {
  const h = harness();
  await h.t.set(true, 'panel');
  await h.t.set(true, 'panel');
  await h.runTimers();
  assert.equal(h.fetches.length, 1);
  assert.deepEqual(h.fetches[0].body.batch.map((e) => e.event), ['analytics_enabled']);
  assert.equal(h.store[STATE_KEY].changedFrom, 'panel');
});

// ---------- the offview command and the Node SDK ----------
test('cli: telemetry parses status|on|off|show, and DO_NOT_TRACK or OFFVIEW_TELEMETRY=0 force it off', () => {
  assert.deepEqual(toRequest(['telemetry']).telemetry, 'status');
  for (const s of ['status', 'on', 'off', 'show']) assert.equal(toRequest(['telemetry', s]).telemetry, s);
  assert.throws(() => toRequest(['telemetry', 'maybe']), /status, on, off, show/);
  assert.throws(() => toRequest(['telemetry', 'on', 'now']), /status, on, off, show/);
  assert.equal(telemetryForcedOff({}), null);
  assert.equal(telemetryForcedOff({ DO_NOT_TRACK: '1' }), 'DO_NOT_TRACK');
  assert.equal(telemetryForcedOff({ DO_NOT_TRACK: 'true' }), 'DO_NOT_TRACK');
  assert.equal(telemetryForcedOff({ DO_NOT_TRACK: '0' }), null);
  assert.equal(telemetryForcedOff({ DO_NOT_TRACK: '' }), null);
  for (const v of ['0', 'false', 'off', 'OFF']) assert.equal(telemetryForcedOff({ OFFVIEW_TELEMETRY: v }), 'OFFVIEW_TELEMETRY');
  assert.equal(telemetryForcedOff({ OFFVIEW_TELEMETRY: '1' }), null);
});

// A stand-in for the native host: proves the token like the real one and answers with the given function.
async function fakeHost(answer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovt-'));
  const token = ensureToken(dir);
  const seen = [];
  const srv = net.createServer((s) => {
    s.write(JSON.stringify({ type: 'challenge', v: 1, nonce: 'n'.repeat(32) }) + '\n');
    s.on('data', lineDecoder((l) => {
      const m = JSON.parse(l);
      if (m.type === 'auth') s.write(JSON.stringify({ type: 'ready', mac: mac(token, 'blackbox-host', m.cnonce) }) + '\n');
      if (m.type === 'req') { seen.push(m.req); s.write(JSON.stringify({ type: 'res', id: m.id, res: answer(m.req) }) + '\n'); }
    }));
  });
  await new Promise((r) => srv.listen(endpoint(dir), r));
  return { dir, seen, close: () => { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
const BIN = fileURLToPath(new URL('../agent/offview.mjs', import.meta.url));
const run = (args, env = {}) => new Promise((resolve) => {
  const base = { ...process.env };
  delete base.DO_NOT_TRACK; delete base.OFFVIEW_TELEMETRY;
  execFile(process.execPath, [BIN, ...args], { env: { ...base, ...env } }, (e, out, err) => resolve({ code: e ? e.code : 0, out, err }));
});

test('sdk: requests say which client sent them and carry noTrack under DO_NOT_TRACK', { skip: process.platform === 'win32' }, async (t) => {
  const h = await fakeHost(() => ({ v: 1, ok: true, result: { recording: false } }));
  t.after(h.close);
  await new Offview({ dir: h.dir, client: 'mcp', env: {} }).call('status');
  await new Offview({ dir: h.dir, client: 'cli', env: { DO_NOT_TRACK: '1' } }).call('status');
  await new Offview({ dir: h.dir, env: {} }).call('status');
  assert.deepEqual(h.seen.map((r) => [r.client, r.noTrack]), [['mcp', undefined], ['cli', true], [undefined, undefined]]);
});

test('cli: offview telemetry on|off|status|show over the bridge; on is refused under DO_NOT_TRACK without asking the browser', { skip: process.platform === 'win32' }, async (t) => {
  let state = { enabled: false, inert: false, installId: null, changedAt: null, changedFrom: null, host: HOST, waiting: 0, sent: [] };
  const h = await fakeHost((req) => {
    if (req.cmd === 'telemetry.set') state = { ...state, enabled: req.args.enabled, installId: req.args.enabled ? ID : null, changedFrom: 'cli', sent: [{ at: 1, url: HOST + PATH, status: 200, body: '{"api_key":"phc_x","batch":[]}' }] };
    return { v: 1, ok: true, result: state };
  });
  t.after(h.close);
  let r = await run(['telemetry', '--dir', h.dir]);
  assert.equal(r.code, 0);
  assert.equal(JSON.parse(r.out).enabled, false);
  r = await run(['telemetry', 'on', '--dir', h.dir]);
  assert.equal(r.code, 1);
  assert.match(r.err, /Settings > Usage data/);
  assert.equal(state.enabled, false);
  state = { ...state, enabled: true, installId: ID, changedFrom: 'panel', sent: [{ at: 1, url: HOST + PATH, status: 200, body: '{"api_key":"phc_x","batch":[]}' }] };
  r = await run(['telemetry', 'show', '--dir', h.dir]);
  assert.deepEqual(JSON.parse(r.out).sent.map((x) => x.body), ['{"api_key":"phc_x","batch":[]}'], 'show prints the bodies verbatim');
  assert.deepEqual(h.seen.map((x) => [x.cmd, x.client, x.args?.enabled]), [['telemetry.status', 'cli', undefined], ['telemetry.status', 'cli', undefined]]);
  const DNT = { DO_NOT_TRACK: '1' };
  r = await run(['telemetry', 'on', '--dir', h.dir], DNT);
  assert.equal(r.code, 1);
  assert.match(r.err, /DO_NOT_TRACK/);
  assert.equal(h.seen.length, 2, 'nothing reached the browser');
  r = await run(['telemetry', 'status', '--dir', h.dir], DNT);
  assert.equal(JSON.parse(r.out).forcedOffHere, 'DO_NOT_TRACK');
  r = await run(['telemetry', 'off', '--dir', h.dir], DNT);
  assert.equal(r.code, 0);
  assert.equal(h.seen.at(-1).noTrack, true);
  assert.equal(JSON.parse(r.out).enabled, false);
});

test('cli: telemetry without a bridge says where the switch is and exits 3', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovt-none-'));
  const r = await run(['telemetry', 'status', '--dir', dir]);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.code, 3);
  assert.match(r.err, /Settings > Usage data/);
});

// ---------- the bridge in the service worker ----------
test('bridge: telemetry commands answer the offview command only; DO_NOT_TRACK holds events for the command it marks', async (t) => {
  const kv = new Map(), store = {};
  const request = (fn) => { const r = {}; queueMicrotask(() => { r.result = fn(); r.onsuccess?.(); }); return r; };
  const before = { chrome: globalThis.chrome, indexedDB: globalThis.indexedDB };
  t.after(() => { for (const k of ['chrome', 'indexedDB']) { if (before[k] === undefined) delete globalThis[k]; else globalThis[k] = before[k]; } });
  globalThis.indexedDB = { open: () => request(() => ({ transaction() {
    const tx = { objectStore: () => ({ get: (k) => request(() => kv.get(k)), put: (v, k) => request(() => { kv.set(k, structuredClone(v)); queueMicrotask(() => tx.oncomplete?.()); }) }) };
    return tx;
  } })) };
  const sent = [];
  let onMsg = null;
  const port = { onMessage: { addListener: (f) => { onMsg = f; } }, onDisconnect: { addListener() {} }, postMessage: (m) => sent.push(m), disconnect() {} };
  globalThis.chrome = {
    runtime: { id: 'ext', getURL: (p) => 'chrome-extension://ext/' + p, connectNative: () => port },
    alarms: { onAlarm: { addListener() {} }, create() {}, clear: async () => {} },
    storage: { session: { get: async (k) => ({ [k]: store[k] }), set: async (o) => Object.assign(store, o) }, local: { remove: async () => {} } },
  };
  const { installAgent } = await import('../extension/agent/sw-agent.js');
  const { fakeDeps } = await import('./agent-fakes.mjs');
  const h = harness();
  const holds = [];
  const telemetry = { set: h.t.set, status: h.t.status, hold: () => { holds.push('held'); const r = h.t.hold(); return () => { holds.push('released'); r(); }; } };
  const { deps } = fakeDeps();
  const agent = installAgent(Object.assign(deps, { telemetry }));
  await agent.onConsent({ set: { enabled: true } }, { id: 'ext', url: 'chrome-extension://ext/settings.html' });
  for (let i = 0; i < 50 && !onMsg; i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(onMsg, 'the bridge connected');
  const ask = async (id, req) => {
    onMsg({ type: 'req', id, req });
    for (let i = 0; i < 100; i++) { const m = sent.find((x) => x.type === 'res' && x.id === id); if (m) return JSON.parse(m.json); await new Promise((r) => setTimeout(r, 5)); }
    throw new Error('no answer to ' + id);
  };
  let r = await ask(1, { cmd: 'telemetry.status', client: 'mcp' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'forbidden', 'not for the MCP server');
  r = await ask(2, { cmd: 'telemetry.set', args: { enabled: true }, client: 'cli', noTrack: true });
  assert.equal(r.error.code, 'forbidden', 'DO_NOT_TRACK refuses on');
  assert.equal((await h.t.status()).enabled, false);
  r = await ask(3, { cmd: 'telemetry.set', args: { enabled: 'yes' }, client: 'cli' });
  assert.equal(r.error.code, 'bad_request');
  r = await ask(4, { cmd: 'telemetry.set', args: { enabled: true }, client: 'cli' });
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'forbidden');
  assert.match(r.error.message, /Settings > Usage data/);
  assert.equal((await h.t.status()).enabled, false);
  assert.equal(h.store[STATE_KEY], undefined);
  await h.t.set(true, 'panel');
  r = await ask(5, { cmd: 'telemetry.status', client: 'cli' });
  assert.equal(r.result.installId, ID);
  r = await ask(6, { cmd: 'status', client: 'cli', noTrack: true });
  assert.equal(r.ok, true);
  assert.deepEqual(holds, ['held', 'released'], 'a do-not-track command is held while it runs');
  r = await ask(7, { cmd: 'status', client: 'cli' });
  assert.deepEqual(holds, ['held', 'released'], 'other commands are not');
  r = await ask(8, { cmd: 'telemetry.set', args: { enabled: false }, client: 'cli', noTrack: true });
  assert.equal(r.result.enabled, false, 'off is always allowed');
  assert.equal(r.result.installId, null);
  await h.t.set(true, 'panel');
  r = await ask(9, { cmd: 'telemetry.set', args: { enabled: false }, client: 'mcp' });
  assert.deepEqual(r.result, { enabled: false }, 'opt-out does not grant access to the sent log');
  assert.equal((await h.t.status()).enabled, false);
  await agent.onConsent({ set: { enabled: false } }, { id: 'ext', url: 'chrome-extension://ext/settings.html' });
});
