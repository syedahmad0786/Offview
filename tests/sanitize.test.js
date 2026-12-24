import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/sanitize.js';
import '../extension/shared/detect.js';

const { createSanitizer } = globalThis.ABX.sanitize;
const D = globalThis.ABX.detect;
const TYPED = 'Zebra Quartz 4711';

// a full snapshot: html > body > [input#1, textarea, div[contenteditable] > p > text, select, button, hidden input]
function snapshot() {
  return { type: 2, data: { node: { type: 0, id: 1, childNodes: [
    { type: 1, id: 2, name: 'html' },
    { type: 2, id: 3, tagName: 'html', attributes: {}, childNodes: [
      { type: 2, id: 4, tagName: 'body', attributes: {}, childNodes: [
        { type: 2, id: 10, tagName: 'input', attributes: { type: 'text', value: TYPED, 'aria-label': 'Write to jane.doe@example.com' }, childNodes: [] },
        { type: 2, id: 11, tagName: 'textarea', attributes: { value: TYPED }, childNodes: [{ type: 3, id: 12, textContent: TYPED }] },
        { type: 2, id: 13, tagName: 'div', attributes: { contenteditable: 'true' }, childNodes: [
          { type: 2, id: 14, tagName: 'p', attributes: {}, childNodes: [{ type: 3, id: 15, textContent: TYPED }] }] },
        { type: 2, id: 16, tagName: 'select', attributes: { value: 'pk' }, childNodes: [{ type: 2, id: 17, tagName: 'option', attributes: { value: 'pk', selected: true }, childNodes: [] }] },
        { type: 2, id: 18, tagName: 'input', attributes: { type: 'submit', value: 'Send' }, childNodes: [] },
        { type: 2, id: 19, tagName: 'input', attributes: { type: 'hidden', value: 'csrf-secret-token-123' }, childNodes: [] },
        { type: 2, id: 20, tagName: 'p', attributes: { title: 'Hello' }, childNodes: [{ type: 3, id: 21, textContent: 'Page text stays' }] },
      ] }] }] }, initialOffset: { top: 0, left: 0 } } };
}
const inc = (data) => ({ type: 3, data });

test('Strict full snapshot: values, textarea text and editable text never survive; page text and button labels do', () => {
  const s = createSanitizer({ strict: true });
  const ev = s.event(snapshot());
  const j = JSON.stringify(ev);
  assert.ok(!j.includes('Zebra') && !j.includes('Quartz') && !j.includes('4711'), j);
  assert.ok(!j.includes('csrf-secret-token-123'));
  assert.ok(j.includes('"value":"Send"'), 'a submit button keeps its label');
  assert.ok(j.includes('"value":"pk"'), 'a select keeps its option value');
  assert.ok(j.includes('Page text stays'));
  assert.ok(j.includes('jane.doe@example.com'), 'outside Strict, attributes other than value are page content');
});

test('Strict mutations: a value attribute synced from typing, textarea and editable text, input events', () => {
  const s = createSanitizer({ strict: true });
  s.event(snapshot());
  const evs = [
    inc({ source: 0, texts: [], removes: [], adds: [], attributes: [{ id: 10, attributes: { value: TYPED } }] }),
    inc({ source: 0, texts: [{ id: 12, value: TYPED }, { id: 15, value: TYPED }, { id: 21, value: 'New page text' }], removes: [], adds: [], attributes: [] }),
    inc({ source: 0, texts: [], removes: [], attributes: [], adds: [
      { parentId: 4, nextId: null, node: { type: 2, id: 30, tagName: 'textarea', attributes: { value: TYPED }, childNodes: [{ type: 3, id: 31, textContent: TYPED }] } },
      { parentId: 14, nextId: null, node: { type: 3, id: 32, textContent: TYPED } },
      { parentId: 4, nextId: null, node: { type: 2, id: 33, tagName: 'input', attributes: { value: TYPED }, childNodes: [] } }] }),
    inc({ source: 0, texts: [{ id: 31, value: TYPED }], removes: [], adds: [], attributes: [{ id: 999, attributes: { value: TYPED } }] }),
    inc({ source: 5, id: 10, text: '*****', isChecked: false }),
    inc({ source: 5, id: 16, text: 'pk', isChecked: false }),
  ];
  for (const e of evs) s.event(e);
  const j = JSON.stringify(evs);
  assert.ok(!j.includes('Zebra') && !j.includes('Quartz') && !j.includes('4711'), j);
  assert.ok(j.includes('New page text'));
  assert.equal(evs[4].data.text, '');
  assert.equal(evs[5].data.text, 'pk');
});

