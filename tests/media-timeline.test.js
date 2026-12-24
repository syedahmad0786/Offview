import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReplayOverview } from '../extension/core/session.js';
import { buildMediaTimeline, publicTimeline, sheetTimes } from '../extension/core/media-timeline.js';
import { screenStep } from '../extension/core/screen-steps.js';
import { applyDirection, directStory, storyboard } from '../extension/core/story.js';
import { lane, step, timeline } from './fixtures/story/timelines.mjs';
import { compileEdit } from '../extension/core/edit-list.js';

// A 30 s recording: mail (acts at 2, 5 and 22 s, with a note and a mark), a screen lane, shop (acts at 12 and 15 s),
// a verified-blank page, a page that failed to load and a page nobody touched.
const T0 = 1_800_000_000_000;
const TABS = [
  { tabId: 1, url: 'https://mail.example.com/inbox?u=jane', title: 'Inbox - jane@corp.com', status: 'live' },
  { tabId: 2, url: 'https://shop.example.com/cart', title: 'Shop cart', status: 'live' },
  { tabId: 3, url: 'https://blank.example.com/', title: 'Blank page', status: 'live' },
  { tabId: 4, url: 'https://broken.example.com/', title: 'Broken page', status: 'live', errorOnly: true },
  { tabId: 5, url: 'https://idle.example.com/', title: 'Idle page', status: 'live' },
];
const st = (tabId, ts, kind, target, extra = {}) => ({ tabId, ts: T0 + ts, kind, verb: kind === 'click' ? 'Clicked' : kind, target, label: 'Clicked "' + target + '"', url: TABS[tabId - 1].url, ...extra });
function fixture({ empty = [3], screens = true, steps = null, activity = null, tabs = TABS } = {}) {
  const pages = [
    { tabId: 1, t0: T0, t1: T0 + 30000, firstFull: T0 + 1 },
    { tabId: 2, t0: T0 + 8000, t1: T0 + 30000, firstFull: T0 + 8001 },
    { tabId: 3, t0: T0 + 9000, t1: T0 + 20000, firstFull: T0 + 9001 },
    { tabId: 4, t0: T0 + 9500, t1: T0 + 20000, firstFull: T0 + 9501 },
    { tabId: 5, t0: T0 + 10000, t1: T0 + 25000, firstFull: T0 + 10001 },
  ].filter((p) => tabs.some((t) => t.tabId === p.tabId));
  const list = steps || [
    st(1, 1000, 'note', 'Task', { text: 'Write to jane@corp.com' }),
    st(1, 2000, 'click', 'Compose'),
    st(1, 5000, 'click', 'Send to jane@corp.com'),
    st(1, 6000, 'marker', 'agent: sending'),
    st(2, 12000, 'click', 'Buy'),
    st(2, 15000, 'click', 'Checkout'),
    st(1, 22000, 'click', 'Archive'),
  ];
  const lanes = screens ? [{ laneId: -1, label: 'PowerShell', surface: 'window', w: 1600, h: 900, startedAt: T0 + 2000, endedAt: T0 + 28000, lastFrameAt: T0 + 27000, act: new Uint8Array(26), state: 'ended' }] : [];
  const all = screens ? [...list, screenStep('screen', -1, 'PowerShell', T0 + 2000), screenStep('screen-end', -1, 'PowerShell', T0 + 28000)] : list;
  const model = buildReplayOverview({ session: { id: 'rec1', name: 'Test' }, start: T0, end: T0 + 30000, pages }, tabs, all, { screens: lanes });
  return { model, tl: buildMediaTimeline(model, { empty, ...(activity ? { activity } : {}) }) };
}
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.]+/g;
const calls = [];
const R = { text: (s) => { calls.push(s); return 'R(' + String(s).replace(EMAIL, '[email]') + ')'; } };
const isPrivate = (u) => /shop\.example\.com|bank\.example\.com/.test(u || '');

