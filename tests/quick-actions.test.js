import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/words.js';
import '../extension/shared/privacy.js';
import '../extension/shared/detect.js';
import { blurOptions, recordingSopMarkdown, sessionSelfTerms, sessionSiteWords, sopNotReady, sopStepCount, studioSopMarkdown } from '../extension/core/studio-sop.js';
import { exportVideoPath, quickActions, quickActionsHtml } from '../extension/ui/quick-actions.js';
import { recordingSummary } from '../extension/core/recordings.js';
import { buildSession, privateModel } from '../extension/core/session.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { sopOptions } from '../extension/core/names.js';
import { withoutScreens } from '../extension/core/screen-model.js';
import { defaultVideoJob, walkthroughAnswer } from '../extension/viewer-export.js';

const P = globalThis.ABX.privacy, D = globalThis.ABX.detect;
const T0 = 1_700_000_000_000;
const page = (tabId, url, title, text) => ({ tabId, pageId: 'p' + tabId, seq: 0, t0: T0, t1: T0 + 6000, events: [
  { type: 4, timestamp: T0, data: { href: url, width: 1280, height: 720 } },
  { type: 2, timestamp: T0 + 1, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
    { type: 2, id: 3, tagName: 'body', attributes: {}, childNodes: [{ type: 2, id: 4, tagName: 'h1', attributes: {}, childNodes: [{ type: 3, id: 5, textContent: text }] }] }] }] } } },
  { type: 3, timestamp: T0 + 6000, data: { source: 1, positions: [{ x: 1, y: 1, id: 1, timeOffset: 0 }] } },
] });
function dump({ typed = null } = {}) {
  return {
    format: 'afr-session', version: 2,
    session: { id: 'r1', name: 'Quarterly report', startedAt: T0, endedAt: T0 + 6000, sourceRevision: 'rev1', ...(typed && { typed }) },
    tabs: [{ tabId: 1, url: 'https://sheets.test/q3', title: 'Q3 · ana.lopez@example.test', status: 'live' }, { tabId: 2, url: 'https://mail.google.com/mail/u/0', title: 'Inbox', status: 'live' }],
    chunks: [page(1, 'https://sheets.test/q3', 'Q3', 'Totals'), page(2, 'https://mail.google.com/mail/u/0', 'Inbox', 'Mail')],
    steps: [
      { tabId: 1, ts: T0 + 1000, kind: 'click', verb: 'Clicked', target: 'Ana Lopez', url: 'https://sheets.test/q3' },
      { tabId: 2, ts: T0 + 2000, kind: 'click', verb: 'Clicked', target: 'Reply to Ana Lopez', url: 'https://mail.google.com/mail/u/0' },
      { tabId: 1, ts: T0 + 3000, kind: 'type', verb: 'Typed in', target: 'Amount', url: 'https://sheets.test/q3' },
    ],
  };
}
const settings = P.withDefaults({ privateSites: ['mail.google.com'] });
const isPrivate = (u) => !!(u && P.privateFor(u, settings));

test('the shared SOP path is exactly what Studio built before', async () => {
  const model = buildSession(dump());
  const opts = blurOptions(settings, { self: sessionSelfTerms(model, D), site: sessionSiteWords(model, D) });
  const { md, steps } = await studioSopMarkdown({ model }, opts, { isPrivate, D });
  const before = buildSopMarkdown(privateModel(withoutScreens(model), isPrivate), { blur: true, detect: D, opts: sopOptions(opts, model, D) });
  assert.equal(md, before);
  assert.equal(steps, sopStepCount(before));
  assert.ok(steps >= 3);
  assert.ok(!md.includes('ana.lopez@example.test'), 'self identifiers stay blurred');
  assert.ok(!/Reply to Ana Lopez/.test(md), 'private-site steps say only what kind of action happened');
});