test('text added inside a blocked element (Strict blocks editors) is emptied', () => {
  const s = createSanitizer({ strict: true, redactText: (t) => t });
  const ev = snapshot();
  ev.data.node.childNodes[1].childNodes[0].childNodes.push({ type: 2, id: 40, tagName: 'div', attributes: { rr_width: '320px', rr_height: '30px' }, childNodes: [] });
  s.event(ev);
  const add = inc({ source: 0, texts: [], removes: [], attributes: [], adds: [{ parentId: 40, nextId: null, node: { type: 3, id: 41, textContent: 'K' } }] });
  const txt = inc({ source: 0, texts: [{ id: 41, value: TYPED }], removes: [], adds: [], attributes: [] });
  s.event(add); s.event(txt);
  assert.equal(add.data.adds[0].node.textContent, '');
  assert.equal(txt.data.texts[0].value, '');
});

test('page originals preserve fields and editors but never password, card, hidden or unknown field values', () => {
  const s = createSanitizer();
  const full = snapshot();
  const body = full.data.node.childNodes[1].childNodes[0].childNodes;
  for (const [i, attrs] of [{ type: 'password' }, { autocomplete: 'section-blue billing CC-NUMBER' }, { autocomplete: 'cc-csc' }].entries()) {
    body.push({ type: 2, id: 30 + i, tagName: 'input', attributes: { ...attrs, value: 'sensitive' } });
  }
  s.event(full);
  assert.equal((JSON.stringify(full).match(/Zebra Quartz/g) || []).length, 4);
  assert.doesNotMatch(JSON.stringify(full), /sensitive|csrf-secret/);
  const change = attrs => s.event(inc({ source: 0, attributes: attrs }));
  const input = id => s.event(inc({ source: 5, id, text: TYPED })).data.text;
  for (const id of [10, 11]) assert.equal(input(id), TYPED);
  for (const id of [19, 30, 31, 32, 999]) assert.equal(input(id), '');
  change([{ id: 30, attributes: { type: 'text' } }]);
  assert.equal(input(30), '');
  const ev = change([{ id: 10, attributes: { value: TYPED } }, { id: 11, attributes: { autocomplete: 'cc-csc', value: 'sensitive' } }]);
  assert.equal(ev.data.attributes[0].attributes.value, TYPED);
  assert.doesNotMatch(JSON.stringify(ev), /sensitive/);
  assert.equal(input(11), '');
  const text = s.event(inc({ source: 0, texts: [{ id: 15, value: TYPED }] }));
  assert.equal(text.data.texts[0].value, TYPED);
});

test('a node whose type turns into a password field later loses its value too', () => {
  const s = createSanitizer({ strict: false });
  s.event(snapshot());
  const e = inc({ source: 0, texts: [], removes: [], adds: [], attributes: [{ id: 18, attributes: { type: 'password', value: TYPED } }] });
  s.event(e);
  assert.ok(!JSON.stringify(e).includes('Zebra'));
});

test('a password reveal stays protected through a fresh snapshot of the same field', () => {
  const field = { type: 'password', getAttribute: () => null };
  const s = createSanitizer({ field: id => id === 10 ? field : null });
  const input = () => s.event(snapshot()).data.node.childNodes[1].childNodes[0].childNodes[0].attributes;
  assert.equal(input().value, undefined);
  field.type = 'text';
  assert.equal(input().value, undefined);
  assert.equal(s.event(inc({ source: 5, id: 10, text: TYPED })).data.text, '');
});

