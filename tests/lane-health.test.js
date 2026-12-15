import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/blank.js';
import { addLaneEvidence, blankMs, gapLabel, healthWarning, isBlackFrame, observeBlackFrame, pageLooksEmptyAt,
  tileReplayIssue, verifiedEmptyLane } from '../extension/core/lane-health.js';
import { buildSession, stepText, veilAt } from '../extension/core/session.js';
import { actedTabIds, buildScenePlan, excludeVideoLanes, noteCard, selectVideoModel } from '../extension/core/export-scenes.js';
import { screenLaneTab } from '../extension/core/screen-model.js';

const B = globalThis.ABX.blank;
const T0 = 1_700_000_000_000;
let id = 1;
const el = (tagName, attributes = {}, childNodes = []) => ({ type: 2, id: id++, tagName, attributes, childNodes });
const txt = (textContent) => ({ type: 3, id: id++, textContent });
const doc = (body, head = []) => ({ type: 0, id: id++, childNodes: [{ type: 1, id: id++, name: 'html' }, el('html', {}, [el('head', {}, head), body])] });
const snap = (node, timestamp = T0) => ({ type: 2, timestamp, data: { node, initialOffset: { left: 0, top: 0 } } });
const meta = (timestamp, href) => ({ type: 4, timestamp, data: { href, width: 1280, height: 720 } });
const mutation = (timestamp) => ({ type: 3, timestamp, data: { source: 0, adds: [{ parentId: 1, node: txt('Loaded') }], removes: [], texts: [], attributes: [] } });
const move = (timestamp) => ({ type: 3, timestamp, data: { source: 1, positions: [{ x: 1, y: 1, id: 1, timeOffset: 0 }] } });

// An app shell that never rendered: an empty root div, scripts and a title.
const shell = () => doc(el('body', { class: 'app' }, [el('div', { id: 'root' }), el('script', {}, [txt('boot()')])]),
  [el('title', {}, [txt('Inbox')]), el('style', {}, [{ type: 3, id: id++, textContent: 'body{background:#111}', isStyle: true }])]);
// Legitimately dark: a near-black page with text on it.
const dark = () => doc(el('body', { style: 'background:#000;color:#222' }, [el('h1', {}, [txt('Night mode dashboard')])]));
const canvasOnly = () => doc(el('body', { style: 'background:#000' }, [el('canvas', { width: '800', height: '600' })]));
const skeleton = () => doc(el('body', {}, Array.from({ length: 60 }, () => el('div', { class: 'skeleton-row' }))));

test('blank.js classifies stored snapshots conservatively', () => {
  assert.equal(B.classify(B.statsOfSnapshot(snap(shell()))), 'blank');
  assert.equal(B.classify(B.statsOfSnapshot(snap(dark()))), 'ok');
  assert.equal(B.classify(B.statsOfSnapshot(snap(canvasOnly()))), 'ok');
  assert.equal(B.classify(B.statsOfSnapshot(snap(skeleton()))), 'unknown', 'a skeleton loader is not proof of blank');
  assert.equal(B.classify(B.statsOfSnapshot(snap(doc(el('body', {}, [el('div', { style: 'background-image:url(hero.jpg)' })]))))), 'ok');
  assert.equal(B.classify(B.statsOfSnapshot(snap(doc(el('body', {}, [el('div', { contenteditable: 'true' })]))))), 'ok');
  assert.equal(B.classify(B.statsOfSnapshot(snap(doc(el('body', {}, [el('div', { id: 'host' })]))))), 'blank');
  const shadow = el('div', {}); shadow.isShadowHost = true;
  assert.equal(B.classify(B.statsOfSnapshot(snap(doc(el('body', {}, [shadow]))))), 'ok');
  assert.equal(B.classify(B.statsOfSnapshot(snap(doc(el('body', {}, [el('iframe')]))))), 'ok');
  assert.equal(B.classify(B.statsOfSnapshot({ type: 3, data: {} })), 'unknown');
  assert.equal(B.classify(null), 'unknown');
  let deep = el('div'); for (let i = 0; i < 7000; i++) deep = el('div', {}, [deep]);
  const truncated = B.statsOfSnapshot(snap(doc(el('body', {}, [deep]))));
  assert.equal(truncated.truncated, true);
  assert.equal(B.classify(truncated), 'unknown', 'a walk past its budget is never blank');
});

test('blank.js stats are counts only, never page text', () => {
  const stats = B.statsOfSnapshot(snap(dark()));
  assert.deepEqual(Object.keys(stats).sort(), ['bodyElements', 'body', 'controls', 'elements', 'frames', 'media', 'nodes', 'shadow', 'styleImages', 'text', 'truncated', 'v'].sort());
  assert.ok(Object.values(stats).every(v => typeof v === 'number' || typeof v === 'boolean'));
  assert.ok(!JSON.stringify(stats).includes('Night'));
});

