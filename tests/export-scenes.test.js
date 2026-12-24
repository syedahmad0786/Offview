import test from 'node:test';
import assert from 'node:assert/strict';
import { ACT_STEP, buildReplayOverview, buildSession, EV, MI, SRC } from '../extension/core/session.js';
import { createDirector, decideTab } from '../extension/core/director.js';
import { actedTabIds, addVideoEventActivity, buildScenePlan, chapterList, heldFrames, selectVideoModel, videoActivity, videoRangeStart } from '../extension/core/export-scenes.js';

const range = { from: 0, to: 14000 };
const model = {
  tabs: [
    { tabId: 8, idle: false, start: 0, navs: [], firstUrl: 'https://mail.example.test/private?q=secret', title: 'Confidential subject' },
    { tabId: 4, idle: false, start: 0, navs: [], firstUrl: 'https://docs.example.test/private', title: 'Contract' },
    { tabId: 2, idle: true, start: 0, navs: [], firstUrl: 'https://idle.example.test' },
  ],
  act: [
    { ts: 0, tabId: 2, w: 0 },
    { ts: 900, tabId: 8, w: ACT_STEP },
    { ts: 7000, tabId: 4, w: ACT_STEP },
    { ts: 7300, tabId: 4, w: ACT_STEP },
    { ts: 10000, tabId: 2, w: 0.1 },
  ],
  steps: [{ ts: 900, tabId: 8 }, { ts: 7000, tabId: 4 }],
};

test('the acted-only checklist respects recording hides, and filters stage data at the source', () => {
  assert.deepEqual(actedTabIds(model, [8]), [4]);
  assert.deepEqual(actedTabIds(model, []), [8, 4]);
  const selected = selectVideoModel(model, [99, 4]);
  assert.deepEqual(selected.tabs.map(t => t.tabId), [4]);
  assert.ok([...selected.act, ...selected.steps].every(s => s.tabId === 4));
  assert.deepEqual(selectVideoModel(model, []).tabs, []);
});

test('recorded navigation, activation, tab creation, scroll and other actions enter the default cut, passive capture does not', () => {
  const session = { startedAt: 0, endedAt: 70000 };
  const tabs = Array.from({ length: 11 }, (_, i) => ({ tabId: i + 1, url: `https://site-${i + 1}.example.test` }));
  const inc = (timestamp, source, data) => ({ timestamp, type: EV.Incremental, data: { ...data, source } });
  const chunks = tabs.map(({ tabId, url }) => ({
    tabId, pageId: `page-${tabId}`, t0: 0, t1: 70000, firstFull: 1,
    events: [
      { timestamp: 0, type: EV.Meta, data: { href: url } },
      { timestamp: 1, type: EV.FullSnapshot },
      ...(tabId === 4 ? [inc(22000, SRC.Scroll), inc(22010, SRC.Scroll)] : []),
      ...(tabId === 5 ? [inc(29000, SRC.MouseInteraction, { type: MI.Click, x: 1 })] : []),
      ...(tabId === 6 ? [inc(36000, SRC.Input, { id: 7 })] : []),
      { timestamp: 70000, type: EV.Custom, data: { tag: 'abx-tick' } },
    ],
  }));
  chunks[10].events.splice(2, 0, inc(57000, SRC.Mutation), inc(57100, SRC.MouseMove), inc(57200, SRC.MouseInteraction, { type: MI.Focus }));
  const steps = ['nav', 'focus', 'open', null, null, null, 'toggle', 'spa', 'type', 'key', 'restored']
    .flatMap((kind, i) => kind ? [{ tabId: i + 1, kind, ts: Math.min(69000, 1000 + 7000 * i), url: tabs[i].url }] : []);
  const full = buildSession({ session, tabs, chunks, steps });
  assert.deepEqual(full.tabs.filter(t => !t.idle).map(t => t.tabId), [5, 6, 8, 9, 10]);

  const index = { session, start: 0, end: 70000, pages: chunks };
  const indexed = buildReplayOverview(index, tabs, steps);
  const buckets = new Map();
  for (const c of chunks) addVideoEventActivity(buckets, c.tabId, c.events, index.start, index.end);
  indexed.videoEventActivity = [...buckets.values()];
  for (const model of [full, indexed]) {
    const expected = tabs.slice(0, 10).map(t => t.tabId);
    const tabIds = actedTabIds(model);
    assert.deepEqual(tabIds, expected);
    assert.deepEqual(actedTabIds(model, [2, 4]), expected.filter(id => id !== 2 && id !== 4));
    const plan = buildScenePlan(model, { range: { from: 0, to: index.end }, tabIds, skip: true });
    assert.deepEqual([...new Set(plan.scenes.map(s => s.tabId))], expected);
    assert.ok(plan.skippedMs > 0);
    assert.ok(plan.scenes.find(s => s.tabId === 4).spans.some(s => s.from <= 22000 && s.to > 22000));
    const laterPlayback = { ...model, playStart: 14000 };
    assert.equal(videoRangeStart(laterPlayback, new Set([2, 3, 4]), videoActivity(model)), 7300);
    assert.equal(videoRangeStart(laterPlayback, new Set([3, 4]), videoActivity(model)), 14000);
  }
});