test('a revealed password is still known to a sanitizer made later, and says so by node id', () => {
  const field = { type: 'password', getAttribute: () => null };
  const secrets = new WeakSet();
  const make = () => createSanitizer({ secrets, field: id => id === 10 ? field : null });
  make().event(snapshot());
  field.type = 'text';
  const s = make();
  assert.equal(s.event(snapshot()).data.node.childNodes[1].childNodes[0].childNodes[0].attributes.value, undefined);
  assert.equal(s.event(inc({ source: 5, id: 10, text: TYPED })).data.text, '');
  assert.equal(s.secret(10), true);
  assert.equal(s.secret(18), false);
});

test('protected snapshots omit destinations but retain links, labels and unrelated SVG/media URLs', () => {
  function doc() {
    return { type: 2, data: { node: { type: 0, id: 1, childNodes: [
      { type: 2, id: 2, tagName: 'a', attributes: { href: '/wiki/Pavora_Fenlark', ping: '/log/Pavora', attributionsrc: '/track/Pavora', download: 'Pavora', class: 'result' },
        childNodes: [{ type: 3, id: 3, textContent: 'See more results' }] },
      { type: 2, id: 4, tagName: 'area', attributes: { href: '/find?search=V%C3%A9rine+Caf%C3%A9ro', alt: 'Map result' } },
      { type: 2, id: 5, tagName: 'a', isSVG: true, attributes: { 'xlink:href': '/jump?returnTo=%2Fsearch%3Fq%3DNivella%2BTrinvale' } },
      { type: 2, id: 6, tagName: 'use', isSVG: true, attributes: { 'xlink:href': '#icon' } },
      { type: 2, id: 7, tagName: 'img', attributes: { src: '/logo.png' } },
    ] } } };
  }
  for (const strict of [false, true]) {
    const s = createSanitizer({ strict, scrubUrl: (v) => v, scrubText: (v) => v, redactText: (v) => v });
    assert.equal(s.event(doc()).data.node.childNodes[0].attributes.href, '/wiki/Pavora_Fenlark');
    const [a, area, svg, use, img] = s.event(doc(), true).data.node.childNodes;
    assert.deepEqual(a.attributes, { class: 'result' });
    assert.equal(a.tagName, 'a');
    assert.equal(a.childNodes[0].textContent, 'See more results');
    assert.deepEqual(area.attributes, { alt: 'Map result' });
    assert.deepEqual(svg.attributes, {});
    assert.deepEqual(use.attributes, { 'xlink:href': '#icon' });
    assert.deepEqual(img.attributes, { src: '/logo.png' });
  }
});

test('protected mutations omit added destinations and clear updated ones, even if the node is unknown', () => {
  const s = createSanitizer();
  const a = { type: 2, id: 40, tagName: 'a', attributes: { href: '/support' }, childNodes: [] };
  const insert = { type: 2, id: 41, tagName: 'a', attributes: { href: '/wiki/Pavora', ping: '/track/Pavora', class: 'result' },
    childNodes: [{ type: 3, id: 42, textContent: 'Open title match' }] };
  const use = { type: 2, id: 43, tagName: 'use', attributes: { href: '#previous' }, childNodes: [] };
  s.event({ type: 2, data: { node: { type: 0, id: 1, childNodes: [a, use] } } });
  assert.deepEqual(a.attributes, { href: '/support' });
  const attributes = [
    { id: 40, attributes: { href: '/find?search=Pavora', download: 'Pavora', title: 'New label' } },
    { id: 43, attributes: { href: '#current' } },
    { id: 999, attributes: { 'xlink:href': '/wiki/Nivella', ping: '/log/Trinvale' } },
  ];
  s.event(inc({ source: 0, adds: [{ parentId: 1, node: insert }], attributes }), true);
  assert.deepEqual(insert.attributes, { class: 'result' });
  assert.equal(insert.childNodes[0].textContent, 'Open title match');
  assert.deepEqual(attributes.map((a) => a.attributes), [
    { href: null, download: null, title: 'New label' }, { href: '#current' }, { 'xlink:href': null, ping: null },
  ]);
});