test('lanes are numbered from 1 in overview order with kind, span and step counts', () => {
  const { tl } = fixture();
  assert.equal(tl.start, T0);
  assert.equal(tl.end, T0 + 30000);
  assert.equal(tl.durationMs, 30000);
  assert.equal(tl.scanned, false);
  assert.deepEqual(tl.lanes.map((l) => [l.lane, l.tabId, l.kind]), [[1, 1, 'page'], [2, -1, 'screen'], [3, 2, 'page'], [4, 3, 'page'], [5, 4, 'page'], [6, 5, 'page']]);
  const [mail, screen, shop] = tl.lanes;
  assert.deepEqual([mail.fromMs, mail.toMs, mail.steps], [0, 30000, 3], 'notes and marks are not counted as steps');
  assert.deepEqual([screen.fromMs, screen.toMs], [2000, 28000]);
  assert.deepEqual([shop.fromMs, shop.toMs, shop.steps], [8000, 30000, 2]);
  assert.equal(tl.lanes[5].idle, true);
  assert.equal(mail.idle, false);
});

test('lane flags: screen, blank (from the empty list), load_error and no_activity; viewable and inCut follow them', () => {
  const { tl } = fixture();
  const by = (lane) => tl.lanes[lane - 1];
  assert.deepEqual(tl.lanes.map((l) => l.flags), [[], ['screen'], [], ['blank'], ['load_error', 'no_activity'], ['no_activity']]);
  assert.deepEqual(tl.lanes.map((l) => l.viewable), [true, false, true, false, false, true]);
  assert.deepEqual(tl.lanes.map((l) => l.inCut), [true, false, true, false, false, false]);
  assert.equal(by(4).blankMs, 11000, 'a verified-blank lane is blank over its whole span');
  assert.equal(by(2).blankMs, 0, 'screen lanes report no blank time');

  const notBlank = fixture({ empty: [] }).tl;
  assert.ok(!notBlank.lanes[3].flags.includes('blank'), 'without the empty list the page is not blank');
  assert.equal(notBlank.lanes[3].viewable, true);
  assert.ok(notBlank.lanes[3].flags.includes('no_activity'));

  const loadError = fixture({ tabs: TABS.map((t) => (t.tabId === 4 ? { ...t, errorOnly: undefined, loadError: { code: 'net::ERR_NAME_NOT_RESOLVED' } } : t)) }).tl;
  assert.deepEqual(loadError.lanes[4].flags, ['load_error', 'no_activity'], 'loadError flags the lane like errorOnly');
  assert.equal(loadError.lanes[4].viewable, false);
  assert.equal(loadError.lanes[4].inCut, false);

  const plain = fixture({ tabs: TABS.map((t) => (t.tabId === 2 ? { ...t, stylesMissing: 2, stylesMissingAt: T0 + 8100 } : t)) }).tl;
  assert.deepEqual(plain.lanes.map((l) => l.flags.includes('styles_missing')), [false, false, true, false, false, false], 'a lane whose page lacks some stylesheets says so');
  assert.equal(plain.lanes[2].viewable, true, 'it is still drawn');
});

test('scenes cover 0..durationMs without holes or overlaps and use only lanes of the cut', () => {
  const { tl } = fixture();
  const cut = new Set(tl.lanes.filter((l) => l.inCut).map((l) => l.lane));
  assert.ok(tl.scenes.length >= 2);
  assert.equal(tl.scenes[0].fromMs, 0);
  assert.equal(tl.scenes.at(-1).toMs, tl.durationMs);
  tl.scenes.forEach((s, i) => {
    assert.equal(s.scene, i + 1);
    assert.ok(s.toMs > s.fromMs, 'scene ' + s.scene + ' has length');
    if (i) assert.equal(s.fromMs, tl.scenes[i - 1].toMs, 'scene ' + s.scene + ' starts where the previous ends');
    assert.ok(cut.has(s.lane), 'scene ' + s.scene + ' lane ' + s.lane + ' is in the cut');
    assert.equal(s.tabId, tl.lanes[s.lane - 1].tabId);
  });
  assert.deepEqual(tl.scenes.map((s) => s.lane), [1, 3, 1]);
  const atTwelve = tl.scenes.find((s) => s.fromMs <= 12000 && s.toMs > 12000);
  assert.equal(atTwelve.lane, 3, 'the shop lane is on screen while it acts');
  assert.deepEqual(tl.scenes.map((s) => s.steps), [2, 2, 1], 'scene step counts leave out notes and marks');
});

