import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/privacy.js';
import '../extension/shared/words.js';
import '../extension/shared/detect.js';
import { parseTranscript, placeMessages, chatOf, chatAt, chatForStep, chatRole, chatTime, clockOffset, messageText, chatText, chatMid, CHAT_MAX, planMark, withoutPlanRepeats, studioWords, saidModel } from '../extension/core/conversation.js';
import { buildReplayOverview, buildSession } from '../extension/core/session.js';
import { readableCopy } from '../extension/core/export-privacy.js';
import { cleanTyped } from '../extension/safe/handover.js';
import { asSaid } from '../extension/core/agent-parts.js';
import { portableDump } from '../extension/db.js';
import { buildMediaTimeline, publicTimeline } from '../extension/core/media-timeline.js';
import { stepSummary } from '../extension/agent/redact.js';
import { projectDump } from '../extension/agent/export.js';
import { createRouter } from '../extension/agent/router.js';
import { validateRequest, coerceArgs } from '../extension/agent/protocol.js';
import { toRequest } from '../agent/offview.mjs';
import { toolList } from '../agent/mcp.mjs';
import { fakeDeps } from './agent-fakes.mjs';
import { Offview } from '../agent/client.mjs';

const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);
const iso = (ms) => new Date(T0 + ms).toISOString();
const req = (cmd, args, extra = {}) => Object.assign({ v: 1, id: 'r1', cmd, args }, extra);

test('roles: the two sides of the conversation, whatever the transcript calls them; system and tool turns are not the conversation', () => {
  for (const w of ['user', 'Human', 'person', 'me']) assert.equal(chatRole(w), 'person', w);
  for (const w of ['assistant', 'AI', 'agent', 'model', 'Claude', 'aside']) assert.equal(chatRole(w), 'agent', w);
  for (const w of ['system', 'tool', 'function', 'developer', '', null]) assert.equal(chatRole(w), null, String(w));
});

test('times: ISO, epoch ms, epoch seconds (ChatGPT create_time) and clock offsets', () => {
  assert.equal(chatTime(iso(0)), T0);
  assert.equal(chatTime(T0), T0);
  assert.equal(chatTime(T0 / 1000), T0);
  assert.equal(chatTime(String(T0)), T0);
  assert.equal(chatTime('not a time'), null);
  assert.equal(clockOffset('1:05'), 65000);
  assert.equal(clockOffset('01:02:03.5'), 3723500);
  assert.equal(clockOffset('later'), null);
});

test('message text: strings, content parts, ChatGPT parts; tool calls, tool results and images are left out', () => {
  assert.equal(messageText('hi'), 'hi');
  assert.equal(messageText([{ type: 'text', text: 'one' }, { type: 'tool_use', name: 'click', input: { x: 1 } }, { type: 'text', text: 'two' }]), 'one\ntwo');
  assert.equal(messageText([{ type: 'tool_result', content: 'page dump with jane@corp.com' }]), '');
  assert.equal(messageText({ content_type: 'text', parts: ['a', 'b'] }), 'a\nb');
  assert.equal(messageText([{ type: 'image', source: {} }]), '');
  assert.equal(chatText('x'.repeat(CHAT_MAX + 50)).length, CHAT_MAX);
  assert.equal(chatText('  a\r\n\n\n\nb \u0007 '), '  a\r\n\n\n\nb  ');
});

test('public commands keep indentation and mark over-limit text', async () => {
  const { deps, db } = fakeDeps();
  const router = createRouter(deps);
  const call = (cmd, args) => router.handle(req(cmd, args, { agent: 'aside' }));
  await call('start', {});
  const exact = '    x\r\n\n\n\t' + 'x'.repeat(CHAT_MAX - 10);
  assert.equal(exact.length, 100000);
  for (const text of [exact, exact + 'x']) {
    for (const [cmd, args] of [['say', { text }], ['note', { text }], ['chat.import', { messages: [{ role: 'person', text }] }]]) {
      const res = await call(cmd, args);
      assert.ok(res.ok, JSON.stringify(res.error));
      const row = db.steps.get('s5000').at(-1);
      assert.equal(row.kind, cmd === 'note' ? 'note' : 'chat');
      assert.equal(row.text, text === exact ? exact : exact.slice(0, -7) + '… [cut]');
    }
  }
  assert.equal(parseTranscript('User:     code\r\n\n\n\tmore  \n').messages[0].text, '    code\r\n\n\n\tmore  \n');
});

test('parseTranscript: a plain message array (role/text/at)', () => {
  const p = parseTranscript([{ role: 'person', text: 'Send the March invoices', at: iso(0) }, { role: 'agent', text: 'On it', at: iso(5000), kind: 'plan' }]);
  assert.deepEqual(p.messages, [{ role: 'person', text: 'Send the March invoices', at: T0 }, { role: 'agent', text: 'On it', at: T0 + 5000, kind: 'plan' }]);
  assert.equal(p.skipped, 0);
});

test('parseTranscript: OpenAI and Anthropic message lists drop system prompts and tool turns', () => {
  const p = parseTranscript(JSON.stringify({ messages: [
    { role: 'system', content: 'You are a browser agent' },
    { role: 'user', content: 'Reconcile invoices' },
    { role: 'assistant', content: [{ type: 'text', text: 'Opening the sheet' }, { type: 'tool_use', id: 't1', name: 'open', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'secret page text' }] },
    { role: 'tool', content: 'tool output' },
    { role: 'assistant', content: 'Done: 3 reconciled' },
  ] }));
  assert.deepEqual(p.messages.map((m) => [m.role, m.text]), [['person', 'Reconcile invoices'], ['agent', 'Opening the sheet'], ['agent', 'Done: 3 reconciled']]);
  assert.equal(p.skipped, 3);
  assert.doesNotMatch(JSON.stringify(p), /secret page text|tool output|You are a browser agent/);
});

test('parseTranscript: Claude Code JSON Lines (type, message, timestamp), meta and sidechain lines left out', () => {
  const lines = [
    { type: 'summary', summary: 'x' },
    { type: 'user', isMeta: true, message: { role: 'user', content: '<command>' }, timestamp: iso(0) },
    { type: 'user', message: { role: 'user', content: 'Find the invoice' }, timestamp: iso(1000) },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'Searching Gmail' }] }, timestamp: iso(2000) },
    { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: 'sub agent' }, timestamp: iso(2500) },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] }, timestamp: iso(3000) },
  ].map((x) => JSON.stringify(x)).join('\n') + '\nnot json';
  const p = parseTranscript(lines);
  assert.equal(p.format, 'jsonl');
  assert.deepEqual(p.messages, [{ role: 'person', text: 'Find the invoice', at: T0 + 1000 }, { role: 'agent', text: 'Searching Gmail', at: T0 + 2000 }]);
});

test('parseTranscript: a ChatGPT export (mapping, author.role, parts, create_time seconds) in time order', () => {
  const conv = [{ title: 'x', mapping: {
    b: { message: { author: { role: 'assistant' }, content: { content_type: 'text', parts: ['Here you go'] }, create_time: (T0 + 4000) / 1000 } },
    a: { message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['Draft a reply'] }, create_time: T0 / 1000 } },
    s: { message: { author: { role: 'system' }, content: { parts: [''] } } },
    r: { message: null },
  } }];
  const p = parseTranscript(JSON.stringify(conv));
  assert.deepEqual(p.messages, [{ role: 'person', text: 'Draft a reply', at: T0 }, { role: 'agent', text: 'Here you go', at: T0 + 4000 }]);
});

