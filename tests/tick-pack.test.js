import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveOverlappingGlyphs, GLYPH_GAP_PX } from '../extension/core/tick-pack.js';

// final left edges of glyphs [{ index, position, widthPx }] on a bar of width W
const lefts = (glyphs, W, gap) => {
  const off = resolveOverlappingGlyphs(glyphs, W, gap);
  return glyphs.map((g) => ({ ...g, left: (g.position / 100) * W - g.widthPx / 2 + (off.get(g.index) || 0) })).sort((a, b) => a.left - b.left);
};
const glyph = (index, x, W, widthPx = 9) => ({ index, position: (x / W) * 100, widthPx });

test('tick-pack: glyphs that do not touch are not moved', () => {
  const W = 1000;
  assert.equal(resolveOverlappingGlyphs([glyph(0, 100, W), glyph(1, 200, W), glyph(2, 300, W)], W).size, 0);
  assert.equal(resolveOverlappingGlyphs([glyph(0, 100, W)], W).size, 0);
  assert.equal(resolveOverlappingGlyphs([glyph(0, 100, W), glyph(1, 101, W)], 0).size, 0);
});

test('tick-pack: overlapping glyphs are separated by at least the gap, in time order', () => {
  const W = 1000;
  const gs = [glyph(0, 400, W), glyph(1, 402, W), glyph(2, 403, W, 7), glyph(3, 404, W), glyph(4, 410, W)];
  const out = lefts(gs, W);
  for (let i = 1; i < out.length; i++) assert.ok(out[i].left - (out[i - 1].left + out[i - 1].widthPx) >= GLYPH_GAP_PX - 1e-9, `gap between ${out[i - 1].index} and ${out[i].index}`);
  assert.deepEqual(out.map((g) => g.index), [0, 1, 2, 3, 4], 'order is kept');
  const custom = lefts(gs, W, 5);
  for (let i = 1; i < custom.length; i++) assert.ok(custom[i].left - (custom[i - 1].left + custom[i - 1].widthPx) >= 5 - 1e-9);
});

test('tick-pack: a run near the right edge is packed back so it stays on the bar and apart', () => {
  const W = 500;
  const gs = [496, 497, 498, 499, 500].map((x, i) => glyph(i, x, W));
  const out = lefts(gs, W);
  assert.ok(out.at(-1).left + out.at(-1).widthPx <= W + 1e-9, 'the last glyph ends inside the bar');
  for (let i = 1; i < out.length; i++) assert.ok(out[i].left - (out[i - 1].left + out[i - 1].widthPx) >= GLYPH_GAP_PX - 1e-9);
  assert.ok(out[0].left < 496 - 4.5, 'the run moved left');
});

test('tick-pack: a glyph at the left edge is not pushed off the bar', () => {
  const W = 500;
  const out = lefts([glyph(0, 0, W), glyph(1, 1, W)], W);
  assert.ok(out[0].left >= 0);
  assert.ok(out[1].left - (out[0].left + 9) >= GLYPH_GAP_PX - 1e-9);
});

test('tick-pack: a run wider than the bar stays on screen', () => {
  const W = 50;
  const gs = Array.from({ length: 10 }, (_, i) => glyph(i, 25 + i * 0.1, W));
  const out = lefts(gs, W);
  for (const g of out) {
    assert.ok(g.left >= 0, `glyph ${g.index} left ${g.left}`);
    assert.ok(g.left + g.widthPx <= W + 1e-9, `glyph ${g.index} right ${g.left + g.widthPx}`);
  }
});
