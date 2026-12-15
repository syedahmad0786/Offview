import assert from 'node:assert/strict';
import test from 'node:test';
import '../extension/shared/detect.js';
import { projectCss } from '../extension/agent/export.js';
import { projectVideoEvents } from '../extension/handoff/model.js';

test('local protected layout matches escaped responsive classes to their anonymous element tokens', () => {
  const css = String.raw`
    .stack { display:none; flex-direction:column }
    .\!overflow-hidden { overflow:hidden!important }
    .top-\[48px\] { top:48px }
    @media (min-width:1024px) {
      .lg\:flex { display:flex }
      .lg\:row { flex-direction:row }
      .lg\:\!gap-1\.5 { gap:6px!important }
      .lg\:grid-cols-\[repeat\(2\,minmax\(0\,1fr\)\)\] { grid-template-columns:repeat(2,minmax(0,1fr)) }
      .\!h-\[56px\] { height:56px!important; content:"secret"; background:url(secret) }
    }`;
  const classes = 'stack !overflow-hidden top-[48px] lg:flex lg:row lg:!gap-1.5 lg:grid-cols-[repeat(2,minmax(0,1fr))] !h-[56px]';
  const [first, change] = projectVideoEvents([
    { type: 2, timestamp: 1, data: { node: { type: 2, tagName: 'main', id: 1, attributes: { class: classes },
      childNodes: [{ type: 2, tagName: 'style', id: 2, childNodes: [{ type: 3, id: 3, textContent: css }] }] } } },
    { type: 3, timestamp: 2, data: { source: 0, attributes: [{ id: 1, attributes: { class: 'lg:row lg:!gap-1.5' } }] } },
  ], globalThis.ABX.detect);
  const node = first.data.node;
  const names = node.attributes.class.split(' ');
  const sheet = node.childNodes[0].childNodes[0].textContent;
  const rules = ['display:none;flex-direction:column', 'overflow:hidden!important', 'top:48px', 'display:flex',
    'flex-direction:row', 'gap:6px!important', 'grid-template-columns:repeat(2,minmax(0,1fr))', 'height:56px!important'];
  assert.ok(sheet.includes('@media (min-width:1024px)'));
  for (const [i, rule] of rules.entries()) assert.ok(sheet.includes(`.${names[i]}{${rule}}`), rule);
  assert.equal(change.data.attributes[0].attributes.class, `${names[4]} ${names[5]}`);
  assert.doesNotMatch(JSON.stringify([first, change]), /lg:|grid-cols|stack|overflow-hidden|secret|url\(/);
});

test('unsupported class escapes and attributes cannot broaden a selector or affect portable export', () => {
  const name = () => 'e0';
  const local = s => projectCss(`${s}{display:none}`, name, true);
  for (const token of [String.raw`.x\,nav`, String.raw`.x\)`, String.raw`.lg\:x[private]`, String.raw`.x\:a:private`,
    String.raw`.x\:a\{`, String.raw`.x\:a\\b`, String.raw`.x\:a\;color`, String.raw`.x\:a\['secret'\]`]) assert.equal(local(token), '');
  assert.equal(local(String.raw`.lg\:x,.x\,nav,header`), '.e0,header{display:none}');
  assert.equal(projectCss(String.raw`.lg\:x{display:flex}.\!overflow-hidden{overflow:hidden}`, name), '');
});