test('Strict: accessibility and tooltip attributes pass the detectors', () => {
  const s = createSanitizer({ strict: true, redactText: (t) => D.redactText(t, { names: true }) });
  const ev = s.event(snapshot());
  const j = JSON.stringify(ev);
  assert.ok(!j.includes('jane.doe@example.com'), j);
  const m = inc({ source: 0, texts: [], removes: [], adds: [], attributes: [{ id: 20, attributes: { title: 'Mail jane.doe@example.com', 'aria-label': 'call +1 415 555 0100' } }] });
  s.event(m);
  assert.ok(!JSON.stringify(m).includes('jane.doe@example.com') && !JSON.stringify(m).includes('555 0100'), JSON.stringify(m));
});

test('one-time-code and card fields named only by their label are never hashed', () => {
  const ok = (f) => D.typedFieldAllowed(f);
  assert.equal(ok({ type: 'text', id: 'f1', name: 'field1', label: 'Verification code' }), false);
  assert.equal(ok({ type: 'text', id: 'f2', name: 'f2', label: 'Card number' }), false);
  assert.equal(ok({ type: 'text', id: 'f3', label: 'CVC' }), false);
  assert.equal(ok({ type: 'text', id: 'f4', label: 'Expiry (MM / YY)' }), false);
  assert.equal(ok({ type: 'text', id: 'f5', label: 'IBAN' }), false);
  assert.equal(ok({ type: 'text', id: 'f6', label: 'Enter the 6-digit code we sent' }), false);
  assert.equal(ok({ type: 'text', id: 'f7', inputmode: 'numeric', maxlength: '6', label: '' }), false);
  assert.equal(ok({ type: 'text', id: 'name', label: 'Customer name' }), true);
  assert.equal(ok({ type: 'tel', id: 'tel', label: 'Telephone' }), true);
  assert.equal(ok({ type: 'text', id: 'q', label: 'Search' }), true);
});

test('live previews: word-start prefixes of a value being typed are replaced, other words stay', () => {
  const { scrubPrefixes } = globalThis.ABX.sanitize;
  const v = ['zorvath plumquist'];
  assert.equal(scrubPrefixes('Hi Zorv', v), 'Hi ••••');
  assert.equal(scrubPrefixes('Hi Zorvath Plum', v), 'Hi ' + '•'.repeat(12));
  assert.equal(scrubPrefixes('Zor is short; Zorvathian stays', v), 'Zor is short; Zorvathian stays');
  assert.equal(scrubPrefixes('nothing typed here', v), 'nothing typed here');
  assert.equal(scrubPrefixes('Results for pizza, not pizzas', ['pizza']), 'Results for •••••, not pizzas');
});

test('live previews pass the sanitizer hook in text nodes, text mutations and tooltip attributes', () => {
  const s = createSanitizer({ strict: false, scrubText: (t) => globalThis.ABX.sanitize.scrubPrefixes(t, ['zorvath plumquist']) });
  s.event(snapshot());
  const m = inc({ source: 0, removes: [], texts: [{ id: 21, value: 'Hi Zorvath Pl' }], attributes: [{ id: 20, attributes: { title: 'Signed as Zorvath' } }],
    adds: [{ parentId: 4, nextId: null, node: { type: 2, id: 50, tagName: 'output', attributes: {}, childNodes: [{ type: 3, id: 51, textContent: 'Hi Zorv' }] } }] });
  s.event(m);
  const j = JSON.stringify(m);
  assert.ok(!/Zorv|Plu/.test(j), j);
});

test('long values: a 5,000-character note shown whole, in part or cut short leaves no run of 3+ of its words', () => {
  const { scrubPrefixes } = globalThis.ABX.sanitize;
  const words = Array.from({ length: 900 }, (_, i) => 'w' + ((i * 7919) % 10007).toString(36) + 'x');
  const note = words.join(' ');
  assert.ok(note.length > 5000);
  const v = [note];
  const strip = (t) => t.replace(/•+/g, '');
  assert.equal(strip(scrubPrefixes('Note: ' + note, v)).trim(), 'Note:');
  const mid = words.slice(400, 420).join(' ');
  assert.ok(!/w/.test(strip(scrubPrefixes('…' + mid + '…', v))));
  assert.equal(scrubPrefixes('w1x and w2x stay', v), 'w1x and w2x stay');
});

