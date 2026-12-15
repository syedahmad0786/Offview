import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../extension/agent/router.js';
import { validateRequest, AGENT_DEFAULTS } from '../extension/agent/protocol.js';
import { cleanConsent, mergeConsent } from '../extension/agent/consent.js';
import { toRequest } from '../agent/offview.mjs';
import { fakeDeps } from './agent-fakes.mjs';

const req = (cmd, args = {}, agent = 'aside') => ({ v: 1, id: 'r', cmd, args, agent });
const native = { via: 'native' };
const page = (id = 30, groupId = -1) => ({ via: 'page', callerTab: { id, groupId, windowId: 1 } });

function bench() {
  const { deps, db } = fakeDeps();
  db.openTabs.push({ id: 30, windowId: 1, groupId: -1, url: 'chrome-extension://x/agent.html' }, { id: 31, windowId: 1, groupId: -1, url: 'chrome-extension://x/agent.html' });
  return { deps, db, r: createRouter(deps) };
}

test('open: agent page only, http(s) only, needs a live recording unless start is true', async () => {
  const { r, db } = bench();
  let res = await r.handle(req('open', { sessionKey: 'k1', url: 'https://example.com/' }), native);
  assert.equal(res.error.code, 'forbidden');
  res = await r.handle(req('open', { sessionKey: 'k1', url: 'https://example.com/' }), { via: 'page' });
  assert.equal(res.error.code, 'forbidden', 'no sender tab, no claim');
  for (const url of ['javascript:alert(1)', 'chrome://settings', 'file:///etc/passwd', 'not a url']) {
    assert.equal((await r.handle(req('open', { sessionKey: 'k1', url }), page())).error.code, 'bad_request', url);
  }
  res = await r.handle(req('open', { sessionKey: 'k1', url: 'https://example.com/' }), page());
  assert.equal(res.error.code, 'conflict');
  assert.match(res.error.hint, /start=true/);
  assert.equal(db.started.length, 0, 'open alone starts nothing');
  assert.equal(validateRequest(req('open', { url: 'https://example.com/', tabId: 5 })).ok, false, 'the tab is never an argument');
});

test('open with start=true claims the calling tab from the sender and navigates it', async () => {
  const { r, db } = bench();
  const res = await r.handle(req('open', { sessionKey: 'k1', url: 'https://example.com/a', start: true, follow: ['example.com'] }), page(30));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual([res.result.tabId, res.result.started], [30, true]);
  assert.deepEqual([db.started[0].scope, db.started[0].tabIds, db.started[0].opening, db.started[0].follow, db.started[0].startedBy.callerKey], ['tabs', [30], true, ['example.com'], 'k1']);
  assert.deepEqual(db.openedTabs[0].callerTab, { id: 30, groupId: -1, windowId: 1, openerTabId: null });
  assert.equal(db.openedTabs[0].url, 'https://example.com/a');
  assert.equal(db.openedTabs[0].sessionId, res.result.sessionId);
  // a second tab of the same task joins the same recording
  const again = await r.handle(req('open', { sessionKey: 'k1', url: 'https://example.com/b', start: true }), page(31));
  assert.deepEqual([again.result.sessionId, again.result.started, again.result.tabId], [res.result.sessionId, false, 31]);
  assert.equal(db.started.length, 1);
});

test('add-tabs claims by id or URL pattern; a tab another task holds comes back owned unless share', async () => {
  const { r, db } = bench();
  const a = (await r.handle(req('start', { sessionKey: 'a', scope: 'tabs', tabIds: [11] }), native)).result.sessionId;
  await r.handle(req('start', { sessionKey: 'b', scope: 'tabs', tabIds: [12] }), native);
  db.owned.set(11, a);
  assert.equal((await r.handle(req('tabs.add', { sessionKey: 'b' }), native)).error.code, 'bad_request');
  let res = await r.handle(req('tabs.add', { sessionKey: 'b', urls: ['mail.google.com'] }), native);
  assert.deepEqual(res.result.tabs, [{ tabId: 11, outcome: 'owned' }]);
  assert.equal(db.claims.at(-1).share, false);
  res = await r.handle(req('tabs.add', { sessionKey: 'b', urls: ['mail.google.com'], share: true }), native);
  assert.deepEqual(res.result.tabs, [{ tabId: 11, outcome: 'added' }]);
  res = await r.handle(req('tabs.add', { sessionKey: 'b', urls: ['nowhere.example'] }), native);
  assert.equal(res.error.code, 'not_found');
  assert.deepEqual(toRequest(['add-tabs', '--url', 'mail.google.com', '--share']).args, { urls: ['mail.google.com'], share: true });
});

test('follow patterns are validated and normalised at start', async () => {
  const { r, db } = bench();
  assert.equal((await r.handle(req('start', { sessionKey: 'k', follow: ['not a site'] }), native)).error.code, 'bad_request');
  const res = await r.handle(req('start', { sessionKey: 'k', scope: 'tabs', tabIds: [11], follow: ['https://Mail.Google.com/x?y=1', 'mail.google.com/x'] }), native);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(db.started[0].follow, ['mail.google.com/x']);
});

