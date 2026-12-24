import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/detect.js';
import { mediaKey, studioPageOptions, recordingBlur } from '../extension/core/studio-page.js';

const D = globalThis.ABX.detect;
const session = { originalFields: true };
const sample = 'June Hayden <june@orders.example> · Orchard Lane LLC · $42 · +1 (415) 555-1234 · 123 Maple Street · 201912506314';
const spans = s => D.findAll(sample, studioPageOptions({}, {}, s)).map(m => sample.slice(m.start, m.end));

test('recording defaults protect all seven text categories without touching old sessions', () => {
  assert.deepEqual(spans(session), ['June Hayden', 'june@orders.example', 'Orchard Lane LLC', '$42', '+1 (415) 555-1234', '123 Maple Street', '201912506314']);
  assert.deepEqual(spans({}), spans(undefined));
  assert.deepEqual(spans({}), ['June Hayden', 'june@orders.example', 'Orchard Lane LLC', '$42']);
  assert.equal(recordingBlur({}, session).categories.images, false);
  assert.equal(recordingBlur({}, session).categories.logos, false);
});

test('item exceptions override categories in both directions after serialization', () => {
  const pageBlur = recordingBlur({}, session);
  Object.assign(pageBlur.categories, { names: false, phones: false, emails: false });
  pageBlur.overrides = [['emails:june@orders.example', true], ['amounts:$42', false]];
  const stored = JSON.parse(JSON.stringify({ ...session, pageBlur }));
  assert.deepEqual(spans(stored), ['june@orders.example', 'Orchard Lane LLC', '123 Maple Street', '201912506314']);
  assert.deepEqual(spans(session).length, 7);
});

test('custom terms stay blurred when an overlapping category is revealed', () => {
  const pageBlur = recordingBlur({}, session);
  pageBlur.categories.companies = false;
  const opts = studioPageOptions({ terms: ['Orchard Lane LLC'] }, {}, { ...session, pageBlur });
  assert.deepEqual(D.findAll(sample, opts).map(m => sample.slice(m.start, m.end)).includes('Orchard Lane LLC'), true);
});

test('media identities include the recorded page', () => {
  const tab = { tabId: 4, spans: [{ pageId: 'a', t0: 0 }, { pageId: 'b', t0: 100 }] };
  assert.notEqual(mediaKey(tab, 50, 7), mediaKey(tab, 150, 7));
});
