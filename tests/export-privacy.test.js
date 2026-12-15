import test from 'node:test';
import assert from 'node:assert/strict';
import { exportPrivacyIssue } from '../extension/core/export-privacy.js';

test('protected output needs the complete recorded typed-echo dictionary', () => {
  const session = { typed: { h: ['a', 'b'] } };
  const opts = { typed: { key: 'synthetic', h: new Set(['a', 'b']) } };
  assert.equal(exportPrivacyIssue(session, opts), null);
  opts.typed.h.delete('b');
  assert.equal(exportPrivacyIssue(session, opts).kind, 'privacy-key');
  assert.equal(exportPrivacyIssue({ typed: { overflow: true, h: [] } }, opts).kind, 'privacy-capacity');
  assert.equal(exportPrivacyIssue({}, {}), null);
});
