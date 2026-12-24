import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/privacy.js';
import '../extension/shared/recorder.js';

const { PRESETS, captureConfig, waitingWork } = globalThis.ABX.rec;
const { withDefaults } = globalThis.ABX.privacy;

test('presets have the agreed values', () => {
  assert.deepEqual([PRESETS.lite.mousemove, PRESETS.balanced.mousemove, PRESETS.full.mousemove], [150, 100, 50]);
  assert.deepEqual([PRESETS.lite.scroll, PRESETS.balanced.scroll, PRESETS.full.scroll], [300, 200, 100]);
  assert.deepEqual([PRESETS.lite.idleAfterMs, PRESETS.lite.tickMs], [3000, 8000]);
  assert.deepEqual([PRESETS.balanced.idleAfterMs, PRESETS.balanced.tickMs], [5000, 4000]);
  assert.deepEqual([PRESETS.lite.flushMs, PRESETS.balanced.flushMs, PRESETS.full.flushMs], [6000, 3000, 1000]);
  assert.equal(PRESETS.full.idleAfterMs, 0);
  assert.deepEqual([PRESETS.lite.checkoutMs, PRESETS.balanced.checkoutMs, PRESETS.full.checkoutMs].map((x) => x / 60000), [20, 15, 10]);
  assert.ok(PRESETS.lite.block.some((s) => s.includes('doubleclick')));
  assert.ok(!PRESETS.balanced.block.some((s) => s.includes('doubleclick')));
  assert.ok(PRESETS.balanced.block.includes('video') && PRESETS.balanced.block.includes('audio'));
  assert.deepEqual(PRESETS.full.block, []);
  assert.equal(PRESETS.balanced.slimDOM, 'all');
  assert.deepEqual(PRESETS.full.slimDOM, { script: true, comment: true });
});

test('defaults: balanced, original typing except passwords, no canvas, images not inlined', () => {
  const { preset, record } = captureConfig(withDefaults({}), {});
  assert.equal(preset, PRESETS.balanced);
  assert.equal(record.maskAllInputs, false);
  assert.deepEqual(record.maskInputOptions, { password: true });
  assert.equal(record.recordCanvas, false);
  assert.equal(record.inlineImages, false);
  assert.deepEqual(record.sampling, { mousemove: 100, scroll: 200 });
  assert.equal(record.checkoutEveryNms, 15 * 60000);
  assert.match(record.blockSelector, /video/);
  assert.equal(record.maskTextSelector, undefined);
});

test('a legacy maskAllInputs setting cannot erase typed text; iframes off blocks iframes; canvas on', () => {
  const { record } = captureConfig({ ...withDefaults({ maskAllInputs: true }), recordIframes: false, recordCanvas: true, quality: 'full' }, {});
  assert.equal(record.maskAllInputs, false);
  assert.deepEqual(record.maskInputOptions, { password: true });
  assert.equal(record.maskInputFn, undefined);
  assert.equal(record.blockSelector, 'iframe');
  assert.equal(record.recordCanvas, true);
});

test('strict privacy: every text node through the detectors', () => {
  const detect = { redactText: (t) => t.replace(/\d/g, '•') };
  const { record } = captureConfig(withDefaults({ strictPrivacy: true }), { strict: true, detect });
  assert.equal(record.maskTextSelector, '*');
  assert.equal(record.maskTextFn('call 555'), 'call •••');
  assert.equal(record.maskAllInputs, true);   // fields stay fully masked (asterisks, not the detectors)
  assert.equal(record.maskInputFn, undefined);
});

test('strict privacy without the detectors masks all text (safe fallback)', () => {
  const { record } = captureConfig(withDefaults({}), { strict: true, detect: null });
  assert.equal(record.maskTextSelector, '*');
  assert.equal(record.maskTextFn, undefined);
});

test('strict privacy with the real detectors: page-rendered secrets are redacted at capture (layer B)', async () => {
  await import('../extension/shared/detect.js');
  const { record } = captureConfig(withDefaults({ strictPrivacy: true }), { strict: true, detect: globalThis.ABX.detect });
  assert.equal(record.maskTextFn('"comments": "password: Hunter2Secret!"'), '"comments": "password: ••••••••••••••"');
  assert.equal(record.maskTextFn('Forgot password?'), 'Forgot password?');
  const key = 'sk-' + 'proj-' + 'aB3'.repeat(10);
  assert.equal(record.maskTextFn('key ' + key), 'key ' + '•'.repeat(key.length));
});

test('asked by the worker, a page hands over what it holds: a tick for an idle page that changed, and its batch', () => {
  const at = { lastTick: 10000, lastFlush: 10000, now: 18000, minMs: 1000 };
  assert.deepEqual(waitingWork({ ...at, idle: true, changedAt: 12000 }), { tick: true, flush: true }, 'an idle page that changed since its tick');
  assert.deepEqual(waitingWork({ ...at, idle: true, changedAt: 9000 }), { tick: false, flush: true }, 'no change since its tick: no empty tick is written');
  assert.deepEqual(waitingWork({ ...at, idle: false, changedAt: 12000 }), { tick: false, flush: true }, 'a page that is not idle sends its events as they come');
  assert.deepEqual(waitingWork({ ...at, idle: true, changedAt: 12000, lastFlush: 17500 }), { tick: true, flush: false }, 'a batch that has just left is not followed by another at once');
});

test('strict privacy replaces prices and amounts at capture, whatever the replay switch says', async () => {
  await import('../extension/shared/detect.js');
  for (const amounts of [false, true]) {
    const { record } = captureConfig(withDefaults({ strictPrivacy: true, blur: { enabled: true, amounts, names: true, terms: [] } }), { strict: true, detect: globalThis.ABX.detect });
    const out = record.maskTextFn('Balance due: $1,240.00 and PKR 85,000');
    assert.ok(!/1,240|85,000/.test(out), 'amounts switch ' + amounts + ': ' + out);
  }
  const off = withDefaults({});
  assert.equal(off.blur.amounts, false, 'prices and amounts are not blurred by default');
});

test('no class a page can know leaves out, masks or ignores anything, and no frame of its own passes for a player', () => {
  const a = captureConfig(withDefaults({}), {}).record, b = captureConfig(withDefaults({}), {}).record;
  for (const k of ['blockClass', 'ignoreClass', 'maskTextClass']) assert.match(a[k], /^off-\w{16,}$/);
  assert.notEqual(a.blockClass, b.blockClass);
  for (const s of PRESETS.lite.block) assert.ok(/^(?:video|audio|iframe\[src\^="(?:https?:)?\/\/[\w.-]+\/[^"]*"\])$/.test(s), s);
});
