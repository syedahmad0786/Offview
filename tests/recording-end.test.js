import test from 'node:test';
import assert from 'node:assert/strict';
import { hasScreenFrame } from '../extension/core/screen-model.js';
import { CLOSING_HOLD_MS, settleDump, settleSteps, storedRange } from '../extension/core/recording-end.js';
import { buildSession, buildReplayOverview, veilAt } from '../extension/core/session.js';
import { cleanLanes } from '../extension/core/clean-export.js';
import { closingSample, plainClips, plainRange } from '../extension/core/plain-video.js';
import { sourceTime } from '../extension/core/edit-list.js';
import { recordingTime } from '../extension/core/summary.js';
import { makeAgentTask, START } from './fixtures/agent-task.mjs';

// Two pages whose last change was written after Stop, one of them long after.
function lateDump(startedBy = { agent: 'test', via: 'page' }) {
  const dump = makeAgentTask({ seconds: 10, plan: { 1: { start: 0, clicks: [2], every: 5 }, 2: { start: 1, every: 5 } }, id: 'late' });
  dump.session.startedBy = startedBy;
  for (const [i, c] of dump.chunks.entries()) {
    c.events.pop();
    c.t1 = dump.session.endedAt + [16, 1300][i];
    c.events.push({ type: 3, timestamp: c.t1, data: { source: 0, adds: [], removes: [], attributes: [], texts: [{ id: 6, value: 'Final' }] } });
  }
  return dump;
}
function models(dump, opts) {
  const pages = dump.chunks.map(({ events, ...p }) => ({ ...p, firstFull: events[1].timestamp }));
  const index = { session: dump.session, pages, start: START, end: Math.max(...pages.map(p => p.t1)) };
  return [buildSession(dump, opts), buildReplayOverview(index, dump.tabs, dump.steps, opts)];
}

test('a change saved after Stop is read at the end, in every tab, and stays up for a moment', () => {
  for (const by of [undefined, { agent: 'test', via: 'page' }]) {
    const dump = lateDump(by), before = structuredClone(dump), end = dump.session.endedAt, held = end + CLOSING_HOLD_MS;
    assert.equal(recordingTime(dump.session).durationMs, end - dump.session.startedAt, 'the recording is as long as it was');
    for (const m of models(dump)) {
      assert.equal(m.end, held);
      assert.deepEqual(m.tabs.map(t => t.end), [end, end]);
      assert.equal(plainRange(m).to, held);
      assert.deepEqual(cleanLanes(m).lanes.map(l => l.to), [held, held]);
    }
    for (const t of buildSession(dump).tabs) assert.equal(t.events.at(-1).data.texts[0].value, 'Final');
    assert.deepEqual(dump, before, 'the saved rows are not changed');
  }
});

test('what is played ends two seconds after the last thing to be seen, and a report keeps the recorded length', () => {
  const dump = (last, more = []) => {
    const d = makeAgentTask({ seconds: 10, plan: { 1: { start: 0, clicks: [2], every: 5 } }, id: 'hold' }), [c] = d.chunks;
    d.session.startedBy = { agent: 'test', via: 'page' };
    c.events = c.events.filter(e => e.timestamp < d.session.endedAt + last);
    c.t1 = d.session.endedAt + last;
    c.events.push({ type: 3, timestamp: c.t1, data: { source: 0, adds: [], removes: [], attributes: [], texts: [{ id: 6, value: 'Final' }] } });
    d.steps = [...d.steps.filter(s => s.ts <= c.t1), ...more.map(m => ({ ...m, ts: d.session.endedAt + m.ts }))];
    return d;
  };
  const { tabId } = dump(0).chunks[0], term = (op, ts, more) => ({ tabId: 0, kind: 'term', op, run: 'a'.repeat(24), agent: 'claude', ts, ...more });
  const click = { tabId, ts: -100, kind: 'click', label: 'Clicked "Save"', verb: 'Clicked', target: 'Save' };
  const said = { tabId, ts: -300, kind: 'chat', src: 'post', role: 'agent', text: 'Done' };
  for (const [what, d, held] of [['a change 36 ms before the end', dump(-36), 1964], ['a click', dump(-4000, [click]), 1900],
    ['a printed line', dump(-4000, [term('open', -5000, { cmd: 'npm test' }), term('end', -50, { code: 0 })]), 1950], ['a message', dump(-4000, [said]), 1700], ['nothing for four seconds', dump(-4000), -2000]]) {
    const end = d.session.endedAt;
    for (const m of models(d)) assert.ok(m.end <= end && m.heldTo === undefined, what + ': a report keeps the recorded end');
    for (const m of models(d, { hold: true })) {
      assert.equal(m.end, end + held, what);
      assert.equal(cleanLanes(m).lanes[0].to, end + Math.max(held, 0), what);
      assert.equal(plainRange(m).to, end + Math.max(held, 0), what);
    }
    d.session.trim = { from: START, to: end - 10 };
    for (const m of models(d, { hold: true })) assert.ok(m.end <= end - 10, what + ': a cut ends at its cut');
  }
});

