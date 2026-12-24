import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/words.js';
import '../extension/shared/detect.js';
import '../extension/shared/sanitize.js';
import { hideInOutput, inflate, deflate } from '../extension/core/terminal.js';
import { ownerExports } from '../extension/agent/owner-render.js';

const { createPasswords, hideMarks, hideMarksIn, mayHoldMarks, validMark } = globalThis.ABX.sanitize;
const H = '••••••••';
const key = globalThis.ABX.detect.newTypedKey();

function typed(value, { site = [], later = 60000 } = {}) {
  let t = 0;
  const p = createPasswords({ now: () => t }), field = { value: '', isConnected: true };
  p.site(new Set(site));
  p.watch(field);
  for (let i = 1; i <= value.length; i++) { field.value = value.slice(0, i); p.read(); }
  t = later;
  return { p, field, type(v) { field.value = v; p.read(); } };
}
// the page that has the password and a page that only has its mark come to the same answer
function hides(value, text, want, { before = '', site } = {}) {
  const { p } = typed(value, { site });
  assert.equal(p.hide(text, before), want, 'the page: ' + value + ' in ' + text);
  assert.equal(hideMarks(text, p.marksFor(key), key, before), want, 'by its mark: ' + value + ' in ' + text);
}

test('an unusual password is hidden wherever it stands, in any encoding', () => {
  hides('Hunter2!x', 'Your password is Hunter2!x.', 'Your password is ' + H + '.');
  hides('Hunter2!x', 'xHunter2!xy', 'x' + H + 'y');
  hides('correct horse battery', 'say correct horse battery now', 'say ' + H + ' now');
  hides('p@ss w"rd9', '{"password":"p@ss w\\"rd9"}', '{"password":"' + H + '"}');
  hides('p@ss/w&rd9', 'https://x.test/?p=p%40ss%2Fw%26rd9&q=1', 'https://x.test/?p=%E2%80%A2&q=1');
  hides('Vq7!a&Kite', 'Vq7!a&amp;Kite', H);
});

test('one of four to seven characters is hidden only as a word of its own', () => {
  hides('zq7x', 'it is zq7x now', 'it is ' + H + ' now');
  hides('zq7x', 'part azq7xb', 'part azq7xb');
});

test('an ordinary word or a short number is hidden only where the text names a password', () => {
  hides('summer', 'A summer sale. Your password is summer!', 'A summer sale. Your password is ' + H + '!');
  hides('summer', 'summer', 'summer');
  hides('summer', 'summer', H, { before: 'Password: ' });
  hides('summer', 'summer', H, { before: 'Password ' });
  hides('1234', 'Order 1234, PIN: 1234', 'Order 1234, PIN: ' + H);
  hides('acme', 'acme shop', 'acme shop', { site: ['acme'] });
  hides('sommer', 'Ihr Passwort lautet sommer', 'Ihr Passwort lautet ' + H);
});

test('a password that names passwords itself leaves labels alone', () => {
  hides('password', 'Enter your password', 'Enter your password');
  hides('password', 'Forgot password? Password', 'Forgot password? Password');
  hides('password', 'Your password is password', 'Your password is ' + H);
});

test('letters count as they were typed', () => {
  hides('michael', 'Hi Michael', 'Hi Michael');
  hides('michael', 'user michael', 'user ' + H);
});

test('what a page mirrors while the field is typed into is hidden from the first character', () => {
  const { p } = typed('h', { later: 100 });
  assert.equal(p.hide('h'), H);
  assert.equal(p.hide('You typed: h'), 'You typed: ' + H);
  assert.equal(p.hide('The hat has a brim'), 'The hat has a brim');
});

test('a password stays known when its field is emptied at once, letter by letter, or used for another', () => {
  for (const empty of [(f) => f.type(''), (f) => { for (let i = 8; i >= 0; i--) f.type('Tr0ub4dor'.slice(0, i)); }, (f) => { f.type('Another9!'); f.type(''); }]) {
    const f = typed('Tr0ub4dor');
    empty(f);
    assert.equal(f.p.hide('was Tr0ub4dor'), 'was ' + H);
  }
});

