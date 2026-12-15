import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/words.js';
import '../extension/shared/detect.js';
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
