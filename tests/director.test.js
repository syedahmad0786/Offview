import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSession } from '../extension/core/session.js';
import { createDirector, decideTab, minShotMs, quietShotMs, stripOrder, cameraPlan, evalCamera, viewTransform, clampCenter, CAMERA, frameAction, viewSize, restZoom } from '../extension/core/director.js';

const sample = JSON.parse(fs.readFileSync(new URL('../samples/sample-session.json', import.meta.url)));

test('director follows activity and respects the minimum shot length', () => {
  const m = buildSession(sample);
  const dir = createDirector();
  const seen = [];
  let cuts = 0, prev = null, lastCutT = -Infinity, minGap = Infinity;
  for (let T = m.start; T <= m.end; T += 100) {
    const id = decideTab(dir, m, T, { speed: 1 });
    if (id !== prev) { if (prev != null) { cuts++; minGap = Math.min(minGap, T - lastCutT); } lastCutT = T; prev = id; }
    if (!seen.includes(id)) seen.push(id);
  }
  assert.equal(seen.length, 3, 'every tab gets screen time');
  assert.ok(cuts >= 3);
  assert.ok(minGap >= minShotMs(1));
});

test('pinning overrides the director', () => {
  const m = buildSession(sample);
  const dir = createDirector();
  assert.equal(decideTab(dir, m, m.end, { pinned: 102 }), 102);
});

test('unpinning at the same timestamp immediately picks a fresh automatic shot', () => {
  const m = { tabs: [{ tabId: 101 }, { tabId: 999 }], act: [{ tabId: 101, ts: 1000, w: 5 }] };
  const dir = createDirector();
  assert.equal(decideTab(dir, m, 1000), 101);
  assert.equal(decideTab(dir, m, 9000, { pinned: 999 }), 999);
  assert.equal(dir.lastCut, -Infinity);
  assert.equal(decideTab(dir, m, 9000), 101, 'a quiet playhead uses the automatic fallback, not the previous pin');
  assert.equal(decideTab(dir, m, 1000, { pinned: 999 }), 999);
  assert.equal(decideTab(dir, m, 1000), 101, 'a busy playhead uses current activity');
});

test('minimum scene is about 3 s of viewed time (session time scales with speed, capped)', () => {
  assert.equal(minShotMs(1), 3000);
  assert.equal(minShotMs(4), 12000);
  assert.equal(minShotMs(8), 12000);
});

// F7 (Aside round 1): the human hovers and scrolls the focused tab while an agent acts in a background tab.
function focusVsAgent() {
  const act = [];
  const tabs = [{ tabId: 1, name: 'YouTube' }, { tabId: 2, name: 'Wikipedia' }];
  for (let t = 0; t <= 20000; t += 100) act.push({ ts: t, tabId: 1, w: 0.1 });           // mouse moves on the focused tab
  for (let t = 0; t <= 20000; t += 400) act.push({ ts: t, tabId: 1, w: 0.4 });           // and scrolling
  for (let t = 500; t <= 20000; t += 1500) act.push({ ts: t, tabId: 2, w: 3 }, { ts: t + 200, tabId: 2, w: 2 }); // agent steps + inputs
  act.sort((a, b) => a.ts - b.ts);
  return { tabs, act };
}

test('F7: Director shows the acting tab, not the focused one, from the first frame', () => {
  const m = focusVsAgent();
  const dir = createDirector();
  let onAgent = 0, n = 0;
  for (let T = 0; T <= 20000; T += 100) { n++; if (decideTab(dir, m, T) === 2) onAgent++; }
  assert.equal(decideTab(createDirector(), m, 0), 2, 'first frame');
  assert.ok(onAgent / n > 0.95, 'agent tab on screen ' + Math.round(100 * onAgent / n) + '%');
});

