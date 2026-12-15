// Replayer pool and lifecycle (stage/stage.js): tier caps, one page build per frame, no rewinds for small
// drifts, seeks that move one replayer per frame, suspend/resume. Runs without a DOM: tiles and replayers are fakes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Stage, POOL } from '../extension/stage/stage.js';

// A fake replayer with rrweb's timing model: moving back in time rebuilds the page (full snapshot), forward does not.
function fakeReplayer(log) {
  const r = { t: null, playing: false, speed: 1, calls: [], rebuilds: 0, handlers: {} };
  const go = (off) => { if (r.t == null || off < r.t) { r.rebuilds++; (r.handlers['fullsnapshot-rebuilded'] || []).forEach((f) => f()); } r.t = off; };
  r.play = (off) => { r.calls.push(['play', off]); if (off !== undefined) go(off); r.playing = true; };
  r.pause = (off) => { r.calls.push(['pause', off]); if (off !== undefined) go(off); r.playing = false; };
  r.getCurrentTime = () => r.t;
  r.setConfig = (c) => { r.calls.push(['setConfig', c.speed]); if (c.speed) r.speed = c.speed; };
  r.on = (ev, f) => { (r.handlers[ev] = r.handlers[ev] || []).push(f); };
  r.destroy = () => { r.destroyed = true; };
  if (log) log.push(r);
  return r;
}

function makeStage(n, { start = 0, end = 600000, events = null, act = [] } = {}) {
  const st = Object.create(Stage.prototype);
  st.model = { act };
  const created = [];
  st.o = { speed: 1, mode: 'director', keep: POOL.keep, cardAfterMs: POOL.cardAfterMs, createReplayer: () => fakeReplayer(created) };
  st.created_ = created;
  st.stats = { created: 0, dropped: 0, rebuilds: 0, rewinds: 0 };
  st.tiles = new Map();
  st.playing = false;
  st.suspended = false;
  st.T = start;
  st.dir = {};
  for (let i = 0; i < n; i++) {
    const tab = { tabId: i, name: 'tab ' + i, start, end, events: events || [{ type: 2, timestamp: start }] };
    const classes = new Set();
    st.tiles.set(i, { tab, el: { classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), toggle() {}, has: (c) => classes.has(c) } }, cam: {}, screen: {}, ovl: { el: { remove() {} }, reset() {} }, spring: {}, tier: 'card', r: null, state: 'none', lastNeeded: 0, lastRefresh: 0, refreshedAt: -Infinity, visible: true, role: i === 0 ? 'main' : 'thumb', hot: i < 4 });
  }
  st.mainId = 0;
  st.priority = [...st.tiles.keys()];
  return st;
}
const tiers = (st) => [...st.tiles.values()].reduce((a, t) => { const k = t.r ? t.tier : 'card'; a[k] = (a[k] || 0) + 1; return a; }, {});

test('a paused seek to the very end includes the last event', () => {
  const st = makeStage(1, { start: 1000, end: 10000 });
  const tile = st.tiles.get(0);
  st.ensureReplayer(tile);
  st.syncTile(tile, 10000, true);
  assert.equal(tile.r.getCurrentTime(), 9001);
});

test('a stepped export that crosses the last mutation applies it once', () => {
  const st = makeStage(1, { start: 1000, end: 1050 });
  st.o.step = true;
  const tile = st.tiles.get(0);
  tile.tier = 'live';
  st.ensureReplayer(tile);
  for (const time of [1033, 1066, 1099]) st.syncTile(tile, time, false);
  assert.deepEqual(tile.r.calls, [['pause', 33], ['pause', 51]]);
});

test('pool: live and poster replayers stay within their caps; the rest are light cards', () => {
  const st = makeStage(12);
  for (let f = 0; f < 30; f++) st.assignTiers(f * 16);
  const c = tiers(st);
  assert.equal(c.live, POOL.directorLive, 'Director plays the main tile and one thumbnail');
  assert.equal(c.poster, POOL.poster);
  assert.equal(c.card, 12 - POOL.directorLive - POOL.poster);
  const g = makeStage(12);
  g.mode = 'grid';
  for (let f = 0; f < 30; f++) g.assignTiers(f * 16);
  assert.equal(tiers(g).live, POOL.live, 'Grid plays up to POOL.live tiles');
  assert.ok(POOL.poster <= 3, 'at most 3 posters hold a replayed page');
  assert.ok(st.created_.length <= POOL.keep);
  assert.ok(POOL.keep <= 10, 'at most 10 replayed pages in memory');
});

test('pool: one new replayer (one full page build) per frame, main first', () => {
  const st = makeStage(12);
  st.assignTiers(0);
  assert.equal(st.created_.length, 1);
  assert.ok(st.tiles.get(0).r, 'the main tile gets the first replayer');
  st.assignTiers(16);
  assert.equal(st.created_.length, 2);
});