test('blank.js reads a live document the same way', () => {
  const node = (localName, kids = [], attrs = {}) => {
    const n = { nodeType: 1, localName, getAttribute: k => attrs[k] ?? null, isContentEditable: false, shadowRoot: null, firstChild: null, lastChild: null, previousSibling: null };
    let prev = null;
    for (const k of kids) { k.previousSibling = prev; prev = k; }
    n.lastChild = prev; n.firstChild = kids[0] || null;
    return n;
  };
  const text = (data) => ({ nodeType: 3, data, previousSibling: null });
  const emptyDoc = { documentElement: {}, body: node('body', [node('div', [], { id: 'root' }), node('script', [text('x()')])]) };
  assert.equal(B.classify(B.statsOfDocument(emptyDoc)), 'blank');
  const darkDoc = { documentElement: {}, body: node('body', [node('p', [text('Hello')])], { style: 'background:#000' }) };
  assert.equal(B.classify(B.statsOfDocument(darkDoc)), 'ok');
  assert.equal(B.classify(B.statsOfDocument({ documentElement: {}, body: null })), 'unknown');
});

// browser regression: an installed extension added a floating button (<a id="bottomBar"><img src="chrome-extension://…">)
// to every page, so an empty page was never blank. What another extension draws is not the page's content.
test('blank.js does not take another extension\'s button, frame or background for page content', () => {
  const ext = 'chrome-extension://kobncfkmjelbefaoohoblamnbackjggk/';
  const button = () => el('a', { id: 'bottomBar', style: 'position:fixed;right:8px;bottom:8px' }, [el('img', { src: ext + 'icon.png', style: 'width:32px;height:32px' })]);
  const stats = B.statsOfSnapshot(snap(doc(el('body', {}, [button()]))));
  assert.equal(B.classify(stats), 'blank');
  assert.equal(stats.media, 0);
  assert.equal(stats.bodyElements, 3, 'the elements are still counted');
  for (const foreign of [
    el('iframe', { src: ext + 'panel.html' }),
    el('iframe', { src: 'moz-extension://0d3c/panel.html' }),
    el('div', { style: 'background: url("' + ext + 'bg.png") no-repeat' }),
    el('div', { style: 'background:url(' + ext + 'bg.png)' }),
    el('img', { src: ext + 'icon.png', rr_dataURL: 'data:image/png;base64,AAAA' }),
    el('object', { data: ext + 'x.svg' }),
    el('embed', { src: ' Chrome-Extension://abc/x.svg' }),
  ]) assert.equal(B.classify(B.statsOfSnapshot(snap(doc(el('body', {}, [foreign]))))), 'blank', JSON.stringify(foreign.attributes));
  // the page's own content beside it, and anything that is not provably an extension's, still counts
  for (const own of [
    el('img', { src: 'https://site.test/logo.png' }),
    el('img', {}),
    el('img', { src: 'data:image/png;base64,AAAA' }),
    el('img', { rr_dataURL: 'data:image/png;base64,AAAA' }),
    el('iframe', { src: 'https://site.test/frame' }),
    el('svg', {}),
    el('div', { style: 'background:url(' + ext + 'a.png), url(https://site.test/hero.jpg)' }),
    el('div', { style: 'background:linear-gradient(red, blue)' }),
    el('img', { src: 'https://site.test/?next=chrome-extension://abc/x.png' }),
  ]) assert.equal(B.classify(B.statsOfSnapshot(snap(doc(el('body', {}, [button(), own]))))), 'ok', JSON.stringify(own.attributes));
  // the same in a live document
  const node = (localName, kids = [], attrs = {}, props = {}) => {
    const n = { nodeType: 1, localName, getAttribute: k => attrs[k] ?? null, isContentEditable: false, shadowRoot: null, firstChild: null, lastChild: null, previousSibling: null, ...props };
    let prev = null;
    for (const k of kids) { k.previousSibling = prev; prev = k; }
    n.lastChild = prev; n.firstChild = kids[0] || null;
    return n;
  };
  const liveButton = () => node('a', [node('img', [], { src: ext + 'icon.png', style: 'width:32px' }, { src: ext + 'icon.png' })], { id: 'bottomBar', style: 'position:fixed' });
  assert.equal(B.classify(B.statsOfDocument({ documentElement: {}, body: node('body', [liveButton()]) })), 'blank');
  assert.equal(B.classify(B.statsOfDocument({ documentElement: {}, body: node('body', [node('img', [], { src: 'icon.png' }, { src: 'https://site.test/icon.png' })]) })), 'ok', 'a relative src resolves to the page');
  assert.equal(B.classify(B.statsOfDocument({ documentElement: {}, body: node('body', [liveButton(), node('img', [], { src: '/logo.png' })]) })), 'ok');
  assert.equal(B.classify(B.statsOfDocument({ documentElement: {}, body: node('body', [node('iframe', [], { src: ext + 'panel.html' }, { src: ext + 'panel.html' })]) })), 'blank');
});

