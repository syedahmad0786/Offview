import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/words.js';
import '../extension/shared/detect.js';
import { hideHome } from '../extension/core/aside-display.js';
import { uncovered } from '../extension/core/studio-page.js';
import { handoffModel } from '../extension/handoff/model.js';
import { projectCss } from '../extension/agent/export.js';
import { buildSession } from '../extension/core/session.js';
import { sopOptions } from '../extension/core/names.js';
import { traceFixture } from './trace-fixture.mjs';
import { longReview, planted } from './problem-fixture.mjs';

const { detect } = globalThis.ABX;
function project(dump, { opts = {}, ...extra } = {}) {
  const model = buildSession(dump);
  const result = handoffModel(model, { isPrivate: () => false, detect, opts: sopOptions(opts, model, detect), ...extra });
  return { ...result.data, lanes: result.tabs.map(result.project) };
}
const body = snapshot => snapshot.data.node.childNodes[1].childNodes[1];
const bodyOf = dump => body(dump.chunks[0].events[1]);

test('offline projection preserves the seek graph, not raw rows, call ids, thinking, checklists or link destinations', () => {
  const dump = traceFixture();
  const hidden = dump.steps.find(m => m.intent === 'thinking');
  hidden.trace = { tool: 'private_thought' };
  dump.steps.push({ ...hidden, intent: 'checklist', text: 'checklist only' });
  dump.steps.find(m => m.intent === 'trace').text = 'trace-only text';
  dump.session.startedBy = { callerKey: 'private-caller' };
  const file = project(dump);
  assert.equal(file.trace.steps.length, 10);
  assert.equal(file.trace.sources.length, 4);
  assert.equal(file.trace.steps.filter(s => s.reason).length, 2);
  assert.equal(file.trace.tools.length, 5);
  assert.equal(file.trace.skills[0].name, 'Sky Atlas');
  assert.deepEqual(file.trace.replies[0].sources.map(s => file.trace.steps[s.step].tabId), [41, 42]);
  assert.equal(file.steps.length, 4);
  assert.equal(file.chat.length, 12);
  const json = JSON.stringify(file);
  assert.match(json, /Moons revealed/);
  assert.doesNotMatch(json, /source conventions|checklist only|private_thought|trace-only text|not-a-source|abcdef123|private-caller/);
});

test('offline projection replaces text in snapshots, DOM changes, captions, trace, chat and headers before packing', () => {
  const dump = traceFixture();
  const key = detect.newTypedKey(), h = detect.typedHashes(key, 'Quillfeather');
  dump.session.typed = { h };
  dump.session.blurNodes = [{ tabId: 41, nodeId: 31, text: 'Maskedvalue' }];
  dump.session.name = 'Quillfeather title';
  dump.tabs[0].title = 'Orchidx private';
  dump.steps.find(m => m.intent === 'plan').text += ' pat@example.org';
  dump.steps.find(m => m.trace?.tool === 'web_search').trace.sources[0].value = 'orders for pat@example.org';
  dump.steps.find(m => m.kind === 'click').target = 'Maskedvalue';
  const node = (id, text, attributes = {}) => ({
    id, type: 2, tagName: 'div', attributes, childNodes: [{ id: id + 1, type: 3, textContent: text }],
  });
  bodyOf(dump).childNodes.push(
    node(31, 'CoveredNotInDictionary'), node(35, 'profileword', { 'data-name': 'ignoreme' }),
    node(37, 'Keep label Quillfeather pat@example.org Orchidx'),
    node(39, 'LaterPerson'), { ...node(41, 'form-value'), tagName: 'textarea' },
  );
  const edit = dump.chunks[0].events[3].data;
  edit.adds.push({ parentId: 31, node: node(45, 'NewCoveredText') });
  edit.texts.push({ id: 32, value: 'NextCoveredText' }, { id: 38, value: 'Another Quillfeather' });
  edit.attributes.push({ id: 39, attributes: { 'aria-label': 'From: LaterPerson' } });
  assert.throws(() => project(dump), /typed-text protection/);
  const file = project(dump, { opts: { typed: { key, h: new Set(h) }, terms: ['Orchidx'], names: false } });
  const json = JSON.stringify(file);
  assert.match(json, /Keep label •+/);
  assert.doesNotMatch(json, /Covered|pat@example|Orchidx|Quillfeather|Maskedvalue|profileword|LaterPerson|form-value/);
  for (const secret of [key, ...h]) assert.ok(!json.includes(secret));
  assert.equal(bodyOf(dump).childNodes.find(n => n.id === 31).childNodes[0].textContent, 'CoveredNotInDictionary');
});

