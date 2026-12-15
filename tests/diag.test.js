// Diagnostics log: sanitizer, ring-buffer trimming, page client batching and error filtering.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/diag.js';

const D = globalThis.ABX.diag;

test('sanitize keeps the type, source and numbers, and cuts URLs to their origin', () => {
  const e = D.sanitize({ t: 5, src: 'content', type: 'page.hello', tabId: 12, reconnects: 2, frozen: false, url: 'https://mail.google.com/mail/u/0/#inbox/FMfcgz?x=secret' });
  assert.deepEqual(e, { t: 5, src: 'content', type: 'page.hello', tabId: 12, reconnects: 2, frozen: false, origin: 'https://mail.google.com' });
});

test('sanitize drops content-bearing fields: title, text, value, label, target, context, name, events', () => {
  const e = D.sanitize({ type: 'x', title: 'Inbox - tovan@x.test', text: 'hello', value: 'Sara Ahmed', label: 'Clicked Send', target: 'Send', context: 'Inbox', name: 'Jane', events: [1, 2], json: '{}' });
  for (const k of ['title', 'text', 'value', 'label', 'target', 'context', 'name', 'events', 'json']) assert.equal(k in e, false, k);
});

test('error messages lose quoted text, emails, long digit runs and page URLs but keep code locations', () => {
  const e = D.sanitize({ type: 'error', message: 'Cannot parse "Sara Ahmed 4111 1111 1111 1111" for sara@acme.test at https://app.acme.com/billing/42?t=1 in chrome-extension://abcdefghijklmnopabcdefghijklmnop/content.js:120:4 call +92 300 1234567' });
  assert.equal(e.message, 'Cannot parse "…" for [email] at https://app.acme.com/… in /content.js:120:4 call +[digits]');
  assert.ok(!/Sara|4111|sara@|billing|1234567/.test(JSON.stringify(e)));
});

test('nested objects are kept to two levels with safe keys; arrays are capped', () => {
  const e = D.sanitize({ type: 'export.done', diag: { capture: '1920x1080', mismatched: 0, deep: { a: { b: 1 } } }, list: Array.from({ length: 30 }, (_, i) => i), 'bad key': 1 });
  assert.deepEqual(e.diag, { capture: '1920x1080', mismatched: 0, deep: { a: null } });
  assert.equal(e.list.length, 12);
  assert.equal('bad key' in e, false);
});

test('invalid types are rejected and unknown sources fall back', () => {
  assert.equal(D.sanitize({ type: 'Has Spaces' }), null);
  assert.equal(D.sanitize({ type: '' }), null);
  assert.equal(D.sanitize(null), null);
  assert.equal(D.sanitize({ type: 'x', src: 'evil' }, 'content').src, 'content');
  const long = D.sanitize({ type: 'x', message: 'a'.repeat(5000) });
  assert.ok(long.message.length <= 241);
});

test('ring buffer trims to the cap once the slack is used', () => {
  assert.equal(D.trimCount(100), 0);
  assert.equal(D.trimCount(D.MAX_ENTRIES + 200), 0);
  assert.equal(D.trimCount(D.MAX_ENTRIES + 201), 201);
  assert.equal(D.trimCount(50, 10, 5), 40);
});

test('page client batches entries, caps its queue and flushes once per interval', async () => {
  const sent = [];
  const c = D.createClient('viewer', (b) => { sent.push(b); }, { flushMs: 20, max: 5 });
  for (let i = 0; i < 8; i++) c.log('viewer.fps', { fps: i });
  assert.equal(c.pending, 5);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].map((e) => e.fps), [3, 4, 5, 6, 7]);
  assert.ok(sent[0].every((e) => e.src === 'viewer' && e.type === 'viewer.fps'));
});

test('error hooks log only errors from Offview files, and every unhandled rejection', () => {
  const t = new EventTarget();
  const got = [];
  const off = D.hookErrors(t, (type, d) => got.push([type, d]), (f) => f.startsWith('chrome-extension://me/'));
  const ev = (type, props) => Object.assign(new Event(type), props);
  t.dispatchEvent(ev('error', { message: 'page bug', filename: 'https://site.com/app.js', lineno: 1, colno: 1 }));
  t.dispatchEvent(ev('error', { message: 'our bug', filename: 'chrome-extension://me/content.js', lineno: 9, colno: 2 }));
  t.dispatchEvent(ev('unhandledrejection', { reason: new TypeError('boom') }));
  off();
  t.dispatchEvent(ev('error', { message: 'after off', filename: 'chrome-extension://me/content.js' }));
  assert.deepEqual(got.map((g) => g[0]), ['error', 'unhandledrejection']);
  assert.equal(got[0][1].message, 'our bug');
  assert.equal(got[1][1].message, 'boom');
});