test('the shared SOP leaves pages that failed to load out, like Export, and says so', async () => {
  const ok = buildSession(dump());
  const rec = dump();
  rec.tabs[1] = { ...rec.tabs[1], errorOnly: true, loadError: { status: 404, at: T0 } };
  const failed = buildSession(rec);
  const opts = blurOptions(settings, {});
  const a = await studioSopMarkdown({ model: ok }, opts, { isPrivate, D });
  const b = await studioSopMarkdown({ model: failed }, opts, { isPrivate, D });
  assert.equal(a.failedLeftOut, false);
  assert.equal(b.failedLeftOut, true);
  assert.equal(b.steps, a.steps - 1);
});

test('a recording read from the database gives the same SOP as an open Studio', async () => {
  const rec = dump();
  const rows = { sessions: { r1: rec.session }, abxEchoKeys: {} };
  let closed = 0;
  const dbm = {
    openDB: async () => ({ close: () => closed++ }),
    get: async (db, store, id) => rows[store]?.[id] ?? null,
    loadSession: async () => ({ ...structuredClone(rec), session: rows.sessions.r1 }),
    getAllBySession: async () => [], loadReplayIndex: async () => null,
  };
  const out = await recordingSopMarkdown('r1', { dbm, settings, P, D });
  const model = buildSession(rec);
  const ref = await studioSopMarkdown({ model }, blurOptions(settings, { self: sessionSelfTerms(model, D), site: sessionSiteWords(model, D) }), { isPrivate, D });
  assert.equal(out.md, ref.md);
  assert.equal(closed, 1);
  rows.sessions.r1 = { ...rec.session, endedAt: null };
  await assert.rejects(recordingSopMarkdown('r1', { dbm, settings, P, D }), /Stop the recording first/);
  rows.sessions.r1 = { ...rec.session, typed: { h: ['t1'] } };
  await assert.rejects(recordingSopMarkdown('r1', { dbm, settings, P, D }), /Recorded typed-text protection is unavailable/, 'no SOP without its typed-text key');
  rows.sessions.r1 = { ...rec.session, typed: { overflow: true, h: ['t1'] } };
  await assert.rejects(recordingSopMarkdown('r1', { dbm, settings, P, D }), /typed-text protection limit/);
  rows.sessions.r1 = null;
  await assert.rejects(recordingSopMarkdown('r1', { dbm, settings, P, D }), /no longer available/);
  assert.equal(closed, 5, 'the database is closed on every path');
});