test('"Agents can export": the agent page gets the protected video and the SOP; never raw; the setting off refuses plainly', async () => {
  const { r, db, deps } = bench();
  let exported = 0;
  deps.exportVideo = async (id) => { exported++; return { id, status: 'done', bytes: 1, frames: 1, mime: 'video/mp4', delivery: 'viewer-requested' }; };
  let res = await r.handle(req('video.export', { id: 's1000' }), page());
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(exported, 1);
  assert.equal((await r.handle(req('recording.sop', { id: 's1000' }), page())).ok, true);
  db.agent.allowRaw = true;
  for (const cmd of ['recording.export', 'recording.sop', 'recording.get', 'recordings.list', 'tabs.list']) {
    res = await r.handle(req(cmd, { ...(cmd.startsWith('recording.') ? { id: 's1000' } : {}), raw: true }), page());
    assert.equal(res.error.code, 'forbidden', cmd);
    assert.match(res.error.message, /never available from the agent page/);
  }
  assert.equal((await r.handle(req('recording.get', { id: 's1000', raw: true }), native)).ok, true, 'the bridge keeps the person\'s raw setting');
  db.agent.allowExport = false;
  for (const [cmd, via] of [['video.export', page()], ['recording.sop', page()], ['recording.export', page()], ['video.export', native], ['recording.sop', native]]) {
    res = await r.handle(req(cmd, { id: 's1000' }), via);
    assert.equal(res.error.code, 'forbidden', cmd);
    assert.match(res.error.message, /turned off "Agents can export"/);
  }
  res = await r.handle(req('start', { sessionKey: 'k', autopilot: { exportSop: true } }), native);
  assert.equal(res.error.code, 'forbidden');
  assert.equal(exported, 1);
  assert.equal((await r.handle(req('status', {}), page())).result.agentControl.exportAllowed, false);
});

test('consent: exports default on once Agent control is on; everything is off while it is off', () => {
  assert.equal(AGENT_DEFAULTS.allowExport, true);
  assert.deepEqual(cleanConsent(null), { enabled: false, allowRaw: false, allowLoosen: false, allowExport: false, autoExportVideo: false, autoExportSop: false, autoStopMinutes: 0 });
  assert.deepEqual(cleanConsent(mergeConsent(null, {})), { enabled: false, allowRaw: false, allowLoosen: false, allowExport: false, autoExportVideo: false, autoExportSop: false, autoStopMinutes: 0 });
});

test('consent: a fresh enable turns "Agents can export" on', () => {
  let stored = mergeConsent(null, {});
  stored = mergeConsent(stored, { enabled: true });
  assert.deepEqual(cleanConsent(stored), { enabled: true, allowRaw: false, allowLoosen: false, allowExport: true, autoExportVideo: false, autoExportSop: false, autoStopMinutes: 0 });
  // the record a short-lived build wrote from the cleaned view (allowExport false while off) does not keep it off
  assert.equal(cleanConsent(mergeConsent({ enabled: false, allowRaw: false, allowLoosen: false, allowExport: false, autoExportVideo: false, autoExportSop: false, autoStopMinutes: 0 }, { enabled: true })).allowExport, true);
});

test('consent: the person\'s "off" for exports survives turning Agent control off and on; raw and loosen do not', () => {
  let stored = mergeConsent(null, { enabled: true });
  stored = mergeConsent(stored, { allowExport: false, allowRaw: true, allowLoosen: true });
  assert.deepEqual(cleanConsent(stored), { enabled: true, allowRaw: true, allowLoosen: true, allowExport: false, autoExportVideo: false, autoExportSop: false, autoStopMinutes: 0 });
  stored = mergeConsent(stored, { enabled: false });
  assert.deepEqual(cleanConsent(stored), { enabled: false, allowRaw: false, allowLoosen: false, allowExport: false, autoExportVideo: false, autoExportSop: false, autoStopMinutes: 0 });
  stored = mergeConsent(stored, { enabled: true });
  assert.deepEqual(cleanConsent(stored), { enabled: true, allowRaw: false, allowLoosen: false, allowExport: false, autoExportVideo: false, autoExportSop: false, autoStopMinutes: 0 });
  stored = mergeConsent(stored, { allowExport: true });
  assert.equal(cleanConsent(stored).allowExport, true);
});

test('consent: a record from an older build without the export field reads as exports on when enabled', () => {
  assert.equal(cleanConsent({ enabled: true, allowRaw: false, allowLoosen: false }).allowExport, true);
  assert.equal(cleanConsent(mergeConsent({ enabled: true, allowRaw: true, allowLoosen: false }, {})).allowExport, true);
  assert.equal(cleanConsent(mergeConsent({ enabled: true, allowRaw: true, allowLoosen: false }, {})).allowRaw, true, 'existing choices kept');
});

