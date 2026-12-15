import assert from 'node:assert/strict';
import test from 'node:test';
import '../extension/shared/detect.js';
import '../extension/shared/privacy.js';
import { studioPageOptions, studioVideoSettings } from '../extension/core/studio-page.js';
import { blurOptions } from '../extension/core/studio-sop.js';

const { privacy: P, detect: D } = globalThis.ABX;
const defaults = P.withDefaults({});
const shared = blurOptions(defaults);
const page = studioPageOptions(shared, defaults);
const hits = (text, opts = page) => D.findAll(text, opts).map(m => text.slice(m.start, m.end));

test('Studio targets names, emails, companies and money without consuming adjacent UI labels', () => {
  assert.deepEqual(hits('Order Status: maria@example.test'), ['maria@example.test']);
  assert.deepEqual(hits('Maria Byrne <maria@example.test>'), ['Maria Byrne', 'maria@example.test']);
  assert.deepEqual(hits('View Orchard Lane LLC / Quill & Oak Ltd. / 20 orders'), ['Orchard Lane LLC', 'Quill & Oak Ltd.']);
  assert.deepEqual(hits('Order Status Orchard Lane LLC'), ['Orchard Lane LLC']);
  assert.deepEqual(hits('Acme Corp.support@orders.example'), ['Acme Corp.support@orders.example']);
  assert.deepEqual(hits('Acme LLC@example.test'), ['Acme LLC@example.test']);
  assert.equal(D.studioName('Orchard Lane LLC'), null);
  assert.equal(D.studioName('Order Status'), null);
  assert.deepEqual(hits('Region AB · Open Group · Product Details'), []);
  assert.deepEqual(hits('PKR 42,760.50 · 4,200 units · $27 · 19%'), ['PKR 42,760.50', '$27']);
  assert.deepEqual(hits('Order 201912506314 · 2026-12-15 · 11:43 · 192.0.2.8 · +1 202-555-0123'), []);
  assert.deepEqual(hits('OTP: 483291 · 4111 1111 1111 1111'), ['483291', '4111 1111 1111 1111']);
  assert.deepEqual(hits('x'.repeat(D.MAX_SCAN - 6) + ' Orchid Goods GmbH'), ['Orchid Goods GmbH']);
});

test('Studio keeps manual terms, hidden nodes and saved blur settings; shared detectors are unchanged', () => {
  const settings = P.withDefaults({ blur: { amounts: false, names: false, terms: ['Orchard'] } });
  const manual = studioPageOptions(blurOptions(settings, { blurNodes: [{ text: 'Dispatch Order' }] }), settings);
  assert.deepEqual(hits('Orchard • Dispatch Order • $57 • Cobalt LLC', manual), ['Orchard', 'Dispatch Order']);
  assert.deepEqual(hits('$32', studioPageOptions({}, P.withDefaults(defaults))), ['$32']);
  assert.deepEqual(hits('Order 201912506314 · $32 · 192.0.2.8', shared), ['201912506314', '192.0.2.8']);
  assert.equal(shared.studioPage, undefined);
  assert.equal(shared.amounts, false);
  const imported = { imported: true };
  assert.equal(studioPageOptions(shared, defaults, imported), shared);
  assert.equal(studioVideoSettings(defaults, imported, false), undefined);
});

test('only suggested full-page masks are opt-in for inspector video, not explicit lists or exclusions', () => {
  const settings = P.withDefaults({ privateSites: ['private.test'], exclusions: ['exclude.test'] });
  const captured = { settings: { privateSites: ['captured.test'] } };
  const local = studioVideoSettings(settings, captured, false);
  const suggested = 'https://app.slack.com/client';
  assert.ok(P.privateFor(suggested, settings));
  assert.equal(P.privateFor(suggested, local), null);
  assert.ok(P.privateFor(suggested, studioVideoSettings(settings, captured, true)));
  assert.ok(P.privateFor('https://private.test/', local));
  assert.ok(P.privateFor('https://captured.test/', local));
  assert.ok(P.excludedBy('https://exclude.test/', settings));
  assert.deepEqual(settings.privateSites, ['private.test']);
});