test('a scene never starts before its lane has a first page: the scene before it runs until then', () => {
  // three tabs opened one after the other; the director cuts to each new tab before its first snapshot exists
  const tabs = [1, 2, 3].map((i) => ({ tabId: i, url: 'https://s' + i + '.example.com/', title: 'S' + i, status: i === 1 ? 'closed' : 'live' }));
  const step = (tabId, ts, kind) => ({ tabId, ts: T0 + ts, kind, verb: 'Clicked', target: 'x', label: 'Clicked "x"', url: tabs[tabId - 1].url });
  const pages = [
    { tabId: 1, t0: T0 + 200, t1: T0 + 14000, firstFull: T0 + 260 },
    { tabId: 2, t0: T0 + 15109, t1: T0 + 30000, firstFull: T0 + 15300 },
    { tabId: 3, t0: T0 + 31000, t1: T0 + 40000, firstFull: T0 + 31200 },
  ];
  const steps = [step(1, 300, 'nav'), step(1, 5000, 'click'), step(2, 15200, 'nav'), step(2, 20000, 'click'), step(3, 31100, 'nav'), step(3, 35000, 'click')];
  const model = buildReplayOverview({ session: { id: 'rec2', name: 'Walk' }, start: T0, end: T0 + 40000, pages }, tabs, steps, {});
  const tl = buildMediaTimeline(model, {});
  assert.deepEqual(tl.scenes.map((s) => [s.lane, s.fromMs, s.toMs]), [[1, 0, 15300], [2, 15300, 31200], [3, 31200, 40000]]);
  for (const tile of sheetTimes(tl, { tiles: 12 }).tiles) {
    if (tile.lane != null) assert.ok(tile.t >= [260, 15300, 31200][tile.lane - 1], 'tile ' + tile.t + ' on lane ' + tile.lane + ' is not before its first page');
  }
  assert.deepEqual(tl.lanes.map((l) => l.firstPageMs), [260, 15300, 31200]);

  // the agent's "open" step of a tab is recorded before that tab's first snapshot: the tile for it shows the first page
  const early = [...steps, step(2, 14200, 'nav'), step(3, 30100, 'nav')].sort((a, b) => a.ts - b.ts);
  const model2 = buildReplayOverview({ session: { id: 'rec3', name: 'Walk' }, start: T0, end: T0 + 40000, pages }, tabs, early, {});
  for (const view of [buildMediaTimeline(model2, {}), publicTimeline(buildMediaTimeline(model2, {}), { R: { text: (x) => x } })]) {
    assert.ok(view.steps.some((x) => x.lane === 2 && x.t === 14200), 'the step itself keeps its time');
    for (const tiles of [12, 24]) for (const tile of sheetTimes(view, { tiles }).tiles) {
      if (tile.lane != null) assert.ok(tile.t >= [260, 15300, 31200][tile.lane - 1], tiles + ' tiles: tile ' + tile.t + ' on lane ' + tile.lane + ' is before its first page');
    }
    assert.deepEqual(sheetTimes(view, { lane: 3, from: 30000, to: 31000 }).tiles, [], 'a range that ends before the lane has a page gives no tile');

    // an edit's clips: a clip that ends before its lane has a page is not sampled, and no tile leaves its clip
    const clips = [{ kind: 'clip', from: 14200, to: 15000, lane: 2, speed: 1 }, { kind: 'clip', from: 15100, to: 16000, lane: 2, speed: 1 }, { kind: 'clip', from: 33000, to: 36000, lane: 3, speed: 1 }];
    for (const tiles of [4, 12, 24]) {
      const picked = sheetTimes(view, { clips, tiles }).tiles;
      assert.ok(picked.length >= 2);
      for (const tile of picked) {
        const c = clips.find((k) => tile.lane === k.lane && tile.t >= k.from && tile.t < k.to);
        assert.ok(c && c.from !== 14200, tiles + ' tiles: ' + tile.t + ' on lane ' + tile.lane + ' is inside a clip that has a page');
        assert.ok(tile.t >= [260, 15300, 31200][tile.lane - 1], tile.t + ' is not before the first page');
      }
    }
    assert.throws(() => sheetTimes(view, { clips: clips.slice(0, 1) }), /shows nothing in that range/, 'an edit with no drawable moment is refused, not shown from elsewhere');
  }
});

