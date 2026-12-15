// Step bubble placement (stage/overlay.js placeBubble): never on the click target or the cursor, inside the frame.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeBubble, cursorRect } from '../extension/stage/overlay.js';

const hits = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
const frame = { w: 1032, h: 1428 };
const size = { w: 260, h: 52 };

test('prefers above-right of the action, clear of the target and the cursor', () => {
  const at = { x: 600, y: 900 }, target = { x: 520, y: 880, w: 170, h: 58 }, cur = cursorRect(at, 1.2);
  const p = placeBubble(at, size, frame, [target, cur], 1.2);
  const r = { ...p, ...size };
  assert.ok(!hits(r, target) && !hits(r, cur), JSON.stringify(r));
  assert.ok(r.y + r.h <= target.y && r.x >= at.x, 'above-right');
});

test('flips below when there is no room above, and left when there is no room right', () => {
  const at = { x: 980, y: 30 }, target = { x: 940, y: 12, w: 80, h: 36 }, cur = cursorRect(at);
  const p = placeBubble(at, size, frame, [target, cur]);
  const r = { ...p, ...size };
  assert.ok(!hits(r, target) && !hits(r, cur), JSON.stringify(r));
  assert.ok(r.y >= target.y + target.h && r.x + r.w <= at.x, 'below-left');
});

test('always inside the frame, for actions anywhere', () => {
  for (const x of [5, 300, 700, 1027]) for (const y of [5, 400, 1000, 1423]) {
    const target = { x: x - 40, y: y - 15, w: 80, h: 30 };
    const p = placeBubble({ x, y }, size, frame, [target, cursorRect({ x, y })]);
    assert.ok(p.x >= 10 && p.y >= 10 && p.x + size.w <= frame.w - 10 && p.y + size.h <= frame.h - 10, `${x},${y} -> ${JSON.stringify(p)}`);
    assert.ok(!hits({ ...p, ...size }, target), `${x},${y}: clear of the target`);
  }
});

test('steps aside from page text next to the target when an empty spot is free; keeps its slot while shown', () => {
  const at = { x: 300, y: 600 }, target = { x: 250, y: 585, w: 110, h: 38 }, cur = cursorRect(at);
  const label = { x: 240, y: 520, w: 400, h: 40 }; // e.g. "NDA signed" right above the button
  const busy = (r) => (hits(r, label) ? 1 : 0);
  const p = placeBubble(at, size, frame, [target, cur], 1, busy);
  assert.ok(!hits({ ...p, ...size }, label) && !hits({ ...p, ...size }, target) && !hits({ ...p, ...size }, cur), JSON.stringify(p));
  const again = placeBubble({ x: at.x + 3, y: at.y + 2 }, size, frame, [target, cur], 1, null, p.slot);
  assert.equal(again.slot, p.slot, 'no jumping between slots while the camera moves');
});