test('marks hold no password, and are of use only with their key', () => {
  const marks = typed('Hunter2!x').p.marksFor(key);
  assert.ok(marks.length && marks.every(validMark));
  assert.ok(!JSON.stringify(marks).includes('unter2'));
  assert.equal(hideMarks('Hunter2!x', marks, globalThis.ABX.detect.newTypedKey()), 'Hunter2!x');
});

test('stored rows and events are cleaned in place, by the text before them too', () => {
  const marks = [...typed('Hunter2!x').p.marksFor(key), ...typed('summer').p.marksFor(key)];
  const events = [{ type: 2, data: { node: { type: 0, id: 1, childNodes: [
    { type: 2, id: 2, tagName: 'td', attributes: { title: 'Hunter2!x' }, childNodes: [{ type: 3, id: 3, textContent: 'Password' }] },
    { type: 2, id: 4, tagName: 'td', attributes: {}, childNodes: [{ type: 3, id: 5, textContent: 'summer' }] },
    { type: 2, id: 6, tagName: 'p', attributes: {}, childNodes: [{ type: 3, id: 7, textContent: 'A long and sunny summer' }] }] } } }];
  assert.ok(mayHoldMarks(JSON.stringify(events), marks, key));
  assert.ok(hideMarksIn(events, marks, key));
  const [a, b, c] = events[0].data.node.childNodes;
  assert.deepEqual([a.attributes.title, b.childNodes[0].textContent, c.childNodes[0].textContent], [H, H, 'A long and sunny summer']);
  const step = { kind: 'chat', mid: 'm', text: 'Log in with Hunter2!x', trace: { args: ['Hunter2!x'] }, z: new Uint8Array(2) };
  assert.ok(hideMarksIn(step, marks, key));
  assert.deepEqual([step.text, step.trace.args[0]], ['Log in with ' + H, H]);
  assert.ok(!hideMarksIn({ text: 'nothing here' }, marks, key));
  assert.ok(!mayHoldMarks('nothing here', marks, key));
});

const HEX = 'a1b2c3d4'.repeat(8), OTHER = '9f8e7d6c'.repeat(8);
const START = JSON.stringify({ address: 'ws://127.0.0.1:41000/' + HEX, token: OTHER, tokenEnv: 'OFFVIEW_TASK_TOKEN' });
test('the private address and the task token are hidden by their form, and like-looking text is left alone', () => {
  const { hideAccess } = globalThis.ABX.sanitize;
  for (const text of [START, JSON.stringify(START), JSON.stringify(JSON.parse(START), null, 2), encodeURIComponent(START), START.replaceAll('"', '&quot;'), `http://127.0.0.1:41000/${HEX}/json/version`,
    `export OFFVIEW_TASK_TOKEN=${OTHER}`, `token: ${OTHER}`]) {
    const out = hideAccess(text);
    assert.ok(!out.includes(HEX) && !out.includes(OTHER), out);
  }
  assert.equal(hideAccess(START), '{"address":"[private address]","token":"[private token]","tokenEnv":"OFFVIEW_TASK_TOKEN"}');
  for (const text of [`sha256 ${HEX}`, 'http://127.0.0.1:3000/app', `http://localhost:3000/${HEX.slice(0, 40)}/file`, `commit ${HEX.slice(0, 40)}`, 'token: ' + HEX.slice(0, 32), 'one token=5', `https://example.org/${HEX}`]) assert.equal(hideAccess(text), text);
});

test('an answer that is still being written shows no more than its first characters', () => {
  const { hideAccess } = globalThis.ABX.sanitize;
  for (let i = 1; i <= START.length; i++) {
    const out = hideAccess(START.slice(0, i));
    for (const v of [HEX, OTHER]) assert.ok(!out.includes(v.slice(0, 16)), out);
  }
});

test('stored rows of an older version lose the address and token in place', () => {
  const { hideAccessIn } = globalThis.ABX.sanitize;
  const node = (id, textContent) => ({ parentId: 1, node: { type: 3, id, textContent } });
  const events = [{ type: 3, data: { source: 0, adds: [node(1, START.slice(0, 80)), node(2, START.slice(80)), node(3, 'sha256 ' + HEX)] } }];
  assert.ok(hideAccessIn(events));
  const text = events[0].data.adds.map((a) => a.node.textContent);
  assert.ok(!text.slice(0, 2).join('').includes(HEX.slice(-16)) && !text.join('').includes(OTHER), text.join(' | '));
  assert.equal(text[2], 'sha256 ' + HEX);
  assert.ok(!hideAccessIn([{ data: { text: 'nothing here' } }]));
});