test('the held picture looks as it did: not idle, and not the card of a tab that was closed after its last change', () => {
  const dump = makeAgentTask({ seconds: 10, plan: { 1: { start: 0, clicks: [2], every: 5 }, 2: { start: 1, every: 2 } }, id: 'veil' }), end = dump.session.endedAt;
  const first = dump.chunks[0];
  for (const c of dump.chunks) { c.events = c.events.filter(e => e.timestamp < end - 1500); c.t1 = c.events.at(-1).timestamp; }
  dump.steps = dump.steps.filter(s => s.ts < end - 1500);
  dump.steps.push({ tabId: first.tabId, ts: end - 30, kind: 'click', label: 'Clicked "Save"', verb: 'Clicked', target: 'Save' });
  for (const m of models(dump, { hold: true })) for (const t of m.tabs) assert.deepEqual(veilAt(m, t, m.end), veilAt(m, t, m.recordedTo), 'as at the recorded end');
  const closed = structuredClone(dump);
  closed.steps.push({ tabId: first.tabId, ts: end - 10, kind: 'close', label: 'Closed the tab' });
  for (const m of models(closed, { hold: true })) assert.notEqual(veilAt(m, m.tabs[0], m.end)?.kind, 'closed');
  const quiet = structuredClone(dump);
  quiet.chunks = [{ ...first }];
  quiet.steps = [{ tabId: first.tabId, ts: end - 5, kind: 'close', label: 'Closed the tab' }];
  for (const m of models(quiet, { hold: true })) assert.equal(veilAt(m, m.tabs[0], end - 1)?.kind, 'closed', 'closed long after its last change: the card shows');
});

test('a coding task without a page holds its last message and its last printed line too', () => {
  const end = START + 20000, term = (op, ts, more) => ({ tabId: 0, kind: 'term', op, run: 'b'.repeat(24), agent: 'claude', ts, ...more });
  const said = (ts, role, text, intent) => ({ kind: 'chat', src: 'claude', task: 1, role, text, intent, ts });
  const dump = (more) => ({ session: { id: 'code', startedAt: START, endedAt: end }, tabs: [], chunks: [],
    steps: [said(START + 1000, 'person', 'Run the tests', 'instruction'), said(end - 9000, 'agent', 'Running', 'progress'), ...more] });
  const printed = dump([term('open', end - 8000, { cmd: 'npm test' }), term('end', end - 100, { code: 0 })]);
  assert.equal(buildSession(printed, { hold: true }).end, end + 1900);
  assert.equal(buildSession(dump([said(end - 40, 'agent', 'Done', 'result')]), { hold: true }).end, end + 1960);
  assert.equal(buildSession(dump([]), { hold: true }).end, end);
  assert.equal(buildSession(printed).end, end);
});