function recording() {
  const tab = (tabId, events) => ({ tabId, pageId: 'p' + tabId, seq: 0, t0: events[0].timestamp, t1: events.at(-1).timestamp, events });
  const chunks = [
    tab(1, [meta(T0, 'https://blank.test/'), snap(shell(), T0 + 1), move(T0 + 4000), move(T0 + 9000)]),
    tab(2, [meta(T0, 'https://dark.test/'), snap(dark(), T0 + 1), move(T0 + 9000)]),
    tab(3, [meta(T0, 'https://spa.test/'), snap(shell(), T0 + 1), mutation(T0 + 800), move(T0 + 9000)]),
    tab(4, [meta(T0, 'https://canvas.test/'), snap(canvasOnly(), T0 + 1), move(T0 + 9000)]),
  ];
  const steps = [
    { tabId: 1, ts: T0 + 3000, kind: 'click', verb: 'Clicked', target: 'Inbox' },
    { tabId: 2, ts: T0 + 3500, kind: 'click', verb: 'Clicked', target: 'Report' },
    { tabId: 3, ts: T0 + 4000, kind: 'click', verb: 'Clicked', target: 'Save' },
    { tabId: 4, ts: T0 + 4500, kind: 'click', verb: 'Clicked', target: 'Play' },
    { tabId: 2, ts: T0 + 6000, kind: 'gap', from: T0 + 6000, to: T0 + 7500, reason: 'blank' },
    { ts: T0 + 5000, kind: 'note', title: 'Checking the report', text: 'Comparing the two totals before saving.' },
  ];
  return { format: 'afr-session', version: 2, session: { id: 's1', name: 'Synthetic', startedAt: T0, endedAt: T0 + 9000 }, tabs: [1, 2, 3, 4].map(tabId => ({ tabId, status: 'live' })), chunks, steps };
}

test('only a lane whose every snapshot is blank and unchanged is verified empty', () => {
  const model = buildSession(recording());
  const empty = model.tabs.filter(t => t.emptyReplay).map(t => t.tabId);
  assert.deepEqual(empty, [1], 'dark, dynamic and canvas lanes are not blank');
  assert.ok(!actedTabIds(model).includes(1), 'a verified empty lane is excluded from default cuts even with a click');
  assert.deepEqual(actedTabIds(model).sort(), [2, 3, 4]);
  const live = buildSession({ ...recording(), session: { ...recording().session, endedAt: null } });
  assert.ok(!live.tabs.some(t => t.emptyReplay), 'a recording still in progress may still load');
  assert.equal(verifiedEmptyLane(addLaneEvidence({}, [snap(shell(), T0), move(T0 + 1500)])), false, 'shorter than 2 s is not evidence');
  assert.equal(verifiedEmptyLane(addLaneEvidence({}, [snap(shell(), T0), move(T0 + 2500)])), true);
  assert.equal(verifiedEmptyLane(addLaneEvidence({}, [snap(shell(), T0), mutation(T0 + 100), move(T0 + 2500)])), false);
});

test('a scene is called empty only after its blank snapshot has held for 2 s', () => {
  const events = [meta(T0, 'https://x.test/'), snap(shell(), T0 + 1), move(T0 + 500), snap(dark(), T0 + 5000)];
  assert.equal(pageLooksEmptyAt(events, T0 + 1000), false, 'still possibly loading');
  assert.equal(pageLooksEmptyAt(events, T0 + 3000), true);
  assert.equal(pageLooksEmptyAt(events, T0 + 6000), false);
  const dyn = [meta(T0, 'https://x.test/'), snap(shell(), T0 + 1), mutation(T0 + 900)];
  assert.equal(pageLooksEmptyAt(dyn, T0 + 4000), false, 'content added by a mutation');
});

