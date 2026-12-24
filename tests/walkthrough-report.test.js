import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/detect.js';
import { buildSession, privateModel } from '../extension/core/session.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { buildMediaTimeline, publicTimeline } from '../extension/core/media-timeline.js';
import { cardAnchors, videoMap } from '../extension/core/walkthrough-report.js';
import { traceFixture } from './trace-fixture.mjs';
import { plainRange } from '../extension/core/plain-video.js';

function guide(dump, options = {}) {
  const model = buildSession(dump);
  const raw = buildMediaTimeline(model);
  const tl = publicTimeline(raw, { R: { text: s => s } });
  const walkthrough = { start: raw.start, durationMs: raw.durationMs, laneOf: new Map(raw.lanes.map(l => [l.tabId, l.lane])),
    lanes: tl.lanes, map: { clips: [{ lane: 1 }], steps: [{ lane: 1, kind: 'click', t: 3800, outMs: 6900 }] }, ...options };
  return buildSopMarkdown(privateModel(model, url => url.includes('/mars')), { blur: true, detect: globalThis.ABX.detect, walkthrough });
}

test('the report keeps turns in order, ties outcomes to unique calls and never prints payloads', () => {
  const dump = traceFixture(), start = dump.session.startedAt;
  dump.session.startedBy = { agent: 'aside' };
  const row = dump.steps.find(m => m.trace?.tool === 'read_file');
  const call = row.trace.call;
  row.trace.args = { data: 'OMIT-ARG' };
  row.text = 'OMIT-TRACE';
  const add = (at, intent, text, trace, extra = {}) => dump.steps.push({ ...row, ts: start + at, intent, text, trace, ...extra });
  add(550, 'action', 'Error', { call, outcome: 'error' });
  add(1300, 'question', 'Use both lists?');
  add(1350, 'instruction', 'Yes, compare both.', null, { role: 'person' });
  add(1900, 'action', 'Used read_file', { call, tool: 'read_file' });
  add(2500, 'action', 'Refused', { call, outcome: 'refused' });
  add(7100, 'action', 'Inspect the chart', { call: 'b'.repeat(24), tool: 'repl' });
  add(7200, 'output', 'Done', { call: 'b'.repeat(24), succeeded: true });
  add(17700, 'result', 'Helper only', null, { task: 2, actor: { id: 2, parentId: 1, kind: 'aside', call } });
  add(19900, 'result', 'Later reply');
  const md = guide(dump);
  assert.match(md, /Linked Aside[\s\S]*Check the moon counts[\s\S]*Use both lists\?[\s\S]*Yes, compare both\.[\s\S]*Inspect the Venus page/);
  assert.match(md, /Tool 1:\*\* read\\_file[\s\S]*Tool 1 outcome:\*\* error/);
  assert.match(md, /Unmatched tool outcome:\*\* refused/);
  assert.match(md, /Tool \d+ outcome:\*\* success/);
  assert.match(md, /R 3800 ms · Browser · lane 1 · V 6900 ms/);
  assert.match(md, /R 12700 ms · Browser · lane 2 · no mapped video step/);
  assert.match(md, /last explicit result before Stop[\s\S]*Venus[\s\S]*Subagent 1 · Result[\s\S]*after Stop[\s\S]*Later reply/);
  assert.doesNotMatch(md, /OMIT|abcdef123|source conventions|echo 2|atlas\.example\/mars/);
});

test('missing and inferred replies stay distinct from an explicit result, even with titled notes off the cut', () => {
  const dump = traceFixture(), start = dump.session.startedAt;
  dump.steps = dump.steps.filter(s => s.kind !== 'chat');
  dump.steps.push({ ts: start + 14000, kind: 'note', tabId: 42, target: 'Recheck', text: 'Used fetch. Failed at /home/OMIT/order' },
    { ts: start + 14500, kind: 'chat', tabId: 0, role: 'agent', src: 'post', text: 'Checking again.' });
  const md = guide(dump);
  assert.match(md, /Task request unavailable[\s\S]*No explicit main-agent result before Stop[\s\S]*No structured tool calls/);
  assert.match(md, /Lane 2 .*no page clip[\s\S]*Agent note · lane 2[\s\S]*Recheck[\s\S]*Used fetch\. Failed at/);
  assert.match(md, /Supplied message[\s\S]*Agent reply:\*\* Checking again/);
  assert.doesNotMatch(md, /OMIT|\*\*Result:|Tool 1/);
});

