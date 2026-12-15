import assert from 'node:assert/strict';
import test from 'node:test';
import { isEligibleTab, isWebTab } from '../extension/core/eligible.js';

test('Start eligibility accepts web tabs and evaluates the same URL for exclusions', () => {
  const settings = { exclusions: ['example.test/projects'] };
  assert.equal(isWebTab({ url: 'about:blank' }), false);
  assert.equal(isWebTab({ pendingUrl: 'https://example.test/projects' }), true);
  assert.equal(isEligibleTab({ pendingUrl: 'https://example.test/projects' }, settings), false);
  assert.equal(isEligibleTab({ url: 'https://example.test/projects/one' }, settings), false);
  assert.equal(isEligibleTab({ url: 'https://example.test/projects-old' }, settings), true);
  assert.equal(isEligibleTab({ url: 'https://example.test/projects', pendingUrl: 'https://example.test/allowed' }, settings), false);
  assert.equal(isEligibleTab({ url: 'https://example.test/allowed', discarded: true }, settings), true);
  assert.equal(isEligibleTab(null, settings), false);
});