test('Studio warnings respect private, veiled and recorder-reported states', () => {
  const model = buildSession(recording());
  const byId = new Map(model.tabs.map(t => [t.tabId, t]));
  const tile = (tabId, extra = {}) => ({ tab: byId.get(tabId), r: { iframe: {} }, tier: 'live', ...extra });
  assert.equal(tileReplayIssue(tile(1), T0 + 5000, null, false), 'empty-lane');
  assert.equal(tileReplayIssue(tile(1), T0 + 5000, null, true), null, 'a private page is never flagged');
  assert.equal(tileReplayIssue(tile(2), T0 + 5000, null, false), null, 'a dark page is fine');
  const veil = veilAt(model, byId.get(2), T0 + 6500);
  assert.deepEqual(veil, { kind: 'gap', reason: 'blank' });
  assert.equal(tileReplayIssue(tile(2), T0 + 6500, veil, false), 'blank-gap');
  assert.equal(tileReplayIssue(tile(2), T0 + 6500, { kind: 'frozen' }, false), null);
  assert.equal(gapLabel('blank'), 'Recorder saw a blank page');
  // a page recorded without some of its stylesheets: said from the first one missed, never before, never on a private page,
  // and after every stronger finding (an empty lane stays an empty lane)
  const plain = (tabId, at) => ({ ...tile(tabId), tab: { ...byId.get(tabId), stylesMissing: 2, stylesMissingAt: at } });
  assert.equal(tileReplayIssue(plain(2, T0 + 3000), T0 + 5000, null, false), 'styles-missing');
  assert.equal(tileReplayIssue(plain(2, T0 + 3000), T0 + 2000, null, false), null);
  assert.equal(tileReplayIssue(plain(2, null), T0 + 2000, null, false), 'styles-missing', 'no time on the row: the whole lane');
  assert.equal(tileReplayIssue(plain(2, T0 + 3000), T0 + 5000, null, true), null);
  assert.equal(tileReplayIssue(plain(1, T0 + 3000), T0 + 5000, null, false), 'empty-lane');
  assert.equal(tileReplayIssue({ ...plain(2, T0 + 3000), tab: { ...byId.get(2), stylesMissing: 0 } }, T0 + 5000, null, false), null);
  assert.equal(gapLabel('frozen'), 'Frozen by browser');
  assert.equal(gapLabel('unsupported'), 'Page cannot be recorded');
  assert.equal(gapLabel('mystery'), 'Recording gap');
  assert.equal(blankMs(byId.get(2), { from: T0, to: T0 + 9000 }), 1500);
  assert.equal(blankMs(byId.get(2), { from: T0 + 7000, to: T0 + 9000 }), 500);
  assert.equal(blankMs(byId.get(1), { from: T0 + 1000, to: T0 + 3000 }), 2000);
  assert.equal(blankMs(byId.get(4), { from: T0, to: T0 + 9000 }), 0);
});

test('screen lanes: only sustained black frames or a lane with no frames count', () => {
  const black = new Uint8ClampedArray(64).fill(0).map((v, i) => (i % 4 === 3 ? 255 : 1));
  const dim = new Uint8ClampedArray(64).fill(0).map((v, i) => (i % 4 === 3 ? 255 : 9));
  assert.equal(isBlackFrame(black), true);
  assert.equal(isBlackFrame(dim), false, 'a dark but not black frame is content');
  const h = {};
  assert.equal(observeBlackFrame(h, 0, true), false);
  assert.equal(observeBlackFrame(h, 900, true), false);
  assert.equal(observeBlackFrame(h, 1800, true), false, 'under 2 s');
  assert.equal(observeBlackFrame(h, 2400, true), true);
  assert.equal(observeBlackFrame(h, 3000, false), false);
  assert.equal(observeBlackFrame(h, 3500, true), false, 'a content frame resets the run');
  const lane = { laneId: -1, surface: 'monitor', startedAt: T0, endedAt: T0 + 5000, frames: 0, gops: [] };
  const screenTile = (r) => ({ tab: { ...screenLaneTab({ ...lane, frames: 5 }, []), start: T0, end: T0 + 5000 }, r: { isScreen: true, settled: () => true, drawnFor: T0 + 1000, boxesDrawn: 0, ...r }, tier: 'live' });
  assert.equal(tileReplayIssue(screenTile({ drawnT: T0 + 1000, blackScene: true }), T0 + 1000, null, false), 'black-scene');
  assert.equal(tileReplayIssue(screenTile({ drawnT: T0 + 1000, blackScene: true, boxesDrawn: 1 }), T0 + 1000, null, false), null, 'blur boxes are deliberate');
  assert.equal(tileReplayIssue(screenTile({ drawnT: T0 + 1000, blackScene: false }), T0 + 1000, null, false), null);
  assert.equal(tileReplayIssue(screenTile({ drawnT: null }), T0 + 1000, null, false), 'missing-frame');
  const late = screenTile({ drawnT: null, drawnFor: T0 + 200 });
  late.tab.screen = { ...late.tab.screen, firstFrameAt: T0 + 400 };
  assert.equal(tileReplayIssue(late, T0 + 200, null, false), null, 'the lead-in before a window lane\'s first picture is not a lost frame');
  late.r.drawnFor = T0 + 600;
  assert.equal(tileReplayIssue(late, T0 + 600, null, false), 'missing-frame');
});