test('a text node shows a private address or token also when its first part is in the node before it', () => {
  const address = 'ws://127.0.0.1:41000/' + 'a1b2c3d4'.repeat(8);
  const node = (data, previousSibling = null) => ({ nodeType: 3, data, previousSibling, parentNode: null });
  const { showsAccess } = globalThis.ABX.sanitize;
  assert.ok(showsAccess(node('at ' + address)));
  assert.ok(showsAccess(node(address.slice(50), node(address.slice(0, 50)))));
  for (const text of ['plain text', 'sha256 ' + '0badcafe'.repeat(8), 'http://127.0.0.1:41000/a']) assert.ok(!showsAccess(node(text)), text);
  assert.ok(!showsAccess(node('12', node('row '))));
});

test('an export with or without approval is refused while the note of an unfinished clean-up is there, also when it is only final by then', async () => {
  const run = async (after) => {
    let row = { id: 's1', startedBy: { callerKey: 'mine' }, endedAt: 1000, cleaning: 'run:1' }, rendered = 0;
    const api = ownerExports({ settings: async () => ({ enabled: true, allowExport: true }), agentBrowser: async () => true, owns: async () => true, getSession: async () => row,
      media: { stops: () => 0, prepare: async () => { row = { ...row, sourceRevision: 'r', cleaning: after }; } }, render: async () => { rendered++; },
      browser: { runtime: { id: 'x', getURL: (p) => p }, tabs: { create: async () => ({ id: 1 }) } } });
    const error = async (cmd) => (await api.handle({ cmd, args: { ids: ['s1'], sessionKey: 'mine' } })).error;
    const clean = await error('owner.clean');
    row = { ...row, sourceRevision: 'r', cleaning: 'run:1' };
    const video = await error('owner.render'), tabs = await api.unattended('s1').finished.catch((e) => e);
    return { clean, video, tabs, rendered };
  };
  const { clean, video, tabs, rendered } = await run('run:1');
  for (const e of [clean, video, tabs]) assert.ok(e.code === 'forbidden' && /clean-up has not finished/.test(e.message), JSON.stringify(e));
  assert.equal(rendered, 0);
});

test('what a command prints is cleaned as one text, also when it comes in pieces and rows, and keeps its times', async () => {
  const { markSpans } = globalThis.ABX.sanitize, marks = typed('Hunter2!x').p.marksFor(key), run = 'a'.repeat(24);
  const out = async (n, ts, parts, r = run) => ({ kind: 'term', op: 'out', run: r, n, ts, z: await deflate(parts) });
  const rows = [await out(0, 1000, [[0, 'login Hun'], [5, 'ter'], [9, '2']]), await out(1, 2000, [[0, '!x ok\n'], [4, 'pw=Hunter2%21x\n']]), await out(0, 1500, [[0, 'nothing here']], 'b'.repeat(24)), { kind: 'term', op: 'end', run, ts: 2100 }];
  const same = rows[2].z;
  const changed = await hideInOutput(rows, (t) => markSpans(t, marks, key), (t) => hideMarks(t, marks, key));
  assert.equal(changed.length, 2);
  assert.deepEqual([await inflate(rows[0].z), await inflate(rows[1].z)], [[[0, 'login ' + H], [5, ''], [9, '']], [[0, ' ok\n'], [4, 'pw=' + H + '\n']]]);
  assert.equal(rows[2].z, same);
});