test('parseTranscript: "Speaker: text" lines with absolute or offset times and continuation lines', () => {
  const p = parseTranscript([
    '[2026-12-11 10:00:00] Person: Please send',
    'the three invoices',
    '[00:00:30] Agent: Opened Gmail',
    '**User:** thanks',
    'Notes: not a speaker, so a continuation',
  ].join('\n'));
  assert.equal(p.format, 'text');
  assert.equal(p.messages.length, 3);
  assert.equal(p.messages[0].text, 'Please send\nthe three invoices');
  assert.ok(Number.isFinite(p.messages[0].at));
  assert.deepEqual([p.messages[1].role, p.messages[1].t], ['agent', 30000]);
  assert.equal(p.messages[2].text, 'thanks\nNotes: not a speaker, so a continuation');
});

test('placeMessages: before the start goes to the start, after the end to the end, untimed follows the one before', () => {
  const r = placeMessages([
    { role: 'person', text: 'ask', at: T0 - 60000 },
    { role: 'agent', text: 'plan', t: 2000 },
    { role: 'agent', text: 'untimed' },
    { role: 'agent', text: 'late', at: T0 + 999999 },
  ], { start: T0, end: T0 + 30000 });
  assert.deepEqual(r.rows.map((x) => [x.text, x.ts - T0]), [['ask', 0], ['plan', 2000], ['untimed', 2000], ['late', 30000]]);
  assert.deepEqual([r.before, r.after, r.untimed], [1, 1, 1]);
});

test('chatOf: chat rows only, inside the trim, with intents inferred (person: instruction; the agent\'s last word in a turn: result)', () => {
  const rows = [
    { kind: 'click', ts: T0 + 1, tabId: 1 },
    { kind: 'chat', ts: T0 + 100, role: 'person', text: 'Send invoices' },
    { kind: 'chat', ts: T0 + 200, role: 'agent', text: 'Opening Gmail' },
    { kind: 'chat', ts: T0 + 300, role: 'agent', text: 'Sent 3' },
    { kind: 'chat', ts: T0 + 400, role: 'person', text: 'Also archive them', intent: 'instruction' },
    { kind: 'chat', ts: T0 + 500, role: 'agent', text: 'Archiving', intent: 'action' },
    { kind: 'chat', ts: T0 + 600, role: 'system', text: 'x' },
    { kind: 'chat', ts: T0 + 99999, role: 'agent', text: 'outside the trim' },
  ];
  const chat = chatOf(rows, { from: T0, to: T0 + 1000 });
  assert.deepEqual(chat.map((m) => [m.role, m.intent, m.text]), [
    ['person', 'instruction', 'Send invoices'], ['agent', '', 'Opening Gmail'], ['agent', 'result', 'Sent 3'],
    ['person', 'instruction', 'Also archive them'], ['agent', 'action', 'Archiving']]);
  assert.equal(chat[0].inferred, true);
  assert.equal(chat[3].inferred, undefined);
  const at = chatAt(chat, T0 + 250);
  assert.equal(at.instruction.text, 'Send invoices');
  assert.equal(at.latest.text, 'Opening Gmail');
  assert.equal(chatAt(chat, T0), null);
  assert.deepEqual(Object.values(chatForStep(chat, T0 + 250)).map((m) => m && m.text), ['Send invoices', 'Sent 3']);
  assert.deepEqual(Object.values(chatForStep(chat, T0 + 550)).map((m) => m && m.text), ['Also archive them', null]);
});

test('chatMid is stable for the same message and differs for another', () => {
  assert.equal(chatMid('agent', 1, 'a'), chatMid('agent', 1, 'a'));
  assert.notEqual(chatMid('agent', 1, 'a'), chatMid('person', 1, 'a'));
  assert.notEqual(chatMid('agent', 1, 'a'), chatMid('agent', 2, 'a'));
});

// a two-tab recording with three chat rows
function dump() {
  const tabs = [], chunks = [], steps = [];
  let next = 2;
  const el = (tagName, childNodes = []) => ({ type: 2, id: next++, tagName, attributes: {}, childNodes: childNodes.map((c) => (typeof c === 'string' ? { type: 3, id: next++, textContent: c } : c)) });
  const add = (tabId, url, at) => {
    next = 2;
    const node = { type: 0, id: 1, childNodes: [{ type: 1, id: next++, name: 'html', publicId: '', systemId: '' }, el('html', [el('head'), el('body', [el('h1', ['Hello'])])])] };
    tabs.push({ tabId, url, title: 'T' + tabId });
    chunks.push({ tabId, events: [{ type: 4, timestamp: at, data: { href: url, width: 1280, height: 800 } }, { type: 2, timestamp: at + 1, data: { node, initialOffset: { top: 0, left: 0 } } }, { type: 3, timestamp: at + 500, data: { source: 2, type: 2, id: 3, x: 5, y: 5 } }] });
    steps.push({ tabId, ts: at + 500, kind: 'click', verb: 'Clicked', target: 'Go', label: 'Clicked "Go"', url });
  };
  add(1, 'https://a.example/', T0);
  add(2, 'https://b.example/', T0 + 3000);
  steps.push({ tabId: 0, ts: T0, kind: 'chat', role: 'person', text: 'Write to jane@corp.com', src: 'import' });
  steps.push({ tabId: 0, ts: T0 + 1000, kind: 'chat', role: 'agent', intent: 'plan', text: 'Opening A, then B' });
  steps.push({ tabId: 0, ts: T0 + 5000, kind: 'chat', role: 'agent', text: 'Done' });
  return { format: 'afr-session', version: 2, session: { id: 'c1', name: 'Chat', startedAt: T0, endedAt: T0 + 6000 }, tabs, chunks, steps };
}

test('buildSession keeps chat out of steps and lists it as model.chat; the indexed overview does the same', () => {
  const m = buildSession(dump());
  assert.ok(m.steps.length > 0);
  assert.ok(m.steps.every((s) => s.kind !== 'chat'), 'no chat in steps');
  assert.deepEqual(m.chat.map((c) => [c.role, c.intent, c.text]), [['person', 'instruction', 'Write to jane@corp.com'], ['agent', 'plan', 'Opening A, then B'], ['agent', 'result', 'Done']]);
  assert.ok(m.act.every((a) => a.tabId !== 0), 'chat is not activity');
  const d = dump();
  const ov = buildReplayOverview({ session: d.session, start: T0, end: T0 + 6000, pages: [{ tabId: 1, t0: T0, t1: T0 + 6000, firstFull: T0 + 1 }, { tabId: 2, t0: T0 + 3000, t1: T0 + 6000, firstFull: T0 + 3001 }] }, d.tabs, d.steps);
  assert.equal(ov.chat.length, 3);
  assert.ok(ov.steps.every((s) => s.kind !== 'chat'));
});

test('media timeline: a conversation lane after every tab lane and a redacted conversation list; none without chat', () => {
  const m = buildSession(dump());
  const tl = buildMediaTimeline(m, {});
  const conv = tl.lanes.at(-1);
  assert.deepEqual([conv.kind, conv.lane, conv.tabId, conv.viewable, conv.inCut, conv.messages], ['conversation', 3, null, false, false, 3]);
  assert.deepEqual(tl.lanes.slice(0, 2).map((l) => l.tabId), [1, 2], 'tab lanes keep their numbers');
  const R = { text: (s) => String(s).replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]') };
  const pub = publicTimeline(tl, { R });
  assert.deepEqual(pub.conversation, [
    { t: 0, lane: 3, role: 'person', kind: 'instruction', inferred: true, text: 'Write to [email]' },
    { t: 1000, lane: 3, role: 'agent', kind: 'plan', inferred: false, text: 'Opening A, then B' },
    { t: tl.durationMs, lane: 3, role: 'agent', kind: 'result', inferred: true, text: 'Done' },
  ]);
  assert.equal(pub.lanes.at(-1).site, 'Conversation');
  assert.doesNotMatch(JSON.stringify(pub), /jane@corp|tabId|"message"/);
  const none = buildSession({ ...dump(), steps: dump().steps.filter((s) => s.kind !== 'chat') });
  const pub2 = publicTimeline(buildMediaTimeline(none, {}), { R });
  assert.equal(pub2.conversation, undefined);
  assert.ok(pub2.lanes.every((l) => l.kind !== 'conversation'));
});

