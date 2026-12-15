import test from 'node:test';
import assert from 'node:assert/strict';
import { sameVerifiedFrame } from '../extension/core/verified-frame.js';

test('pixel reuse requires the same visible document, scan, source and decoration', () => {
  const a = { doc: {}, revision: 1, scanner: {}, privacy: 2, full: true, enabled: true, event: 4, scene: 0, decoration: 'cursor at 12px' };
  assert.equal(sameVerifiedFrame(a, { ...a }), true);
  for (const key of Object.keys(a)) assert.equal(sameVerifiedFrame(a, { ...a, [key]: Symbol() }), false);
  assert.equal(sameVerifiedFrame(a, null), false);
});
