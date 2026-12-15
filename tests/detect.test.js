// Unit tests for extension/shared/detect.js (ABX.detect): true positives for every kind, the
// false-positive list from REVIEW 8.2, ReDoS safety on 1 MB pathological strings, and throughput.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/detect.js';

const D = globalThis.ABX.detect;
const hits = (text, opts = {}) => D.findSensitive(text, opts).map((m) => [m.kind, text.slice(m.start, m.end)]);
const kinds = (text, opts) => hits(text, opts).map((h) => h[0]);

function expectHit(text, kind, value = text, opts = {}) {
  const h = hits(text, opts);
  assert.ok(h.some(([k, v]) => k === kind && v === value), `${JSON.stringify(text)}: expected ${kind} "${value}", got ${JSON.stringify(h)}`);
}
function expectClear(text, opts = {}) {
  const h = hits(text, opts);
  assert.deepEqual(h, [], `${JSON.stringify(text)} should have no matches`);
}

test('API shape matches ARCHITECTURE.md', () => {
  for (const f of ['findSensitive', 'redactText', 'placeholderText', 'namesNearEmails']) assert.equal(typeof D[f], 'function', f);
  for (const k of ['PERSON_SELECTORS', 'AVATAR_SELECTORS']) assert.equal(typeof D[k], 'string', k);
  assert.ok(Array.isArray(D.NAME_AUTOCOMPLETE) && D.NAME_AUTOCOMPLETE.includes('given-name'));
  assert.equal(D.nameHeuristics.PERSON_SELECTORS, D.PERSON_SELECTORS);
  assert.deepEqual(D.KINDS, ['email', 'phone', 'card', 'iban', 'account', 'id', 'address', 'amount', 'term', 'name', 'secret', 'handle', 'ip', 'typed']);
  for (const f of ['selfIdentifiers', 'selfTermsFromEmail']) assert.equal(typeof D[f], 'function', f);
});

test('email: true positives', () => {
  for (const e of ['jane.doe@acme.test', 'a.b-c+tag@mail.example.co.test', 'tovan_mirello99@gmail.test', 'X@Y.test', 'sales@gohighlevel.test']) {
    expectHit(`contact ${e}, thanks`, 'email', e);
  }
  expectHit('<jane@x.test>', 'email', 'jane@x.test');
  expectHit('mailto:jane@x.test.', 'email', 'jane@x.test');
});

test('email: false positives', () => {
  for (const t of ['logo@2x.png', 'icon@3x.webp', 'hero@1.5x.jpg', '@handle', 'follow @tovan on X', 'user@localhost', 'a@b', 'price @ 5.99', 'bundle@1.2.3']) {
    assert.ok(!kinds(t).includes('email'), `${t}: ${JSON.stringify(hits(t))}`);
  }
});

test('phone: required formats', () => {
  for (const p of ['+92 300 1234567', '0300-1234567', '(415) 555-0132', '+1 415 555 0132', '+44 20 7946 0958', '415.555.0132']) {
    expectHit(`Call ${p} today`, 'phone', p);
    expectHit(p, 'phone', p);
  }
});

test('phone: more international formats', () => {
  for (const p of ['+923001234567', '+92-300-1234567', '415-555-0132', '1-800-555-0199', '+1 (415) 555-0132', '020 7946 0958',
    '0300 123 4567', '+971 50 123 4567', '+49 30 901820', '021-34567890', '+61 2 9374 4000']) {
    expectHit(`tel: ${p}.`, 'phone', p);
  }
});