test('agent reads: stepSummary and the redacted session file carry role and intent, with text blurred', () => {
  const R = { text: (s) => String(s).replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]') };
  const row = { tabId: 0, ts: T0 + 10, kind: 'chat', role: 'person', intent: 'instruction', text: 'Mail jane@corp.com', agent: '', src: 'import', mid: 'x' };
  assert.deepEqual(stepSummary(row, R, T0), { ts: T0 + 10, t: 10, tabId: null, kind: 'chat', role: 'person', text: 'Mail [email]', intent: 'instruction' });
  const out = projectDump({ session: { id: 'c1', startedAt: T0 }, tabs: [], chunks: [], steps: [row, { ...row, role: 'robot', intent: 'evil', src: 'x' }] }, { R });
  assert.deepEqual(out.steps.map((s) => [s.kind, s.role, s.intent, s.text, s.src]), [['chat', 'person', 'instruction', 'Mail [email]', 'import'], ['chat', 'agent', undefined, 'Mail [email]', 'post']]);
  assert.doesNotMatch(JSON.stringify(out), /jane@corp|"mid"/);
});

test('only a local Studio reveal reads originals, never a shared model, hidden chat or portable file', () => {
  const row = { kind: 'chat', ts: T0, tabId: 0, role: 'agent', src: 'claude', task: 1, text: 'original words', maskedText: '[typed]' };
  const dump = { session: { id: 'c1', startedAt: T0 }, steps: [row, { ...row, kind: 'note' }], tabs: [], chunks: [] };
  const R = { text: s => s };
  for (const s of dump.steps) assert.equal(stepSummary(s, R, T0).text, '[typed]');
  for (const view of [portableDump(dump), projectDump(dump, { R }), buildSession(dump)]) {
    assert.doesNotMatch(JSON.stringify(view), /original words|maskedText/);
  }
  const model = buildSession(dump, { studio: true });
  assert.doesNotMatch(JSON.stringify(model), /original words/);
  assert.equal(studioWords(model.chat[0], true).text, '[typed]');
  assert.equal(studioWords(model.chat[0], false).text, row.text);
  assert.equal(studioWords(model.raw.steps[1], false).text, row.text);
  const hidden = buildSession({ ...dump, session: { ...dump.session, chatHidden: true } }, { studio: true });
  assert.equal(studioWords(hidden.chat[0], false).text, '[hidden]');
  assert.equal(row.text, 'original words');
});

// The recorder's own way: what was typed, into a field with these words, becomes tags, and a message is stored beside its copy
// without them.
function copyOf(text, ...typed) {
  const D = globalThis.ABX.detect, key = D.newTypedKey(), h = new Set(typed.flatMap(([value, asks]) => D.typedSecrets(value, asks).flatMap(s => D.typedHashes(key, s))));
  const long = D.redactLongTyped(text, { key, h, stored: true });
  return D.findAll(long, { names: false, typed: { key, h, stored: true } }).filter(m => m.kind === 'typed').reverse().reduce((t, m) => t.slice(0, m.start) + '[typed]' + t.slice(m.end), long);
}
const two = { typed: { v: 2, h: [] } };
test('without blur ordinary typed words, a colour and an @name are readable again, what may be a secret is not', () => {
  const back = (text, ...typed) => { const masked = copyOf(text, ...typed); assert.match(masked, /\[typed\]/, text); return readableCopy(text, masked, two); };
  for (const [text, ...typed] of [
    ['Write a script for the first one', ['Script', 'Card title']],
    ['Then record the voice for the first film, and stop', ['Record the voice for the first film', 'Card title']],
    ["We don't edit it. Mark the script as done", ["Don't edit it", 'Card title'], ['script', 'Card title']],
    ['Use #F26A1B for the bar and #0b7a3e for text', ['#F26A1B', 'Colour'], ['0b7a3e', 'Colour']],
    ['The channel is @fieldnote-m9t now', ['@fieldnote-m9t', 'Handle']],
    ['A script in #F26A1B for @fieldnote-m9t', ['Script', 'Card title'], ['#F26A1B', 'Colour'], ['@fieldnote-m9t', 'Handle']],
  ]) assert.equal(back(text, ...typed), text);
  const PHRASE = 'pebble orchard violin canyon ribbon saddle walnut ember falcon tundra mosaic quartz', WORDS = 'coffee river stone paper window garden music winter bridge summer orange market';
  for (const [text, hidden, ...typed] of [
    ['I entered mybluecat there', ['mybluecat'], ['mybluecat', 'Security answer / secret']],
    ['I entered QXFKPLMT there', ['QXFKPLMT'], ['QXFKPLMT', 'Reference']],
    ['I entered 482913 there, not #482913', ['482913'], ['482913', 'Reference']],
    ['I entered F26A1B there', ['F26A1B'], ['F26A1B', 'Reference']],
    [`I typed ${PHRASE} there`, PHRASE.split(' '), [PHRASE, 'Notes']],
    [`I typed ${WORDS} there`, WORDS.split(' '), [WORDS, 'Notes']],
    [`I typed ${WORDS.replaceAll(' ', ', ')} there`, WORDS.split(' '), ...WORDS.split(' ').map(w => [w, 'Secret word'])],
    [WORDS.split(' ').map((w, i) => `${i + 1}. ${w}`).join('\n'), WORDS.split(' '), ...WORDS.split(' ').map(w => [w, 'Secret word'])],
    [`The first four are ${WORDS.split(' ').slice(0, 4).join(' ')}`, WORDS.split(' ').slice(0, 4), ...WORDS.split(' ').map(w => [w, 'Secret word'])],
    [WORDS.split(' ').map((w, i) => `I typed ${w} into field ${i + 1}.`).join(' '), WORDS.split(' '), ...WORDS.split(' ').map(w => [w, 'Secret word'])],
    ['Then word 3 is coffee', ['coffee'], ['coffee', 'Secret word']],
    ['For the recovery I started with coffee', ['coffee'], ['coffee', 'Secret word']],
  ]) { const out = back(text, ...typed); for (const word of hidden) assert.ok(!new RegExp('(?<![a-z])' + word + '(?![a-z])', 'i').test(out), word + ' in: ' + out); }
  // near a word that names a secret (the copies as the recorder could store them)
  for (const masked of ['The password: [typed]', 'The code for the door is "[typed]"', 'Remember that [typed] is the password', 'Das Passwort ist [typed]', 'My PIN was [typed], I think',
    'I entered [typed] into the secret answer field', 'I typed [typed] in the Security answer field', 'I used [typed] for the password hint', 'Filled in [typed] (secret answer)', '[typed] → password',
    'Password:\n[typed]', '- Password:\n- [typed]', 'The password for the shared drive of the whole team is [typed]', 'Password reset. New one: [typed]', 'The answer to the security question is [typed]',
    'Use [typed] to unlock it', 'Backup word: [typed]', 'Verification word [typed]', 'La contraseña es [typed]', 'Mot de passe : [typed]'])
    assert.equal(readableCopy(masked.replace('[typed]', 'coffee'), masked, two), masked);
  // the word inside the piece, words put together like a password, a given name, a code after "@"
  for (const [masked, typed] of [['I wrote [typed] there', 'The door code is orange'], ['I wrote [typed] there', 'coffee-river'], ['I wrote [typed] there', 'Coffee!River'], ['I wrote [typed] there', 'CoFFee'], ['I wrote [typed] there', 'coffee_river'], ['Booking #[typed] came', 'A1B2C3'],
    ['Hello @[typed]', 'Tr0ub4dor'], ['Hello @[typed]', 'Passw0rd1'], ['Hello @[typed]', 'Summer2024'], ['Hello @[typed]', 'coffee-kx9mv2'], ['Hello (@[typed])', 'QX7F3K'], ['Hello $$@[typed]', 'fieldnote'], ['Password: @[typed]', 'fieldnote-m9t']])
    assert.equal(readableCopy(masked.replace('[typed]', typed), masked, two), masked, typed);
  for (const typed of ['fieldnote-m9t', 'coffee_ads24', 'Fieldnote', 'coffee.river']) assert.equal(readableCopy(`Hello @${typed}!`, 'Hello @[typed]!', two), `Hello @${typed}!`);
  // a phrase told in two messages, when any text of the recording names it
  const parts = [WORDS.split(' ').slice(0, 3), WORDS.split(' ').slice(3, 6)].map((w, i) => ({ kind: 'chat', ts: T0 + i, tabId: 0, role: 'agent', src: 'claude', task: 1, text: 'Entered ' + w.join(' then after that '), maskedText: 'Entered ' + w.map(() => '[typed]').join(' then after that ') }));
  const told = (first) => ({ session: { id: 'c1', startedAt: T0, ...two }, tabs: [], chunks: [], steps: [{ kind: 'chat', ts: T0 - 1, tabId: 0, role: 'person', src: 'claude', task: 1, text: first }, ...parts] });
  for (const [first, hidden] of [['Type my recovery phrase', true], ['Open my wallet', true], ['Here is the private key', true], ['Fill in the page', false]]) {
    assert.equal(/coffee|garden|river/.test(JSON.stringify(asSaid(told(first)).steps)), !hidden, first);
    assert.equal(/coffee|garden|river/.test(saidModel(buildSession(told(first), { studio: true })).chat.map(m => m.text).join()), !hidden, first);
  }
  assert.equal(readableCopy('Our token #A1B2C3 and the key @fieldnote-m9t', 'Our token #[typed] and the key @[typed]', two), 'Our token #[typed] and the key @[typed]');
  // without the word list, or when the copy does not fit, nothing comes back
  const { commonWords } = globalThis.ABX;
  try { globalThis.ABX.commonWords = undefined; assert.equal(readableCopy('a script here', 'a [typed] here', two), 'a [typed] here'); } finally { globalThis.ABX.commonWords = commonWords; }
  assert.equal(readableCopy('I wrote to dana@QX7F3K', 'I wrote to dana@[typed]', two), 'I wrote to dana@[typed]');
  assert.equal(readableCopy('another script', 'does not fit [typed]', two), 'does not fit [typed]');
  assert.equal(readableCopy('a script here', 'a [typed] here', { typed: { v: 3 } }), 'a [typed] here');
  const many = 'script then window, '.repeat(5000), t0 = performance.now();
  readableCopy(many, many.replaceAll('script', '[typed]').replaceAll('window', '[typed]'), two);
  assert.ok(performance.now() - t0 < 1000);
});