test('with no lane acting, scenes come from all viewable lanes; a zero-length recording has none', () => {
  const quiet = fixture({ steps: [], screens: false, empty: [] }).tl;
  // nothing happened anywhere: the default cut is every captured page, and each of them still says no_activity
  assert.deepEqual(quiet.lanes.map((l) => l.inCut), quiet.lanes.map((l) => l.viewable));
  assert.ok(quiet.lanes.some((l) => l.inCut) && quiet.lanes.every((l) => l.flags.includes('no_activity')));
  assert.ok(quiet.scenes.length >= 1);
  assert.equal(quiet.scenes[0].fromMs, 0);
  assert.equal(quiet.scenes.at(-1).toMs, quiet.durationMs);
  const viewable = new Set(quiet.lanes.filter((l) => l.viewable).map((l) => l.lane));
  for (const s of quiet.scenes) assert.ok(viewable.has(s.lane));

  const { model } = fixture();
  const flat = buildMediaTimeline({ ...model, end: model.start }, {});
  assert.equal(flat.durationMs, 0);
  assert.deepEqual(flat.scenes, []);
});

test('notes and marks are kept apart from steps; publicTimeline leaves them out of the step list', () => {
  const { tl } = fixture();
  assert.deepEqual(tl.notes.map((n) => [n.t, n.lane, n.step.kind]), [[1000, 1, 'note']]);
  assert.deepEqual(tl.marks.map((n) => [n.t, n.lane, n.step.kind]), [[6000, 1, 'marker']]);
  const pub = publicTimeline(tl, { R });
  assert.deepEqual(pub.steps.map((s) => [s.i, s.t, s.lane, s.kind]), [[0, 2000, 1, 'click'], [1, 5000, 1, 'click'], [2, 12000, 3, 'click'], [3, 15000, 3, 'click'], [4, 22000, 1, 'click']]);
  assert.deepEqual(pub.notes, [{ t: 1000, lane: 1, title: 'R(Task)', text: 'R(Write to [email])' }]);
  assert.deepEqual(pub.marks, [{ t: 6000, lane: 1, label: 'R(agent: sending)' }]);
});

test('an activity scan marks the timeline scanned; capture gaps become lane gaps on the recording clock', () => {
  const { model } = fixture();
  const scanned = buildMediaTimeline(model, { empty: [3], activity: [{ ts: T0 + 12000, tabId: 2, w: 1 }] });
  assert.equal(scanned.scanned, true);
  const mail = model.tabs.find((t) => t.tabId === 1);
  const gapped = buildMediaTimeline({ ...model, tabs: model.tabs.map((t) => (t === mail ? { ...t, life: [...(t.life || []), { kind: 'interrupted', t0: T0 + 7000, t1: T0 + 9000 }] } : t)) }, { empty: [3] });
  assert.deepEqual(gapped.gaps, [{ lane: 1, fromMs: 7000, toMs: 9000, reason: 'Recording was interrupted' }]);
  assert.ok(gapped.lanes[0].flags.includes('gaps'));
});

test('publicTimeline passes every text through R.text and replaces step text on private sites', () => {
  calls.length = 0;
  const { tl } = fixture({ steps: [
    st(1, 2000, 'click', 'Send to jane@corp.com'),
    st(1, 3000, 'type', 'Card number', { url: 'https://bank.example.com/pay' }),
    st(2, 12000, 'click', 'Buy'),
    st(2, 13000, 'select', 'Size'),
    st(2, 14000, 'scroll-ish', 'Something'),
    st(2, 15000, 'note', 'On shop', { text: 'note on a private site' }),
    st(2, 16000, 'marker', 'shop mark'),
  ] });
  const pub = publicTimeline(tl, { R, isPrivate, text: (s) => s.label });
  const shopLane = tl.lanes.find((l) => l.tabId === 2).lane;
  assert.deepEqual(pub.steps.map((s) => s.text), [
    'R(Clicked "Send to [email]")',
    'Typed in a field',
    'Clicked an item',
    'Chose an option',
    'Did something on a private site',
  ]);
  assert.deepEqual(pub.lanes.map((l) => l.private), tl.lanes.map((l) => l.lane === shopLane));
  assert.deepEqual(pub.notes, [{ t: 15000, lane: shopLane, title: 'R(On shop)', text: 'R(note on a private site)' }]);
  assert.deepEqual(pub.marks, [{ t: 16000, lane: shopLane, label: 'R(shop mark)' }]);
  assert.equal(pub.lanes[0].site, 'R(mail.example.com)');
  assert.equal(pub.lanes.find((l) => l.kind === 'screen').site, 'Screen or app window');
  for (const s of pub.scenes) assert.equal(s.site, pub.lanes[s.lane - 1].site);
  assert.ok(calls.includes('mail.example.com'));
  assert.ok(!calls.some((c) => /Buy|Size|Something/.test(c)), 'private step text never reaches the output, not even the redactor');
});