test('phone and other numbers: REVIEW false-positive list stays clear', () => {
  const clear = [
    '2026-12-09', '09/12/2026', '9 Dec 2026', '09.12.2026', '12/9/26', '2026-12-09 14:35', 'Mon, 9 Dec 2026 14:35:02',
    '14:35', '10:30:00', '2:05 PM', '2:05pm', '$1,234.56', 'PKR 12,000', 'Rs. 500', '€9', '£1,299.00', '1,234,567',
    '1.109.2.0', 'v2.3', 'Version 1.109.2.0 (Official Build)', 'v10.4.12', '45%', '12.5%', '2026', 'in 1999 and 2026',
    '3 items', '120 340 560 780', '10-20', 'pages 10-20', '1-2-3', '5th', '221B', 'No. 42', 'Page 3 of 12', 'x2', '#4521',
    'Order 4521-77', '3.14159', '1e10', 'Steps 1-10', 'chrome 159.0.8154.6', '24/7', '3/4 done', 'Q4 2026',
    '7 unread', '(12)', '200 OK', '404', '1,000,000 users', '50 conversations in 2 hours',
  ];
  for (const t of clear) expectClear(t);
});

test('card: Luhn-valid cards match, failing Luhn does not', () => {
  for (const c of ['4111 1111 1111 1111', '4111-1111-1111-1111', '4111111111111111', '5500 0000 0000 0004', '3782 822463 10005', '6011000990139424']) {
    expectHit(`card ${c} exp`, 'card', c);
  }
  for (const c of ['4111 1111 1111 1112', '1234-5678-9012-3456']) assert.ok(!kinds(c).includes('card'), c);
  // a 16-digit run that fails Luhn is still an account-like number
  assert.deepEqual(kinds('4111111111111112'), ['account']);
});

test('iban: mod-97 valid IBANs match, random uppercase words do not', () => {
  for (const i of ['PK36SCBL0000001123456702', 'PK36 SCBL 0000 0011 2345 6702', 'GB82 WEST 1234 5698 7654 32', 'DE89370400440532013000', 'AE070331234567890123456']) {
    expectHit(`IBAN: ${i} ok`, 'iban', i);
  }
  for (const t of ['GB82 WEST 1234 5698 7654 33', 'HELLO WORLD THIS IS FINE', 'AB12 CDEF GHIJ KLMN', 'ZZ12ABCDEFGHIJKLMNOP']) {
    assert.ok(!kinds(t).includes('iban'), `${t}: ${JSON.stringify(hits(t))}`);
  }
});

test('account: 8-18 digit runs, not short numbers or compact dates', () => {
  for (const a of ['12345678', '0012345678901', '123456789012345678']) expectHit(`Account ${a}.`, 'account', a);
  expectHit('Tel 03001234567', 'account', '03001234567');
  for (const t of ['1234567', '20261209', '09122026', '1234.5678', '$12345678', 'id 1234567 of 9999999']) {
    assert.ok(!kinds(t).includes('account'), `${t}: ${JSON.stringify(hits(t))}`);
  }
  assert.ok(!kinds('1234567890123456789012').includes('account'), '22 digits is not an 8-18 run');
});

test('id: UUIDs, 24+ hex, 16+ mixed tokens', () => {
  expectHit('id 550e8400-e29b-41d4-a716-446655440000 x', 'id', '550e8400-e29b-41d4-a716-446655440000');
  expectHit('object 507f1f77bcf86cd799439011', 'id', '507f1f77bcf86cd799439011');
  expectHit('sha a94a8fe5ccb19ba61c4c0873d391e987982fbbd3', 'id', 'a94a8fe5ccb19ba61c4c0873d391e987982fbbd3');
  // a Stripe-shaped key is a 'secret' since REVIEW 8.9 (it was an 'id' before); either way it is hidden
  expectHit('key sk_live_51HxYzAbCdEf12345678 end', 'secret', 'sk_live_51HxYzAbCdEf12345678');
  // a token right after the word "token" is a 'secret' since REVIEW 8.9 (it was an 'id' before)
  expectHit('token ghp_A1b2C3d4E5f6G7h8I9j0K1l2', 'secret', 'ghp_A1b2C3d4E5f6G7h8I9j0K1l2');
  expectHit('contact 0x7f3A9c2B8d1E4f60', 'id', '0x7f3A9c2B8d1E4f60');
  for (const t of ['internationalization', 'state-of-the-art-2026-edition', 'Supercalifragilistic', 'abcdefabcdefabcdefabcdef', 'ProductHunt']) {
    assert.ok(!kinds(t).includes('id'), `${t}: ${JSON.stringify(hits(t))}`);
  }
});