const deploy4Note = 'Draft for Zebulon Quarterfield about the Larkspur Vantage renewal: call him on +1 415 555 0199 or write to zq.offview.test@example.net before Friday. The renewal code is 739214 and the backup card ends in 4111 1111 1111 1111. Points to raise: the Ophelion migration slipped by two sprints because the Quillmere export kept timing out on files above forty megabytes; the vendor promised a patch but we have not seen it. Budget stays at the agreed level if the Tessaract dashboards ship by the end of the month. Ask whether the Marrowgate office can host the January workshop, and confirm the invoice address Seventeen Cobblewick Lane, Apartment Nine. Thank you, and remember the purple umbrella.';

test('committed text is scrubbed in protected links, not ordinary default-mode page text', () => {
  const key = D.newTypedKey();
  const typed = { key, h: new Set(D.typedHashes(key, deploy4Note)) };
  const s = createSanitizer({ scrubLinkText: (text) => D.redactLongTyped(text, typed) });
  const text = (id, textContent) => ({ type: 3, id, textContent });
  const el = (id, tagName, ...childNodes) => ({ type: 2, id, tagName, childNodes });
  const echo = text(3, deploy4Note);
  const query = text(7, deploy4Note);
  const label = text(5, 'Search for pages containing ');
  s.event({ type: 2, data: { node: { type: 0, id: 1, childNodes: [
    el(2, 'pre', echo), el(4, 'a', label, el(6, 'strong', query)),
  ] } } }, true);
  assert.equal(query.textContent, '[typed]');
  assert.equal(echo.textContent, deploy4Note);
  assert.equal(label.textContent, 'Search for pages containing ');

  const late = text(8, deploy4Note);
  const texts = [{ id: 7, value: deploy4Note.slice(-100) }, { id: 3, value: deploy4Note }];
  s.event(inc({ source: 0, adds: [{ parentId: 6, node: late }], texts }), true);
  assert.equal(late.textContent, '[typed]');
  assert.deepEqual(texts.map((t) => t.value), ['[typed]', deploy4Note]);
});

test('Deploy 4: Strict sees intact live text before recognizers can break a long note into fragments', () => {
  const { scrubEncoded, scrubPrefixes } = globalThis.ABX.sanitize;
  const values = [deploy4Note.toLowerCase()];
  const live = (t) => scrubPrefixes(t, values);
  const key = D.newTypedKey(), tags = D.typedHashes(key, deploy4Note);
  const redact = (t) => D.placeholderText(t, { names: true, typed: { key, h: tags } });
  const composite = (t) => redact(live(t));
  const sanitizer = createSanitizer({ strict: true, scrubText: live, redactText: redact, scrubUrl: (u) => scrubEncoded(u, composite) });
  sanitizer.event(snapshot());
  const q = new URLSearchParams({ fulltext: '1', search: deploy4Note, lang: 'en' });
  const event = sanitizer.event(inc({ source: 0, adds: [{ parentId: 4, node: { type: 3, id: 23, textContent: composite(deploy4Note) } }],
    attributes: [{ id: 20, attributes: { title: 'Preview: ' + deploy4Note, href: '/w/index.php?' + q } }] }));
  const { title, href } = event.data.attributes[0].attributes;
  assert.equal(title, 'Preview: ' + '•'.repeat(deploy4Note.length));
  assert.equal(event.data.adds[0].node.textContent, '•'.repeat(deploy4Note.length));
  assert.equal(href, '/w/index.php?fulltext=1&search=%E2%80%A2&lang=en');
});

