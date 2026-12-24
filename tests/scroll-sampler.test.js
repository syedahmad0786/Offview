// When scrolled panels are written (shared/recorder.js). The browser side is tests/e2e/panel-scroll.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/recorder.js';

const { createScrollSampler } = globalThis.ABX.rec;
function setup(waitMs = 200) {
  let t = 1000, timer = null;
  const wrote = [];
  const s = createScrollSampler({ waitMs, write: (p) => wrote.push([p, t]), now: () => t,
    later: (f, ms) => { timer = { f, at: t + ms }; return timer; }, cancel: () => { timer = null; } });
  const to = (end) => { while (timer && timer.at <= end) { const due = timer; t = due.at; timer = null; due.f(); } t = end; };
  return { s, wrote, to, get t() { return t; }, get waits() { return !!timer; } };
}

test('three panels scrolled in one turn are all written', () => {
  const r = setup();
  for (const p of ['a', 'b', 'c']) r.s.scrolled(p);
  r.to(2000);
  assert.deepEqual(r.wrote.map(([p]) => p).sort(), ['a', 'b', 'c']);
  assert.equal(r.waits, false);
});

test('one panel keeps the old rhythm: at once, then every wait, then its final position', () => {
  const r = setup();
  for (let at = 1000; at <= 1500; at += 16) { r.to(at); r.s.scrolled('a'); }
  r.to(3000);
  assert.deepEqual(r.wrote.map(([, t]) => t), [1000, 1200, 1400, 1600]);
});

test('many panels that scroll without pause share the limit; each final position follows', () => {
  const r = setup(), panels = Array.from({ length: 30 }, (_, i) => i);
  for (let at = 1000; at < 5000; at += 16) { r.to(at); for (const p of panels) r.s.scrolled(p); }
  const during = r.wrote.length;
  assert.ok(during <= 21, String(during));
  r.to(8000);
  assert.ok(r.wrote.length <= during + panels.length + 1, String(r.wrote.length));
  for (const p of panels) assert.ok(r.wrote.some(([q, t]) => q === p && t >= 4990), 'panel ' + p);
});

test('a panel at rest is written while another keeps scrolling', () => {
  const r = setup();
  r.s.scrolled('busy');
  r.s.scrolled('rest');
  for (let at = 1016; at < 1700; at += 16) { r.to(at); r.s.scrolled('busy'); }
  assert.equal(r.wrote.filter(([p]) => p === 'rest').length, 1);
});

test('flush writes what waits, once; stop drops it', () => {
  const r = setup();
  for (const p of ['a', 'b', 'c']) r.s.scrolled(p);
  r.s.flush();
  r.s.flush();
  r.to(2000);
  assert.deepEqual(r.wrote.map(([p]) => p), ['a', 'b', 'c']);
  r.s.scrolled('a');
  r.s.scrolled('b');
  r.s.stop();
  r.to(4000);
  assert.deepEqual(r.wrote.map(([p]) => p), ['a', 'b', 'c', 'a']);
});