test('pool: cards give their replayer back after cardAfterMs', () => {
  const st = makeStage(POOL.directorLive + POOL.poster);
  for (let f = 0; f < 30; f++) st.assignTiers(f * 16);
  const t = st.tiles.get(POOL.directorLive + POOL.poster - 1);
  assert.ok(t.r);
  t.visible = false;
  st.assignTiers(1000);
  assert.ok(t.r, 'kept for a moment (strip scrolls back)');
  st.assignTiers(1000 + POOL.cardAfterMs + 1);
  assert.equal(t.r, null);
});

test('a hidden Studio card skips playback sync and resumes at the exact seek on promotion', () => {
  const st = makeStage(2);
  st.o.layout = 'editor';
  st.T = 5500;
  st.assignTiers(0);
  st.assignTiers(16);
  const t = st.tileFor(1), r = t.r;
  t.visible = false;
  st.assignTiers(32);
  const before = r.calls.length;
  st.seek(5000, { exact: true });
  st.setPlaying(true, 5000);
  st.setPlaying(false, 5100);
  assert.equal(r.calls.length, before);
  t.visible = true;
  st.assignTiers(500);
  assert.equal(t.r, r);
  assert.equal(r.t, 5100);
});

test('Studio releases idle hidden documents without evicting Director playback or prewarmed lanes', () => {
  const st = makeStage(4);
  st.o.layout = 'editor';
  st.T = 10000;
  const hidden = st.tileFor(1), warm = st.tileFor(2), screen = st.tileFor(3);
  screen.tab.kind = 'screen';
  for (let i = 0; i < 4; i++) st.assignTiers(i * 16);
  st.setPlaying(true);
  const r = hidden.r;
  hidden.visible = warm.visible = screen.visible = false;
  st.model.act = [{ ts: 11000, tabId: 2, w: 3 }];
  st.assignTiers(100);
  st.assignTiers(10000);
  assert.equal(hidden.r, r);
  assert.equal(warm.tier, 'poster');
  st.setPinned(0);
  st.assignTiers(10016);
  assert.equal(hidden.r, null);
  assert.ok(r.destroyed);
  assert.ok(warm.r);
  st.setPlaying(false);
  st.setPinned(null);
  st.assignTiers(20000);
  assert.equal(warm.r, null);
  assert.ok(st.tileFor(0).r);
  assert.ok(screen.r);
  hidden.visible = true;
  hidden.role = 'thumb';
  hidden.hot = false;
  st.T = 12000;
  st.assignTiers(20016);
  assert.equal(hidden.r.t, 12000);
});

test('sync: a replayer slightly ahead of the clock holds still instead of rewinding (no rebuild)', () => {
  const st = makeStage(1);
  st.assignTiers(0);
  const t = st.tiles.get(0), r = t.r;
  assert.equal(r.rebuilds, 1, 'first build');
  r.t = 10500; t.state = 'playing'; st.playing = false;
  st.syncTile(t, 10000, true);
  assert.equal(r.rebuilds, 1);
  assert.deepEqual(r.calls.at(-1), ['pause', undefined]);
  assert.equal(st.stats.rewinds, 0);
});

test('sync: a real seek back rebuilds once and is counted', () => {
  const st = makeStage(1);
  st.assignTiers(0);
  const t = st.tiles.get(0), r = t.r;
  r.t = 90000; t.state = 'paused';
  st.syncTile(t, 20000, true);
  assert.equal(r.rebuilds, 2);
  assert.equal(r.t, 20000);
  assert.equal(st.stats.rewinds, 1);
});

test('drift: behind catches up forward; ahead slows down; neither rebuilds', () => {
  const st = makeStage(1);
  st.assignTiers(0);
  const t = st.tiles.get(0), r = t.r;
  st.playing = true;
  r.t = 10000; t.state = 'playing'; t.tier = 'live';
  st.correctDrift(t, 11000);
  assert.equal(r.t, 11000, 'jumped forward to the clock');
  r.t = 12000;
  st.correctDrift(t, 11000);
  assert.equal(r.speed, 0.5, 'slowed to half speed');
  assert.equal(t.slowed, true);
  r.t = 11000;
  st.correctDrift(t, 11100);
  assert.equal(r.speed, 1, 'back to normal once the clock caught up');
  assert.equal(r.rebuilds, 1, 'no rebuild beyond the first build');
});

test('drift: far ahead (several seconds) is rewound once', () => {
  const st = makeStage(1);
  st.assignTiers(0);
  const t = st.tiles.get(0), r = t.r;
  st.playing = true; t.tier = 'live'; t.state = 'playing';
  r.t = 20000;
  st.correctDrift(t, 10000);
  assert.equal(r.t, 10000);
  assert.equal(r.rebuilds, 2);
});

