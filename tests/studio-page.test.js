import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import '../extension/shared/words.js';
import '../extension/shared/given-names.js';
import '../extension/shared/detect.js';
import '../extension/shared/privacy.js';
import { agentAmounts, blurChosen, exportBlurred, fieldsAsTyped, handHidden, handWords, hiddenWords, recordingBlur, settingsAmounts, startingBlur, studioBlur, studioPageOptions, studioVideoSettings, uncovered } from '../extension/core/studio-page.js';
import { detectorOptions } from '../extension/agent/redact.js';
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

test('agent exports read the recording\'s amounts choice, else the Settings switch', () => {
  assert.equal(settingsAmounts(defaults), true, 'Prices and amounts is on by default');
  assert.equal(settingsAmounts(P.withDefaults({ blur: { amounts: false } })), false, 'an earlier off choice is kept');
  const recorded = { pageBlur: recordingBlur(defaults, { originalFields: true }) };
  assert.equal(agentAmounts(defaults, recorded), true);
  assert.equal(agentAmounts(P.withDefaults({ studioAmounts: false }), recorded), true, 'the recording keeps the choice it was made with');
  const revealed = { pageBlur: { ...recorded.pageBlur, categories: { ...recorded.pageBlur.categories, amounts: false } } };
  assert.equal(agentAmounts(defaults, revealed), false, 'the owner turned Amounts off on this recording');
  assert.equal(agentAmounts(defaults, { pageBlur: { ...revealed.pageBlur, overrides: [['amounts:$1,240.00', true]] } }), true, 'an amount the owner chose to blur keeps detection on');
  assert.equal(agentAmounts(defaults, { pageBlur: { ...recorded.pageBlur, overrides: [['amounts:$1,240.00', false]] } }), true, 'agents get no per-item reveal');
  assert.equal(agentAmounts(P.withDefaults({ studioAmounts: false }), { id: 'legacy' }), false, 'a recording without blur choices follows Settings');
  const text = 'Total $1,240.00';
  assert.deepEqual(D.placeholderText(text, detectorOptions(defaults, { session: recorded }, D)), 'Total [amount]');
  assert.deepEqual(D.placeholderText(text, detectorOptions(defaults, { session: revealed }, D)), text);
});

test('agent scans find companies without Studio\'s relaxed page rules', () => {
  const agent = { names: true, companies: true, amounts: true, typedStrict: true };
  assert.deepEqual(hits('Company Northwind Traders Ltd', agent), ['Northwind Traders Ltd']);
  assert.deepEqual(hits('Company Northwind Traders Ltd', { names: true, typedStrict: true }), []);
  assert.deepEqual(hits('Call 555 0100 2211 now', agent), hits('Call 555 0100 2211 now', { names: true, typedStrict: true }), 'phones and IDs stay scanned as before');
});

// What 1.0.0 (83160bd6) wrote in Settings when the person changed one unrelated switch, and on every recording.
const wrote = { recordCanvas: false, saveImages: true, fidelity: 1, replayOffline: true, recordIframes: true, captureStyles: true, chatInVideo: true, hideCode: false, recordScope: 'all',
  exclusions: [], presets: [], cleanup: { maxAgeDays: 0, maxTotalMB: 0 }, suggestedPresets: false, quality: 'balanced', strictPrivacy: false, strictSites: [], privateSites: [], privateSuggested: true,
  blur: { enabled: true, amounts: false, names: true, terms: [] }, openViewerOnStop: false, recordScreen: false, screenQuality: 'standard', studioAmounts: true };
const blurs = (saved, pageBlur) => recordingBlur(P.withDefaults(saved), { originalFields: true, ...(pageBlur && { pageBlur }) }).enabled;
const first = { categories: startingBlur(P.withDefaults()).categories, overrides: [] }, old = { ...first, enabled: true };
const settingsSay = enabled => ({ ...wrote, blur: { ...wrote.blur, enabled, chosen: true } });

