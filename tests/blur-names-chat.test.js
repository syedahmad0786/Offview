// regression: a name right beside an email or phone is blurred with it; the numbers blur hides are exactly the
// documented classes; and "Hide the conversation text" (session.chatHidden) reaches every reader.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/privacy.js';
import '../extension/shared/detect.js';
import { chatOf, maskChat, maskEdit, hiddenEditReads, conversationMatcher, CHAT_HIDDEN } from '../extension/core/conversation.js';
import { directStory, directionOf } from '../extension/core/story.js';
import { compileEdit } from '../extension/core/edit-list.js';
import { buildReplayOverview, buildSession } from '../extension/core/session.js';
import { buildMediaTimeline, publicTimeline } from '../extension/core/media-timeline.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { stepSummary, textRedactor } from '../extension/agent/redact.js';
import { projectDump } from '../extension/agent/export.js';
import { createRouter } from '../extension/agent/router.js';
import { fakeDeps } from './agent-fakes.mjs';

const { detect: D, privacy: P } = globalThis.ABX;
const blur = (t, o = {}) => D.placeholderText(t, { names: true, ...o });

test('a name right beside an email or phone number is blurred with it', () => {
  const cases = [
    ['Contact Dana Finch at dana.finch@example.invalid.', 'Contact [name] at [email].'],
    ['Dana Finch (email: dana@x.test)', '[name] (email: [email])'],
    ['Write to Dana Finch via dana@x.test', 'Write to [name] via [email]'],
    ['Call Dana Finch on +1 415 555 0100 today', 'Call [name] on [phone] today'],
    ['Dana Finch: +44 20 7946 0958', '[name]: [phone]'],
    ['reach out to Dana Finch, tel 0300 1234567', 'reach out to [name], tel [phone]'],
    ['+1 415 555 0100 (Dana Finch)', '[phone] ([name])'],
    ['Jane Doe <jane@x.test>', '[name] <[email]>'],
  ];
  for (const [t, want] of cases) assert.equal(blur(t), want, t);
});

test('names beside an email or phone: what stays visible', () => {
  const cases = [
    'Contact Support <help@x.test>', // a team mailbox, not a person
    'Sign In at help@x.test', // interface words are not a name
    'Meeting at 10:30 with Ali', // no email or phone
    'Released in 2024 by Apple Inc, see apple.com',
  ];
  for (const t of cases) assert.doesNotMatch(blur(t), /\[name\]/, t);
  assert.equal(blur('Contact Dana Finch at dana@x.test', { names: false }), 'Contact Dana Finch at [email]', 'names off: the email only');
  assert.equal(blur('Patient: 李明'), 'Patient: 李明', 'names in other scripts are not caught (documented)');
});

test('the default blur hides exactly the documented number classes; amounts only when turned on', () => {
  const defaults = P.withDefaults({});
  assert.equal(defaults.blur.amounts, false);
  const o = { names: true, amounts: defaults.blur.amounts };
  const hidden = {
    '+1 415 555 0100': 'phone', 'Phone: 5550100': 'phone', '4111 1111 1111 1111': 'card', 'PK36SCBL0000001123456702': 'iban',
    '12345678': 'account', '192.168.10.24': 'ip', '221B Baker Street': 'address', '550e8400-e29b-41d4-a716-446655440000': 'id',
  };
  for (const [t, kind] of Object.entries(hidden)) {
    const out = D.placeholderText('x ' + t + ' y', o);
    assert.ok(out.includes(D.PLACEHOLDER[kind]) && !/\d{3}/.test(out), t + ' -> ' + out);
  }
  for (const t of ['Budget: $12,345.67; 27 units.', 'Order 1234567 on 2026-12-11 at 10:30, 15% off, 3 items for 499']) assert.equal(D.placeholderText(t, o), t, t);
  assert.equal(D.placeholderText('Budget: $12,345.67; 27 units.', { ...o, amounts: true }), 'Budget: [amount]; 27 units.');
});

