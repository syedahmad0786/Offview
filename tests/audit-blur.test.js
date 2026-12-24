import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/words.js';
import '../extension/shared/given-names.js';
import '../extension/shared/detect.js';
import { navLabel } from '../extension/core/routes.js';
import { neutralFileBase } from '../extension/core/format.js';
import { textRedactor } from '../extension/agent/redact.js';
import { blurOptions } from '../extension/core/studio-sop.js';

const D = globalThis.ABX.detect;

test('an amount needs a number and a currency that ends there', () => {
  for (const t of ['echo 1 $Video', 'for i in 2 $Video; do', 'sleep 3 $VIDEO_DIR', 'x = 5 ${HOME}', 'n=4 $(date)', '$Video']) {
    assert.equal(D.placeholderText(t, { amounts: true }), t, t);
  }
  for (const [t, want] of [['costs 100 $ today', 'costs [amount] today'], ['100$', '[amount]'], ['$1,240.00', '[amount]'], ['50 € only', '[amount] only'], ['PKR 85,000', '[amount]']]) {
    assert.equal(D.placeholderText(t, { amounts: true }), want, t);
  }
});

test('typed-text echoes hide real typed values, not ordinary words that were part of one', () => {
  const key = D.newTypedKey();
  const h = new Set([...D.typedHashes(key, 'please review the file Okafor'), ...D.typedHashes(key, 'hello')]);
  const opts = { typed: { key, h }, typedStrict: true, names: false };
  assert.equal(D.placeholderText('the file is ready', opts), 'the file is ready');
  assert.equal(D.placeholderText('reviewing files', opts), 'reviewing files');
  assert.equal(D.placeholderText('please review the file Okafor today', opts), '[typed] today');
  assert.equal(D.placeholderText('Okafor called', opts), '[typed] called', 'an uncommon typed word alone');
  assert.equal(D.placeholderText('hello there', opts), '[typed] there', 'a word typed on its own');
  const long = 'please review the file before sharing with another person tomorrow morning thanks';
  const h2 = new Set(D.typedHashes(key, long));
  assert.equal(D.placeholderText(long, { typed: { key, h: h2 }, typedStrict: true, names: false }), '[typed]', 'a whole value of twelve common words');
  // a recording made before the format marker keeps the strict single-word matching it had
  const other = D.typedHashes(key, 'charlie delta');
  const format = D.typedHashes(key, 'alpha bravo').filter((t) => other.includes(t));
  assert.equal(format.length, 1, 'one format marker shared by every value');
  const legacy = new Set(D.typedHashes(key, 'please review the file Okafor').filter((t) => !format.includes(t)));
  assert.equal(D.placeholderText('the file is ready', { typed: { key, h: legacy }, typedStrict: true, names: false }), '[typed] is ready');
});

test('store and account handles and record IDs in web addresses are hidden; ordinary paths stay', () => {
  const p = (t) => D.placeholderText(t, { names: true });
  assert.equal(p('admin.shopify.com/store/acme-widgets/orders/8123456789'), 'admin.shopify.com/store/[id]/orders/[id]');
  assert.equal(p('Went to admin.shopify.com/store/acme-widgets'), 'Went to admin.shopify.com/store/[id]');
  assert.equal(p('github.com/orgs/northwind/teams'), 'github.com/orgs/[id]/teams');
  assert.equal(p('shop.example.com/products/prd_8f3k29x2'), 'shop.example.com/products/[id]');
  for (const t of ['example.com/blog/2024/11/post-title', 'docs.example.com/guide/getting-started', 'app.example.com/settings/profile', 'studio.example.com/workspaces/new']) assert.equal(p(t), t, t);
  assert.equal(navLabel('https://admin.shopify.com/store/acme-widgets/orders'), 'Went to admin.shopify.com/store');
  assert.equal(navLabel('https://docs.example.com/guide/start'), 'Went to docs.example.com/guide/start');
});

test('conversation text hides names and legal company names for agents and in Studio', () => {
  const said = 'Book a call with Maria Okafor from Northwind Traders Ltd about the order';
  const want = 'Book a call with [name] from [name] about the order';
  assert.equal(textRedactor(D, { blur: { names: true } }, {}).text(said), want);
  assert.equal(D.placeholderText(said, blurOptions({ blur: { names: true } })), want);
});

test('export file names come from the recording time, not its pages', () => {
  const t = new Date(2026, 11, 19, 14, 5).getTime();
  assert.equal(neutralFileBase(t), 'offview-2026-12-19-1405');
  assert.match(neutralFileBase(undefined), /^offview-\d{4}-\d\d-\d\d-\d{4}$/);
});