test('Deploy 4: Strict masks full, prefixed and split cross-document echoes without the source DOM', () => {
  const key = D.newTypedKey(), h = D.typedHashes(key, deploy4Note);
  const typed = { key, h: new Set(JSON.parse(JSON.stringify(h))) };
  const tail = 'Thank you, and remember the purple umbrella.';
  const pieces = [...deploy4Note.matchAll(/\S+/g)];
  const split = pieces[Math.floor(pieces.length / 2)].index;
  for (const echo of [deploy4Note, 'You submitted: ' + deploy4Note, deploy4Note.slice(0, split), deploy4Note.slice(split), tail,
    JSON.stringify({ a: deploy4Note.slice(0, split), b: deploy4Note.slice(split) })]) {
    assert.equal(D.redactLongTyped(echo, typed), '[typed]');
  }
  const clear = 'No activity was recorded on this page.';
  assert.equal(D.redactLongTyped(clear, typed), clear);
  assert.equal(D.redactLongTyped(tail, { key: D.newTypedKey(), h }), tail);
  const start = 'Draft for Zebulon Quarterfield about';
  assert.equal(D.redactLongTyped(start, typed), start, 'the initial word run is not fingerprinted');
});

test('bounded note anchors cover later fragments beyond the old character and token caps', () => {
  const words = Array.from({ length: 900 }, (_, i) => 'w' + ((i * 7919) % 10007).toString(36) + 'x');
  const note = words.join(' ');
  assert.ok(note.length > 5000);
  const key = D.newTypedKey(), h = D.typedHashes(key, note), typed = { key, h };
  assert.ok(h.length <= 260);
  for (const fragment of [note, words.slice(431, 458).join(' '), words.slice(-5).join(' ')]) {
    assert.equal(D.redactLongTyped(fragment, typed), '[typed]');
  }
  assert.equal(D.redactLongTyped(note, { key, h: h.slice(0, 1) }), '[typed]', 'the full-note tag is sent first');
  const prefix = note.slice(0, 2000);
  assert.equal(D.redactLongTyped(prefix, { key, h: h.slice(0, 1) }), prefix, 'the exact tag is never truncated');
  assert.deepEqual(D.typedHashes(key, ' '.repeat(1990) + 'unlistedx.example'), [], 'the token cap cannot fingerprint an incomplete word');
  assert.equal(D.redactLongTyped('Short tail', { overflow: true }), '[typed]', 'Strict fails closed if tags were dropped');
  assert.equal(D.redactLongTyped('  ', { overflow: true }), '  ');
});

test('encoded echoes: keep the matching decoded form when plus-as-space is not a match', () => {
  const { scrubEncoded } = globalThis.ABX.sanitize;
  const scrub = (t) => t.replace('first+private string', '[typed]');
  assert.equal(scrubEncoded('We posted first+private%20string', scrub), 'We posted [typed]');
});

test('an element the page itself gives the marks of an empty box keeps its content', () => {
  const { createSanitizer } = globalThis.ABX.sanitize;
  const s = createSanitizer({ leftOut: (id) => id === 5 });
  const box = (id, childNodes) => ({ type: 2, id, tagName: 'div', attributes: { rr_width: '1px', rr_height: '1px' }, childNodes });
  const ev = { type: 2, timestamp: 1, data: { node: { type: 0, id: 1, childNodes: [box(3, [{ type: 3, id: 4, textContent: 'kept' }]), box(5, [])] } } };
  s.event(ev);
  const [page, left] = ev.data.node.childNodes;
  assert.equal(page.childNodes[0].textContent, 'kept');
  assert.deepEqual(page.attributes, {});
  assert.equal(left.attributes.rr_width, '1px');
  const add = { type: 3, timestamp: 2, data: { source: 0, texts: [], removes: [], attributes: [{ id: 3, attributes: { rr_width: '0px' } }], adds: [{ parentId: 5, nextId: null, node: { type: 3, id: 6, textContent: 'K' } }] } };
  s.event(add);
  assert.equal(add.data.adds[0].node.textContent, '');
  assert.ok(!JSON.stringify(add.data.attributes).includes('rr_width'));
});