test('what an agent reads and a blurred export keep ordinary typed words covered', async () => {
  const text = 'Write a script for the first one', maskedText = 'Write a [typed] for the first one';
  const row = { kind: 'chat', ts: T0, tabId: 0, role: 'agent', src: 'claude', task: 1, text, maskedText };
  const dump = { session: { id: 'c1', startedAt: T0, endedAt: T0 + 1000, ...two, agents: [{ id: 1, title: text, maskedTitle: maskedText, inputs: [{ text, maskedText }] }] }, steps: [row], tabs: [], chunks: [] };
  const plain = { text: (t) => t, url: (u) => u };
  assert.equal(stepSummary(row, plain, T0).text, maskedText, 'show');
  const model = buildSession(dump, { studio: true });
  assert.equal(model.chat[0].text, maskedText, 'a blurred export reads this copy');
  assert.equal(saidModel(model).chat[0].text, text, 'one without blur reads this one');
  assert.deepEqual([asSaid(dump).steps[0].text, asSaid(dump).session.agents[0].title, asSaid(dump).session.agents[0].inputs[0].text], [text, text, text]);
  assert.doesNotMatch(JSON.stringify(portableDump(dump)), /script/, 'a copy that leaves the browser keeps the covered words');
});

test('without blur an export has the words as they were said, and still no code that was typed', () => {
  const text = 'Snowdon is 1,085 m high. Recovery key: 7F3K-92QD', maskedText = '[typed] is [typed] m high. Recovery key: [typed]';
  const said = 'Snowdon is 1,085 m high. Recovery key: [typed]';
  const row = { kind: 'chat', ts: T0, tabId: 0, role: 'agent', src: 'claude', task: 1, text, maskedText };
  const dump = { session: { id: 'c1', startedAt: T0, typed: { v: 1, h: [] }, agents: [{ id: 1, title: text, maskedTitle: maskedText, inputs: [{ text, maskedText }] }] }, steps: [row], tabs: [], chunks: [] };
  const out = asSaid(dump), model = saidModel(buildSession(dump, { studio: true }));
  assert.equal(out.steps[0].text, said);
  assert.equal(out.session.agents[0].title, said);
  assert.equal(out.session.agents[0].inputs[0].text, said);
  assert.equal(model.chat[0].text, said);
  assert.doesNotMatch(JSON.stringify([out, model.steps, model.chat, model.said]), /masked|7F3K/);
  assert.equal(row.text, text);
  for (const [t, m, want] of [['use tokens 482913 now', 'use [typed] now', 'use tokens [typed] now'], ['I said QXFKPLMT here', 'I said [typed] here', 'I said [typed] here'], ['Fly in 2026', 'Fly in [typed]', 'Fly in 2026'], ['I used 7F3K-92QD today', 'I used [typed] today', 'I used [typed] today'],
    ['Recovery key: apple river stone', 'Recovery key: [typed]', 'Recovery key: [typed]'], ['another text 482913', 'does not fit [typed]', 'does not fit [typed]'], ['same', undefined, 'same']]) assert.equal(readableCopy(t, m, dump.session), want);
  // a long message whose copy does not fit, because a "+" was decoded in it, is answered at once
  const towns = ['Lisbon', 'Porto', 'Braga', 'Coimbra', 'Aveiro', 'Evora'], long = 'I filled in ' + towns.join(', ') + '. ' + 'Then I read the list, line by line, and compared it, '.repeat(55) + 'with 4+ stars.';
  const copy = towns.reduce((t, town) => t.replace(town, '[typed]'), long).replace('4+ stars', '4  stars'), t0 = performance.now();
  assert.equal(readableCopy(long, copy, dump.session), copy);
  assert.ok(performance.now() - t0 < 1000);
});

test('what was taken out as a typed secret is not put back without blur, whatever it looks like', () => {
  const text = 'I entered QXFKPLMT, mybluecat and dress', maskedText = 'I entered [typed], [typed] and dress';
  const row = { kind: 'chat', ts: T0, tabId: 0, role: 'agent', src: 'claude', task: 1, text, maskedText };
  // the last two came back after a crash without their record; the library received the second of them
  for (const typed of [{ v: 2, h: [] }, undefined, cleanTyped(undefined)]) {
    const dump = { session: { id: 'c1', startedAt: T0, typed, agents: [{ id: 1, title: text, maskedTitle: maskedText, inputs: [{ text, maskedText }] }] }, steps: [row], tabs: [], chunks: [] };
    const out = asSaid(dump), model = saidModel(buildSession(dump, { studio: true }));
    assert.deepEqual([out.steps[0].text, out.session.agents[0].title, out.session.agents[0].inputs[0].text, model.chat[0].text], Array(4).fill(maskedText));
  }
});

