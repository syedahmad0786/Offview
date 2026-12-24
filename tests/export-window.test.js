// Export window size (viewer-export.js exportWindowSize): the popup's content box holds the output at the screen's
// device pixels, never more than the screen, and is centred on it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exportWindowSize, sopShotTime } from '../extension/viewer-export.js';

const scr = (w, h, x = 0, y = 0) => ({ availWidth: w, availHeight: h, availLeft: x, availTop: y });

test('direct paint requests a compact progress window, independently of bitmap size', () => {
  const v = exportWindowSize({ kind: 'video', format: '16x9' }, scr(2560, 1400), 1.65, true);
  assert.deepEqual([v.w, v.h], [560, 480]);
});

test('16:9 video opens at the output size in device px', () => {
  const full = exportWindowSize({ kind: 'video', format: '16x9' }, scr(1920, 1040), 1);
  assert.ok(full.scale < 1, 'a 1920x1080 box does not fit a 1920x1040 work area at DPR 1');
  const a = exportWindowSize({ kind: 'video', format: '16x9' }, scr(2560, 1400), 1.25);
  assert.deepEqual([a.w, a.h, a.scale], [1536, 864, 1]);
  const b = exportWindowSize({ kind: 'video', format: '16x9' }, scr(1920, 1040), 2);
  assert.deepEqual([b.w, b.h, b.scale], [960, 540, 1]);
});

test('common laptop sizes fit without scaling', () => {
  for (const [w, h, dpr] of [[2040 / 1.65, 1220 / 1.65, 1.65], [2244 / 1.5, 1342 / 1.5, 1.5]]) {
    const r = exportWindowSize({ kind: 'video', format: '16x9' }, scr(Math.floor(w), Math.floor(h)), dpr);
    assert.equal(r.scale, 1);
    assert.ok(r.w <= w && r.h + 72 <= h + 1, JSON.stringify(r));
  }
});

test('a screen too small scales the window down and says so', () => {
  const r = exportWindowSize({ kind: 'video', format: '16x9' }, scr(1366, 728), 1);
  assert.ok(r.scale < 1);
  assert.ok(r.w <= 1366 - 16 && r.h <= 728 - 72);
  assert.ok(Math.abs(r.w / r.h - 16 / 9) < 0.01);
});

test('9:16 uses a landscape box; SOP uses 1600x900', () => {
  const v = exportWindowSize({ kind: 'video', format: '9x16' }, scr(3840, 2100), 1);
  assert.deepEqual([v.w, v.h], [1920, 1080]);
  const s = exportWindowSize({ kind: 'sop' }, scr(1920, 1040), 1);
  assert.deepEqual([s.w, s.h, s.scale], [1600, 900, 1]);
});

test('centred on the screen, offsets kept', () => {
  const r = exportWindowSize({ kind: 'sop' }, scr(2000, 1100, 1920, 0), 1);
  assert.equal(r.left, 1920 + 200);
  assert.ok(r.top >= 0 && r.top + r.h <= 1100);
});

test('SOP seeks past the action mutation but stops short of the next action or clip end', () => {
  const mut = (timestamp) => ({ type: 3, timestamp, data: { source: 0 } });
  const tab = { start: 1000, events: [mut(1020), mut(1200), mut(1260)] };
  const step = { ts: 1005, kind: 'click' };
  assert.equal(sopShotTime(step, { ts: 1100 }, tab, 1300), 1021);
  assert.ok(sopShotTime(step, null, tab, 1015) < 1015);
  assert.equal(sopShotTime(step, null, tab, 1005), null);
  assert.equal(sopShotTime({ ts: 1196, kind: 'click' }, { ts: 1205 }, tab, 1300), 1201);
  // the recording's last action repaints at the very end of the clip: its own mutation is shown
  assert.equal(sopShotTime({ ts: 1258, kind: 'click' }, null, tab, 1260), 1260);
});
