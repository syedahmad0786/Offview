// An agent's answer where a conversation is drawn (the film, Studio, the offline file): a Markdown heading is its
// words in bold and a list has dots. The signs they are written with are not shown. Search, the list of steps and the
// guide keep the text as it was written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { asideHtml, asideSpans } from '../extension/core/aside-display.js';
import { paintTask } from '../extension/media/paint.js';

const ANSWER = ['## Two days in Porto', '', '**Day 1:** Livraria Lello and the Clérigos church, then dinner in Ribeira.', '**Day 2:** The Dom Luís I bridge and the port cellars.', '',
  '- **Train:** Alfa Pendular, about three hours → Campanhã.', '- **Dinner:** francesinha, near the river ✓', '', 'I did not book anything.'].join('\n');
const drawn = (text, m = {}) => asideSpans({ role: 'agent', text, ...m }, { across: true });
const words = (text, m) => drawn(text, m).map((p) => p.text).join('');

test('a drawn answer shows a heading as bold words and a list with dots', () => {
  assert.equal(words(ANSWER), ['Two days in Porto', '', 'Day 1: Livraria Lello and the Clérigos church, then dinner in Ribeira.', 'Day 2: The Dom Luís I bridge and the port cellars.', '',
    '• Train: Alfa Pendular, about three hours → Campanhã.', '• Dinner: francesinha, near the river ✓', '', 'I did not book anything.'].join('\n'));
  assert.deepEqual(drawn(ANSWER).filter((p) => p.style === 'strong').map((p) => p.text), ['Two days in Porto', 'Day 1:', 'Day 2:', 'Train:', 'Dinner:']);
  assert.equal(words('### A **bold** and `code` heading ###\n* one\n+ two\n  - inner'), 'A bold and code heading\n• one\n• two\n  • inner');
  assert.deepEqual(drawn('### A **bold** and `code` heading ###').map((p) => p.style), ['strong', 'strong', 'strong', 'code', 'strong']);
  assert.equal(words('## Learn C#\n## Why F# ##'), 'Learn C#\nWhy F#', 'only a closing run of signs after a space is taken off');
  assert.equal(asideHtml({ role: 'agent', text: 'First\n## Plan\n- one' }, (s) => s), 'First\n<span class="aside-strong">Plan</span>\n• one');
});

test('what only looks like a heading or a list stays as it is written', () => {
  for (const text of ['#porto is a tag', '-5 degrees at night', '---', '**Bold** first', '1. first\n2. second', 'a - b', '#', '-', 'line\n#2 of the list']) assert.equal(words(text), text.replace(/\*\*/g, ''), text);
  // inside a code block every sign is kept
  const code = 'Run this:\n```sh\n## not a heading\n- not a list\n```\ndone';
  assert.equal(words(code), 'Run this:\n## not a heading\n- not a list\ndone');
  assert.deepEqual(drawn(code).filter((p) => p.style === 'code').map((p) => p.text.trim()), ['## not a heading', '- not a list']);
  // a person's words, a command and its output are never touched
  for (const m of [{ role: 'person' }, { intent: 'command' }, { intent: 'output' }]) assert.equal(words('## as typed\n- as typed', m), '## as typed\n- as typed');
});

test('search, the list of steps and the guide read the text as it was written', () => {
  assert.equal(asideSpans({ role: 'agent', text: ANSWER }).map((p) => p.text).join('').split('\n')[0], '## Two days in Porto');
  assert.ok(asideSpans({ role: 'agent', text: ANSWER }).map((p) => p.text).join('').includes('\n- Train:'));
  assert.ok(asideSpans({ role: 'agent', text: ANSWER }, { keepFences: true, across: true }).map((p) => p.text).join('').startsWith('## Two days in Porto'));
});

test('a path in a heading or in a list item is hidden as one path', () => {
  for (const [text, shown] of [
    ['## Saved /home/x/**report**/a.txt', 'Saved [local file]'], ['## /home/x/a.txt', '[local file]'], ['# In `C:\\Users\\x\\a.txt` now', 'In [local file] now'],
    ['- In /home/x/**report**/a.txt', '• In [local file]'], ['- /home/x/**one**/a\n- /home/x/**two**/b', '• [local file]\n• [local file]'], ['* `~/plans/a.md` is ready', '• [local file] is ready'],
    ['## Files\n- /home/x/a.txt\n- src/b.js', 'Files\n• [local file]\n• src/b.js'],
  ]) assert.equal(words(text), shown, text);
});

test('the film draws the answer without its signs', () => {
  const drawnText = [];
  let font = '400 10px x';
  const size = () => Number(/(\d+)px/.exec(font)?.[1] || 10);
  const ctx = new Proxy({}, {
    get(_, key) {
      if (key === 'font') return font;
      if (key === 'measureText') return (t) => ({ width: String(t).length * size() * 0.5 });
      if (key === 'fillText') return (t) => drawnText.push(String(t));
      if (key === 'createImageData') return () => ({ data: new Uint8ClampedArray(4) });
      if (key === 'getImageData') return () => ({ data: [19, 251, 7, 255] });
      return () => {};
    },
    set(_, key, value) { if (key === 'font') font = value; return true; },
  });
  paintTask({ getContext: () => ctx }, [{ role: 'agent', intent: 'result', t: 0, text: ANSWER }], 0, 1)(1);
  const all = drawnText.join('');
  assert.ok(all.includes('Two days in Porto') && all.includes('Train:') && all.includes('I did not book anything.'), all);
  assert.ok(!all.includes('#') && !drawnText.includes('-') && drawnText.filter((w) => w === '•').length === 2, drawnText.join('|'));
});