test('address: street addresses incl. Pakistan Block/Sector/Phase', () => {
  for (const a of ['221B Baker Street', '1600 Pennsylvania Avenue NW', '12 Main St', '742 Evergreen Terrace', '5 W 42nd St',
    '350 Fifth Ave', '45 Jinnah Block', '10 Downing St.', '1 Infinite Loop Drive']) {
    expectHit(`Ship to ${a}, please`, 'address', a);
  }
  for (const a of ['House 12, Street 5, Sector F-7/2', 'Plot 45, Block 6', 'Flat 3B, Phase 2', 'House No. 7, Street 14', 'H No 12 Block C-3']) {
    expectHit(`Address: ${a}, Islamabad`, 'address', a);
  }
  for (const t of ['3 Steps Ahead', '5 Main Points', 'Block 3 of the course', 'Phase 2 starts Monday', 'Sector 5', 'We have 3 Great Ideas']) {
    assert.ok(!kinds(t).includes('address'), `${t}: ${JSON.stringify(hits(t))}`);
  }
});

test('amount: off by default, on with opts.amounts', () => {
  const amts = ['$1,234.56', 'PKR 12,000', 'Rs. 500', '€9', '£1,299.00', 'USD 45', '1,200 USD', '$2.5M', '₨ 3,500'];
  for (const a of amts) expectClear(`Total ${a} due`);
  for (const a of amts) expectHit(`Total ${a} due`, 'amount', a, { amounts: true });
  for (const t of ['2026', '45%', '3 items', 'v2.3', '14:35']) assert.ok(!kinds(t, { amounts: true }).includes('amount'), t);
});

test('term: case-insensitive whole words from opts.terms', () => {
  const opts = { terms: ['Acme Corp', 'GoHighLevel', 'C++ Labs', 'Zeta'] };
  expectHit('Meeting with ACME corp tomorrow', 'term', 'ACME corp', opts);
  expectHit('Logged into gohighlevel', 'term', 'gohighlevel', opts);
  expectHit('From C++ Labs, hi', 'term', 'C++ Labs', opts);
  expectHit('Zeta.', 'term', 'Zeta', opts);
  assert.ok(!kinds('Zetas and Acmes', opts).includes('term'));
  assert.ok(!kinds('Zeta-ish? no: Zetamax', opts).includes('term') || hits('Zeta-ish', opts)[0][1] === 'Zeta');
});

test('name: knownNames whole words, and capitalised pairs next to an email', () => {
  const opts = { names: true, knownNames: new Set(['Jane Doe', 'Tovan']) };
  expectHit('Hi Tovan, see you', 'name', 'Tovan', opts);
  expectHit('Reply from jane doe', 'name', 'jane doe', opts);
  assert.ok(!kinds('Tovanabad is a city', opts).includes('name'));
  expectHit('Jane Doe <jane@x.test>', 'name', 'Jane Doe');
  expectHit('"Ali Raza" <ali@x.test>', 'name', 'Ali Raza');
  expectHit('jane@x.test (Jane Doe)', 'name', 'Jane Doe');
  expectHit('From: Maria Del Carmen maria@x.test', 'name', 'Maria Del Carmen');
  expectHit('Sent by John McAllister - john@x.test', 'name', 'John McAllister');
  // no email nearby: capitalised words are left alone
  expectClear('Project Phoenix Launch Plan');
  assert.ok(!kinds('Contact Support <help@x.test>').includes('name'));
  // names: false disables name heuristics and known names
  assert.ok(!kinds('Jane Doe <jane@x.test>', { names: false }).includes('name'));
  assert.ok(!kinds('Hi Tovan', { names: false, knownNames: ['Tovan'] }).includes('name'));
  // known-name list ignores junk that would over-blur
  assert.ok(!kinds('profile picture of me', { knownNames: ['me', 'Profile picture', '12345'] }).includes('name'));
});