const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);
const chatRows = () => [
  { tabId: 0, ts: T0, kind: 'chat', role: 'person', text: 'Book the clinic for Dana Finch, dana@x.test' },
  { tabId: 0, ts: T0 + 1000, kind: 'chat', role: 'agent', intent: 'plan', text: 'Opening the booking page' },
  { tabId: 0, ts: T0 + 5000, kind: 'chat', role: 'agent', text: 'Booked for Thursday' },
];
function dump(chatHidden) {
  const url = 'https://a.example/';
  const node = { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [{ type: 2, id: 3, tagName: 'body', attributes: {}, childNodes: [] }] }] };
  return {
    format: 'afr-session', version: 2, session: { id: 'c1', name: 'Chat', startedAt: T0, endedAt: T0 + 6000, ...(chatHidden ? { chatHidden: true } : {}) },
    tabs: [{ tabId: 1, url, title: 'A' }],
    chunks: [{ tabId: 1, events: [{ type: 4, timestamp: T0, data: { href: url, width: 1280, height: 800 } }, { type: 2, timestamp: T0 + 1, data: { node, initialOffset: { top: 0, left: 0 } } }] }],
    steps: [{ tabId: 1, ts: T0 + 500, kind: 'click', verb: 'Clicked', target: 'Book', label: 'Clicked "Book"', url }, ...chatRows()],
  };
}
const SAID = /Dana|dana@|clinic|booking page|Thursday/;

test('maskChat: only when the person chose it; who, when and kind stay', () => {
  const chat = chatOf(chatRows());
  assert.equal(maskChat(chat, {}), chat);
  assert.equal(maskChat(chat, { chatHidden: 'yes' }), chat, 'only an explicit true');
  const masked = maskChat(chat, { chatHidden: true });
  assert.deepEqual(masked.map((m) => [m.role, m.intent, m.ts, m.text]), chat.map((m) => [m.role, m.intent, m.ts, CHAT_HIDDEN]));
  const steps = maskChat([{ kind: 'click', text: 'x' }, ...chatRows()], { chatHidden: true });
  assert.equal(steps[0].text, 'x', 'other steps are untouched');
  assert.ok(steps.slice(1).every((s) => s.text === CHAT_HIDDEN));
});

test('hidden conversation text: Studio model, overview, media timeline and SOP get [hidden]', () => {
  const shown = buildSession(dump(false));
  assert.match(JSON.stringify(shown.chat), /Booked for Thursday/);
  const m = buildSession(dump(true));
  assert.equal(m.chat.length, 3);
  assert.ok(m.chat.every((c) => c.text === CHAT_HIDDEN));
  assert.deepEqual(m.chat.map((c) => c.intent), shown.chat.map((c) => c.intent));
  const d = dump(true);
  const ov = buildReplayOverview({ session: d.session, start: T0, end: T0 + 6000, pages: [{ tabId: 1, t0: T0, t1: T0 + 6000, firstFull: T0 + 1 }] }, d.tabs, d.steps);
  assert.ok(ov.chat.length === 3 && ov.chat.every((c) => c.text === CHAT_HIDDEN));
  const pub = publicTimeline(buildMediaTimeline(m, {}), { R: { text: (s) => String(s) } });
  assert.equal(pub.conversation.length, 3);
  assert.doesNotMatch(JSON.stringify(pub), SAID);
  assert.doesNotMatch(buildSopMarkdown(m, {}), SAID);
});

test('hidden conversation text: agents\' step reads and the redacted session file', () => {
  const R = textRedactor(D, P.withDefaults({}));
  const row = chatRows()[0];
  assert.equal(stepSummary(row, R, T0, null, { chatHidden: true }).text, CHAT_HIDDEN);
  assert.equal(stepSummary(row, R, T0).text, 'Book the clinic for [name], [email]', 'the default blur, with the name beside the email');
  const out = projectDump(dump(true), { R });
  const chat = out.steps.filter((s) => s.kind === 'chat');
  assert.equal(chat.length, 3);
  assert.ok(chat.every((s) => s.text === CHAT_HIDDEN));
  assert.doesNotMatch(JSON.stringify(out), SAID);
});

