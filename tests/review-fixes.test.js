// Regression tests for the pre-landing review fixes.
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

test('the values of a sign-in leave an address, ordinary parameters stay', () => {
  const left = (query) => Object.fromEntries(new URL(P.redactUrl('https://accounts.example.com/signin?' + new URLSearchParams(query))).searchParams);
  const part = 'AJi8hAPx7Kq2LmZ94vTnRw3sYb6D-1uE_c0Gf5', secret = 'Zk3vQ9';
  for (const name of ['rapt', 'code_challenge', 'code', 'code_verifier', 'id_token', 'access_token', 'assertion', 'client_assertion', 'SAMLRequest', 'SAMLResponse', 'RelayState', 'sid', 'nonce', 'state', 'token', 'login_token', 'csrf_token', 'session_state'])
    assert.deepEqual(left({ [name]: secret, hl: 'en' }), { [name]: 'redacted', hl: 'en' }, name);
  assert.deepEqual(left({ part, ticket: 'ST-1856339-aA5Yuvrxzpv8', login_hint: 'dana@accounts.test' }), { part: 'redacted', ticket: 'redacted', login_hint: 'redacted' });
  const plain = { part: 'chapter-12-introduction', ticket: '48213', login_hint: 'work', code_challenge_method: 'S256', scope: 'openid email', client_id: '4711.apps.example', response_type: 'code', q: 'red dress', nonces: 'a', stateful: 'yes', party: 'spring', particle: 'x' };
  assert.deepEqual(left(plain), plain);
  const url = 'https://shop.example.com/search?q=red+dress&part=2&next=/cart%3Fsize%3D42#reviews';
  assert.equal(P.redactUrl(url), url);
});

test('an address inside a parameter is cleaned like the address itself', () => {
  const inner = 'https://accounts.example.com/consent?hl=en&rapt=Zk3vQ9', twice = 'https://a.example/?continue=' + encodeURIComponent(inner);
  const redacted = P.redactUrl('https://b.example/?continue=' + encodeURIComponent(twice) + '&next=' + encodeURIComponent('/home?code_verifier=Zk3vQ9&tab=2') + '&hl=de');
  assert.ok(!redacted.includes('Zk3vQ9'), redacted);
  const u = new URL(redacted).searchParams;
  assert.equal(u.get('next'), '/home?code_verifier=redacted&tab=2');
  assert.equal(new URL(new URL(u.get('continue')).searchParams.get('continue')).searchParams.get('hl'), 'en');
  // one that cannot be read, and a second parameter of the same name, stay
  for (const [value, name] of [['HELP-42', 'ticket'], ['adult', 'ticket'], ['https://a.example:99999/x?y=1', 'u']]) assert.equal(new URL(P.redactUrl('https://b.example/?rapt=Zk3vQ9&' + new URLSearchParams({ [name]: value }))).searchParams.get(name), value);
  assert.deepEqual(new URL(P.redactUrl('https://b.example/?next=/a?x=1&next=/b?token=Zk3vQ9')).searchParams.getAll('next'), ['/a?x=1', '/b?token=redacted']);
  assert.equal(P.redactUrl('https://b.example/#next=' + encodeURIComponent('/a?rapt=Zk3vQ9')), 'https://b.example/#next=%2Fa%3Frapt%3Dredacted');
});

// A sign-in value the address parser does not see. Each address must lose the value and keep the rest.
const hiddenValues = {
  'an inner address without a scheme': ['?continue=//accounts.example.com/x?rapt=Zk3vQ9&hl=de', '?continue=accounts.example.com/x?rapt=Zk3vQ9&hl=de'],
  'an inner path without its first slash': ['?next=callback?code=Zk3vQ9&hl=de', '?next=?code=Zk3vQ9&hl=de', '?next=code=Zk3vQ9&hl=de'],
  'an inner address encoded twice or three times': ['?continue=https%253A%252F%252Fa.example%252F%253Frapt%253DZk3vQ9&hl=de', '?continue=%25252Fcallback%25253Fcode%25253DZk3vQ9&hl=de', '?q=5%25&continue=//a.example/5%25%253Frapt%253DZk3vQ9&hl=de'],
  'an inner address after a space': ['?continue=%20https://a.example/%3Frapt=Zk3vQ9&hl=de', '?continue=+/callback%3Fcode=Zk3vQ9&hl=de'],
  'a name written as a list': ['?rapt[]=Zk3vQ9&hl=de', '?token%5B0%5D=Zk3vQ9&hl=de', '?next=//a.example/?rapt[]=Zk3vQ9&hl=de', '#access_token[]=Zk3vQ9&hl=de'],
  'a value after a semicolon': [';rapt=Zk3vQ9?hl=de', ';v=2;rapt=Zk3vQ9/form?hl=de', '?a=1;rapt=Zk3vQ9&hl=de', '?a;rapt=Zk3vQ9&hl=de', '#/route;token=Zk3vQ9?hl=de'],
  'a value inside JSON': ['?data=' + encodeURIComponent('{"code":"Zk3vQ9","page":2}') + '&hl=de', '?data=' + encodeURIComponent('{"a":{"access_token" : "x\\"Zk3vQ9"}}') + '&hl=de', '?data=' + encodeURIComponent('{"otp":7139284650}').replace('7139284650', '7139Zk3vQ9') + '&hl=de'],
};
for (const [name, addresses] of Object.entries(hiddenValues)) test('a sign-in value leaves an address: ' + name, () => {
  for (const address of addresses) {
    const clean = P.redactUrl('https://b.example/signin' + address);
    assert.ok(!clean.includes('Zk3vQ9') && clean.includes('redacted'), address + ' -> ' + clean);
    assert.ok(clean.startsWith('https://b.example/signin') && clean.endsWith('hl=de'), 'the rest stays: ' + clean);
  }
});

test('ordinary addresses stay letter for letter', () => {
  for (const address of [
    '?q=how+to+read+code=5+in+an+address&hl=de', '?q=code=5+means+what', '?q=what%20is%20"token="%20in%20a%20link', '?q=50%25+off;+size=4',
    '?next=//shop.example/cart?size=42&tab=2', '?next=https%253A%252F%252Fshop.example%252Fcart%253Fsize%253D42', '?next=+/cart%3Fsize=42', '?ids[]=4&ids[]=5&filter[size]=42',
    '?view=' + encodeURIComponent(JSON.stringify({ columns: Array.from({ length: 200 }, (_, i) => ({ id: i, name: 'Column ' + i, codes: ['a', 'b'], keyword: 'code' })), sort: { by: 'price' } })),
    ';v=1.2;lang=de/list;size=42?a=1;b=2&c', '#/list;size=42?tab=2', '#section=3;row=4', '/%zz?a=%zz&b=100%',
  ]) assert.equal(P.redactUrl('https://b.example/shop' + address), 'https://b.example/shop' + address);
});

test('a very long address does not hold up the page it was read in', () => {
  const at = performance.now();
  P.redactUrl('https://b.example/?z=' + encodeURIComponent('?a='.repeat(40000)));
  assert.ok(performance.now() - at < 3000);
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
