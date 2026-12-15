import assert from 'node:assert/strict';
import test from 'node:test';
import '../extension/shared/detect.js';
import { projectEvents } from '../extension/agent/export.js';
import { projectVideoEvents } from '../extension/handoff/model.js';

function recording(css) {
  const attributes = { class: 'gallery', 'data-original': 'privateMode', 'data-ignored': 'privateMode' };
  const card = { id: 3, type: 2, tagName: 'article', attributes: { class: 'entry' } };
  const node = { id: 1, type: 2, tagName: 'main', attributes, childNodes: [
    card, { id: 4, type: 2, tagName: 'style', childNodes: [{ id: 5, type: 3, textContent: css }] },
  ] };
  return [{ type: 2, timestamp: 1, data: { node } }, ...['otherMode', 'unknown', 'privateMode', null].map((value, i) => ({
    type: 3, timestamp: i + 2, data: { source: 0, attributes: [{ id: 1, attributes: { 'data-original': value } }] },
  }))];
}

test('protected page video keeps only anonymous percentage flex matches, including changes and removal', () => {
  const events = recording(`
    .gallery[data-original="privateMode"] .entry { flex: 0 0 16.6667%; background: red; opacity:0; --private:0; content:"secret" }
    .gallery[data-original='otherMode'] .entry { flex-basis:50% }
    @media (max-width:999px) { .gallery[data-original=privateMode] .entry { flex:0 0 33.3333% } }`);
  const [first, ...changes] = projectVideoEvents(events, globalThis.ABX.detect);
  const { attributes, childNodes: [card, style] } = first.data.node;
  const selector = `.${attributes.class}[data-layout-0=v0] .${card.attributes.class}`;
  const css = style.childNodes[0].textContent;
  assert.ok(css.includes(`${selector}{flex:0 0 16.6667%}`));
  assert.ok(css.includes(`${selector}{flex:0 0 33.3333%}`));
  assert.ok(css.includes(`${selector.replace('v0', 'v1')}{flex-basis:50%}`));
  assert.equal(attributes['data-layout-0'], 'v0');
  assert.deepEqual(changes.map(e => e.data.attributes[0].attributes['data-layout-0']), ['v1', null, 'v0', null]);
  assert.doesNotMatch(JSON.stringify([first, changes]), /gallery|entry|original|ignored|private|otherMode|unknown|opacity|secret|background/i);
  for (const scopedStyles of [true, false]) {
    const projected = projectEvents(events, () => 'token', undefined, { scopedStyles });
    assert.doesNotMatch(JSON.stringify(projected), /data-layout|flex|privateMode|otherMode/);
  }
});

test('a flex layout match cannot admit unrelated rules, predicates or CSS variables', () => {
  const data = '[data-original="privateMode"]';
  const cases = [
    `.gallery${data} .entry{flex:var(--private)}`, `.gallery${data} .entry{display:flex;width:16%}`,
    `.gallery${data} > .entry{flex:16%}`, `.gallery${data} .entry::before{flex:16%}`,
    `.gallery${data}[data-other=a] .entry{flex:16%}`, `.gallery[data-original*=privateMode] .entry{flex:16%}`,
    `.gallery[title="privateMode"] .entry{flex:16%}`, `.gallery[data-original="privateMode,aside"] .entry{flex:16%}`,
  ];
  for (const css of cases) {
    const output = projectVideoEvents(recording(css), globalThis.ABX.detect);
    assert.doesNotMatch(JSON.stringify(output), /data-layout|flex|width|private|original|aside/i, css);
  }
});