test('hidden conversation text through the router: recording.get, and raw recording.export too', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  const req = (cmd, args) => ({ v: 1, id: 'r1', cmd, args, agent: 'aside' });
  const started = await r.handle(req('start', {}));
  const id = started.result.sessionId;
  for (const text of ['Book the clinic for Dana Finch', 'Booked for Thursday']) assert.equal((await r.handle(req('say', { text }))).ok, true);
  await r.handle(req('stop', {}));
  db.settings.privateSuggested = false;
  let res = await r.handle(req('recording.get', { id }));
  assert.match(JSON.stringify(res.result.steps), /Thursday/, 'shown until the person hides it');
  db.sessions.get(id).chatHidden = true;
  res = await r.handle(req('recording.get', { id }));
  const chat = res.result.steps.filter((s) => s.kind === 'chat');
  assert.equal(chat.length, 2);
  assert.ok(chat.every((s) => s.text === CHAT_HIDDEN && s.role));
  Object.assign(db.agent, { allowRaw: true, allowExport: true });
  res = await r.handle(req('recording.export', { id, raw: true }));
  if (res.ok) {
    const rows = res.result.dump.steps.filter((s) => s.kind === 'chat');
    assert.ok(rows.length === 2 && rows.every((s) => s.text === CHAT_HIDDEN), JSON.stringify(rows));
    assert.doesNotMatch(JSON.stringify(res.result.dump.steps), /Dana|Thursday/);
  } else assert.fail('raw export refused: ' + JSON.stringify(res.error));
});

test('an edit saved before the conversation was hidden: its message cards and captions read [hidden], read and rendered', () => {
  const R = { text: (s) => String(s) };
  const tlOf = (hidden) => publicTimeline(buildMediaTimeline(buildSession(dump(hidden)), {}), { R });
  const shownTl = tlOf(false), hiddenTl = tlOf(true);
  for (const conversation of ['panel', 'off']) {
    const story = directStory(shownTl, { conversation });
    assert.ok(story.ok, JSON.stringify(story.errors));
    const row = { sessionId: 'c1', version: 1, edit: story.edit, direction: directionOf(story, null, { conversation }),
      why: story.why.map((w, i) => ({ n: i + 1, ...(story.shots[i].message ? { message: story.shots[i].message } : {}), ...w })) };
    assert.match(JSON.stringify(row.edit), SAID, conversation + ': the saved version holds the words (the case this guards)');
    assert.equal(maskEdit(row, {}), row, 'shown: the version as it was saved');
    const read = maskEdit(row, { chatHidden: true });
    assert.doesNotMatch(JSON.stringify(read.edit), SAID, conversation + ': ' + JSON.stringify(read.edit));
    assert.match(JSON.stringify(row.edit), SAID, 'the stored row is not rewritten, so it can be shown again');
    const c = compileEdit(read.edit, hiddenTl);
    assert.ok(c.ok, JSON.stringify(c.errors));
    assert.doesNotMatch(JSON.stringify({ items: c.items, captions: c.captions, chat: c.chat }), SAID, conversation + ': what a render draws');
    assert.ok(c.items.some((it) => it.kind === 'card' && it.text === CHAT_HIDDEN), conversation + ': the message card stays, without its words');
  }
});