test('namesNearEmails returns spans with names', () => {
  const t = 'From: Jane Doe <jane@x.test>, cc ali@y.test (Ali Raza Khan)';
  const n = D.namesNearEmails(t);
  assert.deepEqual(n.map((x) => x.name), ['Jane Doe', 'Ali Raza Khan']);
  for (const x of n) assert.equal(t.slice(x.start, x.end), x.name);
  assert.deepEqual(D.namesNearEmails('no email here, Jane Doe'), []);
});

test('results are sorted and non-overlapping', () => {
  const t = 'Jane Doe <jane.doe@acme.test> +92 300 1234567 4111 1111 1111 1111 PK36SCBL0000001123456702 12345678 ' +
    '550e8400-e29b-41d4-a716-446655440000 221B Baker Street Acme $5';
  const ms = D.findSensitive(t, { terms: ['Acme'], amounts: true });
  assert.ok(ms.length >= 9);
  for (let i = 1; i < ms.length; i++) assert.ok(ms[i].start >= ms[i - 1].end, JSON.stringify(ms));
  for (const m of ms) assert.ok(D.KINDS.includes(m.kind));
});

test('redactText keeps length and masks only matches', () => {
  const t = 'Mail jan@x.test or call 0300-1234567 on 2026-12-09 at 14:35';
  const r = D.redactText(t, {});
  assert.equal(r.length, t.length);
  assert.equal(r, 'Mail ' + '•'.repeat(10) + ' or call ' + '•'.repeat(12) + ' on 2026-12-09 at 14:35');
  assert.equal(D.redactText(t, {}, '*'), 'Mail ' + '*'.repeat(10) + ' or call ' + '*'.repeat(12) + ' on 2026-12-09 at 14:35');
  assert.equal(D.redactText('nothing here', {}), 'nothing here');
  assert.equal(D.redactText('', {}), '');
});

test('placeholderText uses the documented placeholders', () => {
  const t = 'Jane Doe <jane@x.test>, +44 20 7946 0958, 4111 1111 1111 1111, 12345678, 550e8400-e29b-41d4-a716-446655440000, 12 Main St, $40, Acme';
  assert.equal(D.placeholderText(t, { amounts: true, terms: ['Acme'] }),
    '[name] <[email]>, [phone], [card], [number], [id], [address], [amount], [name]');
  assert.equal(D.placeholderText('IBAN GB82 WEST 1234 5698 7654 32', {}), 'IBAN [number]');
});

test('long text: findSensitive scans one 10 kB window, findAll and redactText cover everything', () => {
  const filler = 'lorem ipsum dolor sit amet '.repeat(800); // ~21 kB
  const t = filler + 'late jan@x.test';
  assert.deepEqual(D.findSensitive(t, {}), []);
  const off = Math.floor(t.length / D.MAX_SCAN) * D.MAX_SCAN;
  assert.equal(D.findSensitive(t, {}, off).length, 1);
  assert.equal(D.findAll(t, {}).length, 1);
  assert.ok(D.redactText(t, {}).endsWith('late ••••••••••'));
  // a match straddling a window boundary is found once, whole
  const pad = 'x '.repeat((D.MAX_SCAN - 6) / 2);
  const s = pad + 'jane.doe@acme.test tail';
  const all = D.findAll(s, {});
  assert.equal(all.length, 1);
  assert.equal(s.slice(all[0].start, all[0].end), 'jane.doe@acme.test');
});