test('a trim knows only the stored time: before, at and after the stored end, with and without a later reply', () => {
  const session = { startedAt: 1000, endedAt: 11000 }, pages = [{ t0: 1000, t1: 10990 }], lanes = [{ firstFrameAt: 1200, lastFrameAt: 10900 }];
  const click = { kind: 'click', ts: 3000 }, last = { kind: 'click', ts: 11004 }, reply = { kind: 'chat', role: 'agent', ts: 12800 };
  const cut = (from, to, more = [], over = {}) => { const r = storedRange({ from, to }, { session, pages, lanes, steps: [click, ...more], ...over }); return r.error ? 'refused' : [r.range.from, r.range.to]; };
  assert.deepEqual(cut(2000, 9000), [2000, 9000]);
  assert.deepEqual(cut(2000, 11000), [2000, 11000]);
  assert.deepEqual(cut(2000, 12964), [2000, 11000], 'the hold is not kept');
  assert.deepEqual(cut(-500, 12964), [1000, 11000]);
  assert.equal(cut(11000, 12000), 'refused', 'from the end on there is nothing');
  assert.equal(cut(11300, 12300), 'refused');
  assert.equal(cut(0, 900), 'refused', 'before the start');
  assert.deepEqual(cut(10500, 12964, [last]), [10500, 11000], 'a click saved after Stop stands at the end');
  assert.equal(cut(11300, 12300, [reply]), 'refused', 'the reply comes after this part');
  assert.equal(cut(12300, 13300, [reply]), 'refused', 'the reply alone would leave no picture');
  assert.deepEqual(cut(2000, 14000, [reply]), [2000, 12800], 'a later reply is kept with the end');
  assert.deepEqual(cut(4000, 9000), [4000, 9000], 'nothing is clicked in this part, but the page is there');
  assert.deepEqual(cut(4000, 9000, [], { lanes: [] }), [4000, 9000]);
  assert.deepEqual(cut(10500, 12964), [10500, 11000], 'the quiet end');
  assert.equal(cut(11300, 12300, [reply], { lanes: [] }), 'refused', 'between the end and a later reply there is nothing');
  assert.equal(cut(4000, 9000, [], { lanes: [], pages: [] }), 'refused', 'a coding task would lose all its steps');
  assert.deepEqual(cut(4000, 9000, [{ kind: 'click', ts: 5000 }]), [4000, 9000]);
  assert.deepEqual(cut(1000, 1100), [1000, 1100], 'before the first picture of the video there is the page');
  assert.equal(cut(1000, 1100, [{ kind: 'click', ts: 1050 }], { pages: [] }), 'refused', 'only video, and none of it in this part');
  assert.deepEqual(cut(1000, 1100, [{ kind: 'click', ts: 1050 }], { lanes: [] }), [1000, 1100]);
  assert.deepEqual(cut(4000, 9000, [], { lanes: [], steps: [] }), [4000, 9000], 'a quiet recording has no step to keep');
  assert.deepEqual(cut(2000, 14000, [reply], { lanes: [], pages: [] }), [2000, 12800], 'a coding task has neither pages nor video');
  const wrongClock = [{ t0: 1000, t1: 3600000 }];
  assert.deepEqual(cut(2000, 99999, [], { pages: wrongClock }), [2000, 11000]);
});

test('a tab whose clock is far ahead does not move the end', () => {
  const dump = lateDump();
  dump.chunks[1].events.at(-1).timestamp = dump.chunks[1].t1 = dump.session.endedAt + 3600000;
  for (const m of models(dump)) assert.equal(m.end, dump.session.endedAt + CLOSING_HOLD_MS);
});

