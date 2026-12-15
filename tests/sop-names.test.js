// regression re-review: the agent SOP must hide the names Studio's Copy SOP hides. Both go through core/names.js
// sopOptions (names the recorded pages mark as people, learned from the recorded DOM) and core/sop.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/privacy.js';
import '../extension/shared/detect.js';
import { buildSession } from '../extension/core/session.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { indexedSopOptions, learnedNames, sopOptions } from '../extension/core/names.js';
import { createRouter } from '../extension/agent/router.js';
import { fakeDeps } from './agent-fakes.mjs';

const D = globalThis.ABX.detect;
const el = (id, tagName, attributes, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const txt = (id, textContent) => ({ type: 3, id, textContent });

function namedDump() {
  const snapshot = { type: 0, id: 1, childNodes: [el(2, 'html', {}, [el(3, 'body', {}, [
    el(4, 'span', { 'data-hovercard-id': 'u1' }, [txt(5, 'Zainab Quillon')]),
    el(6, 'div', { itemtype: 'https://schema.org/Person' }, [el(7, 'span', { itemprop: 'name' }, [txt(8, 'Tobias Wrenfield')])]),
    el(9, 'div', { class: 'user-avatar' }, [el(10, 'img', { alt: 'Marisol Ketteridge' })]),
    el(11, 'a', { href: 'https://www.linkedin.com/in/okafor-brightwater' }, [txt(12, 'Okafor Brightwater')]),
    el(13, 'button', {}, [txt(14, 'Message Zainab Quillon')]),
  ])])] };
  const events = [
    { type: 4, timestamp: 1000, data: { href: 'https://crm.example.com/contacts', width: 1200, height: 800 } },
    { type: 2, timestamp: 1001, data: { node: snapshot, initialOffset: { left: 0, top: 0 } } },
    { type: 3, timestamp: 1500, data: { source: 0, texts: [], attributes: [], removes: [], adds: [{ parentId: 3, nextId: null, node: el(20, 'span', { 'data-name': '' }, [txt(21, 'Ines Calloway')]) }] } },
  ];
  const steps = [
    { sessionId: 's1000', tabId: 11, ts: 2000, kind: 'click', verb: 'Clicked', target: 'Message Zainab Quillon', label: 'Clicked "Message Zainab Quillon"', url: 'https://crm.example.com/contacts', title: 'Contacts' },
    { sessionId: 's1000', tabId: 11, ts: 2500, kind: 'click', verb: 'Clicked', target: 'Call Ines Calloway', label: 'Clicked "Call Ines Calloway"', url: 'https://crm.example.com/contacts', title: 'Contacts' },
    { sessionId: 's1000', tabId: 11, ts: 2600, kind: 'click', verb: 'Clicked', target: 'Note for Marisol', label: 'Clicked "Note for Marisol"', url: 'https://crm.example.com/contacts', title: 'Contacts' },
  ];
  return {
    format: 'afr-session', version: 2,
    session: { id: 's1000', name: 'CRM work', startedAt: 1000, endedAt: 3000, blurNodes: [{ tabId: 11, nodeId: 13, text: 'Picked Secretname' }] },
    tabs: [{ sessionId: 's1000', tabId: 11, windowId: 1, url: 'https://crm.example.com/contacts', title: 'Contacts', status: 'live' }],
    chunks: [{ tabId: 11, pageId: 'p1', seq: 0, t0: 1000, t1: 3000, events }],
    steps,
  };
}

test('learnedNames: person attributes, Person microdata, avatars, profile links, added nodes and click-to-blur', () => {
  const m = buildSession(namedDump());
  const { knownNames } = learnedNames(m, D, { site: D.siteWords(['https://crm.example.com/']) });
  for (const n of ['Zainab Quillon', 'Tobias Wrenfield', 'Marisol Ketteridge', 'Okafor Brightwater', 'Ines Calloway', 'Picked Secretname', 'Zainab', 'Marisol']) assert.ok(knownNames.has(n), n);
  assert.ok(!knownNames.has('Message Zainab Quillon'), 'button text is not a person');
});

test('learnedNames: a person label that changes or disappears later is still learned (regression re-review)', () => {
  const dump = namedDump();
  const ev = dump.chunks[0].events;
  // after the click the row shows another person: once by a text change, once by replacing the text node, then gone
  ev.push({ type: 3, timestamp: 2100, data: { source: 0, texts: [{ id: 5, value: 'Irene Haskov' }], attributes: [], removes: [], adds: [] } });
  ev.push({ type: 3, timestamp: 2200, data: { source: 0, texts: [], attributes: [], removes: [{ parentId: 7, id: 8 }], adds: [{ parentId: 7, nextId: null, node: txt(50, 'Bartholomew Ocampo') }] } });
  ev.push({ type: 3, timestamp: 2300, data: { source: 0, texts: [], attributes: [{ id: 20, attributes: { 'data-name': null } }], removes: [{ parentId: 3, id: 6 }], adds: [] } });
  const { knownNames } = learnedNames(buildSession(dump), D, {});
  for (const n of ['Zainab Quillon', 'Irene Haskov', 'Tobias Wrenfield', 'Bartholomew Ocampo', 'Ines Calloway']) assert.ok(knownNames.has(n), n);
  assert.ok(![...knownNames].some((n) => /Wrenfield.*Ocampo|Ocampo.*Wrenfield/.test(n)), 'a replaced text node does not glue old and new text');
});

test('agent SOP equals Studio Copy SOP on a recording with learned names, and hides them', async () => {
  const dump = namedDump();
  // Studio: Copy SOP builds the model and calls buildSopMarkdown with sopOptions(blurOpts(), model)
  const model = buildSession(dump);
  const studioOpts = { amounts: false, names: true, terms: [], knownNames: [], self: [], site: D.siteWords(['https://crm.example.com/contacts']), typed: null };
  const studio = buildSopMarkdown(model, { blur: true, detect: D, opts: sopOptions(studioOpts, model, D) });
  // agent: recording.sop through the router and the worker's composition
  const { deps, db } = fakeDeps();
  db.settings.privateSuggested = false;
  db.sessions.set('s1000', Object.assign(db.sessions.get('s1000'), dump.session));
  deps.loadSession = async () => namedDump();
  const r = createRouter(deps);
  const res = await r.handle({ v: 1, id: 1, cmd: 'recording.sop', args: { id: 's1000' } });
  assert.equal(res.ok, true, JSON.stringify(res.error));
  const agent = res.result.markdown;
  for (const md of [studio, agent]) {
    assert.doesNotMatch(md, /Zainab|Quillon|Ines|Calloway|Marisol/);
    assert.match(md, /Message \\\[name\\\]/);
  }
  assert.equal(agent, studio);
});

test('agent step log hides learned names too (recording.get)', async () => {
  const { deps, db } = fakeDeps();
  const dump = namedDump();
  db.settings.privateSuggested = false;
  db.steps.set('s1000', dump.steps);
  db.tabs.set('s1000', dump.tabs);
  deps.learnedNames = async () => { const m = buildSession(dump); const L = learnedNames(m, D, {}); return { knownNames: [...L.knownNames], self: [...L.self] }; };
  const r = createRouter(deps);
  const res = await r.handle({ v: 1, id: 1, cmd: 'recording.get', args: { id: 's1000' } });
  assert.equal(res.ok, true);
  assert.doesNotMatch(JSON.stringify(res.result.steps), /Zainab|Quillon|Ines|Calloway|Marisol/);
});

test('indexed SOP scans mutations across chunk boundaries but never joins nodes from two pages', async () => {
  const d = namedDump();
  const first = d.chunks[0];
  const mutate = value => ({ type: 3, timestamp: 2900, data: { source: 0, texts: [{ id: 5, value }] } });
  const opts = await indexedSopOptions({}, { session: d.session, tabs: [] }, D, [
    first, { pageId: first.pageId, events: [mutate('Irene Haskov')] },
    { pageId: 'another-page', events: [mutate('Absent Person')] },
  ]);
  assert.ok(opts.knownNames.includes('Zainab Quillon') && opts.knownNames.includes('Irene Haskov'));
  assert.ok(!opts.knownNames.includes('Absent Person'));
});