test('Director scenes use existing lookahead and chapters never expose page titles or URL paths', () => {
  const plan = buildScenePlan(model, { range, tabIds: [8, 4], fps: 30 });
  assert.deepEqual(plan.scenes.map(s => s.tabId), [8, 4]);
  assert.equal(plan.frames, 420);
  assert.equal(plan.scenes[1].outputFrame, 195);
  assert.equal(chapterList(plan.scenes, 30), '00:00:00.000\tmail.example.test\n00:00:06.500\tdocs.example.test\n');
  assert.doesNotMatch(JSON.stringify(plan), /secret|Confidential|private|Contract/);
});

test('idle gaps compact without hiding actions; cards and chapters use the encoded clock', () => {
  const plan = buildScenePlan(model, { range, tabIds: [8, 4], fps: 30, speed: 2, skip: true, titleCard: true });
  assert.deepEqual(plan.scenes.map(s => s.tabId), [8, 4]);
  assert.ok(plan.skippedMs > 5000);
  assert.equal(plan.scenes[0].cardFrames, 24);
  assert.equal(plan.scenes[1].outputFrame, plan.scenes[0].frames);
  assert.equal(plan.frames, plan.scenes.reduce((n, s) => n + s.frames, 0));
  assert.ok(plan.scenes[1].spans.some(s => s.from <= 7000 && s.to > 7300));
});

test('grid has one scene without cards and a tab-free selection has no frames', () => {
  assert.equal(buildScenePlan(model, { range, layout: 'grid', titleCard: true }).scenes[0].cardFrames, 0);
  assert.equal(buildScenePlan(model, { range, tabIds: [] }).frames, 0);
});

test('sparse plan matches the Director decision at every output frame without idle jumps', () => {
  const tabIds = [8, 4];
  const m = selectVideoModel(model, tabIds);
  const act = Array.from({ length: 55 }, (_, i) => ({
    ts: 906 + i * 228 + (i % 5) ** 2 * 13,
    tabId: i % 7 < 3 ? 8 : 4,
    w: ACT_STEP,
  })).sort((a, b) => a.ts - b.ts);
  for (const speed of [1, 2, 4]) {
    const director = createDirector();
    const { scenes, dt, frames } = buildScenePlan({ ...m, act }, { range, tabIds, speed, fps: 30 });
    const planned = scenes.flatMap((s) => Array(s.frames).fill(s.tabId));
    const reference = Array.from({ length: frames }, (_, i) => decideTab(director, { ...m, act }, range.from + i * dt, { speed }));
    assert.deepEqual(planned, reference, `at ${speed}x`);
  }
});
test('protected chapter lists redact an IP used as the site name', () => {
  assert.equal(chapterList([{ outputFrame: 0, site: '203.0.113.52' }], 15), '00:00:00.000\t[ip]\n');
});

test('many non-frame-aligned idle cuts round once on the output clock', () => {
  const active = Array.from({ length: 100 }, (_, i) => ({ ts: 3500 + i * 9700, tabId: 8, w: ACT_STEP }));
  const clip = { from: 0, to: 1_000_000 };
  const plan = buildScenePlan({ ...model, act: active }, { range: clip, skip: true, speed: 4, fps: 15 });
  assert.equal(plan.frames, Math.ceil((clip.to - clip.from - plan.skippedMs) / plan.dt));
});