test('fast path: text without digits, @ or term/name hits returns quickly', () => {
  assert.deepEqual(D.findSensitive('The quick brown fox jumps over the lazy dog', { terms: ['Acme'] }), []);
  assert.deepEqual(D.findSensitive('', {}), []);
  assert.deepEqual(D.findSensitive(null, {}), []);
});

test('ReDoS: 1 MB pathological strings stay within a time budget', () => {
  const MB = 1 << 20;
  const cases = {
    digits: '1'.repeat(MB),
    digitsSpaced: '1 '.repeat(MB / 2),
    dashes: '1-'.repeat(MB / 2),
    dots: '1.'.repeat(MB / 2),
    emailLocal: 'a'.repeat(MB),
    emailMany: 'a@'.repeat(MB / 2),
    emailDomain: 'a@' + 'b.'.repeat(MB / 2 - 1),
    hex: 'a1'.repeat(MB / 2),
    token: 'a1-'.repeat(MB / 3),
    upper: 'AB12 '.repeat(MB / 5),
    plus: '+1 '.repeat(MB / 3),
    parens: '(1) '.repeat(MB / 4),
    address: '12 Aaa '.repeat(MB / 7),
    pk: 'House 1, '.repeat(MB / 9),
    names: 'Jane Doe '.repeat(MB / 9) + '@',
    amount: '$1,'.repeat(MB / 3),
  };
  const budgetMs = 2000; // per 1 MB string, whole-string scan (findAll) on a slow CI machine
  for (const [name, s] of Object.entries(cases)) {
    let t0 = performance.now();
    D.findSensitive(s, { amounts: true, terms: ['Acme'], knownNames: ['Jane Doe'] });
    const one = performance.now() - t0;
    t0 = performance.now();
    D.redactText(s, { amounts: true, terms: ['Acme'], knownNames: ['Jane Doe'] });
    const all = performance.now() - t0;
    assert.ok(one < 50, `${name}: one window took ${one.toFixed(1)} ms`);
    assert.ok(all < budgetMs, `${name}: 1 MB took ${all.toFixed(0)} ms`);
  }
});

test('throughput benchmark (MB/s)', () => {
  const lines = [
    'Jane Doe <jane.doe@acme.test> wrote on 9 Dec 2026, 14:35: please call +92 300 1234567 about invoice 4521.',
    'Re: Q4 plan v2.3 - 45% done, 12 items left, see https://app.example.com/a/b?x=1 for details.',
    'The quick brown fox jumps over the lazy dog while the agent opens tab 7 of 25.',
    'Ship to 221B Baker Street, card 4111 1111 1111 1111, account 12345678901, total $1,234.56.',
    'No numbers or at-signs in this line at all, just a sentence about a meeting tomorrow.',
  ];
  const text = lines.join('\n');
  const n = Math.ceil((1 << 20) / text.length);
  const opts = { terms: ['Acme', 'GoHighLevel'], knownNames: new Set(['Jane Doe', 'Ali Raza']) };
  // per-node style: many short strings (what the replay blur does)
  let t0 = performance.now(), bytes = 0, found = 0;
  for (let i = 0; i < n; i++) for (const l of lines) { found += D.findSensitive(l, opts).length; bytes += l.length; }
  const perNode = bytes / (1 << 20) / ((performance.now() - t0) / 1000);
  // one big string
  const big = (text + '\n').repeat(n);
  t0 = performance.now();
  const r = D.redactText(big, opts);
  const bulk = big.length / (1 << 20) / ((performance.now() - t0) / 1000);
  const prose = 'The quick brown fox jumps over the lazy dog. '.repeat(25);
  t0 = performance.now(); let pb = 0;
  for (let i = 0; i < 1000; i++) { D.findSensitive(prose, opts); pb += prose.length; }
  const fast = pb / (1 << 20) / ((performance.now() - t0) / 1000);
  console.log(`detect throughput: per-node ${perNode.toFixed(1)} MB/s (${found} matches), whole-string ${bulk.toFixed(1)} MB/s, no-digit fast path ${fast.toFixed(0)} MB/s`);
  assert.equal(r.length, big.length);
  assert.ok(perNode > 1, 'at least 1 MB/s');
});