test('publicTimeline never returns tab ids, URLs, page titles or the raw step objects', () => {
  const { tl } = fixture();
  const pub = publicTimeline(tl, { R, isPrivate });
  const json = JSON.stringify(pub);
  for (const bad of ['tabId', '"url"', '"step"', 'https://', '?u=jane', 'Inbox - ', 'Shop cart', 'Blank page', 'PowerShell', 'jane@corp.com']) assert.ok(!json.includes(bad), bad);
  for (const l of pub.lanes) assert.deepEqual(Object.keys(l), ['lane', 'kind', 'site', 'fromMs', 'toMs', 'openToMs', 'firstPageMs', 'steps', 'idle', 'viewable', 'inCut', 'private', 'blankMs', 'flags']);
  for (const s of pub.scenes) assert.deepEqual(Object.keys(s), ['scene', 'lane', 'site', 'fromMs', 'toMs', 'steps']);
  for (const s of pub.steps) assert.deepEqual(Object.keys(s), ['i', 't', 'lane', 'kind', 'text']);
  assert.deepEqual(Object.keys(pub), ['durationMs', 'scanned', 'lanes', 'scenes', 'steps', 'notes', 'marks', 'gaps', 'loads', 'busy']);
  for (const x of [...pub.loads, ...pub.busy]) assert.deepEqual(Object.keys(x), ['lane', 'fromMs', 'toMs']);
});

const pub = () => publicTimeline(fixture().tl, { R, isPrivate: () => false });
const ordered = (tiles) => tiles.every((x, i) => !i || tiles[i - 1].t <= x.t);

test('sheetTimes: the default range is the whole recording, 12 tiles in time order, scene starts and steps first', () => {
  const tl = pub();
  const s = sheetTimes(tl);
  assert.equal(s.from, 0);
  assert.equal(s.to, tl.durationMs);
  assert.ok(s.tiles.length <= 12 && s.tiles.length >= 6, String(s.tiles.length));
  assert.ok(ordered(s.tiles));
  for (const x of s.tiles) assert.ok(x.t >= 0 && x.t < tl.durationMs);
  for (const sc of tl.scenes) assert.ok(s.tiles.some((x) => x.scene === sc.scene && x.lane === sc.lane), 'scene ' + sc.scene + ' has a tile');
  const near = tl.durationMs / (12 * 3);
  for (const st of tl.steps) assert.ok(s.tiles.some((x) => Math.abs(x.t - st.t) < near && x.lane === st.lane), 'step at ' + st.t + ' has a tile on its lane near it');
});

test('sheetTimes: a scene sets the range and the lane; a lane keeps every tile on it', () => {
  const tl = pub();
  const sc = tl.scenes[1];
  const s = sheetTimes(tl, { scene: sc.scene, tiles: 6 });
  assert.deepEqual([s.from, s.to], [sc.fromMs, sc.toMs]);
  assert.ok(s.tiles.length >= 1 && s.tiles.length <= 6);
  for (const x of s.tiles) {
    assert.equal(x.lane, sc.lane);
    assert.ok(x.t >= sc.fromMs && x.t < sc.toMs);
  }
  const narrowed = sheetTimes(tl, { scene: sc.scene, from: sc.fromMs + 1000, to: sc.toMs - 1000 });
  assert.deepEqual([narrowed.from, narrowed.to], [sc.fromMs + 1000, sc.toMs - 1000], 'a range inside the scene narrows it');
  const lane = sheetTimes(tl, { lane: 3, tiles: 9 });
  assert.ok(lane.tiles.length >= 1);
  for (const x of lane.tiles) assert.equal(x.lane, 3);
  const explicit = sheetTimes(tl, { scene: tl.scenes[0].scene, lane: 6 });
  for (const x of explicit.tiles) assert.equal(x.lane, 6, 'an explicit lane wins over the scene lane');
});