test('a removed lane leaves nothing behind in the model an export receives', () => {
  const model = buildSession(recording());
  const withActivity = { ...model, videoEventActivity: [{ tabId: 1, ts: T0 + 3000, w: 3 }, { tabId: 2, ts: T0 + 3500, w: 3 }], screenSteps: [] };
  const kept = excludeVideoLanes(withActivity, new Set([2]));
  assert.ok(!kept.tabs.some(t => t.tabId === 2));
  assert.ok(!kept.steps.some(s => s.tabId === 2 && s.kind !== 'note'));
  assert.ok(!kept.act.some(a => a.tabId === 2));
  assert.ok(!kept.videoEventActivity.some(a => a.tabId === 2));
  assert.ok(kept.steps.some(s => s.kind === 'note'), 'narration survives a lane removal');
  assert.ok(!JSON.stringify(kept.tabs).includes('dark.test'), 'no URL of the removed lane remains');
  assert.ok(!JSON.stringify(kept.tabs).includes('Night mode'), 'no snapshot of the removed lane remains');
  const plan = buildScenePlan(kept, { range: { from: T0, to: T0 + 9000 }, tabIds: kept.tabs.map(t => t.tabId), fps: 10 });
  assert.ok(plan.scenes.length && plan.scenes.every(s => s.tabId !== 2));
  assert.equal(excludeVideoLanes(model, new Set()), model);
  assert.equal(excludeVideoLanes(null, new Set([1])), null);
});

test('notes: placed on a lane, listed by title, and cut in as cards only when asked', () => {
  const model = buildSession(recording());
  const note = model.steps.find(s => s.kind === 'note');
  assert.ok(model.tabs.some(t => t.tabId === note.tabId && !t.emptyReplay), 'a note without a tab is shown on a lane with content recording then');
  assert.equal(stepText(note), 'Checking the report');
  assert.equal(stepText({ kind: 'note', label: 'Label title', text: 'Body' }), 'Label title');
  assert.equal(stepText({ kind: 'note', text: 'x'.repeat(400) }).length, 160);
  assert.ok(!model.act.some(a => a.ts === note.ts && a.w >= 3 && a.tabId === note.tabId && !model.steps.some(s => s !== note && s.ts === note.ts)), 'a note does not drive the Director');
  const card = noteCard({ kind: 'note', title: 'T', text: 'y'.repeat(1000) });
  assert.equal(card.text.length, 280);
  assert.ok(card.ms <= 6000 && card.ms >= 2500);
  const range = { from: T0, to: T0 + 9000 };
  const tabIds = [2, 3, 4];
  const without = buildScenePlan(model, { range, tabIds, fps: 10 });
  const withNotes = buildScenePlan(model, { range, tabIds, fps: 10, notes: true });
  assert.ok(!without.scenes.some(s => s.notes));
  const noted = withNotes.scenes.filter(s => s.notes);
  assert.equal(noted.length, 1);
  assert.equal(noted[0].notes[0].title, 'Checking the report');
  assert.equal(noted[0].cardFrames, noted[0].notes[0].frames);
  assert.equal(withNotes.frames, without.frames + noted[0].cardFrames, 'cards add output time and never drop page frames');
  assert.ok(noted[0].spans[0].from >= note.ts - 1e-6 && noted[0].spans[0].from < note.ts + 100, 'the card sits at the note');
  const pages = withNotes.scenes.flatMap(s => s.spans).reduce((n, s) => n + s.frames, 0);
  assert.equal(pages, without.scenes.flatMap(s => s.spans).reduce((n, s) => n + s.frames, 0));
  assert.ok(selectVideoModel(model, [4]).steps.some(s => s.kind === 'note'));
});

