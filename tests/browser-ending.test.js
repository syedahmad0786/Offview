import test from 'node:test';
import assert from 'node:assert/strict';
import { browserEnding } from './fixtures/browser-ending.mjs';
import { START } from './fixtures/agent-task.mjs';
import { buildSession, buildReplayOverview, veilAt } from '../extension/core/session.js';
import { buildMediaTimeline, pageOnlyModel, publicTimeline } from '../extension/core/media-timeline.js';
import { compileEdit, sourceTime } from '../extension/core/edit-list.js';
import { buildScenePlan } from '../extension/core/export-scenes.js';
import { videoJob } from '../extension/core/export-length.js';
import { railTail, railTailFromPlan, railTime } from '../extension/stage/chat-rail.js';
import { chatAt } from '../extension/core/conversation.js';
import { defaultVideoJob } from '../extension/viewer-export.js';

function models(dump) {
  const { session, chunks, steps, tabs } = dump;
  const index = { session, start: START, end: Math.max(...chunks.map(c => c.t1)), pages: chunks.map(({ events, ...p }) => ({ ...p, firstFull: events[1].timestamp })) };
  return [buildSession(dump), buildReplayOverview(index, tabs, steps)];
}

function plan(model, { fps = 15, speed = 1, lanes = [1, 2], sel, cut = 'full' } = {}) {
  const job = videoJob(model, { cut, range: sel ? 'sel' : 'all', fps, speed },
    { sel, selected: new Set(lanes), activity: [] });
  return buildScenePlan(model, job);
}

test('posted browser messages keep their recording times in both models and both Studio rails', () => {
  const dump = browserEnding();
  dump.session.endedAt = START + 900000;
  for (const m of models(dump)) {
    assert.equal(m.start, START);
    assert.equal(m.end - START, 8691);
    assert.equal(m.tabs[1].end - START, 7412);
    assert.equal(veilAt(m, m.tabs[1], m.end), null);
    assert.deepEqual(m.chat.map(r => r.ts - START), [150, 500, 4300, 8454, 8691]);
    const p = plan(m);
    assert.equal(p.frames, 131 + 23);
    for (const tail of [railTail(m), railTailFromPlan(p, m)]) {
      const latest = t => chatAt(m.chat, railTime(m, tail, START + t)).index;
      assert.deepEqual([7400, 7412, 8453, 8454, 8690, 8691].map(latest), [2, 2, 2, 3, 3, 4]);
    }
  }
  assert.equal(dump.session.endedAt, START + 900000);
  for (const s of dump.steps) if (s.kind === 'chat') s.ts -= 130;
  for (const m of models(dump)) assert.deepEqual(m.chat.slice(-2).map(r => r.ts - START), [8324, 8561]);
});

test('Full and one-click exports keep the closing post on time when its page is left out', () => {
  for (const model of models(browserEnding())) {
    const prefs = { export: { cut: 'full' }, ['exportHidden:' + model.session.id]: [2] };
    const quick = defaultVideoJob({ model, prefs }, {});
    for (const p of [plan(model, { lanes: [1] }), buildScenePlan(model, quick)]) {
      assert.ok(p.scenes.every(s => s.tabId === 1));
      const span = p.scenes.at(-1).spans.at(-1);
      assert.equal(span.settle, true);
      assert.equal(span.to, model.end);
      assert.equal(p.frames, 154);
      const at = i => Math.min(span.to, span.from + (i - (p.frames - span.frames)) * p.dt);
      const tail = railTailFromPlan(p, model);
      assert.deepEqual([126, 127, 130, 131, 153].map(i => chatAt(model.chat, railTime(model, tail, at(i))).index), [2, 3, 3, 4, 4]);
    }
    const selection = plan(model, { lanes: [1], sel: { from: model.start, to: model.end } });
    assert.equal(selection.frames, 131);
    assert.equal(selection.scenes.at(-1).spans.at(-1).settle, undefined);
  }
});

test('a protected page projection counts toward the same hold and never samples its trim edge', () => {
  for (const trim of [null, 7421, 8500, 8740]) {
    const dump = browserEnding();
    dump.session.settings = { saveImages: true };
    if (trim) dump.session.trim = { from: START, to: START + trim };
    for (const m of models(dump)) {
      const projected = pageOnlyModel(m);
      assert.ok(projected.end > m.end);
      const p = plan(projected);
      assert.equal(p.frames, plan(m).frames);
      const span = p.scenes.at(-1).spans.at(-1);
      assert.equal(span.settle, true);
      assert.equal(span.to, m.end);
      if (trim) assert.ok(span.to < START + trim);
    }
  }
});