test('sheetTimes: unknown scene or lane and empty ranges throw plain Errors', () => {
  const tl = pub();
  assert.throws(() => sheetTimes(tl, { scene: 99 }), (e) => e instanceof Error && /No scene 99/.test(e.message));
  assert.throws(() => sheetTimes(tl, { lane: 99 }), (e) => e instanceof Error && /No lane 99/.test(e.message));
  assert.throws(() => sheetTimes(tl, { lane: 0 }), /No lane 0/);
  assert.throws(() => sheetTimes(tl, { from: 5000, to: 5000 }), /range is empty/);
  assert.throws(() => sheetTimes(tl, { from: 9000, to: 5000 }), /range is empty/);
  assert.throws(() => sheetTimes(tl, { from: 30000 }), /range is empty/);
  assert.throws(() => sheetTimes(tl, { from: 40000, to: 50000 }), /30000 ms/);
});

test('sheetTimes: at most the asked number of tiles (never more than 24), all inside [from, to), in time order', () => {
  const tl = pub();
  for (const [tiles, from, to] of [[1, 0, 30000], [3, 0, 30000], [9, 4000, 16000], [24, 0, 30000], [30, 0, 30000], [200, 1000, 29000], [5, 29990, 30000]]) {
    const s = sheetTimes(tl, { tiles, from, to });
    assert.ok(s.tiles.length >= 1, tiles + ' tiles');
    assert.ok(s.tiles.length <= Math.min(tiles, 24), tiles + ' asked, ' + s.tiles.length + ' given');
    assert.ok(ordered(s.tiles));
    for (const x of s.tiles) assert.ok(x.t >= s.from && x.t < s.to, x.t + ' in [' + s.from + ', ' + s.to + ')');
  }
  assert.equal(sheetTimes(tl, { tiles: 1 }).tiles.length, 1);
  assert.ok(sheetTimes(tl, { tiles: 24 }).tiles.length > 12);
});

test('sheetTimes with clips samples only inside the clips and carries each clip\'s lane', () => {
  const tl = pub();
  const clips = [{ kind: 'clip', from: 2000, to: 4000, lane: 1, speed: 1 }, { kind: 'clip', from: 12000, to: 16000, lane: 3, speed: 2 }, { kind: 'clip', from: 20000, to: 21000, lane: 1, speed: 1 }];
  const s = sheetTimes(tl, { clips, tiles: 12 });
  assert.ok(s.tiles.length >= 6 && s.tiles.length <= 12);
  assert.ok(ordered(s.tiles));
  for (const x of s.tiles) {
    const c = clips.find((k) => x.t >= k.from && x.t < k.to);
    assert.ok(c, x.t + ' is inside a clip');
    assert.equal(x.lane, c.lane);
    assert.equal(x.scene, undefined);
  }
  for (const c of clips) assert.ok(s.tiles.some((x) => x.t >= c.from && x.t < c.to), 'clip ' + c.from + ' is sampled');
  const lane3 = sheetTimes(tl, { clips, lane: 3, tiles: 4 });
  for (const x of lane3.tiles) { assert.equal(x.lane, 3); assert.ok(x.t >= 12000 && x.t < 16000); }
  const ranged = sheetTimes(tl, { clips, from: 3000, to: 13000, tiles: 4 });
  for (const x of ranged.tiles) assert.ok((x.t >= 3000 && x.t < 4000) || (x.t >= 12000 && x.t < 13000), String(x.t));
  assert.throws(() => sheetTimes(tl, { clips, from: 5000, to: 11000 }), /shows nothing in that range/);
});

// An evenly spaced filler tile (no lane: "the director's lane") must not land on the same time as a scene tile pinned
// to the lane the director shows there, or the sheet would show one picture twice.
test('sheetTimes: no two tiles share a time (filler tiles are deduplicated against lane-pinned tiles)', () => {
  const s = sheetTimes(pub());
  const times = s.tiles.map((x) => x.t);
  assert.equal(new Set(times).size, times.length, JSON.stringify(s.tiles));
});