test('panel health warning: quiet when ok, specific when not, never for loading or excluded', () => {
  assert.equal(healthWarning(null), null);
  assert.equal(healthWarning({ state: 'ok', tabs: [{ state: 'blank' }] }), null);
  assert.equal(healthWarning({ state: 'stopped' }), null);
  assert.deepEqual(healthWarning({ state: 'degraded', tabs: [{ state: 'ok' }, { state: 'blank' }, { state: 'not_attached' }, { state: 'not_attached' }, { state: 'loading' }, { state: 'excluded' }] }),
    { level: 'degraded', text: '2 tabs not attached · 1 tab looks blank' });
  assert.deepEqual(healthWarning({ state: 'failing', problems: ['write_failed'] }), { level: 'failing', text: 'Some tabs not saving' });
  assert.deepEqual(healthWarning({ state: 'degraded', tabs: [{ state: 'loading' }] }), { level: 'degraded', text: 'Some tabs are not capturing fully' });
  assert.deepEqual(healthWarning({ state: 'degraded', problems: [{ code: 'load_failed', message: 'x' }] }), { level: 'degraded', text: 'Some tabs’ pages failed to load' });
  assert.deepEqual(healthWarning({ state: 'degraded', tabs: [{ state: 'load_failed' }, { state: 'ok' }] }), { level: 'degraded', text: '1 tab’s page failed to load' });
  assert.deepEqual(healthWarning({ state: 'degraded', tabs: [{ state: 'unsupported' }, { state: 'ok' }] }), { level: 'degraded', text: '1 tab on a page that cannot be recorded' });
  // a page recorded without some of its stylesheets ("Capture page styles"): said, in the live reply and from the stored codes
  assert.deepEqual(healthWarning({ state: 'degraded', tabs: [{ state: 'ok', stylesMissing: 2 }, { state: 'ok' }], problems: [{ code: 'styles_missing', tabId: 4 }] }),
    { level: 'degraded', text: '1 tab without some of its page styles' });
  assert.deepEqual(healthWarning({ state: 'degraded', problems: ['styles_missing'] }), { level: 'degraded', text: 'Some tabs without some of their page styles' });
  const w = healthWarning({ state: 'degraded', tabs: [{ state: 'stale', url: 'https://secret.test/', title: 'Secret' }] });
  assert.ok(!JSON.stringify(w).includes('secret'));
});

// ---------- pages that failed to load (tab row errorOnly / loadError, minor loaderror steps) ----------
import { failedAt, failedMs, failedSpans, failedText } from '../extension/core/lane-health.js';
import { buildReplayOverview, buildReplayStage } from '../extension/core/session.js';
import { withoutFailedPages } from '../extension/core/export-scenes.js';

function failedRecording({ legacy = false } = {}) {
  const lane = (tabId, host, node) => ({ tabId, pageId: 'p' + tabId, seq: 0, t0: T0, t1: T0 + 12000, events: [
    meta(T0, `https://${host}/`), snap(node, T0 + 1), move(T0 + 12000)] });
  const chunks = [lane(1, 'good.test', dark()), lane(2, 'guess.test', doc(el('body', {}, [el('h1', {}, [txt('404 Not Found')])]))), lane(3, 'mixed.test', dark())];
  const tabs = [{ tabId: 1, status: 'live' }, { tabId: 2, status: 'live', ...(!legacy && { errorOnly: true, loadError: { status: 404, at: T0 + 50 } }) }, { tabId: 3, status: 'live' }];
  const steps = [
    { tabId: 1, ts: T0 + 1000, kind: 'click', verb: 'Clicked', target: 'A' },
    { tabId: 2, ts: T0 + 1500, kind: 'click', verb: 'Clicked', target: 'Home' },
    { tabId: 3, ts: T0 + 2000, kind: 'click', verb: 'Clicked', target: 'Report' },
    { tabId: 3, ts: T0 + 3900, kind: 'nav', url: 'https://mixed.test/missing', label: 'Went to mixed.test' },
    ...(!legacy ? [{ tabId: 3, ts: T0 + 4000, kind: 'loaderror', status: 404, label: 'Page failed to load (404)' },
      { tabId: 3, ts: T0 + 4100, kind: 'nav', url: 'https://mixed.test/missing', label: 'Went to mixed.test' }] : []),
    { tabId: 3, ts: T0 + 5000, kind: 'click', verb: 'Clicked', target: 'Back' },
    { tabId: 3, ts: T0 + 7000, kind: 'nav', url: 'https://mixed.test/', label: 'Went to mixed.test' },
    { tabId: 3, ts: T0 + 8000, kind: 'click', verb: 'Clicked', target: 'Save' },
    { ts: T0 + 4500, kind: 'note', title: 'Wrong address', text: 'The guessed URL answered 404.' },
  ];
  return { format: 'afr-session', version: 2, session: { id: 's2', name: 'Failed loads', startedAt: T0, endedAt: T0 + 12000 }, tabs, chunks, steps };
}