test('one tab changing sites starts a new chapter, not every same-site path', () => {
  const tab = { ...model.tabs[0], navs: [
    { ts: 0, url: 'https://mail.example.test/inbox' },
    { ts: 2000, url: 'https://mail.example.test/archive' },
    { ts: 4000, url: 'https://docs.example.test/edit?private=yes' },
  ] };
  const plan = buildScenePlan({ ...model, tabs: [tab], act: [] }, { range, fps: 15 });
  assert.deepEqual(plan.scenes.map(s => [s.site, s.outputFrame]), [['mail.example.test', 0], ['docs.example.test', 60]]);
});

// Seen live in Aside: two agent videos had no note cards although the notes were in the SOP. The task note was
// written before the first interaction (before the video's trimmed start) and the result note after the last
// activity (inside a stretch that idle skipping jumped over), so no frame ever reached either.
test('note cards: a note before the first activity and one after the last are both in the default cut', () => {
  const quiet = {
    start: 0, end: 60000, playStart: 20000,
    tabs: [{ tabId: 8, idle: false, start: 0, navs: [], firstUrl: 'https://reef.example.test/' }],
    act: [{ ts: 21000, tabId: 8, w: ACT_STEP }, { ts: 30000, tabId: 8, w: ACT_STEP }],
    steps: [
      { ts: 6400, tabId: 0, kind: 'note', title: 'Task', text: 'Compare two reef reports.' },
      { ts: 21000, tabId: 8, kind: 'click' }, { ts: 30000, tabId: 8, kind: 'click' },
      { ts: 51300, tabId: 0, kind: 'note', title: 'Result', text: 'Both reports agree.' },
    ],
  };
  const whole = { from: videoRangeStart(quiet, new Set([8]), quiet.act), to: quiet.end };
  assert.ok(whole.from > 6400, 'the first note is before the video start, as it was live');
  const job = { range: whole, tabIds: [8], fps: 15, skip: true, layout: 'director' };
  const without = buildScenePlan(quiet, job);
  const plan = buildScenePlan(quiet, { ...job, notes: true });
  const cards = plan.scenes.filter((s) => s.notes);
  assert.deepEqual(cards.flatMap((s) => s.notes.map((n) => n.title)), ['Task', 'Result']);
  assert.equal(cards[0].outputFrame, 0, 'the early note opens the video');
  assert.ok(cards[1].spans[0].from >= 51300 - 1e-6 && cards[1].spans[0].from < 51300 + 100, 'the late note sits at its own moment');
  assert.ok(cards[1].spans.reduce((n, s) => n + s.frames, 0) >= 1, 'a card is followed by the page, never by nothing');
  const pages = (p) => p.scenes.flatMap((s) => s.spans).reduce((n, s) => n + s.frames, 0);
  const cardFrames = cards.reduce((n, s) => n + s.cardFrames, 0);
  assert.equal(plan.frames, pages(plan) + cardFrames);
  assert.ok(pages(plan) >= pages(without), 'cards never drop page frames');
  assert.ok(plan.skippedMs > 15000, 'idle time around the notes is still skipped');
  // nothing interacted with at all (no scroll or click was captured, as live): the notes are still there
  const silent = { ...quiet, playStart: 0, act: [], steps: quiet.steps.filter((s) => s.kind === 'note') };
  const none = buildScenePlan(silent, { ...job, range: { from: 0, to: silent.end }, notes: true });
  assert.deepEqual(none.scenes.filter((s) => s.notes).flatMap((s) => s.notes.map((n) => n.title)), ['Task', 'Result']);
  // without idle skipping: a note inside the last frame's interval is not lost
  const edge = { ...quiet, steps: [...quiet.steps.slice(0, 3), { ts: 59990, tabId: 0, kind: 'note', title: 'Result', text: 'x' }] };
  const full = buildScenePlan(edge, { ...job, skip: false, notes: true });
  assert.deepEqual(full.scenes.filter((s) => s.notes).flatMap((s) => s.notes.map((n) => n.title)), ['Task', 'Result']);
  assert.equal(full.frames, pages(full) + full.scenes.reduce((n, s) => n + (s.notes ? s.cardFrames : 0), 0));
});