test('quick actions: offered only for finished recordings, SOP waits for saving', () => {
  const done = { id: 'a', startedAt: T0, endedAt: T0 + 1000, sourceRevision: 'x' };
  assert.deepEqual(quickActions(done), { offer: true, sopReason: null });
  assert.equal(quickActions({ ...done, endedAt: null }).offer, false, 'not while running (agent or manual)');
  assert.equal(quickActions(done, 'a').offer, false, 'not the panel’s running recording');
  assert.equal(quickActions({ ...done, recording: true }).offer, false);
  assert.equal(quickActions({ ...done, discardedAt: T0 }).offer, false);
  assert.match(quickActions({ ...done, indexedReplay: true, sourceRevision: null }).sopReason, /Still saving/);
  assert.match(quickActions({ ...done, pendingScreenTrim: true }).sopReason, /Still saving/);
  assert.match(quickActions(recordingSummary({ ...done, indexedReplay: true, sourceRevision: null })).sopReason, /Still saving/, 'the panel’s summary rows carry it');
  assert.equal(recordingSummary(done).saving, false);
  assert.equal(sopNotReady(null), 'This recording is no longer available.');
  assert.equal(exportVideoPath('a b/c'), 'viewer.html?session=a%20b%2Fc&export=video');
  const html = quickActionsHtml({ ...done, id: 'x"<' , indexedReplay: true, sourceRevision: null }, null, { icon: () => '', esc: (s) => String(s).replace(/[<>&"]/g, '') });
  assert.match(html, /<button type="button" class="btn btn-sm qa-video" data-act="quick-video"><span>Export video<\/span>/);
  assert.match(html, /data-act="quick-sop" disabled aria-describedby="qa-why-x"/);
  assert.match(html, /id="qa-why-x">Still saving/);
  assert.equal(quickActionsHtml({ ...done, endedAt: null }, null, { icon: () => '', esc: String }), '');
});

test('the one-click video job is the Export dialog’s default video job, landscape', () => {
  const model = buildSession(dump());
  const state = { model, sessionId: 'r1', prefs: { export: { format: '9x16', kind: 'sop', fps: 30, captions: false }, 'exportHidden:r1': [2] }, removedLanes: new Set() };
  const job = defaultVideoJob(state, {});
  assert.equal(job.kind, 'video');
  assert.equal(job.format, '16x9', 'the default landscape preset');
  assert.equal(job.layout, 'director');
  assert.equal(job.fps, 30, 'remembered export settings still apply');
  assert.equal(job.captions, false);
  assert.deepEqual(job.tabIds, [1], 'tabs hidden from this recording’s videos stay out');
  assert.equal(job.unblurred, false);
  assert.equal(job.showPrivate, false);
  assert.equal(job.includeScreens, false);
  assert.ok(job.range.from >= model.start && job.range.to === model.end);
  assert.equal(defaultVideoJob({ ...state, removedLanes: new Set([1]) }, {}), null, 'nothing left to export');
});

test('Studio asks the worker for the walkthrough without the lanes removed from this view, and says why when there is none', async () => {
  const asked = [];
  const was = globalThis.chrome;
  const job = { kind: 'video', skip: true, layout: 'director', fps: 30, speed: 2, left: [4], kept: [7] };
  const story = { items: [], lanes: [] };
  let answer = { ok: true, story };
  globalThis.chrome = { runtime: { sendMessage: async (m) => { asked.push(m); return answer; } } };
  try {
    const state = { sessionId: 'r1', removedLanes: new Set([9, 'screen:1']) };
    assert.deepEqual(await walkthroughAnswer(state, job), { story, simple: null });
    assert.deepEqual(asked, [{ cmd: 'agent.media', op: 'walkthrough', id: 'r1', fps: 30, speed: 2, hidden: [4, 9], keep: [7] }], 'the removed page lane is left out of the cut; a screen lane has no tab id');
    answer = { ok: false, partial: true };
    assert.deepEqual(await walkthroughAnswer(state, job), { story: null, simple: 'long' });
    answer = { ok: false, error: { code: 'internal' } };
    assert.deepEqual(await walkthroughAnswer(state, job), { story: null, simple: 'none' });
    asked.length = 0;
    assert.deepEqual(await walkthroughAnswer(state, { ...job, skip: false }), { story: null, simple: null }, 'Full recording is Studio\'s own cut');
    assert.deepEqual(await walkthroughAnswer(state, { ...job, titleCard: true }), { story: null, simple: null });
    assert.equal(asked.length, 0, 'and the worker is not asked');
  } finally { globalThis.chrome = was; }
});

test('files cover amounts where the recording\'s video covers them, and addresses that a label cut off', () => {
  const settings = { studioAmounts: true, blur: { enabled: true, amounts: false, names: true, terms: [] } }, D = globalThis.ABX.detect;
  const amounts = (session, own = settings) => blurOptions(own, { session }).amounts;
  assert.deepEqual([amounts({}), amounts({}, { ...settings, studioAmounts: false }), amounts({ pageBlur: { categories: { amounts: false } } }), amounts({ pageBlur: { categories: { amounts: true } } }, { ...settings, studioAmounts: false })], [true, false, false, true]);
  const opts = blurOptions(settings, { session: {} });
  assert.equal(D.placeholderText('Pay $4,820.00 now', opts), 'Pay [amount] now');
  for (const cut of ['r.lindgren@exam…', 'r.lindgren@…', 'r.lindgren2@mail.example.c…']) assert.equal(D.placeholderText('Send to ' + cut, opts), 'Send to [email]');
  assert.equal(D.placeholderText('Meet @ noon… or later', opts), 'Meet @ noon… or later');
});
