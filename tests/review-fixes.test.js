// Regression tests for the pre-landing review fixes (pre-release checks).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/privacy.js';
import { shortUrl } from '../extension/core/format.js';
import { planCleanup, DAY, MB } from '../extension/core/storage.js';
import { INTERACTION_KINDS, idleTabIds } from '../extension/core/summary.js';
import { faviconHtml } from '../extension/stage/stage.js';

const P = globalThis.ABX.privacy;

test('secret parameters in URL fragments are redacted (OAuth implicit flow), ordinary fragments kept', () => {
  assert.equal(P.redactUrl('https://app.x.com/cb#access_token=abc123&state=1'), 'https://app.x.com/cb#access_token=redacted&state=redacted');
  assert.equal(P.redactUrl('https://x.com/#/route?token=zz&a=1'), 'https://x.com/#/route?token=redacted&a=1');
  assert.equal(P.redactUrl('https://mail.google.com/mail/u/0/#inbox'), 'https://mail.google.com/mail/u/0/#inbox');
});

test('shortUrl never shows a fragment that carries parameters', () => {
  assert.equal(shortUrl('https://app.x.com/cb#access_token=abc'), 'app.x.com/cb');
  assert.equal(shortUrl('https://mail.google.com/mail/#inbox'), 'mail.google.com/mail/#inbox');
});

test('invalid addresses and opaque URI payloads do not become saved or displayed URL text', () => {
  for (const redact of [P.redactUrl, shortUrl]) {
    assert.equal(redact('https://[broken]/%?token=fixture'), '');
    assert.equal(redact('data:text/plain,fixture@invalid.example%'), 'data:');
    assert.equal(redact('blob:https://example.test/private%payload'), 'blob:');
  }
});

test('an imported session ages from its import date, not its recording date', () => {
  const now = 1_800_000_000_000;
  const old = { id: 'imp', startedAt: now - 400 * DAY, endedAt: now - 400 * DAY + 60000, importedAt: now - 2 * DAY, bytesStored: MB };
  const stale = { id: 'old', startedAt: now - 400 * DAY, endedAt: now - 400 * DAY + 60000, bytesStored: MB };
  assert.deepEqual(planCleanup([old, stale], { maxAgeDays: 30 }, { now }).ids, ['old']);
});

test('a tab with only SPA navigations is not removed as idle (one set of interaction kinds)', () => {
  assert.ok(INTERACTION_KINDS.has('spa'));
  assert.deepEqual(idleTabIds([{ tabId: 1 }, { tabId: 2 }], [{ tabId: 1, kind: 'spa' }]), [2]);
});

test('replay favicons load only from data:image URLs, never from the network', () => {
  assert.match(faviconHtml({ favicon: 'data:image/png;base64,AAAA', name: 'Gmail' }), /<img/);
  assert.doesNotMatch(faviconHtml({ favicon: 'https://evil.example/x.png', name: 'Gmail' }), /evil|<img/);
});