test('round 3 item 9: a tab with only background activity never wins the stage; with no steps the stage holds', () => {
  // tab 2 (an agent) works until 20 s; tab 1 (Gmail) has scrolling, inputs from the page and mouse moves all along
  const act = [];
  for (let t = 0; t <= 40000; t += 100) act.push({ ts: t, tabId: 1, w: 0.1 }, { ts: t + 50, tabId: 1, w: 0.4 });
  for (let t = 0; t <= 40000; t += 1000) act.push({ ts: t, tabId: 1, w: 2 });
  for (let t = 500; t <= 20000; t += 2000) act.push({ ts: t, tabId: 2, w: 3 });
  act.sort((a, b) => a.ts - b.ts);
  const m = { tabs: [{ tabId: 1 }, { tabId: 2 }], act };
  for (const speed of [1, 4]) {
    const dir = createDirector();
    const seen = new Set();
    for (let T = 0; T <= 40000; T += 50 * speed) seen.add(decideTab(dir, m, T, { speed }));
    assert.deepEqual([...seen], [2], speed + 'x: only the acting tab is shown, also after its last step');
  }
});

test('hysteresis: near-equal activity on two tabs does not flicker; scenes last at least 3 s', () => {
  const act = [];
  for (let t = 0; t <= 30000; t += 700) act.push({ ts: t, tabId: 1 + ((t / 700) % 2), w: 3 });
  const m = { tabs: [{ tabId: 1 }, { tabId: 2 }], act };
  const dir = createDirector();
  let cuts = 0, prev = null, last = 0, minGap = Infinity;
  for (let T = 0; T <= 30000; T += 50) {
    const id = decideTab(dir, m, T);
    if (prev != null && id !== prev) { cuts++; minGap = Math.min(minGap, T - last); last = T; }
    prev = id;
  }
  assert.ok(cuts <= 2, 'cuts ' + cuts);
  if (cuts) assert.ok(minGap >= 3000);
});

test('strip: active tabs first by recency, grouped by site, idle tabs last', () => {
  const mk = (tabId, name, actTs, idle = false) => ({ tabId, name, actTs, idle, idx: tabId });
  const model = { tabs: [mk(1, 'Gmail', [100]), mk(2, 'Gmail', [500]), mk(3, 'Slack', [900]), mk(4, 'Docs', [], true), mk(5, 'Sheets', [50]), mk(6, 'Main', [1000])] };
  const o = stripOrder(model, 1000, 6);
  assert.deepEqual(o.groups.map((g) => g.site), ['Slack', 'Gmail', 'Sheets']);
  assert.deepEqual(o.groups[1].tabs.map((t) => t.tabId), [2, 1]);
  assert.deepEqual(o.idle.map((t) => t.tabId), [4]);
  const early = stripOrder(model, 200, 6);
  assert.deepEqual(early.groups.map((g) => g.site), ['Gmail', 'Sheets', 'Slack']);
});

test('camera zooms toward actions, stays inside the page and eases back when idle', () => {
  const W = 1280, H = 800;
  const actions = [
    { ts: 10000, x: 100, y: 80, w: W, h: H },
    { ts: 10500, x: 140, y: 100, w: W, h: H },   // inside the safe area: no new move
    { ts: 12000, x: 1200, y: 760, w: W, h: H },   // far: re-centre
  ];
  const plan = cameraPlan(actions, { speed: 1 });
  assert.equal(plan.length, 3, 'zoom in, pan, zoom out');
  const atClick = evalCamera(plan, 10000);
  assert.ok(atClick.z >= 1.59 && atClick.z <= CAMERA.maxZoom);
  const hw = W / (2 * atClick.z);
  assert.ok(atClick.cx >= hw - 1e-6 && atClick.cx <= W - hw + 1e-6, 'clamped to page');
  assert.equal(evalCamera(plan, 0).z, 1);
  const after = evalCamera(plan, 12000 + CAMERA.holdMs + CAMERA.transitionMs + 10);
  assert.equal(after.z, 1);
  // smooth: no jump larger than a few percent between 16 ms samples
  let prev = evalCamera(plan, 9000);
  for (let t = 9000; t < 15000; t += 16) {
    const c = evalCamera(plan, t);
    assert.ok(Math.abs(c.z - prev.z) < 0.05, 'zoom changes smoothly at ' + t);
    assert.ok(Math.abs(c.cx - prev.cx) < 40, 'pan changes smoothly at ' + t);
    prev = c;
  }
});