test('say: posts a turn to the live recording; person/agent, kind, at; read back redacted', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  await r.handle(req('start', {}, { agent: 'aside' }));
  let res = await r.handle(req('say', { text: 'Reply to sara.ahmed@northwind.io', role: 'person', at: '1970-01-01T00:00:01.000Z' }, { agent: 'aside' }));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.result, { sessionId: 's5000', ts: 5000, t: 0, role: 'person', placedAtStart: true });
  res = await r.handle(req('say', { text: 'Opening Gmail', kind: 'action' }, { agent: 'aside' }));
  assert.deepEqual(res.result, { sessionId: 's5000', ts: 100000, t: 95000, role: 'agent', kind: 'action' });
  const rows = db.steps.get('s5000').filter((s) => s.kind === 'chat');
  assert.deepEqual(rows.map((x) => [x.role, x.intent, x.src, x.live, x.agent]), [['person', undefined, 'post', true, ''], ['agent', 'action', 'post', true, 'aside']]);
  res = await r.handle(req('say', { text: 'x', at: 'whenever' }, { agent: 'aside' }));
  assert.equal(res.error.code, 'bad_request');
  assert.equal(validateRequest(req('say', { text: 'x', role: 'system' })).ok, false);
  assert.equal(validateRequest(req('say', { text: 'x', kind: 'chatter' })).ok, false);
  assert.equal(validateRequest(req('say', { text: 'x'.repeat(600001) })).ok, false);
  await r.handle(req('stop', {}, { agent: 'aside' }));
  db.settings.privateSuggested = false;
  res = await r.handle(req('recording.get', { id: 's5000' }, { agent: 'aside' }));
  const chat = res.result.steps.filter((s) => s.kind === 'chat');
  assert.equal(chat.length, 2);
  assert.match(chat[0].text, /\[email\]/);
  assert.doesNotMatch(JSON.stringify(chat), /sara\.ahmed|northwind/i);
  // after the stop it goes to the end of the caller's latest recording
  res = await r.handle(req('say', { text: 'All done', kind: 'result' }, { agent: 'aside' }));
  assert.deepEqual([res.result.ts, res.result.placedAtEnd], [9000, undefined]);
  assert.equal(db.steps.get('s5000').at(-1).live, false);
});

test('say: an agent message with the words of the plan already there is not stored again; the answer is ok and says so', async () => {
  // the rule itself: only an agent's message, only against a plan, white space aside
  const mac = globalThis.ABX.detect.hmacFor('a2V5LW9mLXRoaXMtcmVjb3JkaW5n');
  const row = (ts, role, text, intent, stored = text) => ({ role, ts, ...(intent ? { intent } : {}), text: stored, ...(role === 'agent' ? { pw: planMark(text, mac) } : {}) });
  const plans = new Map([[planMark('Find the  capital,\nthen the population.', mac), 4000]]);
  const rows = [
    row(5000, 'agent', 'Find the capital, then the population.'),
    row(5100, 'person', 'Find the capital, then the population.'),
    row(5200, 'agent', 'Find the capital, then the population. Done.'),
    row(5300, 'agent', 'A second plan', 'plan'),
    row(5400, 'agent', 'A second plan'),
    row(5500, 'agent', 'Opening the page', 'action'),
    row(5600, 'agent', 'Opening the page'),
  ];
  const out = withoutPlanRepeats(rows, plans);
  assert.deepEqual(out.keep.map((r) => r.ts), [5100, 5200, 5300, 5500, 5600], 'a person may repeat it, other words are kept, and only a plan is guarded');
  assert.deepEqual(out.repeats, [{ ts: 4000 }, { ts: 5300 }]);
  assert.deepEqual(withoutPlanRepeats(rows.slice(0, 1), new Map()).keep.length, 1, 'no plan yet: nothing is left out');
  // masking makes different messages look alike in storage, and the same message look different (a value typed
  // between the two): the words as sent decide, never the stored text
  const seen = new Map([[planMark('Check alice@example.com', mac), 6000], [planMark('Search for Acme Corp first', mac), 6050]]);
  const later = withoutPlanRepeats([
    row(6100, 'agent', 'Check carol@example.com', 'action', 'Check [email]'),
    row(6200, 'agent', 'Check alice@example.com', null, 'Check [email]'),
    row(6300, 'agent', 'Search for Acme Corp first', null, 'Search for [typed] first'),
  ], seen);
  assert.deepEqual([later.keep.map((r) => r.ts), later.repeats], [[6100], [{ ts: 6000 }, { ts: 6050 }]]);
  // the mark is keyed: not the words, different under another recording's key, and absent without a key
  const mark = planMark('Check alice@example.com', mac);
  assert.match(mark, /^[0-9a-f]{24}$/);
  assert.equal(planMark('  Check\n alice@example.com ', mac), mark);
  assert.notEqual(planMark('Check carol@example.com', mac), mark);
  assert.notEqual(planMark('Check alice@example.com', globalThis.ABX.detect.hmacFor('YW5vdGhlci1rZXk')), mark, 'a guess cannot be tested without the recording\'s key');
  assert.deepEqual([planMark('  ', mac), planMark('Check alice@example.com', null)], ['', '']);
  assert.equal(withoutPlanRepeats([{ role: 'agent', ts: 1, text: 'x', pw: '' }, { role: 'agent', ts: 2, text: 'x' }], new Map([['', 5]])).keep.length, 2, 'a row without a mark is never a repeat');

  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  await r.handle(req('start', {}, { agent: 'aside' }));
  const plan = '1. Open Britannica. 2. Read the capital. 3. Report it.';
  let res = await r.handle(req('say', { text: plan, kind: 'plan' }, { agent: 'aside' }));
  assert.deepEqual(res.result, { sessionId: 's5000', ts: 100000, t: 95000, role: 'agent', kind: 'plan' });
  // the live run: the same text again, as a plain reply
  res = await r.handle(req('say', { text: plan }, { agent: 'aside' }));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual({ ...res.result, note: undefined }, { sessionId: 's5000', ts: 100000, t: 95000, role: 'agent', kind: 'plan', already: true, note: undefined });
  assert.match(res.result.note, /already has this plan.*not added again.*Post the plan once/);
  res = await r.handle(req('say', { text: '  ' + plan.replace(/ /g, '  ') + '\n', kind: 'plan' }, { agent: 'aside' }));
  assert.equal(res.result.already, true, 'posted as a plan a second time, spaced differently');
  res = await r.handle(req('say', { text: plan, role: 'person' }, { agent: 'aside' }));
  assert.equal(res.result.already, undefined, 'the person saying the same words is a message of its own');
  res = await r.handle(req('say', { text: 'Opening Britannica', kind: 'action' }, { agent: 'aside' }));
  assert.equal(res.result.already, undefined);
  assert.deepEqual(db.steps.get('s5000').filter((s) => s.kind === 'chat').map((s) => [s.role, s.intent || '', s.text === plan]), [['agent', 'plan', true], ['person', '', true], ['agent', 'action', false]]);
  assert.ok(db.steps.get('s5000').filter((s) => s.kind === 'chat').every((s) => !!s.pw === (s.intent === 'plan')), 'the mark is stored only on a plan');
  // Strict privacy masks the stored text: a different message that looks the same in storage is still kept
  db.mask = (t) => t.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]');
  res = await r.handle(req('say', { text: 'Mail the quote to alice@example.com', kind: 'plan', at: '1970-01-01T00:00:20.000Z' }, { agent: 'aside' }));
  assert.equal(res.result.already, undefined);
  res = await r.handle(req('say', { text: 'Mail the quote to carol@example.com', kind: 'action', at: '1970-01-01T00:00:21.000Z' }, { agent: 'aside' }));
  assert.equal(res.result.already, undefined, 'another address is another message: ' + JSON.stringify(res.result));
  res = await r.handle(req('say', { text: 'Mail the quote to alice@example.com', at: '1970-01-01T00:00:22.000Z' }, { agent: 'aside' }));
  assert.deepEqual([res.result.already, res.result.ts], [true, 20000]);
  assert.deepEqual(db.steps.get('s5000').filter((s) => /Mail the quote/.test(s.text)).map((s) => [s.intent, s.text]), [['plan', 'Mail the quote to [email]'], ['action', 'Mail the quote to [email]']]);
  // a value typed after the plan masks the reply differently from the stored plan: it is the same plan all the same
  db.mask = null;
  res = await r.handle(req('say', { text: 'Search for Acme Corp first', kind: 'plan', at: '1970-01-01T00:00:30.000Z' }, { agent: 'aside' }));
  db.mask = (t) => t.replace('Acme Corp', '[typed]');
  res = await r.handle(req('say', { text: 'Search for Acme Corp first', at: '1970-01-01T00:00:31.000Z' }, { agent: 'aside' }));
  assert.deepEqual([res.result.already, res.result.ts], [true, 30000], JSON.stringify(res.result));
  db.mask = null;
  // an import is the person's own transcript: it is not touched by this rule
  res = await r.handle(req('chat.import', { messages: [{ role: 'agent', text: plan, t: 500 }] }, { agent: 'aside' }));
  assert.equal(res.result.added, 1, JSON.stringify(res));
});