test('for the director: loads (navigation to first drawn page), busy spans and copies of an address', () => {
  const again = 'https://mail.example.com/inbox?u=jane#top';
  const tabs = TABS.map((t) => (t.tabId === 5 ? { ...t, url: again, title: 'Inbox again' } : t));
  const pages = [
    { tabId: 1, t0: T0, t1: T0 + 9000, firstFull: T0 + 400 },
    { tabId: 1, t0: T0 + 9100, t1: T0 + 30000, firstFull: T0 + 14000 },
    { tabId: 2, t0: T0 + 8000, t1: T0 + 30000, firstFull: T0 + 8600 },
    { tabId: 5, t0: T0 + 10000, t1: T0 + 30000, firstFull: T0 + 10200 },
  ];
  const steps = [
    st(1, 0, 'nav', 'Inbox'), st(1, 2000, 'click', 'Compose'), st(1, 3000, 'type', 'Subject'), st(1, 8500, 'click', 'Send'), st(1, 9000, 'nav', 'Sent'),
    st(2, 8000, 'open', 'a new tab'), st(2, 8100, 'nav', 'Cart'), st(2, 20000, 'click', 'Buy'),
    st(5, 10000, 'nav', 'Inbox', { url: again }),
  ];
  const model = buildReplayOverview({ session: { id: 'rec1', name: 'Test' }, start: T0, end: T0 + 30000, pages }, tabs.filter((t) => [1, 2, 5].includes(t.tabId)), steps);
  const tl = buildMediaTimeline(model, { activity: [{ ts: T0 + 25000, tabId: 2, w: 3 }, { ts: T0 + 25500, tabId: 2, w: 3 }] });
  assert.deepEqual(tl.loads, [{ lane: 1, fromMs: 0, toMs: 400 }, { lane: 1, fromMs: 9000, toMs: 14000 }, { lane: 2, fromMs: 8000, toMs: 8600 }, { lane: 3, fromMs: 10000, toMs: 10200 }]);
  assert.deepEqual(tl.busy, [
    { lane: 1, fromMs: 1300, toMs: 4500 }, { lane: 1, fromMs: 7800, toMs: 10500 },
    { lane: 2, fromMs: 19300, toMs: 21500 }, { lane: 2, fromMs: 24300, toMs: 27000 },
  ], 'steps, navigations after the first page and scrolling are work; opening a tab and its first page are not');
  assert.deepEqual(tl.lanes.map((l) => l.copyOf ?? null), [null, null, 1], 'the address without its fragment');
  const pub = publicTimeline(tl, { R, isPrivate: () => false });
  assert.deepEqual(pub.loads, tl.loads);
  assert.deepEqual(pub.busy, tl.busy);
  assert.equal(pub.lanes[2].copyOf, 1);
  assert.ok(!('copyOf' in pub.lanes[0]));
  const live = buildMediaTimeline(model);
  assert.deepEqual(live.busy.map((b) => b.lane), [1, 1, 2], 'a recording that has not been scanned has the busy spans of its steps');
});

test('for the director: a lane stays open until its tab closes or the recording ends, not until its last event', () => {
  const pages = [
    { tabId: 1, t0: T0, t1: T0 + 17500, firstFull: T0 + 1 },      // last event: a click at 17.5 s
    { tabId: 2, t0: T0 + 12000, t1: T0 + 12001, firstFull: T0 + 12001 },   // opened and read: one snapshot, nothing after
    { tabId: 5, t0: T0 + 5000, t1: T0 + 5001, firstFull: T0 + 5001 },
  ];
  const steps = [st(1, 16000, 'click', 'Approve'), st(1, 17500, 'click', 'Submit'), st(5, 20000, 'close', '')];
  const model = buildReplayOverview({ session: { id: 'rec1', name: 'Test' }, start: T0, end: T0 + 30000, pages }, TABS.filter((t) => [1, 2, 5].includes(t.tabId)), steps);
  const tl = buildMediaTimeline(model, { activity: [] });
  assert.deepEqual(tl.lanes.map((l) => [l.toMs, l.openToMs]), [[17500, 30000], [5001, 20000], [12001, 30000]]);
  assert.deepEqual(tl.busy, [{ lane: 1, fromMs: 15300, toMs: 19000 }], 'the last click keeps its 1.5 s after it');
  assert.deepEqual(publicTimeline(tl, { R, isPrivate: () => false }).lanes.map((l) => l.openToMs), [30000, 20000, 30000]);
});