test('camera durations scale with speed (calm at 4x)', () => {
  const a = [{ ts: 50000, x: 300, y: 300, w: 1280, h: 800 }];
  const p1 = cameraPlan(a, { speed: 1 }), p4 = cameraPlan(a, { speed: 4 });
  assert.equal((p4[0].t1 - p4[0].t0), 4 * (p1[0].t1 - p1[0].t0));
});

test('vertical exports without a region: tighter than the resting cover crop, under the ceiling', () => {
  const p = cameraPlan([{ ts: 5000, x: 640, y: 400, w: 1280, h: 800 }], { vertical: true, aspect: 9 / 16 });
  const rest = restZoom(1280, 800, 9 / 16, true);
  assert.ok(p[0].from.z === rest && p[0].to.z > rest && p[0].to.z <= Math.max(CAMERA.maxZoomVertical, rest));
  assert.deepEqual(evalCamera(p, 0), p[0].from, 'before the first move the camera rests on the cover crop');
});

test('viewTransform centres a wide page and clamps a zoomed one', () => {
  const t = viewTransform(1000, 1000, 1000, 500, { z: 1, cx: 500, cy: 250 });
  assert.equal(t.s, 1); assert.equal(t.tx, 0); assert.equal(t.ty, 250);
  const z = viewTransform(1000, 500, 1000, 500, { z: 2, cx: 0, cy: 0 });
  assert.equal(z.tx, 0); assert.equal(z.ty, 0);
  const c = clampCenter(0, 0, 2, 1000, 500);
  assert.deepEqual(c, { cx: 250, cy: 125 });
});

// Framing with the form fixture (tests/fixtures/flow-form.html at 1920x1080): R.regionOf returns the
// form's card (<main>) for every control in it; numbers measured in Chromium (see tests/e2e/flow.mjs).
const FORM = { w: 1920, h: 1080, card: { x: 571, y: 74, w: 778, h: 541 },
  save: { x: 656, y: 571, target: { x: 600, y: 552, w: 111, h: 38 } }, nda: { x: 611, y: 518 }, email: { x: 776, y: 277 } };
const viewRect = (c, aspect) => { const { vw, vh } = viewSize(c.z, FORM.w, FORM.h, aspect); return { x0: c.cx - vw / 2, x1: c.cx + vw / 2, y0: c.cy - vh / 2, y1: c.cy + vh / 2, vw, vh }; };
const contains = (v, r, slack = 0.5) => r.x >= v.x0 - slack && r.x + r.w <= v.x1 + slack && r.y >= v.y0 - slack && r.y + r.h <= v.y1 + slack;

for (const [name, aspect, vertical] of [['16:9', 16 / 9, false], ['9:16', 9 / 16, true]]) {
  test(`${name}: clicks in the form frame the whole card with padding, never clipped, page-clamped`, () => {
    for (const k of ['save', 'nda', 'email']) {
      const a = { ts: 1000, x: FORM[k].x, y: FORM[k].y, w: FORM.w, h: FORM.h, roi: FORM.card };
      const f = frameAction(a, { aspect, vertical });
      const v = viewRect(f, aspect);
      assert.ok(f.fits, k + ' fits');
      assert.ok(contains(v, FORM.card), k + ': card inside the view ' + JSON.stringify(v));
      assert.ok(v.x0 >= -0.5 && v.x1 <= FORM.w + 0.5, k + ': clamped to the page width');
      if (!vertical) {
        assert.ok(v.y0 >= -0.5 && v.y1 <= FORM.h + 0.5, k + ': clamped to the page height');
        assert.ok(f.z > 1.5 && f.z <= CAMERA.maxZoom, k + ': zoomed in, under the 16:9 ceiling');
      }
      // centred on the card, not on the click point: equal margins left and right
      assert.ok(Math.abs((FORM.card.x - v.x0) - (v.x1 - (FORM.card.x + FORM.card.w))) < 1, k + ': card centred horizontally');
    }
  });
}