test('Plain separates the saved recording clock from Trace, video rounding and a quiet tail after Result', () => {
  const dump = traceFixture();
  dump.session.startedBy = { agent: 'cli' };
  const first = Math.min(...dump.chunks.map(c => c.t0));
  dump.session.endedAt = first + 146832;
  dump.steps = dump.steps.filter(s => s.kind !== 'chat');
  dump.steps.push({ kind: 'chat', role: 'agent', intent: 'result', src: 'post', text: 'Done.',
    ts: first + 134391, tabId: 0 });
  const model = buildSession(dump);
  const durationMs = plainRange(model).to - model.start;
  const md = guide(dump, { durationMs, map: { presentation: 'plain', recordingMs: durationMs, durationMs: 146733, steps: [], clips: [] } });
  assert.match(md.split('\n')[2], /Recording 2:26\.832 · Video 2:26\.733/);
  assert.match(md, /## Time and usage\n\n2m 26\.832 s recorded · 2m 14\.391 s Trace span/);
  assert.match(md, /R 134391 ms · Supplied message · last explicit result before Stop/);
  assert.match(md, /<sub>.*R 0:00\.000–2:26\.832/);
  assert.doesNotMatch(md, /2m 14\.391 s recorded/);
  const trim = { from: model.start + 4100, to: model.start + 10550 };
  assert.deepEqual(plainRange({ ...model, session: { ...dump.session, trim } }), trim);
});

test('the hidden report never restores repeated note text or Trace metadata', () => {
  const dump = traceFixture();
  dump.session.chatHidden = true;
  dump.steps.push({ kind: 'note', tabId: 41, ts: dump.session.startedAt + 2000, target: 'Review', text: dump.steps[0].text });
  const md = guide(dump, { repeats: text => text.includes('moon counts') });
  assert.match(md, /Conversation hidden/);
  assert.doesNotMatch(md, /moon counts|\brepl\b|source conventions|Sky Atlas skill|Used|echo 2/);
});

test('a report distinguishes the first recorded page from an observed tab opening without changing ordinary guides', () => {
  const dump = traceFixture(), start = dump.session.startedAt;
  dump.steps = dump.steps.filter(s => s.kind !== 'nav');
  dump.session.startedBy = { agent: 'cli' };
  dump.session.scope = { mode: 'tabs', baseline: [41] };
  dump.tabs.push({ tabId: 43, status: 'uncaptured', firstSeen: start + 17000, url: 'https://missing.test/' });
  const open = (tabId, at) => ({ tabId, ts: start + at, kind: 'open' });
  dump.steps.push(open(41, 100), open(42, 12000));
  const visits = md => md.split('\n').filter(l => l.includes(' · Tab · ') || l.includes('(not captured)'));
  const before = visits(guide(dump));
  assert.match(before[0], /^1\. Recording started on \*\*Venus\*\* .*R 1600 ms/);
  assert.match(before[1], /^3\. Recording started on \*\*atlas\.example\*\* .*R 9600 ms/);
  assert.match(before[2], /^5\. Tab: \*\*missing\.test\*\* .*\(not captured\)/);
  dump.steps.push(open(42, 9500));
  assert.match(visits(guide(dump))[1], /^3\. Opened \*\*atlas\.example\*\* .*R 9600 ms/);
  assert.match(buildSopMarkdown(buildSession(dump)), /1\. Opened \*\*Venus\*\*/);
});

test('the video map reports actual output times, missing and held frames, and partial coverage without repeating card text', () => {
  const anchors = cardAnchors({ items: [{ kind: 'card', seg: 1 }, { kind: 'card', asideAt: 2500 }] }, { shots: [{}, { note: 123 }] });
  const map = videoMap({
    clips: [{ lane: 2, srcFromMs: 5000, srcToMs: 9000, outFromMs: 3000, outToMs: 5000, speed: 2 }],
    cards: [{ outFromMs: 0, outToMs: 1500, title: 'OMIT' }, { outFromMs: 1500, outToMs: 3000 }], gaps: [{ lane: 1, fromMs: 1, toMs: 501 }],
  }, { durationMs: 5000, frames: 75, omitted: [{ lane: 2, outFromMs: 3100, outToMs: 3500, srcMs: 5200 }],
    held: [{ lane: 2, outFromMs: 4000, outToMs: 4300, srcMs: 6900 }] }, { video: 'film.mp4', partial: true, anchors });
  assert.match(map, /Partial walkthrough[\s\S]*note · R 123 ms[\s\S]*conversation · R 2500 ms[\s\S]*V 0:03\.000–0:05\.000 · lane 2 · R 0:05\.000–0:09\.000 · 2×/);
  assert.match(map, /Recording gap · lane 1[\s\S]*Missing · lane 2 · V 0:03\.100[\s\S]*Held frame · lane 2 · V 0:04\.000/);
  assert.doesNotMatch(map, /OMIT/);
});