test('say: only the caller\'s own recordings', async () => {
  const { deps } = fakeDeps();
  const r = createRouter(deps);
  await r.handle(req('start', { sessionKey: 'task-a' }, { agent: 'aside' }));
  const res = await r.handle(req('say', { text: 'hi', sessionKey: 'task-b' }, { agent: 'aside' }));
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'not_found');
});

test('chat.import: messages or a transcript; repeated import adds nothing; replace swaps imported messages; limits', async () => {
  const { deps, db } = fakeDeps();
  const r = createRouter(deps);
  await r.handle(req('start', { sessionKey: 'k1' }, { agent: 'aside' }));
  await r.handle(req('stop', { sessionKey: 'k1' }, { agent: 'aside' }));
  const transcript = JSON.stringify([{ role: 'user', content: 'Send it', timestamp: new Date(1000).toISOString() }, { role: 'assistant', content: 'Sent', timestamp: new Date(8000).toISOString() }, { role: 'system', content: 'x' }]);
  let res = await r.handle(req('chat.import', { sessionKey: 'k1', transcript }, { agent: 'aside' }));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.result, { sessionId: 's5000', added: 2, duplicates: 0, removed: 0, skipped: 1, placedAtStart: 1, placedAtEnd: 0, untimed: 0 });
  res = await r.handle(req('chat.import', { sessionKey: 'k1', transcript }, { agent: 'aside' }));
  assert.deepEqual([res.result.added, res.result.duplicates], [0, 2]);
  res = await r.handle(req('chat.import', { sessionKey: 'k1', replace: true, messages: [{ role: 'person', text: 'Only this', t: 100 }] }, { agent: 'aside' }));
  assert.deepEqual([res.result.added, res.result.removed], [1, 2]);
  assert.deepEqual(db.steps.get('s5000').filter((s) => s.kind === 'chat').map((s) => [s.text, s.ts, s.src]), [['Only this', 5100, 'import']]);
  for (const args of [{}, { messages: [{ role: 'person', text: 'a' }], transcript: 'Person: a' }]) assert.equal((await r.handle(req('chat.import', { sessionKey: 'k1', ...args }, { agent: 'aside' }))).error.code, 'bad_request');
  res = await r.handle(req('chat.import', { sessionKey: 'k1', transcript: 'just some words' }, { agent: 'aside' }));
  assert.equal(res.error.code, 'bad_request');
  res = await r.handle(req('chat.import', { sessionKey: 'k1', messages: [{ role: 'person', text: 'a', at: 'nope' }] }, { agent: 'aside' }));
  assert.match(res.error.message, /messages\[0\]\.at/);
  assert.equal(validateRequest(req('chat.import', { messages: Array.from({ length: 501 }, () => ({ role: 'person', text: 'a' })) })).ok, false);
  assert.equal(validateRequest(req('chat.import', { messages: [{ role: 'person', text: 'a', extra: 1 }] })).ok, false);
});

test('say and chat-import on the CLI, MCP and agent-page surfaces', () => {
  assert.deepEqual(toRequest(['say', 'Opening', 'Gmail', '--kind', 'action']).args, { text: 'Opening Gmail', kind: 'action' });
  assert.deepEqual(toRequest(['say', 'Send', 'it', '--role', 'person', '--at', '2026-12-11T10:00:00Z']).args, { text: 'Send it', role: 'person', at: '2026-12-11T10:00:00Z' });
  const imp = toRequest(['chat-import', 's1', '--file', 'chat.jsonl', '--replace']);
  assert.deepEqual([imp.cmd, imp.args, imp.client.file], ['chat.import', { id: 's1', replace: true }, 'chat.jsonl']);
  assert.throws(() => toRequest(['chat-import', '--file', 'a.json', '--transcript', 'x']), /one of them/);
  const tools = toolList();
  assert.ok(tools.some((t) => t.name === 'offview_say' && t.inputSchema.required.includes('text')));
  assert.ok(tools.find((t) => t.name === 'offview_chat_import').inputSchema.properties.messages);
  assert.deepEqual(coerceArgs('say', { text: 'hi', role: 'person', key: 'x' }), { text: 'hi', role: 'person', key: 'x' });
});

test('parseTranscript: a system or tool line in a text transcript ends the message before it and is left out', () => {
  const p = parseTranscript(['Person: send it', 'Tool: {"page": "jane@corp.com secret"}', 'more tool output', 'System: you are an agent', 'Agent: sent', 'Developer: hidden'].join('\n'));
  assert.deepEqual(p.messages.map((m) => [m.role, m.text]), [['person', 'send it'], ['agent', 'sent']]);
  assert.equal(p.skipped, 3);
  assert.doesNotMatch(JSON.stringify(p.messages), /secret|tool output|you are an agent|hidden/);
});

test('SDK importChat: parts of at most 500 messages; an untimed message keeps the time of the one before across a part boundary', async () => {
  const offview = new Offview({ dir: '/nonexistent' });
  const calls = [];
  offview.call = async (cmd, args) => { calls.push({ cmd, args }); return { sessionId: 's1', added: args.messages.length }; };
  const msgs = Array.from({ length: 501 }, (_, i) => ({ role: i % 2 ? 'agent' : 'person', text: 'm' + i, ...(i === 500 ? {} : { t: i * 100 }) }));
  const r = await offview.importChat(msgs, { replace: true, sessionKey: 'k' });
  assert.deepEqual(calls.map((c) => c.args.messages.length), [500, 1]);
  assert.equal(calls[0].args.replace, true);
  assert.equal(calls[1].args.replace, undefined);
  assert.equal(calls[1].args.id, 's1');
  assert.deepEqual(calls[1].args.messages[0], { role: 'person', text: 'm500', t: 49900 });
  assert.deepEqual([r.added, r.parts, r.untimed], [501, 2, 1]);
});