test('failed documents: whole errorOnly lanes and loaderror-to-next-navigation spans', () => {
  const model = buildSession(failedRecording());
  const [good, guess, mixed] = [1, 2, 3].map(id => model.tabs.find(t => t.tabId === id));
  assert.deepEqual(good.failed, []);
  assert.deepEqual(guess.failed, [{ t0: guess.start, t1: guess.end, status: 404 }]);
  assert.deepEqual(mixed.failed, [{ t0: T0 + 4000, t1: T0 + 7000, status: 404 }], 'a navigation within 250 ms belongs to the failed document');
  assert.equal(failedText(guess.failed[0]), 'This page failed to load (404).');
  assert.equal(failedText({}), 'This page failed to load.');
  assert.equal(failedMs(mixed, { from: T0, to: T0 + 12000 }), 3000);
  assert.equal(failedMs(mixed, { from: T0 + 6000, to: T0 + 12000 }), 1000);
  assert.ok(failedAt(mixed, T0 + 5000) && !failedAt(mixed, T0 + 7000));
  assert.ok(!model.act.some(a => a.ts === T0 + 4000), 'a loaderror step is minor');
  assert.deepEqual(failedSpans({ tabId: 9, start: 0, end: 10, navs: [] }, [{ tabId: 9, ts: 1, kind: 'loaderror', status: 200 }]), [], 'only HTTP errors count');
  assert.ok(!actedTabIds(model).includes(2), 'an errorOnly lane is not in the default cut');
  assert.ok(actedTabIds(model).includes(3), 'a lane that also loaded fine stays');
  const tile = (tab, extra = {}) => ({ tab, r: { iframe: {} }, tier: 'live', ...extra });
  assert.equal(tileReplayIssue(tile(guess), T0 + 2000, null, false), 'failed-lane');
  assert.equal(tileReplayIssue(tile(mixed), T0 + 5000, null, false), 'failed-scene');
  assert.equal(tileReplayIssue(tile(mixed), T0 + 8000, null, false), null);
  assert.equal(tileReplayIssue(tile(guess), T0 + 2000, null, true), null, 'private pages never warn');
});

test('old recordings without load-error fields behave as before', () => {
  const model = buildSession(failedRecording({ legacy: true }));
  assert.ok(model.tabs.every(t => !t.failed.length && !t.errorOnly));
  assert.deepEqual(actedTabIds(model).sort(), [1, 2, 3]);
  assert.equal(withoutFailedPages(model), model);
  const range = { from: T0, to: T0 + 12000 };
  const a = buildScenePlan(model, { range, tabIds: [1, 2, 3], fps: 10, skip: false });
  const b = buildScenePlan(model, { range, tabIds: [1, 2, 3], fps: 10, skip: false, includeFailed: false });
  assert.deepEqual(b, a);
});

test('the default cut leaves failed documents out and says how much', () => {
  const model = buildSession(failedRecording());
  const range = { from: T0, to: T0 + 12000 };
  for (const layout of ['director', 'grid']) {
    const keep = buildScenePlan(model, { range, tabIds: [3], fps: 10, skip: false, layout });
    const cut = buildScenePlan(model, { range, tabIds: [3], fps: 10, skip: false, layout, includeFailed: false });
    assert.equal(keep.failedMs, 0);
    assert.ok(Math.abs(cut.failedMs - 3000) <= 100, `${layout}: ${cut.failedMs}`);
    assert.equal(keep.frames - cut.frames, Math.round(cut.failedMs / keep.dt));
    for (const s of cut.scenes.flatMap(x => x.spans)) assert.ok(s.to <= T0 + 4000 + 1e-6 || s.from >= T0 + 7000 - 1e-6, `${layout}: span ${s.from - T0}..${s.to - T0} overlaps the failed page`);
    assert.ok(Math.abs(cut.skippedMs - cut.failedMs) < 1e-6, 'skip idle is off: all skipped time is failed time');
  }
  const errorLane = buildScenePlan(model, { range, tabIds: [2], fps: 10, skip: false, includeFailed: false });
  assert.equal(errorLane.frames, 0, 'an errorOnly lane chosen without "Include" yields nothing, never its frames');
  const withNote = buildScenePlan(model, { range, tabIds: [3], fps: 10, skip: false, includeFailed: false, notes: true });
  assert.equal(withNote.scenes.filter(s => s.notes).length, 1, 'a note inside a failed page is still shown, after it');
});

test('the default SOP drops failed pages but keeps notes', () => {
  const model = buildSession(failedRecording());
  const sop = withoutFailedPages(model);
  assert.ok(!sop.tabs.some(t => t.tabId === 2));
  assert.ok(!sop.steps.some(s => s.tabId === 2 && s.kind !== 'note'));
  assert.ok(!sop.steps.some(s => s.tabId === 3 && s.ts >= T0 + 4000 && s.ts < T0 + 7000 && s.kind !== 'note'));
  assert.ok(sop.steps.some(s => s.kind === 'note'));
  assert.ok(sop.steps.some(s => s.ts === T0 + 8000));
});