test('consent: auto-export and auto-stop defaults are off, kept across toggles, and zero while Agent control is off', () => {
  let stored = mergeConsent(null, { enabled: true });
  assert.deepEqual([cleanConsent(stored).autoExportVideo, cleanConsent(stored).autoExportSop, cleanConsent(stored).autoStopMinutes], [false, false, 0]);
  stored = mergeConsent(stored, { autoExportVideo: true, autoExportSop: true, autoStopMinutes: 30 });
  assert.deepEqual([cleanConsent(stored).autoExportVideo, cleanConsent(stored).autoExportSop, cleanConsent(stored).autoStopMinutes], [true, true, 30]);
  stored = mergeConsent(stored, { enabled: false });
  assert.deepEqual([cleanConsent(stored).autoExportVideo, cleanConsent(stored).autoExportSop, cleanConsent(stored).autoStopMinutes], [false, false, 0]);
  stored = mergeConsent(stored, { enabled: true });
  assert.deepEqual([cleanConsent(stored).autoExportVideo, cleanConsent(stored).autoStopMinutes], [true, 30], 'the person\'s choices come back');
  assert.equal(cleanConsent(mergeConsent(stored, { autoStopMinutes: 999 })).autoStopMinutes, 30, 'out-of-range minutes are ignored');
  assert.equal(cleanConsent(mergeConsent(stored, { autoStopMinutes: 0 })).autoStopMinutes, 0);
});

test('autopilot at start: start option, else Settings; everything off by default; "Agents can export" off wins', async () => {
  const { r, db } = bench();
  await r.handle(req('start', { sessionKey: 'a', scope: 'tabs', tabIds: [11] }), native);
  assert.equal(db.started[0].autopilot, undefined, 'defaults: no auto-export, no auto-stop');
  Object.assign(db.agent, { autoExportVideo: true, autoExportSop: false, autoStopMinutes: 20 });
  await r.handle(req('start', { sessionKey: 'b', scope: 'tabs', tabIds: [11] }), native);
  assert.deepEqual(db.started[1].autopilot, { idleMinutes: 20, exportVideo: true, exportSop: false });
  await r.handle(req('start', { sessionKey: 'c', scope: 'tabs', tabIds: [11], autopilot: { idleMinutes: 5, exportVideo: false, exportSop: true } }), native);
  assert.deepEqual(db.started[2].autopilot, { idleMinutes: 5, exportVideo: false, exportSop: true });
  db.agent.allowExport = false;
  await r.handle(req('start', { sessionKey: 'd', scope: 'tabs', tabIds: [11] }), native);
  assert.deepEqual(db.started[3].autopilot, { idleMinutes: 20, exportVideo: false, exportSop: false });
});

test('export at stop: stop option, else start option, else Settings; refused exports never block the stop', async () => {
  const { r, db, deps } = bench();
  const stops = [];
  const stop = deps.stop;
  deps.stop = async (o) => { stops.push(o.export); return stop(o); };
  const start = async (key, autopilot) => {
    const res = await r.handle(req('start', { sessionKey: key, scope: 'tabs', tabIds: [11], ...(autopilot ? { autopilot } : {}) }), native);
    if (autopilot) db.sessions.get(res.result.sessionId).autopilot = db.started.at(-1).autopilot;
    return res.result.sessionId;
  };
  await start('a');
  let res = await r.handle(req('stop', { sessionKey: 'a' }), native);
  assert.deepEqual(stops.at(-1), { video: false, sop: false }, 'off by default');
  assert.deepEqual(res.result.export, { video: false, sop: false });
  await start('b', { exportVideo: true, exportSop: true });
  await r.handle(req('stop', { sessionKey: 'b', export: { video: false } }), native);
  assert.deepEqual(stops.at(-1), { video: false, sop: true }, 'the stop option wins, the start option fills in');
  Object.assign(db.agent, { autoExportSop: true });
  await start('c');
  await r.handle(req('stop', { sessionKey: 'c' }), native);
  assert.deepEqual(stops.at(-1), { video: false, sop: true }, 'the Settings default');
  await start('d');
  await r.handle(req('stop', { sessionKey: 'd', export: { video: true } }), { via: 'message' });
  assert.deepEqual(stops.at(-1), { video: false, sop: true }, 'video from another extension page is skipped, the SOP default stays');
  db.agent.allowExport = false;
  await start('e');
  res = await r.handle(req('stop', { sessionKey: 'e', export: { video: true, sop: true } }), native);
  assert.equal(res.ok, true);
  assert.equal(res.result.recording, false);
  assert.deepEqual(stops.at(-1), { video: false, sop: false });
  assert.match(res.result.exportSkipped, /Agents can export/);
  assert.deepEqual(toRequest(['stop', '--export', 'video,sop']).args, { export: { video: true, sop: true } });
  assert.deepEqual(toRequest(['stop', '--export', 'none']).args, { export: { video: false, sop: false } });
});