test('note cards: a range the person selected shows only the notes inside it', () => {
  const m = {
    start: 0, end: 60000, playStart: 20000,
    tabs: [{ tabId: 8, idle: false, start: 0, navs: [], firstUrl: 'https://reef.example.test/' }],
    act: [{ ts: 21000, tabId: 8, w: ACT_STEP }, { ts: 30000, tabId: 8, w: ACT_STEP }],
    steps: [
      { ts: 6400, tabId: 0, kind: 'note', title: 'Before', text: 'a' },
      { ts: 29000, tabId: 0, kind: 'note', title: 'Inside', text: 'b' },
      { ts: 51300, tabId: 0, kind: 'note', title: 'After', text: 'c' },
    ],
  };
  const plan = buildScenePlan(m, { range: { from: 25000, to: 40000 }, tabIds: [8], fps: 15, skip: true, layout: 'director', notes: true });
  assert.deepEqual(plan.scenes.filter((s) => s.notes).flatMap((s) => s.notes.map((n) => n.title)), ['Inside']);
  assert.equal(buildScenePlan(m, { range: { from: 25000, to: 40000 }, tabIds: [8], fps: 15, skip: true, layout: 'director' }).scenes.some((s) => s.notes), false);
});

// Seen live in Aside: a one-tab recording that its idle timer stopped could not be exported at all, by the
// autopilot or by hand: nothing had been interacted with, so no tab counted as acted and the default cut was empty.
test('the default cut of a recording nobody interacted with is its captured pages', () => {
  const idle = {
    start: 0, end: 61000, playStart: 0,
    tabs: [{ tabId: 5, idle: true, start: 0, navs: [], firstUrl: 'https://tides.example.test/' }],
    act: [], steps: [{ ts: 100, tabId: 5, kind: 'scope' }, { ts: 900, tabId: 0, kind: 'marker' }],
  };
  assert.deepEqual(actedTabIds(idle), [5]);
  const range = { from: videoRangeStart(idle, new Set([5]), videoActivity(idle)), to: idle.end };
  const plan = buildScenePlan(idle, { range, tabIds: actedTabIds(idle), fps: 15, skip: true, layout: 'director', notes: true });
  assert.ok(plan.frames > 0 && plan.scenes.length === 1 && plan.scenes[0].tabId === 5, JSON.stringify(plan.scenes));
  // several idle tabs: all of them; a hidden, an empty or a failed one still stays out
  const many = { ...idle, tabs: [
    { tabId: 5, idle: true, start: 0, navs: [] }, { tabId: 6, idle: true, start: 0, navs: [] },
    { tabId: 7, idle: true, start: 0, navs: [], emptyReplay: true }, { tabId: 8, idle: true, start: 0, navs: [], errorOnly: true },
  ] };
  assert.deepEqual(actedTabIds(many), [5, 6]);
  assert.deepEqual(actedTabIds(many, [5]), [6]);
  assert.deepEqual(actedTabIds({ ...many, tabs: many.tabs.slice(2) }), [], 'nothing captured: still no cut');
  // and as soon as one tab was acted in, the idle ones stay out as before
  assert.deepEqual(actedTabIds(many, [], [{ ts: 500, tabId: 6, w: ACT_STEP }]), [6]);
});

// Seen live in Aside: a one-tab recording of 62 s that nobody acted in exported a video of 1.5 s, too short to
// read the page. Every lane of a whole-recording cut is held for 3 s of video, taken from time that idle skipping
// had dropped; nothing more is put back.
const holdTab = (tabId, start = 0, o = {}) => ({ tabId, idle: true, start, navs: [], firstUrl: `https://lane${tabId}.example.test/`, ...o });
const holdPlan = (model, extra = {}) => {
  const ids = actedTabIds(model);
  const range = { from: videoRangeStart(model, new Set(ids), videoActivity(model)), to: model.end };
  return buildScenePlan(model, { range, tabIds: ids, fps: 15, skip: true, layout: 'director', notes: true, ...extra });
};
const laneFrames = (plan) => {
  const out = {};
  for (const s of plan.scenes) out[s.tabId] = (out[s.tabId] || 0) + s.frames - s.cardFrames;
  return out;
};
// recording time only moves forward and no moment is shown twice
const forward = (plan) => plan.scenes.flatMap((s) => s.spans).every((x, i, all) => x.from < x.to && (i === 0 || all[i - 1].to <= x.from + 1e-6));