test('indexed recordings read errorOnly and loadError from the tab rows', () => {
  const rec = failedRecording();
  const pages = rec.chunks.map(c => ({ tabId: c.tabId, pageId: c.pageId, t0: c.t0, t1: c.t1, firstFull: c.t0 }));
  const overview = buildReplayOverview({ session: rec.session, pages, start: T0, end: T0 + 12000 }, rec.tabs, rec.steps);
  const guess = overview.tabs.find(t => t.tabId === 2), mixed = overview.tabs.find(t => t.tabId === 3);
  assert.equal(guess.errorOnly, true);
  assert.equal(guess.failed[0].status, 404);
  assert.deepEqual(mixed.failed.map(s => [s.t0 - T0, s.t1 - T0]), [[4000, 7000]]);
  const stage = buildReplayStage(overview, rec.chunks, { from: T0, to: T0 + 12000 });
  assert.equal(stage.tabs.find(t => t.tabId === 2).errorOnly, true);
  assert.deepEqual(stage.tabs.find(t => t.tabId === 3).failed, mixed.failed);
});

// ---------- tabs that were never recorded (tab row status 'uncaptured' with an uncapturedReason) ----------
test('a tab that closed before recording could start is listed, counted, and never in a video', () => {
  const rec = failedRecording();
  const lost = { tabId: 9, url: 'https://lost.test/', status: 'uncaptured', uncapturedReason: 'closed_early', firstSeen: T0 + 500, closedAt: T0 + 900 };
  const withLost = { ...rec, tabs: [...rec.tabs, lost], steps: [...rec.steps, { tabId: 9, ts: T0 + 900, kind: 'uncaptured', reason: 'closed_early', label: 'Closed before recording could start' }] };
  const plain = buildSession(rec), model = buildSession(withLost);
  assert.deepEqual(model.uncaptured.map(u => [u.tabId, u.label, u.host]), [[9, 'Closed before recording could start', 'lost.test']]);
  assert.equal(model.accounting.closedEarly, 1);
  assert.equal(model.accounting.registered - model.accounting.captured, 1, 'Studio\'s summary counts it as not captured');
  // nothing to play: not a lane, so no video, default or chosen, can contain it
  assert.deepEqual(model.tabs.map(t => t.tabId), plain.tabs.map(t => t.tabId));
  assert.deepEqual(actedTabIds(model), actedTabIds(plain));
  const range = { from: model.start, to: model.end };
  const pick = (m, tabIds) => buildScenePlan(m, { range, tabIds, fps: 10, skip: false });
  assert.deepEqual(pick(model, actedTabIds(model)), pick(plain, actedTabIds(plain)), 'the default video is the same video');
  assert.equal(pick(model, [9]).frames, 0, 'asked for by id it still yields nothing');
  assert.ok(!model.steps.some(s => s.tabId === 9), 'its step is the worker\'s record, not a step of a lane');
  // old recordings: the same rows without the field behave exactly as before
  const old = buildSession({ ...rec, tabs: [...rec.tabs, { ...lost, status: 'closed', uncapturedReason: undefined }] });
  assert.deepEqual(old.uncaptured, []);
  assert.equal(old.accounting.empty, 1);
  assert.ok(!('closedEarly' in old.accounting));
  assert.deepEqual(old.tabs.map(t => [t.tabId, t.start, t.end, t.idle]), plain.tabs.map(t => [t.tabId, t.start, t.end, t.idle]));
});

test('panel health warning counts tabs that closed before recording could start', () => {
  assert.deepEqual(healthWarning({ state: 'degraded', tabs: [{ state: 'ok' }], problems: [{ code: 'tab_closed_uncaptured', tabId: 7 }, { code: 'tab_closed_uncaptured', tabId: 8 }] }),
    { level: 'degraded', text: '2 tabs closed before recording could start' });
  assert.deepEqual(healthWarning({ state: 'degraded', problems: ['tab_closed_uncaptured'] }), { level: 'degraded', text: 'Some tabs closed before recording could start' });
  assert.deepEqual(healthWarning({ state: 'degraded', tabs: [{ state: 'blank' }], problems: [{ code: 'tab_blank', tabId: 1 }, { code: 'tab_closed_uncaptured', tabId: 7 }] }),
    { level: 'degraded', text: '1 tab looks blank · 1 tab closed before recording could start' });
});