test('edit reads fail closed: a recording row or conversation that is missing or cannot be read never shows a version unmasked', async () => {
  const row = { sessionId: 'c1', version: 1, label: 'Book the clinic for Dana', direction: { offviewDirection: 1, title: { text: 'Book the clinic for Dana' } },
    edit: { offviewEdit: 1, segments: [{ card: { title: 'The request', text: 'Book the clinic' } }] }, why: [{ n: 1, message: 'm1', code: 'conversation' }] };
  const store = { list: async () => [row], get: async () => row };
  const said = async () => ['Book the clinic for Dana Finch, dana@x.test'];
  const shown = hiddenEditReads(store, async () => ({ id: 'c1' }), said);
  assert.equal((await shown.get('c1', 1)).edit.segments[0].card.text, 'Book the clinic');
  const hidden = hiddenEditReads(store, async () => ({ id: 'c1', chatHidden: true }), said);
  for (const r of [await hidden.get('c1', 1), (await hidden.list('c1'))[0]]) {
    assert.equal(r.edit.segments[0].card.text, CHAT_HIDDEN);
    assert.doesNotMatch(JSON.stringify(r), /clinic|Dana/, 'the whole row: ' + JSON.stringify(r));
  }
  assert.match(JSON.stringify(row), /clinic/, 'the stored row is unchanged');
  for (const [what, sessionOf, saidOf] of [['missing', async () => null, said], ['missing (undefined)', async () => undefined, said],
    ['unreadable', async () => { throw new Error('IndexedDB closed'); }, said],
    ['conversation unreadable', async () => ({ id: 'c1', chatHidden: true }), async () => { throw new Error('IndexedDB closed'); }],
    ['conversation missing', async () => ({ id: 'c1', chatHidden: true }), async () => null]]) {
    const reads = hiddenEditReads(store, sessionOf, saidOf);
    await assert.rejects(reads.get('c1', 1), undefined, what + ': edits.get');
    await assert.rejects(reads.list('c1'), undefined, what + ': edits.list');
  }
});

test('a book number is not a card or an account number: labelled ISBN, or an ISBN-13 in five hyphenated groups, with a valid checksum', () => {
  const shown = ['ISBN 978-0-19-938941-4', 'ISBN-13: 9780199389414', 'ISBN 0471958697', '978-90-04-39360-8'];
  for (const t of shown) assert.equal(blur(t), t, t);
  const hidden = [['9780199389414', '[number]'], ['acct 9780199389414', 'acct [number]'], ['ISBN 4111111111111111', 'ISBN [card]'], ['4111-1111-1111-1111', '[card]'], ['Card 4111 1111 1111 1111', 'Card [card]']];
  for (const [t, want] of hidden) assert.equal(blur(t), want, t);
});

test('a copy of a message as the default blur shows it is the same words: "Contact [name] at [email]"', async () => {
  const said = ['Contact Dana Finch at dana.finch@example.invalid', 'The total is $1,240.00 for Thursday'];
  const repeats = conversationMatcher(said);
  for (const t of ['Contact [name] at [email]', 'contact dana finch', 'The total is [amount] for Thursday', 'total is $1,240.00']) assert.ok(repeats(t), t);
  for (const t of ['Second site', 'Meanwhile', 'Adding the contact']) assert.ok(!repeats(t), t);
  const lone = conversationMatcher(['dana.finch@example.invalid', '+1 415 555 0100']);
  for (const t of ['Email sent to the client', 'Phone call booked', 'Your name here']) assert.ok(!lone(t), 'a placeholder alone is not a word of the message: ' + t);
  assert.ok(lone('write to dana.finch@example.invalid'), 'the address itself is');
  const labelled = conversationMatcher(['Email dana.finch@example.invalid', 'Phone +1 415 555 0100']);
  for (const t of ['Email [email]', 'Phone [phone]']) assert.ok(labelled(t), 'the message as the blur shows it: ' + t);
  for (const t of ['Email sent to the client', 'Phone is charging']) assert.ok(!labelled(t), t);
  const own = conversationMatcher(['[Approved]', '[WIP] done']);
  for (const t of ['Approved', 'wip done']) assert.ok(own(t), 'a message\'s own bracketed word is a word: ' + t);
  const row = { sessionId: 'c1', version: 2, label: 'Contact [name] at [email]', edit: { offviewEdit: 1 } };
  const reads = hiddenEditReads({ list: async () => [row], get: async () => row }, async () => ({ id: 'c1', chatHidden: true }), async () => said);
  assert.equal((await reads.get('c1', 2)).label, CHAT_HIDDEN);
  assert.equal((await reads.list('c1'))[0].label, CHAT_HIDDEN);
});