test('an idle one-tab recording is held for 3 s of video, however long it ran', () => {
  for (const end of [62000, 600000]) {
    const plan = holdPlan({ start: 0, end, playStart: 0, tabs: [holdTab(5)], act: [], steps: [] });
    assert.equal(plan.frames, 45, `${end} ms of recording is 3 s of video at 15 fps`);
    assert.deepEqual(plan.scenes.map((s) => s.tabId), [5]);
    assert.ok(forward(plan) && plan.scenes[0].spans.at(-1).to <= 3000 + plan.dt, JSON.stringify(plan.scenes[0].spans));
    assert.ok(Math.abs(plan.skippedMs - (end - 3000)) <= plan.dt, 'the rest of the idle time stays out: ' + plan.skippedMs);
  }
  // the grid shows every lane at once: one hold for the grid
  const grid = holdPlan({ start: 0, end: 62000, playStart: 0, tabs: [holdTab(5), holdTab(6)], act: [], steps: [] }, { layout: 'grid' });
  assert.deepEqual([grid.frames, grid.scenes.map((s) => s.tabId)], [45, [null]]);
  // a recording shorter than the hold is as long as it is
  assert.equal(holdPlan({ start: 0, end: 2000, playStart: 0, tabs: [holdTab(5)], act: [], steps: [] }).frames, 30);
  // a note in an idle recording keeps its card and its moment
  const noted = holdPlan({ start: 0, end: 62000, playStart: 0, tabs: [holdTab(5)], act: [], steps: [{ ts: 30000, tabId: 0, kind: 'note', label: 'Read the tide table' }] });
  assert.equal(noted.scenes.filter((s) => s.notes).length, 1);
  assert.ok(laneFrames(noted)[5] >= 45 && forward(noted), JSON.stringify(noted.scenes));
});

test('every lane of an idle cut is shown in turn, each from where its page first stands', () => {
  const plan = holdPlan({ start: 0, end: 62000, playStart: 0, tabs: [holdTab(5), holdTab(6, 20000), holdTab(7, 61000)], act: [], steps: [] });
  assert.deepEqual(plan.scenes.map((s) => s.tabId), [5, 6, 7]);
  assert.deepEqual(laneFrames(plan), { 5: 45, 6: 45, 7: 15 }, 'the page that opened a second before the stop has one second to show');
  assert.ok(forward(plan));
  assert.ok(plan.scenes[1].spans[0].from >= 20000 && plan.scenes[2].spans[0].from >= 61000, 'no lane is shown before its page exists');
  assert.equal(plan.frames, 105);
});

// A hold must not take a later moment away from the lane that had it. Two idle pages and a note
// written at 30 s: the first page has the opening and the note's moment, the second is never shown.
test('holds are added to the cut, they do not move its shots: an idle page keeps the moment of a later note', () => {
  const model = { start: 0, end: 62000, playStart: 0, tabs: [holdTab(5), holdTab(6)], act: [], steps: [{ ts: 30000, tabId: 0, kind: 'note', label: 'Read both tables' }] };
  const plain = holdPlan(model, { fps: 30, range: { from: 1, to: 62000 } });   // not the whole recording: no holds
  const plan = holdPlan(model, { fps: 30 });
  assert.deepEqual(plan.scenes.map((s) => [s.tabId, !!s.notes]), [[5, false], [6, false], [5, true]], 'the opening, the other page, then the note on the page it was written over');
  assert.deepEqual(laneFrames(plan), { 5: 90, 6: 90 }, '3 s each at 30 fps');
  assert.ok(forward(plan), JSON.stringify(plan.scenes.map((s) => s.spans)));
  const noteShot = (p) => p.scenes.find((s) => s.notes);
  assert.equal(noteShot(plan).spans[0].from, noteShot(plain).spans[0].from, 'the note is shown at its own moment');
  assert.ok(noteShot(plan).frames >= noteShot(plain).frames && noteShot(plan).cardFrames === noteShot(plain).cardFrames);
  assert.equal(plan.frames, plan.scenes.reduce((n, s) => n + s.frames, 0));
  assert.deepEqual(plan.scenes.map((s) => s.outputFrame), plan.scenes.map((s, i) => plan.scenes.slice(0, i).reduce((n, x) => n + x.frames, 0)));
});