test('seek: the main tile moves now, the other replayers follow one per frame', () => {
  const st = makeStage(8);
  for (let f = 0; f < 20; f++) st.assignTiers(f * 16);
  for (const t of st.tiles.values()) if (t.r) { t.r.t = 100000; t.state = 'paused'; }
  const before = st.created_.reduce((s, r) => s + r.rebuilds, 0);
  st.seek(5000);
  const after = () => st.created_.reduce((s, r) => s + r.rebuilds, 0);
  assert.equal(after() - before, 1, 'only the main tile rebuilt in the seek call');
  assert.equal(st.tiles.get(0).r.t, 5000);
  const withR = [...st.tiles.values()].filter((t) => t.r).length;
  for (let f = 1; f < withR; f++) {
    st.syncReplayers(5000, 1000 + f * 16, 16);
    assert.equal(after() - before, 1 + f, 'one more rebuild per frame');
  }
  assert.ok([...st.tiles.values()].every((t) => !t.r || t.r.t === 5000));
});

test('an exact short rewind crosses a navigation on both main and deferred tiles', () => {
  const st = makeStage(2, { events: [0, 5000, 5500].map(timestamp => ({ type: 2, timestamp })) });
  st.assignTiers(0);
  st.assignTiers(16);
  const main = st.tileFor(0), poster = st.tileFor(1);
  poster.tier = 'poster';
  st.seek(5600);
  st.syncReplayers(5600, 16, 16);

  st.seek(5250);
  st.syncReplayers(5250, 32, 16);
  assert.equal(main.r.t, 5600, 'the preview seek holds within the deadband');
  assert.equal(poster.r.t, 5600);

  st.seek(5250, { exact: true });
  assert.equal(main.r.t, 5250, 'the committed seek restores the earlier document');
  assert.equal(poster.r.t, 5600, 'the poster still follows on the next frame');
  st.syncReplayers(5250, 48, 16);
  assert.equal(poster.r.t, 5250);
});

test('posters are not refreshed while frames are slow during playback', () => {
  const st = makeStage(8);
  for (let f = 0; f < 20; f++) st.assignTiers(f * 16);
  const p = [...st.tiles.values()].find((t) => t.r && t.tier === 'poster');
  p.state = 'paused'; p.lastRefresh = 0; p.refreshedAt = 0; p.r.t = 0;
  st.playing = true;
  st.syncReplayers(20000, 60000, 120);
  assert.equal(p.r.t, 0, 'frozen at a slow frame');
  st.syncReplayers(20000, 60016, 16);
  assert.equal(p.r.t, 20000, 'refreshed once frames are fast again');
});

test('suspend drops every replayer and creates none until resumed', () => {
  const st = makeStage(8);
  for (let f = 0; f < 20; f++) st.assignTiers(f * 16);
  st.setSuspended(true);
  assert.equal([...st.tiles.values()].filter((t) => t.r).length, 0);
  assert.ok(st.created_.every((r) => r.destroyed));
  st.assignTiers(5000);
  assert.equal([...st.tiles.values()].filter((t) => t.r).length, 0);
  st.setSuspended(false);
  for (const t of st.tiles.values()) t.ovl = { el: { remove() {} }, reset() {} };
  st.assignTiers(6000);
  assert.ok(st.tiles.get(0).r, 'main rebuilt first after resume');
  assert.equal(st.poolCounts().replayers, 1);
});

test('a page build with many events is split over two frames: snapshot, then events, the card shown meanwhile', () => {
  const events = [{ type: 2, timestamp: 0 }];
  for (let i = 1; i <= 2000; i++) events.push({ type: 3, timestamp: i * 50 });
  const st = makeStage(1, { end: 100000, events });
  st.T = 90000;
  st.assignTiers(0);
  const t = st.tiles.get(0), r = t.r;
  assert.deepEqual(r.calls[0], ['pause', 1], 'the first call only builds the snapshot');
  assert.ok(t.catchUp, 'catching up');
  assert.ok(t.el.classList.has('is-card'), 'card shown while catching up');
  st.syncReplayers(90000, 16, 16);
  assert.ok(t.catchUp, 'not in the frame that built the snapshot');
  st.syncReplayers(90000, 32, 16);
  assert.equal(t.catchUp, null, 'events applied in the next frame');
  assert.equal(r.t, 90000, 'reached the target time');
  assert.ok(!t.el.classList.has('is-card'));
  assert.equal(r.rebuilds, 1, 'one snapshot build in total');
});

test('Director: the tab of the next action gets a replayer before the cut', () => {
  const st = makeStage(12, { act: [{ ts: 2000, tabId: 9, w: 1 }] });
  st.mode = 'director';
  st.playing = true;
  st.T = 0;
  st.o.layout = 'editor';
  for (let f = 0; f < 40; f++) st.assignTiers(f * 1000);
  assert.ok(st.tiles.get(9).r, 'tab 9 is prewarmed');
  assert.equal(st.tiles.get(9).tier, 'poster');
});
