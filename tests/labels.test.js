import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/labels.js';

const { labelFromDescriptor: lab, cap } = globalThis.ABX.labels;
const TOVAN = 'Click here to switch AI Suite New Ask AI Launchpad Agency Dashboard Contacts Conversations Calendars Opportunities Payments';

test("the test container click never becomes a label from its text", () => {
  const s = lab({ kind: 'click', el: null, own: { tag: 'div', text: '' }, context: {} });
  assert.equal(s.label, 'Clicked in the page');
  assert.ok(!s.label.includes('Click here'));
  // the extractor passes own text only when it is short; even if it passes the long text, it is not used
  const s2 = lab({ kind: 'click', el: null, own: { tag: 'div', text: TOVAN }, context: { role: 'navigation' } });
  assert.equal(s2.label, 'Clicked in navigation');
  assert.deepEqual([s2.verb, s2.target], ['Clicked in', 'navigation']);
  assert.ok(!/switch|Launchpad|Suite/.test(JSON.stringify(s2)));
});

test('a long multi-line text inside an interactive wrapper is not used either', () => {
  const s = lab({ kind: 'click', el: { tag: 'div', role: 'button', text: TOVAN.split(' ').join('\n') }, context: { heading: 'Agency' } });
  assert.equal(s.label, 'Clicked in Agency');
  const s2 = lab({ kind: 'click', el: { tag: 'a', text: TOVAN }, context: { label: 'Sub-account switcher' } });
  assert.equal(s2.label, 'Clicked in Sub-account switcher');
});

test('buttons and links use their text, capped at 40 chars with an ellipsis', () => {
  assert.equal(lab({ kind: 'click', el: { tag: 'button', text: ' Send ' } }).label, 'Clicked Send');
  const s = lab({ kind: 'click', el: { tag: 'button', text: 'Send' }, context: { role: 'dialog', heading: 'New message' } });
  assert.deepEqual({ verb: s.verb, target: s.target, context: s.context }, { verb: 'Clicked', target: 'Send', context: 'New message' });
  assert.equal(lab({ kind: 'click', el: { tag: 'a', text: 'Pricing' } }).label, 'Clicked Pricing');
  const long = lab({ kind: 'click', el: { tag: 'a', text: 'Read the full announcement about our new pricing model' } });
  assert.equal(long.target.length, 40);
  assert.ok(long.target.endsWith('…'));
  assert.equal(cap('x'.repeat(41)).length, 40);
});

test('aria-label wins over text; icon buttons use aria-label, title or alt', () => {
  assert.equal(lab({ kind: 'click', el: { tag: 'button', ariaLabel: 'Archive', text: '' } }).label, 'Clicked Archive');
  assert.equal(lab({ kind: 'click', el: { tag: 'button', ariaLabel: '', labelledBy: 'More options' } }).label, 'Clicked More options');
  assert.equal(lab({ kind: 'click', el: { tag: 'a', text: '', title: 'Settings' } }).label, 'Clicked Settings');
  assert.equal(lab({ kind: 'click', el: { tag: 'a', text: '', alt: 'Home' } }).label, 'Clicked Home');
  assert.equal(lab({ kind: 'click', el: { tag: 'input', type: 'submit', buttonText: 'Sign in' } }).label, 'Clicked Sign in');
});

test('fields use their label, placeholder or name; values are never used', () => {
  const v = 'hunter2-secret-value';
  const a = lab({ kind: 'click', el: { tag: 'input', type: 'text', label: 'Subject', value: v } });
  assert.equal(a.label, 'Clicked into Subject');
  const t = lab({ kind: 'type', el: { tag: 'input', type: 'email', label: '', placeholder: 'Recipients', value: v } });
  assert.equal(t.label, 'Typed in Recipients');
  const n = lab({ kind: 'type', el: { tag: 'textarea', name: 'x', nameAttr: 'first_name', value: v } });
  assert.equal(n.label, 'Typed in first name');
  const p = lab({ kind: 'type', el: { tag: 'input', type: 'password', label: 'Password', value: v } });
  assert.equal(p.label, 'Typed in Password');
  const ce = lab({ kind: 'type', el: { tag: 'div', editable: true, ariaLabel: 'Message Body', text: v } });
  assert.equal(ce.label, 'Typed in Message Body');
  for (const s of [a, t, n, p, ce]) assert.ok(!JSON.stringify(s).includes(v));
  assert.equal(lab({ kind: 'type', el: { tag: 'input', type: 'text' } }).label, 'Typed in a field');
});