test('blur 1: what the person chose for a recording in Studio wins over everything', () => {
  for (const all of [undefined, wrote, settingsSay(true), settingsSay(false)]) for (const enabled of [true, false]) assert.equal(blurs(all, { ...old, enabled, chosen: true }), enabled);
});

test('blur 2: what the person chose in Settings holds for every recording without a choice of its own, older ones too', () => {
  for (const on of [true, false]) for (const recording of [undefined, first, old, { ...old, enabled: false }, { ...old, overrides: [['names:zelda', true]] }]) assert.equal(blurs(settingsSay(on), recording), on);
});

test('blur 3: what 1.0.0 stored as on stays on after the upgrade, on the recording or in Settings', () => {
  assert.deepEqual([blurs(undefined, old), blurs(wrote, old), blurs(wrote, first), blurs(wrote)], [true, true, true, true]);
  assert.equal(blurs(P.withDefaults(wrote), first), true, 'also after this version saved Settings again');
  assert.equal(blurs({ blur: { enabled: true, amounts: true, names: true, terms: ['Northwind'] }, studioAmounts: true }), true);
  assert.equal(blurs({ ...wrote, blur: { ...wrote.blur, enabled: false } }, old), true, 'a recording that was covered stays so');
  assert.equal(blurs(wrote, { ...old, enabled: false }), false, 'one the person had revealed stays revealed');
});

test('blur 3: a recording as the published 1.0.0 stored it opens as it did there, whatever is saved later', () => {
  // the session row of a real recording, made with c25e8f78 of the public repository in a profile without any setting
  const real = JSON.parse(readFileSync(new URL('./fixtures/session-1.0.0.json', import.meta.url), 'utf8'));
  assert.equal('pageBlur' in real, false, 'it carries nothing about blur');
  const opens = saved => recordingBlur(P.withDefaults(saved), real).enabled;
  assert.equal(opens(undefined), true, 'nothing stored in Settings: 1.0.0 showed it blurred');
  const later = { ...P.withDefaults(undefined), saveImages: false };
  assert.deepEqual([later.blur.enabled, opens(later), opens(P.withDefaults(later))], [false, true, true], 'another switch saved by this version is no choice about blur');
  assert.deepEqual([opens(wrote), opens({ ...wrote, blur: { ...wrote.blur, enabled: false } })], [true, false], 'as 1.0.0 had it in Settings');
  assert.deepEqual([opens(settingsSay(false)), opens(settingsSay(true))], [false, true], 'the person\'s choice in this version uncovers it');
  assert.equal(recordingBlur(P.withDefaults(undefined), { ...real, startsClear: true }).enabled, false, 'an import made since then starts without blur');
});

test('blur 4: otherwise it is off, and a new recording starts without a state of its own', () => {
  assert.deepEqual([blurs(undefined, first), blurs(P.withDefaults(undefined), first), blurs(P.withDefaults(), first), blurs({ ...wrote, blur: { ...wrote.blur, enabled: false } }, first)], [false, false, false, false]);
  assert.deepEqual(startingBlur(P.withDefaults()), first);
  assert.equal('enabled' in startingBlur(P.withDefaults(wrote)), false);
  const session = { originalFields: true, pageBlur: first };
  assert.deepEqual([exportBlurred(P.withDefaults(), session, true), exportBlurred(P.withDefaults(), session)], [true, false], 'one export can be covered');
  assert.deepEqual([undefined, settingsSay(false)].map(all => blurChosen(P.withDefaults(all), session)), [false, true], 'an upload needs the choice itself');
});

test('an imported recording has no choice of its own: exports start as Studio shows it', () => {
  const imported = { imported: true, startsClear: true }, settings = P.withDefaults();
  assert.deepEqual([true, false, undefined].map(blurOn => studioBlur({ settings, blurOn }, imported)), [true, false, false]);
  assert.equal(studioBlur({ settings, blurOn: false }, { originalFields: true, pageBlur: old }), true, 'the others follow what is saved');
});