test('blurHtml (stage/blur.js) escapes text and wraps matches', async () => {
  const { blurHtml } = await import('../extension/stage/blur.js');
  // since REVIEW 8.9 the matched text itself never reaches the DOM: a same-length run of bullets stands in for it
  assert.equal(blurHtml('<b>Mail</b> jan@x.test & call 0300-1234567 at 14:35', {}),
    '&lt;b&gt;Mail&lt;/b&gt; <span class="abx-redact" data-kind="email" role="img" aria-label="hidden email">••••••••••</span> &amp; call <span class="abx-redact" data-kind="phone" role="img" aria-label="hidden phone">••••••••••••</span> at 14:35');
  assert.equal(blurHtml('"quoted" \'text\'', {}), '&quot;quoted&quot; &#39;text&#39;');
  assert.equal(blurHtml(null, {}), '');
  assert.equal(blurHtml('Typed into Acme CRM', { terms: ['Acme'] }), 'Typed into <span class="abx-redact" data-kind="term" role="img" aria-label="hidden term">••••</span> CRM');
});

// ---------- secrets (REVIEW 8.9, F4) ----------
// Key-shaped fixtures are assembled at run time so no literal key shape sits in the repository.
const rep = (s, n) => s.repeat(n);
const KEYS = {
  openai: 'sk-' + 'proj-' + rep('aB3', 10),
  anthropic: 'sk-' + 'ant-api03-' + rep('Xy9_', 8),
  stripe: 'sk' + '_live_' + rep('51Hx', 6),
  aws: 'AK' + 'IA' + 'Z3EXAMPLE7KEY9ID',
  github: 'gh' + 'p_' + rep('a1B2c3', 6),
  githubPat: 'github' + '_pat_' + rep('11ABCDEFG0', 4),
  slack: 'xo' + 'xb-' + '123456789012-' + rep('aBcD', 5),
  google: 'AI' + 'za' + 'Sy' + rep('A1b2C', 6) + '345',
  jwt: 'ey' + 'JhbGciOiJIUzI1NiJ9.' + 'ey' + 'JzdWIiOiIxMjM0NTY3ODkwIn0.' + 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
};

test('secret: labelled values on a page ("password: …", "pwd=…", JSON keys)', () => {
  expectHit('comments: password: Hunter2Secret!', 'secret', 'Hunter2Secret!');
  expectHit('"comments": "password: Hunter2Secret!",', 'secret', 'Hunter2Secret!');
  expectHit('{"password": "Hunter2Secret!"}', 'secret', 'Hunter2Secret!');
  expectHit('Password: hunter', 'secret', 'hunter');
  expectHit('db?user=app&pwd=s3cr3t&x=1', 'secret', 's3cr3t&x=1');
  expectHit('PWD = abc', 'secret', 'abc');
  expectHit('Passcode: 4417', 'secret', '4417');
  expectHit('secret: Zx81-Qq', 'secret', 'Zx81-Qq');
  expectHit('client_secret=Abc123xyz', 'secret', 'Abc123xyz');
  expectHit('api_key: 9f2c41aa77', 'secret', '9f2c41aa77');
  expectHit('Your password is Hunter2', 'secret', 'Hunter2');
  expectHit('Your verification code 482913', 'secret', '482913');
  expectHit('PIN is 9921', 'secret', '9921');
  // the label stays readable, only the value is hidden
  assert.equal(D.placeholderText('password: Hunter2Secret!', {}), 'password: [secret]');
  assert.equal(D.redactText('pwd=abc', {}), 'pwd=•••');
});