test('a lane acted in only at the very end gets its hold from the time before; nothing else changes', () => {
  const click = (ts, tabId) => ({ ts, tabId, kind: 'click' });
  const steps = [click(10000, 5), click(12000, 5), click(14000, 5), click(59500, 6)];
  const model = { start: 0, end: 60000, playStart: 8500, tabs: [holdTab(5, 0, { idle: false }), holdTab(6, 0, { idle: false })],
    act: steps.map((s) => ({ ts: s.ts, tabId: s.tabId, w: ACT_STEP })), steps };
  const plan = holdPlan(model);
  assert.deepEqual(plan.scenes.map((s) => s.tabId), [5, 6], 'one shot each: the hold joins the lane\'s own moment');
  const frames = laneFrames(plan);
  assert.equal(frames[5], 105, 'the busy lane is exactly as before: 8.5 s to 15.5 s');
  assert.equal(frames[6], 45, 'the last lane: 3 s instead of 1 s');
  assert.ok(forward(plan) && plan.scenes[1].spans[0].from >= 15500 + 2500, 'taken from skipped time: ' + JSON.stringify(plan.scenes[1].spans));
  // a lane that already has its 3 s gets nothing: the same recording with the last click earlier is cut as before
  const early = [click(10000, 5), click(12000, 5), click(14000, 5), click(30000, 6), click(31000, 6)];
  const before = holdPlan({ ...model, act: early.map((s) => ({ ts: s.ts, tabId: s.tabId, w: ACT_STEP })), steps: early });
  assert.deepEqual(laneFrames(before), { 5: 108, 6: 45 }, JSON.stringify(before.scenes));
  // only a whole-recording cut with idle skipping holds lanes: a selected part and a cut without skipping stay as they were
  const sel = holdPlan(model, { range: { from: 20000, to: 60000 } });
  assert.deepEqual([sel.frames, sel.scenes.map((s) => s.tabId)], [41, [6]]);
  const all = holdPlan(model, { skip: false });
  assert.deepEqual(laneFrames(all), { 5: 758, 6: 15 });
});

// A hold must not show a page that failed to load, which the default video leaves out.
test('a hold stops where its page failed to load, as the cut does', () => {
  const click = (ts, tabId) => ({ ts, tabId, kind: 'click' });
  const steps = [click(2000, 5), click(4000, 5), click(7000, 6)];
  const model = { start: 0, end: 20000, playStart: 1300,
    tabs: [holdTab(5, 0, { idle: false }), holdTab(6, 0, { idle: false, failed: [{ t0: 8100, t1: 20000 }] })],
    act: steps.map((s) => ({ ts: s.ts, tabId: s.tabId, w: ACT_STEP })), steps };
  const spansOf = (plan, tabId) => plan.scenes.filter((s) => s.tabId === tabId).flatMap((s) => s.spans);
  const plan = holdPlan(model, { includeFailed: false });
  const failed = spansOf(plan, 6).filter((x) => x.to > 8100 + 1e-6);
  assert.deepEqual(failed, [], 'nothing of lane 6 after 8.1 s: ' + JSON.stringify(spansOf(plan, 6)));
  assert.ok(forward(plan), JSON.stringify(plan.scenes.map((s) => [s.tabId, s.spans])));
  assert.ok(laneFrames(plan)[6] >= 23, 'it still gets the time before the failure: ' + laneFrames(plan)[6]);
  // a failure before the moment: the lead-in stops at its end
  const early = { ...model, tabs: [model.tabs[0], { ...model.tabs[1], failed: [{ t0: 0, t1: 6000 }] }] };
  const e = holdPlan(early, { includeFailed: false });
  assert.ok(spansOf(e, 6).every((x) => x.from >= 6000 - 1e-6), JSON.stringify(spansOf(e, 6)));
  // with failed pages included, the same lane is held for its 3 s
  assert.equal(laneFrames(holdPlan(model, { includeFailed: true }))[6], 45);
});

test('the frames that only hold the last picture after the end of the recording', () => {
  const span = (from, to, frames) => ({ from, to, frames });
  assert.equal(heldFrames({ spans: [span(0, 4000, 60), span(4000, 6000, 30)] }, 5000), 15);
  assert.equal(heldFrames({ spans: [span(0, 5200, 78)] }, 4800), 6);
  assert.equal(heldFrames({ spans: [span(0, 5000, 75), span(5000, 6000, 15), span(6000, 7000, 15)] }, 5000), 30);
  assert.equal(heldFrames({ spans: [span(0, 5000, 75)] }, 5000), 0);
  assert.equal(heldFrames({ spans: [span(0, 5000, 75)] }, undefined), 0, 'a recording without such an end');
  assert.equal(heldFrames(undefined, 5000), 0);
});
