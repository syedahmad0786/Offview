// Privacy: IP addresses, labelled short phones, typed-token keyed hashes, over-blur guards
// (common words, site words, URL hosts, whole tokens only), @handles and profile links.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/words.js';
import '../extension/shared/detect.js';

const D = globalThis.ABX.detect;
const hits = (text, opts = {}) => D.findSensitive(text, opts).map((m) => [m.kind, text.slice(m.start, m.end)]);
function expectHit(text, kind, value, opts = {}) {
  const h = hits(text, opts);
  assert.ok(h.some(([k, v]) => k === kind && v === value), `${JSON.stringify(text)}: expected ${kind} "${value}", got ${JSON.stringify(h)}`);
}
function expectClear(text, opts = {}) {
  assert.deepEqual(hits(text, opts), [], `${JSON.stringify(text)} should have no matches`);
}

// ---------- IP addresses ----------
test('ip: IPv4 and IPv6 addresses are found, as in an echo page', () => {
  expectHit('{"origin": "203.0.113.42"}', 'ip', '203.0.113.42');
  expectHit('Your IP is 198.51.100.7.', 'ip', '198.51.100.7');
  for (const ip of ['8.8.8.8', '192.168.1.10', '10.0.0.1', '255.255.255.254']) expectHit(`addr ${ip} here`, 'ip', ip);
  for (const ip of ['2001:db8::8a2e:370:7334', 'fe80::1ff:fe23:4567:890a', '2001:0db8:85a3:0000:0000:8a2e:0370:7334', '::ffff:c000:280', '2a00:1450:4001:82b::200e']) {
    expectHit(`"origin": "${ip}"`, 'ip', ip);
  }
  assert.equal(D.placeholderText('origin 203.0.113.42', {}), 'origin [ip]');
});

test('ip: versions, dates, decimals, times and code stay clear', () => {
  for (const t of ['Version 1.109.2.0 (Official Build)', '1.109.2.0', 'v1.2.3.4', 'Chrome/120.1.2.3', 'Mozilla/5.0 Chrome/120.0.6099.109',
    'build 4.4.4.4', 'section 1.2.3.4', '1.2.3', '2026.12.09', '09.12.2026', '3.14159', '10.5.2', '1.2.3.4.5', '999.1.1.1', '1.2.3.256',
    '10:30:00', '14:35', 'std::vector', 'a::b', '1::2', '12:34:56:78', '00:1A:2B:3C:4D:5E', 'Mon, 9 Dec 2026 14:35:02', 'price 1.234.567']) {
    assert.ok(!hits(t).some(([k]) => k === 'ip'), `${t}: ${JSON.stringify(hits(t))}`);
  }
});

// ---------- labelled phones ----------
test('phone: short numbers in a labelled context are phones', () => {
  expectHit('{"custtel": "5550100", "custname": "x"}', 'phone', '5550100');
  expectHit('"phone_number": "12345"', 'phone', '12345');
  expectHit('"Mobile":"0300 1234567"', 'phone', '0300 1234567');
  for (const [t, v] of [['Phone: 5550100', '5550100'], ['tel=5550100', '5550100'], ['TELEPHONE : 555-0100', '555-0100'], ['Phone No: 55501',
    '55501'], ['Fax = 5550100', '5550100'], ['WhatsApp: +92 300 1234567', '+92 300 1234567'], ['Cell: (555) 0100', '(555) 0100'], ["mobile='5550100'", '5550100']]) {
    expectHit(t, 'phone', v);
  }
  assert.equal(D.placeholderText('{"custtel": "5550100"}', {}), '{"custtel": "[phone]"}');
});

test('phone: labels that are not phone labels, and values out of range, stay clear', () => {
  for (const t of ['"hotel": "12345"', 'Hotel: 12345', '"intel": "55501"', 'Phone: 123', 'Phone: 1234', 'Telephone support 24/7',
    'phone 5550100', 'motel=55501', 'Tel: 2026', 'Cancel: 55501', 'Phone: 1234567890123456789']) {
    assert.ok(!hits(t).some(([k]) => k === 'phone'), `${t}: ${JSON.stringify(hits(t))}`);
  }
});