test('without blur, what the person hid by hand and secrets stay hidden', () => {
  const D = globalThis.ABX.detect, base = { names: true, companies: true, amounts: true, knownNames: ['Maria Okafor'], terms: ['Northwind'] };
  const text = 'Maria Okafor (maria@shop.test) paid $42 to Northwind, api_key=sk-proj-abcdefghij0123456789ABCD';
  assert.equal(D.placeholderText(text, uncovered(base)), 'Maria Okafor (maria@shop.test) paid $42 to [name], api_key=[secret]');
  assert.equal(D.placeholderText(text, uncovered(base, [['emails:maria@shop.test', true]])), 'Maria Okafor ([email]) paid $42 to [name], api_key=[secret]');
  const session = { blurNodes: [{ tabId: 2, nodeId: 5, text: '' }] };
  const hand = handHidden({}, session);
  assert.deepEqual([hand.any, hand.words, hand.hides(1), hand.hides(2)], [true, false, false, true]);
  assert.equal(handHidden({}, { blurNodes: [{ tabId: 2, nodeId: 5, text: 'Zelda' }] }).hides(1), true, 'a marked word can stand on any page');
  assert.equal(handHidden({}, {}).any, false);
  // the words of a marked element, in a step's name or a message too, for Studio's files and for an agent's
  const marked = { blurNodes: [{ tabId: 2, nodeId: 5, text: ' Quiet corner ' }, { tabId: 2, nodeId: 6 }] };
  for (const opts of [blurOptions({}, { session: marked }), detectorOptions({}, { session: marked }, D)]) for (const o of [opts, uncovered(opts)]) assert.equal(D.placeholderText('Clicked Quiet corner', o), 'Clicked [name]');
});

test('an export without blur draws typed fields as recorded, also for an import; with blur only where the person can edit it', () => {
  const own = { originalFields: true }, imported = { imported: true };
  for (const session of [own, imported, undefined]) for (const job of [{ unblurred: true }, { handOnly: true }]) assert.equal(fieldsAsTyped(job, session), true);
  assert.deepEqual([fieldsAsTyped({ personalLayer: true }, own), fieldsAsTyped({ personalLayer: true }, imported), fieldsAsTyped({}, own)], [true, false, false]);
});

test('each text of a place hidden by hand is hidden on its own, a few ordinary words are not', () => {
  const words = hiddenWords(['Omar Quillon ', 'omar.quillon@accounts.test', 'Signed out', 'in', '12', 'Account: Dana Verbatim (dana@accounts.test)', 'Priya Nightjar uses this account for the shared calendar']);
  for (const word of ['Omar Quillon', 'omar.quillon@accounts.test', 'Account: Dana Verbatim', 'dana@accounts.test', 'Priya Nightjar']) assert.ok(words.includes(word), word + ' in ' + words);
  for (const word of ['Signed out', 'in', '12', 'Account', 'calendar']) assert.ok(!words.includes(word), word);
  const long = Array.from({ length: 90 }, (_, i) => 'Quillon' + i).join(' '), parts = hiddenWords([long]);
  assert.ok(parts.every(p => p.length <= 200) && long.split(' ').every(w => parts.some(p => p.includes(w))), 'a long text is kept in parts, none left out');
  const many = hiddenWords(Array.from({ length: 120 }, (_, i) => 'Quillon Row' + i));
  assert.equal(many.length, 120, 'no text is left out for their number');
  const session = { blurNodes: [{ tabId: 1, nodeId: 4, text: 'Omar Quillon omar.quillon@accounts.test', words: ['Omar Quillon', 'omar.quillon@accounts.test'] }] };
  assert.deepEqual(handWords(session), ['Omar Quillon omar.quillon@accounts.test', 'Omar Quillon', 'omar.quillon@accounts.test']);
  assert.ok(handWords({ blurNodes: [{ tabId: 1, nodeId: 4, text: 'Omar Quillon omar.quillon@accounts.test' }] }).includes('omar.quillon@accounts.test'), 'also in a recording from before the texts were kept');
  assert.equal(handHidden({}, { blurNodes: [{ tabId: 1, nodeId: 4, text: '', words: ['Dana Verbatim'] }] }).words, true);
});
