// Unit tests for extension/shared/detect.js (ABX.detect): true positives for every kind, the
// false-positive list, ReDoS safety on 1 MB pathological strings, and throughput.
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
  for (const e of ['jane.doe@acme.com', 'a.b-c+tag@mail.example.co.uk', 'tovan_mirello99@gmail.test', 'X@Y.IO', 'sales@gohighlevel.com']) {
    expectHit(`contact ${e}, thanks`, 'email', e);
  }
  expectHit('<jane@x.com>', 'email', 'jane@x.com');
  expectHit('mailto:jane@x.com.', 'email', 'jane@x.com');
});

test('email: false positives', () => {
  for (const t of ['logo@2x.png', 'icon@3x.webp', 'hero@1.5x.jpg', '@handle', 'follow @ahmad on X', 'user@localhost', 'a@b', 'price @ 5.99', 'bundle@1.2.3']) {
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
  // a Stripe-shaped key is a 'secret' (it was an 'id' before); either way it is hidden
  expectHit('key sk_live_51HxYzAbCdEf12345678 end', 'secret', 'sk_live_51HxYzAbCdEf12345678');
  // a token right after the word "token" is a 'secret' (it was an 'id' before)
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
  const opts = { names: true, knownNames: new Set(['Jane Doe', 'Ahmad']) };
  expectHit('Hi Ahmad, see you', 'name', 'Ahmad', opts);
  expectHit('Reply from jane doe', 'name', 'jane doe', opts);
  assert.ok(!kinds('Ahmadabad is a city', opts).includes('name'));
  expectHit('Jane Doe <jane@x.com>', 'name', 'Jane Doe');
  expectHit('"Ali Raza" <ali@x.pk>', 'name', 'Ali Raza');
  expectHit('jane@x.com (Jane Doe)', 'name', 'Jane Doe');
  expectHit('From: Maria Del Carmen maria@x.com', 'name', 'Maria Del Carmen');
  expectHit('Sent by John McAllister - john@x.com', 'name', 'John McAllister');
  // no email nearby: capitalised words are left alone
  expectClear('Project Phoenix Launch Plan');
  assert.ok(!kinds('Contact Support <help@x.com>').includes('name'));
  // names: false disables name heuristics and known names
  assert.ok(!kinds('Jane Doe <jane@x.com>', { names: false }).includes('name'));
  assert.ok(!kinds('Hi Ahmad', { names: false, knownNames: ['Ahmad'] }).includes('name'));
  // known-name list ignores junk that would over-blur
  assert.ok(!kinds('profile picture of me', { knownNames: ['me', 'Profile picture', '12345'] }).includes('name'));
});

test('namesNearEmails returns spans with names', () => {
  const t = 'From: Jane Doe <jane@x.com>, cc ali@y.pk (Ali Raza Khan)';
  const n = D.namesNearEmails(t);
  assert.deepEqual(n.map((x) => x.name), ['Jane Doe', 'Ali Raza Khan']);
  for (const x of n) assert.equal(t.slice(x.start, x.end), x.name);
  assert.deepEqual(D.namesNearEmails('no email here, Jane Doe'), []);
});

test('results are sorted and non-overlapping', () => {
  const t = 'Jane Doe <jane.doe@acme.com> +92 300 1234567 4111 1111 1111 1111 PK36SCBL0000001123456702 12345678 ' +
    '550e8400-e29b-41d4-a716-446655440000 221B Baker Street Acme $5';
  const ms = D.findSensitive(t, { terms: ['Acme'], amounts: true });
  assert.ok(ms.length >= 9);
  for (let i = 1; i < ms.length; i++) assert.ok(ms[i].start >= ms[i - 1].end, JSON.stringify(ms));
  for (const m of ms) assert.ok(D.KINDS.includes(m.kind));
});

test('redactText keeps length and masks only matches', () => {
  const t = 'Mail jane@x.com or call 0300-1234567 on 2026-12-09 at 14:35';
  const r = D.redactText(t, {});
  assert.equal(r.length, t.length);
  assert.equal(r, 'Mail ' + '•'.repeat(10) + ' or call ' + '•'.repeat(12) + ' on 2026-12-09 at 14:35');
  assert.equal(D.redactText(t, {}, '*'), 'Mail ' + '*'.repeat(10) + ' or call ' + '*'.repeat(12) + ' on 2026-12-09 at 14:35');
  assert.equal(D.redactText('nothing here', {}), 'nothing here');
  assert.equal(D.redactText('', {}), '');
});

test('placeholderText uses the documented placeholders', () => {
  const t = 'Jane Doe <jane@x.com>, +44 20 7946 0958, 4111 1111 1111 1111, 12345678, 550e8400-e29b-41d4-a716-446655440000, 12 Main St, $40, Acme';
  assert.equal(D.placeholderText(t, { amounts: true, terms: ['Acme'] }),
    '[name] <[email]>, [phone], [card], [number], [id], [address], [amount], [name]');
  assert.equal(D.placeholderText('IBAN GB82 WEST 1234 5698 7654 32', {}), 'IBAN [number]');
});

test('long text: findSensitive scans one 10 kB window, findAll and redactText cover everything', () => {
  const filler = 'lorem ipsum dolor sit amet '.repeat(800); // ~21 kB
  const t = filler + 'late jane@x.com';
  assert.deepEqual(D.findSensitive(t, {}), []);
  const off = Math.floor(t.length / D.MAX_SCAN) * D.MAX_SCAN;
  assert.equal(D.findSensitive(t, {}, off).length, 1);
  assert.equal(D.findAll(t, {}).length, 1);
  assert.ok(D.redactText(t, {}).endsWith('late ••••••••••'));
  // a match straddling a window boundary is found once, whole
  const pad = 'x '.repeat((D.MAX_SCAN - 6) / 2);
  const s = pad + 'jane.doe@acme.com tail';
  const all = D.findAll(s, {});
  assert.equal(all.length, 1);
  assert.equal(s.slice(all[0].start, all[0].end), 'jane.doe@acme.com');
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
    'Jane Doe <jane.doe@acme.com> wrote on 9 Dec 2026, 14:35: please call +92 300 1234567 about invoice 4521.',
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
  // the matched text itself never reaches the DOM: a same-length run of bullets stands in for it
  assert.equal(blurHtml('<b>Mail</b> jane@x.com & call 0300-1234567 at 14:35', {}),
    '&lt;b&gt;Mail&lt;/b&gt; <span class="abx-redact" data-kind="email" role="img" aria-label="hidden email">••••••••••</span> &amp; call <span class="abx-redact" data-kind="phone" role="img" aria-label="hidden phone">••••••••••••</span> at 14:35');
  assert.equal(blurHtml('"quoted" \'text\'', {}), '&quot;quoted&quot; &#39;text&#39;');
  assert.equal(blurHtml(null, {}), '');
  assert.equal(blurHtml('Typed into Acme CRM', { terms: ['Acme'] }), 'Typed into <span class="abx-redact" data-kind="term" role="img" aria-label="hidden term">••••</span> CRM');
});

// ---------- secrets ----------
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

test('secret: UUIDs and git SHAs are ids, not secrets', () => {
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

// ---------- self identifiers ----------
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
  for (const e of ['info@acme.com', 'admin@acme.com', 'support@acme.com', 'hello@acme.com', 'me@acme.com', 'jo@acme.com', 'ali@acme.com',
    'noreply@acme.com', 'no-reply@acme.com', 'notifications@github.com', 'team@slack.com', 'sales@acme.com', 'billing@acme.com',
    'newsletter@acme.com', 'a1@acme.com', '1234567@acme.com', 'bounce+abc@acme.com', '0f3a9c2b7d1e4a5b@mailer.acme.com']) {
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

test('the account folder in a file path is a name', () => {
  for (const [text, name] of [
    ['/home/danafinch/orbit/a.cpp:4: error', 'danafinch'], ['cd /home/dana && ls', 'dana'], ['"at": "/Users/dana.finch/Downloads"', 'dana.finch'], ['gcc -I/home/dana/include', 'dana'],
    ['C:\\Users\\Dana\\shop', 'Dana'], ['C:\\Users\\Dana Finch\\shop> npm test', 'Dana Finch'], ['"C:\\\\Users\\\\dana\\\\x"', 'dana'], ['/mnt/c/Users/dana/x', 'dana'], ['/c/Users/dana', 'dana'],
    ['file:///home/dana/a.html', 'dana'], ['Saved in /home/dana.', 'dana'],
  ]) expectHit(text, 'name', name);
  for (const text of ['/home/runner/work', '/Users/Shared/x', 'C:\\Users\\Public\\x', '/home/user/x', '~/orbit', '/work/home/orbit', 'src/Users/list.js', '/usr/local/bin', '/home/']) expectClear(text);
  expectClear('/home/dana/x', { names: false });
});

test('codes to sign in with, card codes and passwords in addresses are secrets; other codes and numbers are not', () => {
  const { detect } = globalThis.ABX, seen = text => detect.placeholderText(text, { names: false });
  const PEM = '-----BEGIN ' + 'PRIVATE KEY-----';
  for (const [text, shown] of [
    ['482913 is your verification code', '[secret] is your verification code'], ['G-482913 is your Google verification code', '[secret] is your Google verification code'], ['The code was 482913', 'The code was [secret]'],
    ['Your code is 482 913.', 'Your code is [secret].'], ['Clicked Use code 482913', 'Clicked Use code [secret]'], ['Security code: 4821', 'Security code: [secret]'], ['CVC 123', 'CVC [secret]'], ['CSC: 123', 'CSC: [secret]'],
    ['https://ada:made-up-9@files/', 'https://ada:[secret]@files/'], ['Authorization: Basic YWRhOm1hZGUtdXAtOQ==', 'Authorization: Basic [secret]'],
    ['npm_' + 'a1'.repeat(18), '[secret]'], ['whsec_' + 'a1'.repeat(16), '[secret]'],
  ]) assert.equal(seen(text), shown, text);
  for (const text of ['CSC 225 Algorithms', 'Error code 404040', 'Exit code 123456', 'Postal code 902101', 'ZIP code 90210', 'failed with code 10054', 'Promo code 123456', 'Tracking code 482913', 'Order 482913 is your order', 'barcode 482913', 'The civil code 2024 is your guide',
    '2024 is your year to learn code', 'Pin 3 items', 'Reset code 4 times', 'Basic authentication 2024', 'https://example.com/a:b/c@d']) assert.equal(seen(text), text);
  assert.ok(!seen(PEM + 'MIIEmadeup' + 'ab12'.repeat(9)).includes('ab12ab12'));
  const began = performance.now();
  for (const part of ['code ', '123456 is your ', '://a:b', PEM, 'verification code is ', '111 222 ']) seen(part.repeat(100000 / part.length));
  assert.ok(performance.now() - began < 2000, 'long texts stay cheap: ' + (performance.now() - began));
});

test('a card number stays hidden when accounts and IDs are shown, unless that one item was shown by hand', () => {
  const { detect } = globalThis.ABX, categories = { ids: false }, text = 'Card 4111 1111 1111 1111';
  assert.equal(detect.placeholderText(text, { pageBlur: { categories, overrides: new Map() } }), 'Card [card]');
  assert.equal(detect.placeholderText(text, { pageBlur: { categories, overrides: new Map([['ids:4111 1111 1111 1111', false]]) } }), text);
});

test('amounts as they are written elsewhere, and companies with (Pvt.) or in capitals', () => {
  const o = { names: true, companies: true, amounts: true }, seen = t => D.placeholderText('We saw ' + t + ' here', o);
  for (const t of ['US$4,322', '4359 dollars', '4,396 rupees', '4,433/-', '4 507 kr', 'R$ 4.544,00', '4581,00 zł', '€4 820,00', 'Rs 48.2 lakh', '₿0.482', '-$5', '4,322 Rs']) assert.equal(seen(t), 'We saw [amount] here', t);
  for (const t of ['Kestrel Mills (Pvt.) Ltd.', 'Northwind Traders Pvt Ltd', 'Bolt Works Private Limited', 'HERON FOODS LTD']) assert.equal(seen(t), 'We saw [name] here', t);
  for (const t of ['20 pounds', '10 krill', '24/7', '1/-1', '4 507 krona', 'page 3 500 items', '24 Dec 2026 500 people', 'cost $a', 'NOT LIMITED', '5/-/6', 'TRY 30 DAYS FREE', 'Room 12 500 seats', '3 rupee-shaped things', '4,322 Rsvp']) assert.equal(seen(t), 'We saw ' + t + ' here', t);
});

test('an amount or an address over neighbouring elements is read as one, and words that only stand side by side are not', () => {
  const o = { names: false, amounts: true }, read = (lead, text, tail) => {
    const context = D.runsOn(text, () => ({ lead, tail }));
    return D.withSplit(D.findSensitive(text, o), context || { lead: '', text, tail: '' }, o).map(m => text.slice(m.start, m.end));
  };
  for (const [lead, text, tail, hidden] of [['Pay $', '4,655', ' now', '4,655'], ['Rs ', '4,692', '', '4,692'], ['', '4,766', ' USD', '4,766'], ['', '4,396', ' rupees', '4,396'], ['', '4,433', '/-', '4,433'],
    ['', 'dana.finch', '@example.com', 'dana.finch'], ['dana.finch', '@example.com', '', '@example.com'], ['dana.finch@', 'example.com', '', 'example.com'], ['', 'dana.finch@', 'example.com', 'dana.finch@']]) assert.deepEqual(read(lead, text, tail), [hidden], lead + '|' + text + '|' + tail);
  for (const [lead, text, tail] of [['Order ', '4,655', ' items'], ['US ', '2024', ' plan'], ['', '4,766', ' USDT-like'], ['Rs', 'vp by', ''], ['Meet ', 'dana', ' @ noon'], ['', 'Save', ' $5'], ['$', 'Total', ''], ['5', ' people', '']]) assert.deepEqual(read(lead, text, tail), [], lead + '|' + text + '|' + tail);
  assert.deepEqual([' USD ', 'Rs.', '$'].map(D.currencyOnly), [true, true, true]);
  assert.deepEqual(['USD rate', '5 USD', ''].map(D.currencyOnly), [false, false, false]);
});

test('of a typed value only what may be a secret is kept out of what is stored', () => {
  const secrets = (value, asks) => D.typedSecrets(value, asks);
  for (const [value, asks] of [['dress', 'Search Product'], ['Great dress, bought 2026, size 42, 10/10', 'Your review'], ['Quillon Okafor', 'Full name'], ['dana@example.com', 'Email'], ['5550100', 'Phone'],
    ['Dana', 'Passenger name'], ['shoes', 'Keywords'], ['SUMMER DRESS', ''], ['iphone15 covid19 1200mm', ''], ['House 12, Street 5, 54000', 'Address'], ['this dress is very nice and it fits me well so i buy', '']]) assert.deepEqual(secrets(value, asks), [], value);
  for (const [value, asks, out] of [['482913', ''], ['QX7F3K-92QDVW', 'Search'], ['use 7F3K92 please', 'Message', ['7F3K92']], ['KZQVMWTR-PLDSHFGN', ''], ['Tr0ub4dor&3', 'Username'], ['73 92 84', ''], ['482 913', ''],
    ['pebble orchard violin canyon ribbon saddle walnut ember falcon tundra mosaic quartz', ''], ['apple river stone', 'Recovery key'], ['apple river', 'recoveryKey'], ['dress', 'Password hint']]) assert.deepEqual(secrets(value, asks), out || [value], value);
});

test('all that is typed into a field known as a secret one is kept out, an ordinary word too; a postal code is none', () => {
  for (const [value, asks] of [['mangolantern', 'Recovery code secret'], ['dress', 'PIN'], ['482913', ' one-time-code'], ['two words', 'user_password'], ['1234', 'accessToken'], ['blue', 'authtoken']]) assert.deepEqual(D.heldSecrets(value, asks), [value], asks);
  for (const [value, asks] of [['54000', 'Postal code zip'], ['Lahore', 'post_code'], ['DE', 'Country code'], ['Dana', 'Passenger name'], ['Dana', 'secretary'], ['2026', 'Year']]) assert.deepEqual(D.heldSecrets(value, asks), [], asks);
  assert.deepEqual(D.heldSecrets('7F3K92 please', 'Passport'), ['7F3K92']);
  // a code editor is no secret field; one for backup codes is
  const source = 'const button = name; open menu and save the page';
  assert.deepEqual([D.heldSecrets(source, 'Code', { lines: true }), D.heldSecrets('blue moon', 'Backup codes', { lines: true }), D.heldSecrets('Lahore', 'Airport code'), D.heldSecrets('open menu', 'Search code'), D.heldSecrets('482913', 'Search code')], [[], ['blue moon'], [], [], ['482913']]);
});

test('a whole recovery phrase leaves text about to be stored, its common words too', () => {
  const key = D.newTypedKey(), phrase = Array(2).fill('pebble orchard violin canyon ribbon saddle walnut ember harbor tundra mosaic velvet').join(' ');
  for (const words of [12, 24]) {
    const said = phrase.split(' ').slice(0, words).join(' ');
    const [hit] = D.findAll('I entered ' + said + ', then went on', { names: false, typed: { key, h: D.typedHashes(key, said), stored: true } }).filter(m => m.kind === 'typed');
    assert.deepEqual([hit.start, hit.end], [10, 10 + said.length], words + ' words');
  }
});

test('tags for blur alone are found by blur, not where text is stored, and leave with a copy only when used', async () => {
  const { tagUse } = await import('../extension/core/typed-tags.js');
  const key = D.newTypedKey(), h = D.typedHashes(key, 'Quillon Verbatimova', { only: 'n:' }), text = 'Hello Quillon Verbatimova';
  const shown = typed => D.findAll(text, { names: false, typed }).filter(m => m.kind === 'typed').length;
  assert.deepEqual([shown({ key, h }), shown({ key, h, stored: true })], [1, 0]);
  const review = D.typedHashes(key, 'Quillon Verbatimova', { only: 'r:' });
  assert.deepEqual([shown({ key, h: review }), shown({ key, h: review, stored: true }), shown({ key, h: review, agents: true }), shown({ key, h, agents: true })], [0, 0, 1, 1], 'an agent finds both kinds');
  assert.equal(shown({ key, h: tagUse(D, key, review).tags(), agents: true }), 0);
  const kept = tagUse(D, key, review); kept.add(text);
  assert.equal(shown({ key, h: kept.tags(), agents: true }), 1);
  const whole = D.typedHashes(key, 'Quillon Verbatimova');
  assert.equal(shown({ key, h: whole, stored: true }), 1);
  const used = tagUse(D, key, h), other = tagUse(D, key, h);
  used.add(text); other.add('Hello there');
  assert.deepEqual([shown({ key, h: used.tags() }), other.tags().length], [1, 0]);
});