test('SDK importChat: a refused later part says what the earlier parts stored', async () => {
  const { OffviewError } = await import('../agent/client.mjs');
  const offview = new Offview({ dir: '/nonexistent' });
  let n = 0;
  offview.call = async (cmd, args) => { if (n++) throw Object.assign(new OffviewError('conflict', 'This recording can keep 5000 messages; these would pass that, so none of them was added.'), { sent: true }); return { sessionId: 's1', added: args.messages.length }; };
  const msgs = Array.from({ length: 600 }, (_, i) => ({ role: 'agent', text: 'm' + i, t: i }));
  await assert.rejects(offview.importChat(msgs), (e) => /Part 2 of 2 was not stored \(conflict: .* The part before it is stored: 500 added\./.test(e.message) && e.partial.added === 500 && e.code === 'conflict');
});

test('SDK importChat: a later part that got no answer is not called refused', async () => {
  const { OffviewError } = await import('../agent/client.mjs');
  const offview = new Offview({ dir: '/nonexistent' });
  let n = 0;
  offview.call = async (cmd, args) => { if (n++) throw Object.assign(new OffviewError('timeout', 'Offview did not answer in time.'), { sent: true }); return { sessionId: 's1', added: args.messages.length }; };
  const msgs = Array.from({ length: 600 }, (_, i) => ({ role: 'agent', text: 'm' + i, t: i }));
  await assert.rejects(offview.importChat(msgs), (e) => /Part 2 of 2 may or may not be stored/.test(e.message) && e.code === 'timeout');
  n = 0;
  offview.call = async (cmd, args) => { if (n++) throw Object.assign(new OffviewError('disabled', 'Agent control is off.'), { sent: true }); return { sessionId: 's1', added: args.messages.length }; };
  await assert.rejects(offview.importChat(msgs), (e) => /Part 2 of 2 was not stored \(disabled: Agent control is off\.\)/.test(e.message) && !/may or may not/.test(e.message));
  n = 0;
  offview.call = async (cmd, args) => { if (n++) throw Object.assign(new OffviewError('unavailable', 'The Offview bridge is busy'), { sent: false }); return { sessionId: 's1', added: args.messages.length }; };
  await assert.rejects(offview.importChat(msgs), (e) => /Part 2 of 2 was not stored \(unavailable: The Offview bridge is busy\)/.test(e.message));
});

test('SDK importChat: a one-part import that failed after reaching Offview may be stored; a refusal is passed on as it is', async () => {
  const { OffviewError } = await import('../agent/client.mjs');
  const offview = new Offview({ dir: '/nonexistent' });
  const msgs = [{ role: 'person', text: 'hi', t: 0 }];
  offview.call = async () => { throw Object.assign(new OffviewError('internal', 'The session row could not be written.'), { sent: true }); };
  await assert.rejects(offview.importChat(msgs), (e) => e.message === 'The import may or may not be stored; running the import again adds nothing twice (internal: The session row could not be written.)' && e.code === 'internal');
  offview.call = async () => { throw Object.assign(new OffviewError('conflict', 'Too many.'), { sent: true }); };
  await assert.rejects(offview.importChat(msgs), (e) => e.message === 'Too many.' && e.code === 'conflict');
  offview.call = async () => { throw new OffviewError('unavailable', 'Offview is not reachable'); };
  await assert.rejects(offview.importChat(msgs), (e) => e.message === 'Offview is not reachable');
  offview.call = async () => { throw Object.assign(new OffviewError('unavailable', 'The connection to Offview closed before an answer'), { sent: true }); };
  await assert.rejects(offview.importChat(msgs), (e) => /^The import may or may not be stored.*closed before an answer/.test(e.message));
});

test('SDK call: an error after the command went out is marked sent', { timeout: 30000 }, async () => {
  if (process.platform === 'win32') return;
  const net = await import('node:net');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { ensureToken, endpoint, readToken } = await import('../agent/paths.mjs');
  const { lineDecoder, mac } = await import('../agent/wire.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsent-'));
  ensureToken(dir);
  const token = readToken(dir);
  let busy = false;
  const srv = net.createServer((s) => {
    s.write(JSON.stringify({ type: 'challenge', v: 1, nonce: 'n'.repeat(32) }) + '\n');
    s.on('data', lineDecoder((l) => {
      const m = JSON.parse(l);
      if (m.type === 'auth') s.write(JSON.stringify({ type: 'ready', mac: mac(token, 'blackbox-host', m.cnonce) }) + '\n');
      else if (m.type === 'req' && busy) s.write(JSON.stringify({ type: 'res', id: m.id, res: { v: 1, ok: false, error: { code: 'unavailable', message: 'The Offview bridge is busy', forwarded: false } } }) + '\n');
      else if (m.type === 'req') s.destroy();
    }));
  });
  await new Promise((r) => srv.listen(endpoint(dir), r));
  try {
    await assert.rejects(new Offview({ dir }).call('status'), (e) => e.code === 'unavailable' && e.sent === true);
    busy = true;
    await assert.rejects(new Offview({ dir }).importChat([{ role: 'person', text: 'hi', t: 0 }]), (e) => e.code === 'unavailable' && e.sent === false && e.message === 'The Offview bridge is busy');
    srv.close();
    await assert.rejects(new Offview({ dir }).call('status'), (e) => e.code === 'unavailable' && !e.sent);
  } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('SOP: steps under what was asked, with the plan and the result, blurred; chat:false leaves it out', async () => {
  const { buildSopMarkdown } = await import('../extension/core/sop.js');
  const D = globalThis.ABX.detect;
  const m = buildSession(dump());
  const md = buildSopMarkdown(m, { blur: true, detect: D, opts: {} });
  assert.match(md, /> \*\*Asked:\*\* Write to \\\[email\\\]\n>\n> \*\*Plan:\*\* Opening A, then B\n\n/);
  assert.ok(!md.includes('jane@corp.com'));
  assert.ok(md.indexOf('**Asked:**') < md.indexOf('1. '), 'the request before the first step');
  assert.ok(md.indexOf('> **Result:** Done') > md.lastIndexOf('Clicked'), 'the result after the last step');
  const plain = buildSopMarkdown(m, { blur: true, detect: D, opts: {}, chat: false });
  assert.ok(!/\*\*(Asked|Plan|Result):\*\*/.test(plain));
  assert.equal(plain.match(/^\d+\. /gm).length, md.match(/^\d+\. /gm).length, 'the same steps either way');
});

test('clampChat: a message before the first page or after the last sits at that edge', async () => {
  const { clampChat } = await import('../extension/core/conversation.js');
  const c = clampChat([{ ts: 5 }, { ts: 20 }, { ts: 99 }], 10, 50);
  assert.deepEqual(c.map((m) => m.ts), [10, 20, 50]);
  assert.deepEqual(clampChat([], 0, 1), []);
});

test('Studio pane helpers: the source chip and the steps folded under each message', async () => {
  const { chatSource, stepsUnder } = await import('../extension/viewer-chat.js');
  assert.equal(chatSource([{ src: 'post' }, { src: 'aside' }]), 'Aside task');
  assert.equal(chatSource([{ src: 'import' }, { src: 'import' }]), 'Imported');
  assert.equal(chatSource([{ src: 'post', agent: 'claude' }, { src: 'post' }]), 'claude');
  assert.equal(chatSource([{ src: 'post' }]), '');
  assert.equal(chatSource([{ src: 'post', agent: 'offview' }, { src: 'post', agent: 'offview' }]), '', 'the command\'s own name is not a source worth a chip');
  const steps = [{ ts: 1, kind: 'click' }, { ts: 2, kind: 'focus' }, { ts: 3, kind: 'input' }, { ts: 6, kind: 'click' }, { ts: 9, kind: 'nav' }];
  const chat = [{ ts: 0 }, { ts: 5 }];
  assert.deepEqual(stepsUnder(steps, chat, 0), [0, 2], 'up to the next message, tab focus left out');
  assert.deepEqual(stepsUnder(steps, chat, 1), [3, 4], 'the last message keeps the rest');
});

test('a posted answer shows its Markdown as style or plain words, never as asterisks', async () => {
  const { saidHtml, saidText } = await import('../extension/core/aside-display.js');
  const esc = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const answer = { role: 'agent', intent: 'result', src: 'post', text: '**Ben Nevis is the highest**, at 1,345 m. See [the page](https://en.wikipedia.org/wiki/Ben_Nevis) and run `offview show`. 2 * 3 * 4 < 30.' };
  assert.equal(saidHtml(answer, esc), '<span class="aside-strong">Ben Nevis is the highest</span>, at 1,345 m. See <span class="aside-link">the page</span> and run <span class="aside-code">offview show</span>. 2 * 3 * 4 &lt; 30.');
  assert.equal(saidText(answer), 'Ben Nevis is the highest, at 1,345 m. See the page and run offview show. 2 * 3 * 4 < 30.');
  // the caller's escape, which is also where blur happens, gets the whole visible message first and then each piece
  const seen = [];
  saidHtml(answer, t => { seen.push(t); return ''; });
  assert.deepEqual(seen, [saidText(answer), '', 'Ben Nevis is the highest', ', at 1,345 m. See ', 'the page', ' and run ', 'offview show', '. 2 * 3 * 4 < 30.']);
  // a mark inside a mark, and a path, which this leaves to the reader's own blur
  assert.equal(saidText({ role: 'agent', text: '**Saved [the report](file.md)** in /home/u/out' }), 'Saved the report in /home/u/out');
  // a person's words, a command and its output are shown exactly as written
  for (const m of [{ role: 'person', text: 'Use **two** stars and `ticks`' }, { role: 'agent', intent: 'command', text: 'echo **x** `y`' }, { role: 'agent', intent: 'output', text: '**x**' }]) {
    assert.equal(saidHtml(m, esc), m.text);
    assert.equal(saidText(m), m.text);
  }
  assert.equal(saidHtml({ role: 'agent' }, esc), '');
});

test('style never costs protection: blur and folder hiding read the whole visible message, across where a style starts or ends', async () => {
  const { asideHtml, saidHtml, saidText, hideHome } = await import('../extension/core/aside-display.js');
  const { redactHtml } = await import('../extension/ui/mask.js');
  const { blurOptions } = await import('../extension/core/studio-sop.js');
  const opts = blurOptions({ blur: { enabled: true, names: true, amounts: false, terms: [] } }, {});
  const blur = t => redactHtml(hideHome(t), opts, 'abx-redact');
  // a number beside its bold label: a posted chat, and an Aside or coding chat through its own renderer
  const phone = { role: 'agent', intent: 'result', text: '**Phone:** 5550100' };
  for (const html of [saidHtml(phone, blur), asideHtml({ ...phone, src: 'aside' }, blur)]) {
    assert.ok(!html.includes('5550100') && !html.includes('**'), html);
    assert.equal(html, blur('Phone: 5550100'), 'where the pieces would show more than the whole text, the whole text is what is shown');
  }
  // a path with a bold folder in it, in a posted chat: hidden as one path, as before
  const report = { role: 'agent', intent: 'result', src: 'post', text: 'The report is in /home/fixture/**sample-report**/trial.txt' };
  assert.equal(saidHtml(report, blur), 'The report is in [local file]');
  assert.equal(blur(saidText(report)), 'The report is in [local file]');
  assert.equal(saidHtml({ role: 'agent', text: '**Phone:** 5550100' }, blur), 'Phone: <span class="abx-redact" data-kind="phone" role="img" aria-label="hidden phone">•••••••</span>');
  // where style changes nothing that is hidden, it is kept, with the hidden part still hidden inside it
  const mail = saidHtml({ role: 'agent', text: 'Write to **jordan@example.com** today' }, blur);
  assert.match(mail, /^Write to <span class="aside-strong"><span class="abx-redact" data-kind="email"[^>]*>•+<\/span><\/span> today$/);
});

test('SOP: the result is the last answer before the next instruction, even with no step after it', async () => {
  const { buildSopMarkdown } = await import('../extension/core/sop.js');
  const d = dump();
  d.steps = d.steps.filter((s) => s.kind !== 'chat');
  d.steps.push({ tabId: 0, ts: T0, kind: 'chat', role: 'person', text: 'Do A' });
  d.steps.push({ tabId: 0, ts: T0 + 600, kind: 'chat', role: 'agent', intent: 'result', text: 'A half done' });
  d.steps.push({ tabId: 0, ts: T0 + 2000, kind: 'chat', role: 'agent', intent: 'result', text: 'A finished' });
  d.steps.push({ tabId: 0, ts: T0 + 2500, kind: 'chat', role: 'person', text: 'Now B' });
  d.steps.push({ tabId: 0, ts: T0 + 5500, kind: 'chat', role: 'agent', text: 'B done' });
  d.steps.push({ tabId: 0, ts: T0 + 5800, kind: 'chat', role: 'agent', text: 'All done, final answer' });
  const md = buildSopMarkdown(buildSession(d), {});
  assert.match(md, /\*\*Result:\*\* A finished/);
  assert.ok(!md.includes('A half done'));
  assert.match(md, /\*\*Result:\*\* All done, final answer/);
  assert.ok(md.indexOf('A finished') < md.indexOf('Now B'));
});

test('video panel: the closing messages show from the last step on, before the end the frames never reach', async () => {
  const { railTail, railTime } = await import('../extension/stage/chat-rail.js');
  const { chatAt } = await import('../extension/core/conversation.js');
  const m = buildSession(dump());
  const tail = railTail(m);
  assert.ok(tail <= m.end - 1000 && tail >= m.start);
  const last = m.chat.at(-1);
  m.chat.push({ ...last, ts: m.end, text: 'Final answer held at the end' });
  const lastFrame = m.end - 133;
  assert.notEqual(chatAt(m.chat, lastFrame).latest.text, 'Final answer held at the end', 'the last frame alone would miss it');
  assert.equal(chatAt(m.chat, railTime(m, tail, lastFrame)).latest.text, 'Final answer held at the end');
  assert.equal(railTime(m, tail, tail - 1), tail - 1, 'earlier frames keep their own time');
});

test('video panel: the closing stretch comes from the frames the export draws, not from the last step', async () => {
  const { railTailFromPlan, railTail, railTime } = await import('../extension/stage/chat-rail.js');
  const { chatAt } = await import('../extension/core/conversation.js');
  const dt = 1000 / 30 * 4;
  // idle skipped: frames stop near a click at 20 s; an answer at 22 s, an agent marker at 25 s, the recording runs to 60 s
  const plan = { dt, scenes: [{ spans: [{ from: 0, frames: 60 }] }, { spans: [{ from: 18000, frames: 26 }] }] };
  const model = { start: 0, end: 60000, steps: [{ ts: 20000, kind: 'click' }, { ts: 25000, kind: 'marker' }], chat: [{ ts: 0, role: 'person', text: 'Go' }, { ts: 22000, role: 'agent', text: 'Done' }] };
  const lastFrame = 18000 + 25 * dt;
  const tail = railTailFromPlan(plan);
  assert.ok(tail >= 18000 && tail < lastFrame, String(tail));
  assert.equal(chatAt(model.chat, railTime(model, tail, lastFrame)).latest.text, 'Done', 'drawn in the last frames');
  assert.equal(chatAt(model.chat, railTime(model, tail, 7000)).latest.text, 'Go', 'not before the closing stretch (the last span, shorter than it)');
  assert.ok(railTail(model) > lastFrame, 'the step-based fallback would have missed it');
  assert.equal(railTailFromPlan({ dt, scenes: [] }), null);
});
