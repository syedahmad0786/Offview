import assert from 'node:assert/strict';
import test from 'node:test';
import { observeStudioPaint } from '../extension/core/studio-paint-signal.js';

function fixture(visibilityState) {
  const document = new EventTarget();
  document.visibilityState = visibilityState;
  document.hasFocus = () => { throw new Error('not a paint signal'); };
  let raf, timer;
  const view = { document,
    setTimeout(fn) { timer = fn; return 1; }, clearTimeout() { timer = undefined; },
    requestAnimationFrame(fn) { raf = fn; return 1; }, cancelAnimationFrame() { raf = undefined; },
  };
  const change = state => { document.visibilityState = state; document.dispatchEvent(new Event('visibilitychange')); };
  return { view, change, paint: () => { const fn = raf; raf = undefined; fn?.(); },
    deadline: () => timer?.(), clean: () => !raf && !timer };
}

test('uses a visible frame without requiring focus even after a hidden start', async () => {
  const f = fixture('hidden');
  const result = observeStudioPaint({ view: f.view });
  f.change('visible');
  f.change('hidden');
  f.paint();
  f.change('visible');
  f.paint();
  assert.equal(await result, 'painted');
  assert.equal(f.clean(), true);
});

test('a deadline distinguishes a slow visible surface from one still hidden', async () => {
  for (const state of ['hidden', 'visible']) {
    const f = fixture(state);
    const result = observeStudioPaint({ view: f.view });
    f.deadline();
    assert.equal(await result, state);
    assert.equal(f.clean(), true);
  }
});

test('abort releases outstanding frame and deadline without starting a renderer', async () => {
  const f = fixture('visible'), ctl = new AbortController();
  const result = observeStudioPaint({ view: f.view, signal: ctl.signal });
  ctl.abort();
  assert.equal(await result, 'cancelled');
  assert.equal(f.clean(), true);
});
