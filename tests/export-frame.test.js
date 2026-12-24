// The export frame geometry Studio's preview and the video composition share.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FRAME_FORMATS, exportFrameLayout, fitFrame } from '../extension/core/export-frame.js';

test('FRAME_FORMATS has the export window\'s sizes and units (viewer-export.js FORMATS)', () => {
  const src = fs.readFileSync(new URL('../extension/viewer-export.js', import.meta.url), 'utf8');
  for (const [k, f] of Object.entries(FRAME_FORMATS)) {
    const m = src.match(new RegExp(`'${k}': \\{ W: (\\d+), H: (\\d+),[^}]*unit: ([\\d.]+)`));
    assert.ok(m, 'format ' + k + ' is in viewer-export.js');
    assert.deepEqual([+m[1], +m[2], +m[3]], [f.W, f.H, f.unit], k);
  }
});

test('landscape: the page is fitted under the site header, inside the padding, above the captions bar', () => {
  const g = exportFrameLayout(1920, 1080, { captions: true, unit: 1.5, src: { w: 1280, h: 800 } });
  assert.equal(g.pad, 48);
  assert.equal(g.headH, 66);
  assert.ok(Math.abs(g.capH - 118.8) < 1e-9);
  assert.ok(Math.abs(g.frame.w / g.frame.h - 1.6) < 1e-9, 'keeps the page aspect');
  assert.ok(g.frame.y - g.headH >= g.pad - 1e-9, 'header inside the padding');
  assert.ok(g.frame.y + g.frame.h <= 1080 - g.pad - g.capH - g.pad * 0.5 + 1e-9, 'above the captions bar');
  assert.ok(Math.abs(g.frame.x + g.frame.w / 2 - 960) < 1e-9, 'centred');
  assert.equal(g.headTop, g.frame.y - g.headH);
});

test('vertical: the page fills the column; no captions gives the page the room', () => {
  const v = exportFrameLayout(1080, 1920, { vertical: true, captions: true, unit: 1.9, src: { w: 1280, h: 800 } });
  assert.equal(v.frame.x, v.pad);
  assert.equal(v.frame.w, 1080 - 2 * v.pad);
  const n = exportFrameLayout(1080, 1920, { vertical: true, captions: false, unit: 1.9 });
  assert.equal(n.capH, 0);
  assert.ok(n.frame.h > v.frame.h);
});

test('fitFrame keeps the format\'s aspect and centres it in the area', () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + ' ≈ ' + b);
  const a = fitFrame('16x9', 1000, 800);
  near(a.w, 1000); near(a.h, 562.5); near(a.y, (800 - 562.5) / 2);
  const b = fitFrame('9x16', 1000, 800);
  near(b.h, 800); near(b.w, 450); near(b.x, 275);
  near(fitFrame('nope', 192, 108).scale, 0.1);
});

test('the conversation panel takes a column on the right in 16:9 and a band under the page in 9:16', () => {
  const wide = exportFrameLayout(1920, 1080, { captions: true, unit: 1.5, room: { side: 480 } });
  const plain = exportFrameLayout(1920, 1080, { captions: true, unit: 1.5 });
  assert.equal(wide.side, 480 + wide.pad * 0.5);
  assert.ok(wide.frame.x + wide.frame.w <= wide.rail.x - wide.pad * 0.5 + 1e-6);
  assert.ok(wide.frame.w < plain.frame.w);
  assert.equal(wide.rail.x + wide.rail.w, 1920 - wide.pad);
  const tall = exportFrameLayout(1080, 1920, { vertical: true, captions: true, unit: 1.9, room: { band: 384 } });
  assert.equal(tall.rail.h, 384);
  assert.ok(tall.frame.y + tall.frame.h <= tall.rail.y - tall.pad * 0.5 + 1e-6);
  assert.ok(tall.rail.y + tall.rail.h <= 1920 - tall.pad - tall.capH);
  assert.equal(exportFrameLayout(1920, 1080, {}).rail, null);
});

test('Plain fills the video with the page, and never leaves an edge of a pixel', () => {
  const frame = (W, H, w, h) => { const f = exportFrameLayout(W, H, { plain: true, src: { w, h } }).frame; return [f.x, f.y, f.w, f.h]; };
  assert.deepEqual(frame(1280, 632, 1280, 633), [0, 0, 1280, 633]);
  assert.deepEqual(frame(1920, 1080, 1280, 720), [0, 0, 1920, 1080]);
  assert.deepEqual(frame(1920, 1080, 1280, 800), [0, 0, 1920, 1080], 'another shape keeps all of the page');
});