// ---------- typed values ----------
test('typed: HMAC-SHA-256 matches the published test vectors', () => {
  const hex = (b) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  assert.equal(hex(D.sha256(new TextEncoder().encode('abc'))), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(hex(D.sha256(new TextEncoder().encode(''))), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  // RFC 4231 test case 2
  assert.equal(hex(D.hmacFor(btoa('Jefe'))('what do ya want for nothing?')), '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  // a 131-byte key is hashed first (RFC 4231 test case 6)
  const k6 = btoa(String.fromCharCode(...new Array(131).fill(0xaa)));
  assert.equal(hex(D.hmacFor(k6)('Test Using Larger Than Block-Size Key - Hash Key First')), '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54');
});

test('typed: a typed name and phone are hidden where a page echoes them, and only there', () => {
  const key = D.newTypedKey();
  const h = [...D.typedHashes(key, 'Round Two Tester'), ...D.typedHashes(key, '5550100'), ...D.typedHashes(key, 'Zainab Qureshi')];
  const typed = { key, h };
  // the echo page (JSON): the whole name is hidden as one run, the phone too
  expectHit('{"custname": "Round Two Tester", "custtel": "5550100"}', 'typed', 'Round Two Tester', { typed });
  expectHit('Call 5550100 now', 'typed', '5550100', { typed });
  expectHit('Call 555 0100 now', 'typed', '555 0100', { typed });
  expectHit('<td>round two tester</td>', 'typed', 'round two tester', { typed });
  // a typed token that is not a common word is hidden on its own
  expectHit('Profile of Zainab', 'typed', 'Zainab', { typed });
  expectHit('QURESHI, Z.', 'typed', 'QURESHI', { typed });
  // common words of a typed value stay readable on their own
  for (const t of ['Round one of two', 'The tester said', 'two rounds', 'Two Tester', '555 results', '0100 hours']) expectClear(t, { typed });
  // another session's key, or another value, does not match
  expectClear('Round Two Tester 5550100', { typed: { key: D.newTypedKey(), h } });
  expectClear('Round Three Tester 5550101', { typed });
  // the SOP placeholder
  assert.equal(D.placeholderText('Hello Round Two Tester', { typed }), 'Hello [typed]');
});

test('typed: what is stored is short keyed tags, never the value; tokens under 3 characters are ignored', () => {
  const key = D.newTypedKey();
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  const tags = D.typedHashes(key, 'Round Two Tester');
  // 3 tokens + the whole value + the format marker ("f:2")
  assert.equal(tags.length, 5);
  for (const t of tags) { assert.match(t, /^[A-Za-z0-9_-]{11}$/); assert.ok(!/round|two|tester/i.test(t)); }
  assert.deepEqual(D.typedHashes(key, 'ab'), []);
  assert.deepEqual(D.typedHashes(key, 'Jo Li'), []);
  assert.deepEqual(D.typedHashes(key, '   '), []);
  assert.deepEqual(D.typedHashes('', 'Round Two Tester'), []);
  // "Jo" is not a token: only "Smithers" is (and the format marker)
  assert.equal(D.typedHashes(key, 'Jo Smithers').length, 2);
  // two short tokens on the page never match
  expectClear('Jo Li went home', { typed: { key, h: D.typedHashes(key, 'Jo Li') } });
  // same value, same key -> same tags; another key -> different tags
  assert.deepEqual(D.typedHashes(key, 'Round Two Tester'), tags);
  assert.notDeepEqual(D.typedHashes(D.newTypedKey(), 'Round Two Tester'), tags);
  // normalisation: case and NFKC
  assert.deepEqual(D.typedHashes(key, 'ＲＯＵＮＤ two TESTER'), tags);
});

test('typed: password, one-time code and card fields are never hashed', () => {
  assert.equal(D.typedFieldAllowed({ type: 'password' }), false);
  assert.equal(D.typedFieldAllowed({ type: 'text', autocomplete: 'current-password' }), false);
  assert.equal(D.typedFieldAllowed({ type: 'text', autocomplete: 'new-password' }), false);
  assert.equal(D.typedFieldAllowed({ type: 'text', name: 'user_password' }), false);
  assert.equal(D.typedFieldAllowed({ type: 'text', id: 'pwd' }), false);
  assert.equal(D.typedFieldAllowed({ type: 'text', autocomplete: 'one-time-code' }), false);
  assert.equal(D.typedFieldAllowed({ type: 'tel', autocomplete: 'cc-number' }), false);
  assert.equal(D.typedFieldAllowed({ type: 'hidden' }), false);
  for (const f of [{ type: 'text', name: 'custname' }, { type: 'tel', name: 'custtel' }, { type: 'email' }, { type: 'search', name: 'q' }, {}]) {
    assert.equal(D.typedFieldAllowed(f), true, JSON.stringify(f));
  }
});

// ---------- over-blur ----------
const SITE = D.siteWords(['https://mail.google.com/mail/u/0/', 'https://gemini.google.com/app', 'https://news.ycombinator.com/', 'https://www.linkedin.com/feed/']);

test('over-blur: learned names and handles that are common or site words are never used on their own', () => {
  assert.ok(SITE.has('google') && SITE.has('gemini') && SITE.has('ycombinator') && SITE.has('linkedin') && !SITE.has('com') && !SITE.has('www'));
  // what Gmail and LinkedIn markup teach (senders, labels) and what an account local part can be
  const knownNames = ['Google', 'Gemini', 'Job', 'LinkedIn Job Alerts', 'Black Box Recorder', 'Black', 'Box', 'Recorder', 'Gen', 'Jobs'];
  const self = D.selfIdentifiers(['black@example.com', 'recorder@example.com', 'box@example.com', 'google@example.com', 'gemini@example.com']);
  assert.deepEqual(self, ['gemini']); // not common, but a site word below
  const opts = { knownNames, self: [...self, 'black', 'box', 'recorder', 'job', 'gen'], site: SITE };
  const clear = [
    'google', 'gemini', 'job', 'black', 'box', 'recorder', 'Google', 'Gemini', 'Job', 'Black', 'Box', 'Recorder',
    'https://mail.google.com/mail/u/0/#inbox', 'mail.google.com', 'gemini.google.com/app', 'Went to gemini.google.com',
    'How black boxes changed air travel (bbc.com)', 'Show HN: Black box recorder for browser agents', 'https://example.com/how-black-boxes-changed-air-travel',
    'news.ycombinator.com/item?id=4242', 'Your job alert for Gen AI engineer', 'Generation', 'Generative AI jobs', 'LinkedIn Job Alerts',
    'A black box, a box and a recorder', 'Gemini in Gmail',
  ];
  for (const t of clear) expectClear(t, opts);
});

test('over-blur: matches are whole tokens only, never part of a word', () => {
  const opts = { terms: ['Gen'], knownNames: ['Genevieve Hart'], self: ['janedoe'] };
  expectHit('Gen Z report', 'term', 'Gen', opts);
  for (const t of ['Generation', 'Genevieve', 'regen', 'janedoes', 'xjanedoe', 'Gen2']) assert.ok(!hits(t, opts).some(([k]) => k === 'term' || k === 'handle'), t);
  expectHit('Hi Genevieve Hart,', 'name', 'Genevieve Hart', opts);
  expectHit('x.com/janedoe', 'handle', 'janedoe', opts);
});

test('over-blur: a URL host is never matched by learned words, the path still is', () => {
  const opts = { self: ['janedoe', 'tovanmirello'], knownNames: ['Zainab Malik', 'Zainab'] };
  expectClear('janedoe.github.io', opts);
  expectClear('https://tovanmirello.substack.com/p/x', opts);
  expectClear('zainab.example.org', opts);
  expectHit('x.com/janedoe', 'handle', 'janedoe', opts);
  expectHit('https://github.com/tovanmirello?tab=repos', 'handle', 'tovanmirello', opts);
  // emails are still emails
  expectHit('mail janedoe@example.com', 'email', 'janedoe@example.com', opts);
  // a dotted handle is not a host
  expectHit('x.com/jane.doe', 'handle', 'jane.doe', { self: ['jane.doe'] });
});

test('over-blur: real names and handles are still caught', () => {
  const opts = { knownNames: ['Zainab Malik', 'Zainab', 'Tovan Mirello'], self: ['tovanmirello'], site: SITE };
  expectHit('Meeting with Zainab tomorrow', 'name', 'Zainab', opts);
  expectHit('From Tovan Mirello', 'name', 'Tovan Mirello', opts);
  expectHit('x.com/Tovanmirello', 'handle', 'Tovanmirello', opts);
  assert.deepEqual(D.selfTermsFromEmail('jd42@example.com'), ['jd42']); // digits: shorter is fine
  assert.deepEqual(D.selfTermsFromEmail('janed@example.com'), ['janed']);
  assert.deepEqual(D.selfTermsFromEmail('jane@example.com'), []); // 4 letters
  assert.equal(D.wordOk('Ahmad', SITE), true);
  for (const w of ['job', 'black', 'recorder', 'google', 'gemini', 'Gen', 'linkedin']) assert.equal(D.wordOk(w, SITE), false, w);
});

// ---------- names: @handles and profile links ----------
test('names: @handles are caught, at-rules and emails are not handles', () => {
  expectHit('Reply to @janedoe on Threads', 'name', 'janedoe');
  expectHit('@zainab.malik_92 liked this', 'name', 'zainab.malik_92');
  expectHit('cc @octocat', 'name', 'octocat');
  for (const t of ['@media screen', '@everyone', 'jane@example.com', '@ 5.99', 'logo@2x.png', '@2024']) {
    assert.ok(!hits(t).some(([k]) => k === 'name'), `${t}: ${JSON.stringify(hits(t))}`);
  }
  expectClear('Reply to @janedoe', { names: false });
  assert.equal(D.placeholderText('Reply to @janedoe', {}), 'Reply to @[name]');
});

test('names: profile links on social sites give the handle', () => {
  const ok = [['https://www.linkedin.com/in/jane-doe-12345/', 'jane-doe-12345'], ['https://github.com/octocat', 'octocat'], ['https://github.com/octocat/', 'octocat'],
    ['https://www.threads.net/@zainab.malik', 'zainab.malik'], ['https://www.threads.com/@zainab', 'zainab'], ['https://x.com/TovanMirello', 'TovanMirello'],
    ['https://twitter.com/jack', 'jack'], ['https://www.instagram.com/jane.doe/', 'jane.doe'], ['https://pk.linkedin.com/in/ahmad', 'ahmad']];
  for (const [u, h] of ok) assert.equal(D.profileHandle(u), h, u);
  for (const u of ['https://github.com/octocat/hello-world', 'https://github.com/features', 'https://github.com/settings/profile', 'https://x.com/home',
    'https://x.com/jack/status/20', 'https://www.instagram.com/explore/', 'https://www.linkedin.com/feed/', 'https://example.com/in/jane', 'javascript:alert(1)', '', null,
    'https://news.ycombinator.com/user?id=pg', 'https://www.threads.net/search']) {
    assert.equal(D.profileHandle(u), null, String(u));
  }
});

test('one malformed URL never aborts profile-name learning for the rest of a page', () => {
  const links = [
    ['https://example.test/%', null],
    ['https://github.com/%E0%A4%A', null],
    ['https://x.com/%41%ZZ', null],
    ['https://linkedin.com/in/jane-doe/%E0%A4%A', 'jane-doe'],
    ['https://[broken-host/%', null],
    ['/relative/%', null],
    ['data:text/plain,broken%payload', null],
    ['blob:https://example.test/broken%', null],
    ['https://github.com/%6fcto%63at', 'octocat'],
  ];
  assert.deepEqual(links.map(([url]) => D.profileHandle(url)), links.map(([, expected]) => expected));
  assert.deepEqual([...D.siteWords(['Pebblewick/%bad', 'https://portal.example.test/%'])].sort(), ['example', 'portal', 'test']);
});

test('the patterns stay linear on 1 MB pathological strings, typed matching included', () => {
  const key = D.newTypedKey();
  const opts = { self: ['janedoe'], knownNames: ['Zainab Malik'], typed: { key, h: D.typedHashes(key, 'Round Two Tester 5550100') }, site: new Set(['google']) };
  const cases = {
    dots: '1.'.repeat(500000), colons: 'a:'.repeat(500000), hexColons: 'ab12:'.repeat(200000), labelled: '"tel": "' + '1 '.repeat(500000),
    ats: '@a'.repeat(500000), hosts: 'janedoe.a'.repeat(110000), words: 'round two tester '.repeat(60000), digits: '555 '.repeat(250000),
  };
  for (const [name, text] of Object.entries(cases)) {
    const t0 = performance.now();
    D.findAll(text, opts);
    const ms = performance.now() - t0;
    assert.ok(ms < 4000, `${name}: 1 MB took ${ms.toFixed(0)} ms`);
  }
});