test('9:16: the card width fills the portrait frame (fit width, not a desktop-wide crop)', () => {
  const f = frameAction({ ts: 1, x: FORM.save.x, y: FORM.save.y, w: FORM.w, h: FORM.h, roi: FORM.card }, { aspect: 9 / 16, vertical: true });
  const v = viewRect(f, 9 / 16);
  assert.ok(Math.abs(v.vw - (FORM.card.w + 2 * CAMERA.pad)) < 1, 'view width = card + padding: ' + v.vw);
  const point = frameAction({ ts: 1, x: FORM.save.x, y: FORM.save.y, w: FORM.w, h: FORM.h }, { aspect: 9 / 16, vertical: true });
  assert.ok(!contains(viewRect(point, 9 / 16), FORM.card), 'the old point framing clipped the card (regression guard)');
});

test('16:9: a container too big to fit keeps the view inside it around the action (content over gutters)', () => {
  const big = { x: 100, y: 0, w: 1800, h: 1080 };
  const f = frameAction({ ts: 1, x: 150, y: 900, w: 1920, h: 1080, roi: big }, { aspect: 16 / 9 });
  const v = viewRect(f, 16 / 9);
  assert.equal(f.fits, false);
  assert.ok(v.x0 >= big.x - CAMERA.pad - 0.5, 'no empty gutter left of the container');
  assert.ok(150 >= v.x0 && 150 <= v.x1 && 900 >= v.y0 && 900 <= v.y1, 'action stays in view');
});

test('no region: falls back to the click point, clamped to the page', () => {
  const f = frameAction({ ts: 1, x: 10, y: 10, w: 1920, h: 1080 }, { aspect: 16 / 9 });
  assert.equal(f.z, CAMERA.zoom);
  const v = viewRect(f, 16 / 9);
  assert.ok(Math.abs(v.x0) < 0.5 && Math.abs(v.y0) < 0.5);
});

test('a second click in the same, fully visible card does not move the camera', () => {
  const acts = [FORM.email, FORM.nda, FORM.save].map((p, i) => ({ ts: 1000 + i * 600, x: p.x, y: p.y, w: FORM.w, h: FORM.h, roi: FORM.card }));
  const plan = cameraPlan(acts, { aspect: 16 / 9 });
  assert.equal(plan.length, 2, 'one move in, one ease-out');
});

test('camera follows the container growing after the action (an appended "Saved" banner stays in frame)', async () => {
  const { grownRoiAfter } = await import('../extension/core/session.js');
  const grown = { ...FORM.card, h: FORM.card.h + 70 };
  const tab = { rois: [{ ts: 1000, ...FORM.card, grow: false }, { ts: 1900, ...grown, grow: true }] };
  const g = grownRoiAfter(tab, 1000, FORM.card);
  assert.ok(g && g.h === grown.h, 'grown region found');
  assert.equal(grownRoiAfter(tab, 5000, FORM.card), null, 'only shortly after the action');
  const acts = [{ ts: 1000, x: FORM.save.x, y: FORM.save.y, w: FORM.w, h: FORM.h, roi: FORM.card },
    { ts: g.ts, x: FORM.save.x, y: FORM.save.y, w: FORM.w, h: FORM.h, roi: { x: g.x, y: g.y, w: g.w, h: g.h } }];
  const plan = cameraPlan(acts, { aspect: 16 / 9 });
  const at = evalCamera(plan, g.ts + 50);
  assert.ok(contains(viewRect(at, 16 / 9), grown), 'grown card in view after the move: ' + JSON.stringify(viewRect(at, 16 / 9)));
});

test('fast playback visits every working tab: a quiet scene may end early, a busy one holds its minimum (F7/F8)', () => {
  const m = buildSession(sample);
  for (const speed of [4, 8]) {
    const dir = createDirector();
    const seen = new Set(); let prev = null, lastCut = -Infinity, minGap = Infinity;
    for (let T = m.start; T <= m.end; T += 33 * speed) {
      const id = decideTab(dir, m, T, { speed });
      if (id !== prev) { if (prev != null) minGap = Math.min(minGap, T - lastCut); lastCut = T; prev = id; }
      seen.add(id);
    }
    assert.equal(seen.size, 3, speed + 'x shows every tab');
    assert.ok(minGap >= quietShotMs(speed), speed + 'x shortest scene ' + minGap);
  }
  assert.equal(quietShotMs(1), 3000);
  assert.equal(quietShotMs(4), 6000);
});