test('a page ending between source samples gets a bounded closing sample, not more recording time', () => {
  const dump = browserEnding();
  dump.session.endedAt = START + 7412;
  for (const m of models(dump)) {
    assert.equal(m.end, START + 7412);
    assert.equal(m.chat.length, 3);
    assert.deepEqual(m.steps.filter(s => s.kind === 'click').map(s => s.ts - START), [1911, 4024, 5325, 7411]);
    for (const fps of [15, 30]) for (const speed of [1, 2, 4]) {
      const p = plan(m, { fps, speed });
      assert.equal(p.frames, Math.ceil(7412 / p.dt) + Math.ceil(fps * 1.5));
      const span = p.scenes.at(-1).spans.at(-1);
      assert.equal(span.settle, true);
      assert.equal(span.to, m.end);
    }
    assert.equal(plan(m, { cut: 'walkthrough' }).scenes.at(-1).spans.at(-1).settle, undefined);
    assert.equal(plan(m, { lanes: [1] }).frames, 112);
    const selected = plan(m, { sel: { from: START, to: START + 7411 } });
    assert.equal(selected.frames, 112);
    assert.equal(railTime(m, railTailFromPlan(selected, m), START + 7400), START + 7400);
  }
});

test('History uses the natural endpoint only in the kept final page clip', () => {
  for (const m of models(browserEnding())) {
    const raw = buildMediaTimeline(m);
    const tl = publicTimeline(raw, { R: { text: s => s } });
    assert.deepEqual(tl.conversation.slice(-2).map(s => s.t), [8454, 8691]);
    assert.equal(tl.ending, undefined);
    const final = (to, ending, lanes) => {
      const c = compileEdit({ offviewEdit: 1, segments: [{ from: 900, to }], ...(lanes && { lanes }) }, tl, { ending });
      assert.deepEqual(c.errors, []);
      const clip = c.items.at(-1);
      return Array.from({ length: clip.frames }, (_, k) => sourceTime(clip, k, c.fps));
    };
    const legacy = final(7412, raw.ending);
    assert.ok(legacy.at(-31) < 7411);
    assert.deepEqual(legacy.slice(-30), Array(30).fill(7412)); // two seconds
    assert.ok(final(8691, raw.ending).slice(-23).every(t => t >= 7412 && t < 8691));
    assert.ok(final(7412, null).every(t => t < 7412));
    assert.ok(final(7411, raw.ending).every(t => t < 7411));
    assert.ok(final(7412, raw.ending, { drop: [2] }).every(t => t < 7412));
    assert.equal(buildMediaTimeline(m, { empty: [2] }).ending, undefined);
  }
});

test('a trim or unavailable final page never gains a closing sample or a later message', () => {
  for (const alter of [
    d => { d.session.trim = { from: START, to: START + 7411 }; },
    d => { d.session.trim = { from: START, to: START + 7412 }; },
    d => { d.tabs[1].captureGaps = [{ from: START + 7411, to: null }]; },
    d => { d.tabs[1].status = 'excluded'; },
    d => { d.steps.push({ tabId: 2, ts: START + 7410, kind: 'excluded' }); },
    d => { d.steps.push({ ts: START + 7411, kind: 'gap', reason: 'interrupted', from: START + 7411, to: START + 9000 }); },
    d => { d.session.damaged = { from: START + 7411, to: START + 9000 }; },
  ]) {
    const dump = browserEnding();
    alter(dump);
    for (const m of models(dump)) {
      assert.ok(m.end <= START + 7412);
      assert.equal(plan(m).frames, 112);
      assert.equal(buildMediaTimeline(m).ending, undefined);
      assert.ok(m.chat.every(c => c.ts <= START + 4300));
    }
  }
});

test('other recording clocks, masked words and the source steps stay independent', () => {
  const dump = browserEnding();
  dump.session.chatHidden = true;
  for (const m of models(dump)) {
    assert.equal(m.end, START + 8691);
    assert.ok(m.chat.every(c => c.text === '[hidden]'));
  }
  assert.equal(dump.steps.at(-1).text, 'I filed the dispatch note.');
  delete dump.session.startedBy;
  for (const m of models(dump)) {
    assert.equal(m.end, START + 7412);
    assert.equal(plan(m).frames, 112);
  }
  dump.steps.at(-1).src = 'aside';
  for (const m of models(dump)) {
    assert.equal(m.end, dump.session.endedAt);
    assert.equal(m.browserEnd, undefined);
  }
});