test('secret: key and token shapes', () => {
  for (const [name, k] of Object.entries(KEYS)) {
    const h = hits(`here ${k} end`);
    assert.ok(h.some(([kind, v]) => kind === 'secret' && v === k), `${name}: ${JSON.stringify(h)}`);
  }
  expectHit('Authorization: Bearer ' + rep('Ab1', 8), 'secret', rep('Ab1', 8));
  expectHit('token ' + rep('9f8e', 8), 'secret', rep('9f8e', 8));                     // long hex after "token"
  expectHit('secret key ' + rep('QmFz+ZTY0/', 3) + '==', 'secret', rep('QmFz+ZTY0/', 3) + '=='); // base64 after "key"
  expectHit('signature ' + rep('Zm9v1', 5), 'secret', rep('Zm9v1', 5));
});

test('secret: ordinary words and prose stay clear', () => {
  for (const t of [
    'password reset', 'Forgot password?', 'Reset your password', 'Change password', 'Password: Must be 8 characters',
    'Password: required', 'password: ********', 'Password strength: strong', 'token economy', 'The token economy grew',
    'Tokens: 12', 'The secret to success is consistency', 'Secret: the recipe', 'Keyboard shortcuts', 'Monkey business',
    'Bearer of bad news', 'Bearer authentication scheme', 'Enter the code', 'Pin this tab', 'PIN code', 'Your password is incorrect',
    'password manager', 'API key settings', 'Primary key and foreign key', 'skills-based hiring', 'sk-the-skating-rink',
    'Sign in with a passkey', 'We will email you a one-time code',
  ]) {
    assert.ok(!kinds(t).includes('secret'), `${t}: ${JSON.stringify(hits(t))}`);
  }
});

test('secret: UUIDs and git SHAs are ids, not secrets (documented in REVIEW 8.9)', () => {
  const u = 'https://app.example.com/items/550e8400-e29b-41d4-a716-446655440000/edit';
  assert.deepEqual(hits(u), [['id', '550e8400-e29b-41d4-a716-446655440000']]);
  // full 40-hex SHAs in a commit list are hidden as ids (24+ hex); short 7-char SHAs stay readable
  assert.deepEqual(kinds('3f2a9c1e5b7d9f1a3c5e7b9d1f3a5c7e9b1d3f5a Merge pull request'), ['id']);
  expectClear('3f2a9c1 Fix typo in README');
  expectClear('a1b2c3d Merge branch main');
});

test('secret: ReDoS-safe on 1 MB pathological strings', () => {
  const MB = 1 << 20;
  const cases = {
    labels: 'password: '.repeat(MB / 10), eq: 'pwd='.repeat(MB / 4), keys: 'key '.repeat(MB / 4), bearer: 'Bearer '.repeat(MB / 7),
    jwt: 'eyJaaaaaaaaa.'.repeat(MB / 13), jwtRun: 'eyJ' + 'a'.repeat(MB), sk: 'sk-'.repeat(MB / 3), tokens: ('token ' + 'a1'.repeat(30) + '-').repeat(MB / 67),
    is: 'password is '.repeat(MB / 12),
  };
  for (const [name, s] of Object.entries(cases)) {
    let t0 = performance.now();
    D.findSensitive(s, {});
    const one = performance.now() - t0;
    t0 = performance.now();
    D.redactText(s, {});
    const all = performance.now() - t0;
    assert.ok(one < 50, `${name}: one window took ${one.toFixed(1)} ms`);
    assert.ok(all < 2000, `${name}: 1 MB took ${all.toFixed(0)} ms`);
  }
});