test('the walkthrough leaves out the time in which a page had failed to load, as Studio says', () => {
  const steps = [
    st(1, 1000, 'nav', 'first page'),
    st(1, 1100, 'loaderror', '429', { status: 429 }),
    st(1, 9000, 'nav', 'first page again'),
    st(1, 12000, 'click', 'Heading'),
    st(1, 20000, 'nav', 'missing page'),
    st(1, 20100, 'loaderror', '404', { status: 404 }),
    st(1, 25000, 'nav', 'back'),
    st(1, 27000, 'click', 'Other heading'),
  ];
  const { tl } = fixture({ screens: false, tabs: TABS.slice(0, 1), empty: [], steps });
  assert.deepEqual(tl.lanes[0].failed, [{ fromMs: 1100, toMs: 9000 }, { fromMs: 20100, toMs: 25000 }]);
  const open = publicTimeline(tl, { R, isPrivate: () => false });
  const shown = (clips) => clips.map((c) => [c.from, c.to]);
  const clear = (clips) => clips.length > 0 && clips.every((c) => open.lanes[0].failed.every((x) => c.to <= x.fromMs || c.from >= x.toMs));
  for (const waits of ['auto', 'cut', 'fast', 'keep']) {
    const story = directStory(open, { waits });
    assert.deepEqual(story.errors, []);
    assert.equal(story.why.length, story.edit.segments.length);
    const clips = story.edit.segments.filter((s) => !s.card);
    assert.ok(clear(clips), waits + ' ' + JSON.stringify(shown(clips)));
    assert.ok(clips.some((c) => c.from <= 12000 && c.to > 12000) && clips.some((c) => c.from <= 27000 && c.to > 27000), 'the work itself stays');
  }
  // a failure in the middle of one beat: two clips, one beat, and the storyboard's own order is accepted again
  const middle = timeline({ lanes: [lane(1, 'app.example.com', { failed: [{ fromMs: 3000, toMs: 5500 }] })], steps: [1200, 4000, 7000, 9000].map((t) => step(t, 1, 'Clicked ' + t)) });
  const cut = directStory(middle);
  assert.deepEqual(cut.edit.segments, [{ from: 500, to: 3000, lane: 1 }, { from: 5500, to: 10500, lane: 1 }]);
  assert.deepEqual([cut.why.map((w) => w.code), cut.shots], [['open', 'continue'], [{ beat: 'b1' }, {}]]);
  const { sequence } = storyboard(middle).board.cut;
  assert.equal(sequence.length, 1);
  const again = applyDirection({ offviewDirection: 1, sequence }, middle);
  assert.deepEqual([again.errors, again.edit.segments], [[], cut.edit.segments]);
  // the wait between two beats, played because a direction keeps the waits, leaves it out too; a clip asked for by its times does not
  const between = timeline({ lanes: [lane(1, 'app.example.com', { failed: [{ fromMs: 3500, toMs: 6500 }] })], steps: [step(1200, 1, 'Clicked A'), step(12000, 1, 'Clicked B')] });
  const directed = (sequence) => applyDirection({ offviewDirection: 1, waits: 'keep', sequence }, between).edit.segments.map((s) => [s.from, s.to]);
  assert.deepEqual(directed(['b1', 'b2']), directStory(between, { waits: 'keep' }).edit.segments.map((s) => [s.from, s.to]));
  assert.deepEqual(directed(['b1', 'b2']), [[500, 2700], [2700, 3500], [6500, 11300], [11300, 13500]]);
  assert.deepEqual(directed([{ from: 3000, to: 6000, lane: 1 }]), [[3000, 6000]]);
  // the recorded order of an agent's task follows the same rule
  const task = compileEdit({ offviewEdit: 1, cards: { task: true } }, { ...open, conversation: [{ t: 0, role: 'person', text: 'Look it up', src: 'aside', task: 1 }, { t: 29000, role: 'agent', text: 'Done', src: 'aside', task: 1 }] });
  assert.deepEqual(task.errors, []);
  assert.ok(clear(task.items.filter((i) => i.kind === 'clip')), JSON.stringify(shown(task.items.filter((i) => i.kind === 'clip'))));
  // a tab whose last page failed keeps the pages before it
  const last = fixture({ screens: false, tabs: [{ ...TABS[0], loadError: { status: 404, at: T0 + 20100 } }], empty: [], steps: steps.slice(0, 6) }).tl.lanes[0];
  assert.deepEqual([last.viewable, last.flags, last.failed.at(-1)], [true, [], { fromMs: 20100, toMs: 30000 }]);
  // a recording of nothing but a failed page still has a walkthrough
  const only = fixture({ screens: false, tabs: TABS.slice(0, 1), empty: [], steps: [st(1, 100, 'loaderror', '500', { status: 500 }), st(1, 12000, 'click', 'Reload')] }).tl;
  assert.equal(directStory(publicTimeline(only, { R, isPrivate: () => false }), {}).ok, true);
});