test('toggles: checkboxes, radios and switches', () => {
  assert.equal(lab({ kind: 'toggle', checked: true, el: { tag: 'input', type: 'checkbox', label: 'Remember me' } }).label, 'Checked Remember me');
  assert.equal(lab({ kind: 'toggle', checked: false, el: { tag: 'input', type: 'checkbox', label: 'Remember me' } }).label, 'Unchecked Remember me');
  assert.equal(lab({ kind: 'toggle', checked: true, el: { tag: 'input', type: 'radio', label: 'Monthly' } }).label, 'Selected Monthly');
  // ARIA widgets report the state before the click
  assert.equal(lab({ kind: 'click', el: { tag: 'button', role: 'switch', ariaLabel: 'Dark mode', ariaChecked: 'false' } }).label, 'Turned on Dark mode');
  assert.equal(lab({ kind: 'click', el: { tag: 'div', role: 'switch', ariaLabel: 'Dark mode', ariaChecked: 'true' } }).label, 'Turned off Dark mode');
  assert.equal(lab({ kind: 'click', el: { tag: 'div', role: 'checkbox', text: 'Select all', ariaChecked: 'false' } }).label, 'Checked Select all');
  const t = lab({ kind: 'toggle', checked: true, el: { tag: 'input', type: 'checkbox' } });
  assert.equal(t.kind, 'click');
});

test('selects report the field, never the chosen option', () => {
  const s = lab({ kind: 'select', el: { tag: 'select', label: 'Country', value: 'Pakistan', text: 'Pakistan' } });
  assert.equal(s.label, 'Changed Country');
  assert.equal(s.kind, 'select');
  assert.ok(!JSON.stringify(s).includes('Pakistan'));
});

test('Enter, Escape and Tab keys; other keys are ignored', () => {
  assert.equal(lab({ kind: 'key', key: 'Enter', el: { tag: 'input', type: 'search', ariaLabel: 'Search mail' } }).label, 'Pressed Enter in Search mail');
  assert.equal(lab({ kind: 'key', key: 'Escape', el: null }).label, 'Pressed Escape');
  const tab = lab({ kind: 'key', key: 'Tab', el: { tag: 'input', type: 'text', label: 'Name' } });
  assert.deepEqual([tab.verb, tab.target, tab.context], ['Pressed', 'Tab', 'Name']);
  assert.equal(lab({ kind: 'key', key: 'a', el: null }), null);
});

test('short own text is used; context falls back to landmark label, role, then the page', () => {
  assert.equal(lab({ kind: 'click', el: null, own: { tag: 'span', text: 'Inbox' } }).label, 'Clicked Inbox');
  assert.equal(lab({ kind: 'click', el: null, own: null, context: { heading: 'Contacts\nmore', label: 'x', role: 'main' } }).label, 'Clicked in Contacts');
  assert.equal(lab({ kind: 'click', el: null, own: null, context: { label: 'Sidebar menu', role: 'navigation' } }).label, 'Clicked in Sidebar menu');
  assert.equal(lab({ kind: 'click', el: null, own: null, context: { role: 'complementary' } }).label, 'Clicked in sidebar');
  assert.equal(lab({ kind: 'click', el: null, own: null, context: {} }).label, 'Clicked in the page');
});

test('strict privacy redacts target and context', () => {
  const redact = (t) => t.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, (m) => '•'.repeat(m.length));
  const s = lab({ kind: 'click', el: { tag: 'a', text: 'tovan@example.com' } }, { redact });
  assert.ok(!s.label.includes('tovan@'));
  assert.ok(!s.target.includes('tovan@'));
});

test('round 3 item 14: a cryptic name attribute is not used as the field name', () => {
  assert.equal(lab({ kind: 'click', el: { tag: 'input', type: 'text', nameAttr: 'q' } }).target, 'Search');
  assert.equal(lab({ kind: 'type', el: { tag: 'input', type: 'tel', nameAttr: 'p1' } }).target, 'Phone');
  assert.equal(lab({ kind: 'type', el: { tag: 'input', type: 'text', nameAttr: 'x' } }).target, 'a field');
  assert.equal(lab({ kind: 'type', el: { tag: 'input', type: 'text', nameAttr: 'custname' } }).target, 'custname');
});