test('colour codes inside a password do not keep it, stay where they are, and output read late is searched where it is shown', async () => {
  const { markSpans } = globalThis.ABX.sanitize, marks = typed('Hunter2!x').p.marksFor(key), run = 'a'.repeat(24);
  const spans = (t) => markSpans(t, marks, key), hide = (t) => hideMarks(t, marks, key);
  const row = async (n, ts, parts, more = {}) => ({ kind: 'term', op: 'out', run, n, ts, z: await deflate(parts), ...more });
  const coloured = [await row(0, 1000, [[0, 'pw \x1b[32mHun\x1b[1;31mter'], [3, '\x1b]0;title\x072!x\x1b[0m end'], [5, ' and Hunter2!x']])];
  assert.equal((await hideInOutput(coloured, spans, hide)).length, 1);
  assert.deepEqual(await inflate(coloured[0].z), [[0, 'pw \x1b[32m' + H + '\x1b[1;31m'], [3, '\x1b]0;title\x07\x1b[0m end'], [5, ' and ' + H]]);
  const late = [await row(0, 1000, [[0, 'ter2!x']]), await row(1, 2000, [[0, 'Hun']], { before: true })];
  assert.equal((await hideInOutput(late, spans, hide)).length, 2);
  assert.deepEqual([await inflate(late[1].z), await inflate(late[0].z)], [[[0, H]], [[0, '']]]);
});

test('a long log is cleaned a few rows at a time', async () => {
  const { markSpans } = globalThis.ABX.sanitize, marks = typed('Hunter2!x').p.marksFor(key), run = 'a'.repeat(24);
  const line = await deflate([[0, 'line '.repeat(4000)]]), rows = Array.from({ length: 400 }, (_, n) => ({ kind: 'term', op: 'out', run, n, ts: 1000 + n, z: line }));
  rows[200].z = await deflate([[0, 'x'.repeat(5000) + 'Hunt']]);
  rows[201].z = await deflate([[0, 'er2!x']]);
  let longest = 0;
  const changed = await hideInOutput(rows, (t) => { longest = Math.max(longest, t.length); return markSpans(t, marks, key); }, (t) => t);
  assert.deepEqual(changed.map((r) => r.n), [200, 201]);
  assert.ok((await inflate(rows[200].z))[0][1].endsWith('x' + H) && longest < 60000, String(longest));
});

test('the search and the replay read the same text', async () => {
  const { markSpans } = globalThis.ABX.sanitize, marks = typed('Hunter2!x').p.marksFor(key), run = 'a'.repeat(24);
  for (const code of ['\x1b[0;31m', '\x1b[?25l', '\x1b]0;a title\x07', '\x1b]8;;http://x\x1b\\', '\x1bPq#0\x1b\\', '\x1b(B', '\x1bM', '\x07', '\x1b[38:5:1m']) {
    const row = { kind: 'term', op: 'out', run, n: 0, ts: 1, z: await deflate([[0, 'a Hunt' + code + 'er2!x b']]) };
    await hideInOutput([row], (t) => markSpans(t, marks, key), (t) => t);
    assert.equal((await inflate(row.z))[0][1], 'a ' + H + code + ' b', JSON.stringify(code));
  }
});

test('rows that hold little but colour codes do not pile up, and a password around them is still found', async () => {
  const { markSpans } = globalThis.ABX.sanitize, marks = typed('Hunter2!x').p.marksFor(key), run = 'a'.repeat(24);
  const codes = '\x1b[0m'.repeat(256), row = async (n, text) => ({ kind: 'term', op: 'out', run, n, ts: 1000 + n, z: await deflate([[0, text]]) });
  for (const one of ['', '.']) {
    const filler = await row(0, codes + one), rows = Array.from({ length: 600 }, (_, n) => ({ ...filler, n, ts: 1000 + n }));
    let held = 0, most = 0;
    const flat = Array.prototype.flatMap;
    Array.prototype.flatMap = function (f, self) { if (this[0]?.parts) { held = this.reduce((n, h) => n + h.parts.reduce((m, p) => m + p[1].length, 0), 0); most = Math.max(most, held); } return flat.call(this, f, self); };
    try { await hideInOutput(rows, (t) => markSpans(t, marks, key), (t) => t); } finally { Array.prototype.flatMap = flat; }
    assert.ok(most <= 67 * 1024, one + ' ' + most);
  }
  const around = [await row(0, 'Hunt'), ...await Promise.all([1, 2, 3].map((n) => row(n, codes))), await row(4, 'er2!x')];
  assert.deepEqual((await hideInOutput(around, (t) => markSpans(t, marks, key), (t) => t)).map((r) => r.n), [0, 4]);
});