// ---------- self identifiers (F5) ----------
test('self identifiers: an account email local part becomes a session term, with separator variants', () => {
  assert.deepEqual(D.selfTermsFromEmail('tovanmirello@gmail.test'), ['tovanmirello']);
  assert.deepEqual(D.selfTermsFromEmail('Jane.Doe+news@example.com'), ['jane.doe', 'janedoe', 'jane_doe', 'jane-doe']);
  assert.deepEqual(D.selfTermsFromEmail('tovanmirello92@gmail.test'), ['tovanmirello92', 'tovanmirello']);
  assert.deepEqual(D.selfIdentifiers(['Inbox (3,380) - jane.doe@example.com - Example Mail']), ['jane.doe', 'janedoe', 'jane_doe', 'jane-doe']);
  // URLs carry it percent-encoded
  assert.deepEqual(D.selfIdentifiers(['https://accounts.google.com/b/0?authuser=tovanmirello%40gmail.test']), ['tovanmirello']);
  assert.deepEqual(D.selfIdentifiers([null, '', 'no email here', 42]), []);
});

test('self identifiers: short and role local parts never become terms', () => {
  for (const e of ['info@acme.test', 'admin@acme.test', 'support@acme.test', 'hello@acme.test', 'me@acme.test', 'jo@acme.test', 'ali@acme.test',
    'noreply@acme.test', 'no-reply@acme.test', 'notifications@github.test', 'team@slack.test', 'sales@acme.test', 'billing@acme.test',
    'newsletter@acme.test', 'a1@acme.test', '1234567@acme.test', 'bounce+abc@acme.test', '0f3a9c2b7d1e4a5b@mailer.acme.test']) {
    assert.deepEqual(D.selfTermsFromEmail(e), [], e);
  }
  assert.equal(D.MIN_SELF, 5);
  // a term shorter than the minimum passed straight in is ignored too
  assert.deepEqual(hits('Went to x.com/abc', { self: ['abc'] }), []);
});

test('self identifiers: handles in URLs, step labels and page text are caught', () => {
  const self = D.selfIdentifiers(['Inbox - tovanmirello@gmail.test - Gmail', 'Sent - jane.doe@example.com']);
  expectHit('Went to x.com/Tovanmirello', 'handle', 'Tovanmirello', { self });
  expectHit('linkedin.com/in/jane-doe/', 'handle', 'jane-doe', { self });
  expectHit('github.com/janedoe?tab=repositories', 'handle', 'janedoe', { self });
  expectHit('Followed @TovanMirello', 'handle', 'TovanMirello', { self });
  assert.equal(D.placeholderText('Went to x.com/Tovanmirello', { self }), 'Went to x.com/[handle]');
  // the email itself stays an email (longer match wins), other words stay clear
  assert.deepEqual(hits('mail tovanmirello@gmail.test', { self }), [['email', 'tovanmirello@gmail.test']]);
  expectClear('Went to x.com/home', { self });
  expectClear('tovanmirellofan', { self });
  // a Set works and is picked up as it grows
  const set = new Set();
  const o = { self: set };
  expectClear('x.com/janedoe', o);
  set.add('janedoe');
  expectHit('x.com/janedoe', 'handle', 'janedoe', o);
});

test('UI masking (ui/mask.js): titles and URLs keep no detected text, attributes get placeholders', async () => {
  const { redactHtml, redactPlain } = await import('../extension/ui/mask.js');
  const title = 'Inbox (3,380) - jane.doe@example.com - Example Mail';
  const self = D.selfIdentifiers([title]);
  const html = redactHtml(title, { self });
  assert.ok(!html.includes('jane.doe@example.com') && !html.includes('jane.doe'), html);
  assert.match(html, /^Inbox \(3,380\) - <span class="abx-mask" data-kind="email"/);
  assert.equal(redactPlain(title, { self }), 'Inbox (3,380) - [email] - Example Mail');
  const url = 'x.com/JaneDoe/status/' + KEYS.jwt;
  assert.equal(redactPlain(url, { self }), 'x.com/[handle]/status/[secret]');
  assert.equal(redactHtml('a < b & "c"', {}), 'a &lt; b &amp; &quot;c&quot;');
  assert.equal(redactPlain(null, {}), '');
});