test('HTML preserves anonymous simple scope rules without widening the portable CSS or text policies', () => {
  const dump = traceFixture(), { events } = dump.chunks[0];
  const [head, page] = events[1].data.node.childNodes[1].childNodes;
  const css = `@scope (.omit-ready) { header:not(.omit-open) .omit-shade { opacity:0; background:url(omit-image) } }
    @scope (#omit-root) { p { color:teal; content:"omit-payload" } }
    @scope ([data-omit]) { div { color:red } }
    @scope (.omit-a .omit-b) { header { color:purple } }`;
  head.childNodes.push({ type: 2, id: 75, tagName: 'style', attributes: {}, childNodes: [
    { type: 3, id: 76, isStyle: true, textContent: css },
  ] });
  events[0].data.href += '?omit-raw-parameter';
  page.attributes.id = 'omit-root';
  page.childNodes[0].attributes.class = 'omit-shade';
  page.childNodes[1].childNodes[0].textContent = 'Public report · omit-redaction';
  events[3].data.attributes.push({ id: page.id, attributes: { class: 'omit-ready' } });
  const file = project(dump, { opts: { terms: ['omit-redaction'] } });
  const [meta, snapshot, , edit] = file.lanes[0];
  const style = snapshot.data.node.childNodes[1].childNodes[0].childNodes[0].childNodes[0].textContent;
  const root = body(snapshot);
  assert.equal(projectCss(css, () => 'ignored'), '');
  assert.ok(style.startsWith(`@scope (.${edit.data.attributes[0].attributes.class}){header:not(.e`));
  assert.ok(style.includes(`) .${root.childNodes[0].attributes.class}{opacity:0}}`));
  assert.ok(style.endsWith(`@scope (#${root.attributes.id}){p{color:teal}}`));
  assert.equal(meta.data.href, 'about:blank');
  assert.match(JSON.stringify(file), /Public report/);
  assert.doesNotMatch(JSON.stringify(file), /omit-|data-omit|color:red|color:purple|url\(/);
});

test('a body ID reused by a title in a flat replay does not cover either page', () => {
  const dump = traceFixture();
  const { events } = dump.chunks[0];
  const snapshot = structuredClone(events[1]);
  snapshot.timestamp += 4000;
  const [head, next] = snapshot.data.node.childNodes[1].childNodes;
  head.childNodes.push({ id: next.id, type: 2, tagName: 'title', attributes: {},
    childNodes: [{ id: 25, type: 3, textContent: 'hidden title' }] });
  next.id = 26;
  next.childNodes[1].childNodes[0].textContent = 'lanterns';
  events.splice(-1, 0, snapshot);
  const lane = project(dump).lanes[0];
  const snapshots = lane.filter(e => e.type === 2);
  assert.deepEqual(snapshots.map(e => body(e).childNodes[1].childNodes[0].textContent), ['Venus', 'lanterns']);
  assert.match(JSON.stringify(lane), /Moons revealed/);
  assert.doesNotMatch(JSON.stringify(lane), /hidden title/);
});

test('a new URL and a full snapshot in the same document keep earlier and later protection', () => {
  const dump = traceFixture();
  const { events } = dump.chunks[0];
  const [meta, snapshot] = structuredClone(events);
  meta.timestamp += 4000;
  meta.data.href += '/details';
  snapshot.timestamp += 4000;
  bodyOf(dump).childNodes[0].attributes['data-name'] = 'hidden person';
  body(snapshot).childNodes[0].childNodes[0].textContent = 'formerly covered';
  events.splice(-1, 0, meta, snapshot, { type: 3, timestamp: snapshot.timestamp + 10,
    data: { source: 0, attributes: [{ id: 9, attributes: { 'aria-label': 'From: hidden sender' } }] } });
  const lane = JSON.stringify(project(dump, { opts: { names: false } }).lanes[0]);
  assert.match(lane, /Venus has 0 moons/);
  assert.doesNotMatch(lane, /SKY ATLAS|hidden person|formerly covered|hidden sender|Show moons|Moons revealed/);
});

test('same-URL documents keep independent masks, including when the first document resumes', () => {
  const dump = traceFixture(), t = dump.session.startedAt;
  const [first, second] = dump.chunks;
  second.tabId = first.tabId;
  second.events[0].data.href = first.events[0].data.href;
  dump.session.blurNodes = [{ tabId: first.tabId, nodeId: 6 }];
  const [meta, snapshot] = structuredClone(first.events);
  meta.timestamp = t + 15000;
  meta.data.href += '#details';
  snapshot.timestamp = meta.timestamp + 1;
  body(snapshot).childNodes[3].childNodes[0].textContent = 'resumed words';
  const change = { type: 3, timestamp: t + 16000, data: { source: 0,
    attributes: [{ id: 11, attributes: { 'aria-label': 'From: hidden author' } }],
    adds: [{ parentId: 11, node: { id: 32, type: 3, textContent: 'private addition' } }] } };
  dump.chunks.push({ ...first, t0: meta.timestamp, events: [meta, snapshot, change] });
  body(second.events[1]).childNodes[2].attributes.contenteditable = '';
  first.events.unshift({ type: 3, timestamp: first.t0, data: { source: 0, texts: [{ id: 55, value: 'before meta' }] } });
  const lane = project(dump, { opts: { names: false } }).lanes[0];
  assert.equal(lane[0].type, 4);
  const buttons = lane.filter(e => e.type === 2).map(e => body(e).childNodes[2]);
  assert.deepEqual(buttons.map(n => n.childNodes[0].textContent), ['Show moons', '•••• •••••', 'Show moons']);
  const edits = lane.filter(e => e.type === 3 && e.data.source === 0);
  assert.deepEqual(edits[0].data.texts.map(x => x.value), ['Moons revealed', '••••• ••• • ••••••']);
  assert.deepEqual(edits[1].data.texts.map(x => x.value), ['••••• ••••••••', 'Mars has two moons.']);
  assert.doesNotMatch(JSON.stringify(lane), /before meta|SKY ATLAS|resumed words|hidden author|private addition/);
});

test('offline projection excludes all conversation text and trace when hidden, and never includes screen pixels', () => {
  const dump = traceFixture();
  dump.session.screenLanes = [{ label: 'Private window', bytes: 'pixel-data' }];
  for (const bySetting of [true, false]) {
    dump.session.chatHidden = !bySetting;
    const file = project(dump, { hideChat: bySetting, exclude: new Set([42]) });
    assert.equal(file.hidden, true);
    assert.equal(file.omittedScreens, true);
    assert.equal(file.lanes.length, 1);
    assert.equal(file.steps.length, 2);
    assert.deepEqual(file.chat, []);
    assert.equal(file.trace, null);
    assert.doesNotMatch(JSON.stringify(file), /Mars|Check the moon|web_search|Used |SKILL\.md|echo 2|pixel-data|Private window/);
  }
});

test('offline projection strips asset references, form events and unrecognized payloads; private sites keep no page words', () => {
  const dump = traceFixture();
  const attrs = { src: 'https://assets.invalid/pixels', href: 'https://assets.invalid/link', value: 'InputText',
    srcset: 'https://assets.invalid/other', onclick: 'runCode()', rr_dataURL: 'data:image/png;base64,secret',
    _cssText: '@import "https://assets.invalid"; div{color:red;background:url(https://secret.invalid)}' };
  bodyOf(dump).attributes = attrs;
  dump.chunks[0].events[3].data.attributes.push({ id: 5, attributes: attrs });
  dump.chunks[0].events.push(
    { type: 3, timestamp: dump.session.startedAt + 9000, data: { source: 5, id: 5, text: 'InputText' } },
    { type: 5, timestamp: dump.session.startedAt + 9100, data: { tag: 'custom', payload: 'secret-payload' } },
  );
  assert.doesNotMatch(JSON.stringify(project(dump)), /assets.invalid|InputText|runCode|data:image|secret/);
  const file = project(dump, { isPrivate: () => true });
  assert.doesNotMatch(JSON.stringify(file.lanes), /SKY ATLAS|Show moons|Venus|Mars|Moons revealed/);
  assert.doesNotMatch(JSON.stringify(file.steps), /Show moons|Venus|Mars/);
  assert.doesNotMatch(JSON.stringify(file.trace.groups), /atlas\.example\/(venus|mars)/);
});

test('a trimmed page starts from its current content, without the earlier history or future edits', () => {
  const dump = traceFixture(), t = dump.session.startedAt;
  dump.session.trim = { from: t + 4700, to: t + 10300 };
  bodyOf(dump).childNodes[2].childNodes[0].textContent = 'Before trim';
  dump.chunks[1].events[3].data.texts[0].value = 'After trim';
  const file = project(dump);
  assert.equal(file.lanes[0][1].timestamp, t + 4700);
  assert.match(JSON.stringify(file.lanes[0]), /Moons revealed/);
  assert.doesNotMatch(JSON.stringify(file), /Before trim|After trim|Check the moon counts|Check the difference/);
  assert.ok(file.lanes.flat().every(e => e.timestamp >= t + 4700 && e.timestamp <= t + 10300));
  dump.session.trim.to = t + 7700;
  const shorter = project(dump);
  assert.equal(shorter.tabs.length, 1);
  assert.equal(shorter.lanes.length, 1);
});

test('the colour scheme a page was shown in reaches the offline file, also when the start is trimmed away', () => {
  const dump = traceFixture(), t = dump.session.startedAt;
  const note = (at, dark) => ({ type: 5, timestamp: at, data: { tag: 'abx-scheme', payload: { dark } } });
  const schemes = lane => lane.filter(e => e.type === 5 && e.data.tag === 'abx-scheme').map(e => [e.timestamp - t, e.data.payload]);
  const events = dump.chunks[0].events;
  events.splice(2, 0, note(events[1].timestamp, true)); // as the recorder writes it: after the snapshot, at its time
  assert.deepEqual(schemes(project(dump).lanes[0]), [[events[1].timestamp - t, { dark: true }]], 'the note passes the projection, with nothing but the flag');
  events[2].data.payload = { dark: 'yes', page: 'https://private.example/path' };
  assert.deepEqual(schemes(project(dump).lanes[0])[0][1], { dark: false }, 'only a true flag counts, and nothing else in the note passes');
  events[2].data.payload = { dark: true };
  dump.session.trim = { from: t + 4700, to: t + 10300 };
  const cut = project(dump).lanes[0];
  assert.deepEqual(schemes(cut), [[4700, { dark: true }]], 'a trimmed lane carries the last note to its new start');
  assert.ok(cut.findIndex(e => e.type === 5 && e.data.tag === 'abx-scheme') > cut.findIndex(e => e.type === 2), 'after the page it belongs to');
});

test('a page keeps its own word on the colour schemes it allows, and no other metadata', () => {
  const dump = traceFixture();
  const head = dump.chunks[0].events[1].data.node.childNodes[1].childNodes[0];
  assert.equal(head.tagName, 'head');
  const meta = (id, attributes) => ({ type: 2, id, tagName: 'meta', attributes, childNodes: [] });
  head.childNodes.push(meta(9001, { name: 'color-scheme', content: 'light dark' }), meta(9002, { name: 'Color-Scheme', content: 'only DARK; url(https://private.example)' }),
    meta(9003, { name: 'description', content: 'Private summary of the account' }), meta(9004, { name: 'color-scheme', content: 'sepia' }));
  const lane = project(dump).lanes[0];
  const metas = [];
  (function walk(n) { if (n.tagName === 'meta') metas.push(n.attributes); for (const c of n.childNodes || []) walk(c); })(lane.find(e => e.type === 2).data.node);
  assert.deepEqual(metas.filter(a => a.name), [{ name: 'color-scheme', content: 'light dark' }, { name: 'color-scheme', content: 'only' }, { name: 'color-scheme', content: 'normal' }]);
  assert.doesNotMatch(JSON.stringify(lane), /Private summary|private\.example|sepia|description/);
});

test('a later change to a page\'s color-scheme meta passes with checked words; a change to other metadata does not', () => {
  const dump = traceFixture();
  const events = dump.chunks[0].events;
  const head = events[1].data.node.childNodes[1].childNodes[0];
  head.childNodes.push({ type: 2, id: 9001, tagName: 'meta', attributes: { name: 'color-scheme', content: 'light dark' }, childNodes: [] },
    { type: 2, id: 9003, tagName: 'meta', attributes: { name: 'description', content: 'First summary' }, childNodes: [] });
  const change = (at, id, attributes) => ({ type: 3, timestamp: events[1].timestamp + at, data: { source: 0, texts: [], removes: [], adds: [], attributes: [{ id, attributes }] } });
  events.splice(2, 0, change(10, 9001, { content: 'light' }), change(20, 9003, { content: 'Second private summary' }),
    change(30, 9001, { content: 'DARK https://private.example/x' }), change(40, 9001, { content: 'sepia' }), change(50, 9001, { content: null }));
  const lane = project(dump).lanes[0];
  const seen = lane.filter(e => e.type === 3 && e.data.source === 0).flatMap(e => e.data.attributes).filter(a => a.id === 9001 || a.id === 9003).map(a => [a.id, a.attributes]);
  assert.deepEqual(seen, [[9001, { content: 'light' }], [9003, {}], [9001, { content: 'dark' }], [9001, { content: 'normal' }], [9001, { content: null }]]);
  assert.doesNotMatch(JSON.stringify(lane), /summary|private\.example|sepia/);
});

test('a trimmed checkpoint folds in projected style changes, removals and priorities', () => {
  const dump = traceFixture(), t = dump.session.startedAt;
  dump.session.trim = { from: t + 4700, to: t + 7700 };
  bodyOf(dump).childNodes[2].attributes.style = 'display:none;margin:6px;opacity:0;color:#123';
  dump.chunks[0].events[3].data.attributes.push({ id: 9, attributes: {
    style: { display: 'block', opacity: false, color: ['red', 'important'], background: 'url(https://discard.invalid)' },
  } });
  const checkpoint = project(dump).lanes[0][1].data.node;
  const button = checkpoint.childNodes[1].childNodes[1].childNodes[2];
  assert.equal(button.attributes.style, 'margin:6px;display:block;color:red!important');
});

test('offline Trace keeps Studio problem times, not unmasked titles', () => {
  const dump = longReview();
  const { trace, start } = project(dump, { opts: { terms: ['observation table'] } });
  assert.deepEqual(trace.problems.map(p => [p.kind, p.ts - start]), planted);
  assert.doesNotMatch(JSON.stringify(trace.problems), /observation table/);
  assert.match(trace.problems.find(p => p.kind === 'wait').rule, /gap/);
});

test('a folder of the person is in no step title, note, tab label or title of the HTML file', () => {
  const dump = structuredClone(traceFixture()), where = '/home/jordan-examplesson/project/report.md', step = dump.steps.find(s => s.tabId && s.kind !== 'chat');
  dump.session.name = 'Work in ' + where;
  for (const t of dump.tabs) t.title = 'Index of ' + where;
  dump.steps.push({ ...step, ts: step.ts + 1, kind: 'click', label: `Clicked "${where}"`, verb: undefined, target: undefined },
    { ...step, ts: step.ts + 2, kind: 'note', title: 'Saved to ' + where, label: 'Saved to ' + where, text: 'A copy is in ' + where });
  const data = project(dump), said = JSON.stringify([data.title, data.tabs, data.steps, data.chat, data.trace]);
  assert.ok(!said.includes('jordan-examplesson'), said.slice(Math.max(0, said.indexOf('jordan-examplesson') - 200)));
  assert.ok(data.steps.some(s => s.label === 'Saved to [local file]' && s.note === 'A copy is in [local file]'));
  assert.equal(data.title, 'Work in [local file]');
});

test('the narrow rule takes a path through a person’s own folder and nothing after it, not addresses, routes or code', () => {
  for (const [text, shown] of [
    ['Saved /home/alex/report.md; click Save to finish.', 'Saved [local file]; click Save to finish.'], ['It is in /home/ada/plan.md. The total is 412 EUR.', 'It is in [local file]. The total is 412 EUR.'],
    ['Compare /home/ada/a.md and /Users/ada/b.md, then stop', 'Compare [local file] and [local file], then stop'], ['(see /Users/ada/a)', '(see [local file])'],
    ['C:\\Users\\Ada Lovelace\\My plan\\b.txt is ready', '[local file] plan\\b.txt is ready'], ['c:/users/ada/b.txt', '[local file]'], ['"C:\\\\Users\\\\Ada\\\\b.txt"', '"[local file]"'],
    ['\\\\srv\\Team Files\\Users\\Ada Lovelace\\e.txt', '[local file]'], ['\\\\srv\\Users\\ada\\e', '[local file]'], ['file:///home/ada/b', '[local file]'], ['file:///C:/Users/ada/b', '[local file]'],
    ['/mnt/c/users/ada/d', '[local file]'], ['/mnt/c/Users/ada/d', '[local file]'], ['/var/home/ada/d', '[local file]'], ['cat "/home/ada/x" | head', 'cat "[local file]" | head'], ['/home/ada', '[local file]'],
    ['Open "C:\\Users\\Ada Lovelace" and look', 'Open "[local file]" and look'], ["'\\\\srv\\Team Files\\Users\\Ada Lovelace'", "'[local file]'"], ['"C:\\\\Users\\\\Ada Lovelace"', '"[local file]"'],
    ['Open "C:\\Users\\Ada\\x.md" and "that"', 'Open "[local file]" and "that"'], ['/Volumes/Old Mac HD/Users/ada/x', '[local file]'], ['/c/Users/ada/x', '[local file]'], ['/data/home/ada/x', '[local file]'],
    ['See /mnt/disk and /home/ada/x', 'See /mnt/disk and [local file]'],
  ]) assert.equal(hideHome(text), shown, text);
  for (const text of ['GET /users/41 then verify that status is 200.', 'GET /clients/home/landing', 'GET /api/v1/Users/7, then stop', 'https://shop.example/home/sofas', 'shop.example/users/1', "import x from './a/users/b.js'", 'Clicked /pricing', 'and/or', 'src/home/index.js', 'Opened /home/', 'at 10: users/x']) assert.equal(hideHome(text), text);
  const began = performance.now();
  for (const part of ['/a', '/', '\\', 'c:\\a ', '\\\\a b\\', '/home', '/home/', 'C:\\Users\\', '"C:\\Users\\a ', '/mnt/a b']) hideHome(part.repeat(100000));
  assert.ok(performance.now() - began < 2000, 'long texts stay cheap: ' + (performance.now() - began));
});

test('a password, a code or a key is hidden by the label in the element before it and over several elements, with and without blur', () => {
  const key = 'ghp_' + 'MadeUp0123456789abcdefABCDEF01234567';
  let id = 10;
  const text = textContent => ({ id: id++, type: 3, textContent }), tag = (tagName, ...childNodes) => ({ id: id++, type: 2, tagName, attributes: {}, childNodes });
  const body = () => tag('body', tag('p', tag('b', text('Password:')), text(' made-up-1')), tag('table', tag('tr', tag('td', text('Password')), tag('td', text('made-up-2'))), tag('tr', tag('td', text('Password')), tag('td', text('Strong')))),
    tag('p', text('One-time code')), tag('p', text('482913')), tag('p', text('Code: '), ...[...'482914'].map(c => tag('b', text(c)))), tag('p', ...'4111 1111 1111 1111'.split(' ').flatMap(c => [tag('span', text(c)), text(' ')])),
    tag('p', tag('span', text('Key ' + key.slice(0, 18))), tag('span', text(key.slice(18)))), tag('p', tag('span', text('😀Dana.Finch1@example.com')), tag('span', text('madeup'))), tag('p', text('Postal code')), tag('p', text('90210')), tag('p', text('Password settings')), tag('p', text('Version 2.1'))), read = opts => {
    const events = [{ type: 4, timestamp: 1, data: { href: 'https://a.test/', width: 10, height: 10 } }, { type: 2, timestamp: 2, data: { node: { type: 0, id: 1, childNodes: [tag('html', body())] }, initialOffset: { left: 0, top: 0 } } }];
    const tab = { tabId: 1, start: 0, end: 100, url: 'https://a.test/', firstUrl: 'https://a.test/', navs: [], events, life: [], failed: [], spans: [] };
    const made = handoffModel({ start: 0, end: 100, session: {}, tabs: [tab], steps: [], chat: [] }, { opts, isPrivate: () => false, detect: globalThis.ABX.detect });
    const out = [];
    (function walk(n) { if (n.type === 3) out.push(n.textContent); for (const c of n.childNodes || []) walk(c); })(made.project(tab, null).find(e => e.type === 2).data.node);
    return out.join('|').replace(/•+/g, '•');
  };
  // what a text hides by itself stays hidden when it is read with its neighbours
  for (const [opts, mail] of [[uncovered({}), '😀Dana.Finch1@example.com|madeup'], [{ names: true }, '😀•|•']]) assert.equal(read(opts), 'Password:| •|Password|•|Password|Strong|One-time code|•|Code: ' + '|•'.repeat(13) + '| |Key •|•|' + mail + '|Postal code|90210|Password settings|Version 2.1');
});