test('the last click and the last printed line are held the same way, a cut recording ends at its cut', () => {
  const base = () => { const d = makeAgentTask({ seconds: 10, plan: { 1: { start: 0, clicks: [2], every: 5 } }, id: 'step' }); d.session.startedBy = { agent: 'test', via: 'page' }; return d; };
  const end = base().session.endedAt, tabId = base().chunks[0].tabId, term = (op, ts, more) => ({ tabId: 0, kind: 'term', op, run: 'a'.repeat(24), agent: 'claude', ts, ...more });
  for (const m of models(base())) assert.ok(m.end <= end && m.heldTo === undefined, 'without a late change nothing is added');
  const click = base();
  click.steps.push({ tabId, ts: end + 4, kind: 'click', label: 'Clicked "Save"', verb: 'Clicked', target: 'Save' });
  const printed = base();
  printed.steps.push(term('open', end - 3000, { cmd: 'npm test' }), term('end', end + 4, { code: 0 }));
  for (const dump of [click, printed]) for (const m of models(dump)) {
    assert.equal(m.end, end + CLOSING_HOLD_MS);
    assert.ok(m.steps.every(s => s.ts <= end));
    if (dump === printed) assert.deepEqual(m.terminals.list.map(t => t.end), [end]);
  }
  // a command that went on after its page was closed is played to its last line
  const closed = base();
  closed.steps.push({ tabId, ts: end - 6000, kind: 'close', label: 'Closed the tab' }, term('open', end - 7000, { cmd: 'npm test' }), term('end', end - 1000, { code: 0 }));
  closed.chunks = closed.chunks.map(c => ({ ...c, events: c.events.filter(e => e.timestamp < end - 6000), t1: end - 6001 }));
  for (const m of models(closed)) assert.ok(m.end >= end - 1000, 'played to ' + (m.end - end));
  const cut = lateDump();
  cut.session.trim = { from: START, to: cut.session.endedAt - 1000 };
  for (const m of models(cut)) assert.equal(m.end, cut.session.trim.to);
});

test('nothing changes for a recording that is live or has nothing late; messages keep their times', () => {
  const live = lateDump();
  live.session.endedAt = null;
  assert.equal(settleDump(live), live);
  const plain = makeAgentTask();
  assert.equal(settleDump(plain), plain);
  const steps = [{ kind: 'click', ts: 12 }, { kind: 'chat', ts: 14 }];
  assert.deepEqual(settleSteps(steps, 10).map(s => s.ts), [10, 14]);
});

test('Plain shows a change made at the end in its last frame, without more frames', () => {
  for (const fps of [15, 30]) {
    const page = { firstPageMs: 0, openToMs: 6007 };
    const steps = [{ lane: 1, t: 1003, kind: 'click' }, { lane: 2, t: 4003, kind: 'click' }];
    const late = plainClips([{ ...page, lane: 1, toMs: 6007 }, { ...page, lane: 2, toMs: 6007 }], steps, 6007, fps);
    const early = plainClips([{ ...page, lane: 1, toMs: 5000 }, { ...page, lane: 2, toMs: 5000 }], steps, 6007, fps);
    const last = clips => sourceTime(clips.at(-1), clips.at(-1).frames - 1, fps);
    assert.equal(last(late), 6007);
    assert.ok(last(early) < 6007);
    assert.deepEqual(late.map(c => c.frames), early.map(c => c.frames));
    const one = { from: 0, to: 6007, frames: Math.round(6007 * fps / 1000), outFrame: 0, speed: 1 };
    closingSample(one, { toMs: 6007, openToMs: 6007 }, 6007, fps);
    assert.equal(sourceTime(one, one.frames - 1, fps), 6007);
    const closed = { ...one, samples: undefined };
    closingSample(closed, { toMs: 3000, openToMs: 3000 }, 6007, fps);
    assert.equal(closed.samples, undefined);
  }
});

test('a window whose video goes on to the end keeps its last picture while the end is held, one that ended before does not', () => {
  const d = lateDump(), { startedAt, endedAt } = d.session;
  const lane = (laneId, to, more) => ({ sessionId: d.session.id, laneId, source: 'session-share', surface: 'window', state: 'ended', frames: 1, w: 640, h: 360, startedAt, firstFrameAt: startedAt, lastFrameAt: startedAt, endedAt: to, ...more });
  const screens = [lane(-1, endedAt), lane(-2, endedAt - 5000), lane(-3, endedAt, { gaps: [{ from: endedAt - 500, to: null }] })];
  const m = buildSession({ ...d, screens }, { hold: true }), at = (id) => hasScreenFrame(m.tabs.find((t) => t.tabId === id), m.end);
  assert.ok(m.end > endedAt, 'the end is held');
  assert.deepEqual([-1, -2, -3].map(at), [true, false, false]);
  assert.equal(m.tabs.find((t) => t.tabId === -1).screen.endedAt, endedAt, 'the saved row stays as it is');
});
