import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/shared/words.js';
import '../extension/shared/detect.js';
import { handoffModel } from '../extension/handoff/model.js';
import { playbackPages } from '../extension/handoff/pages.js';
import { buildSession } from '../extension/core/session.js';
import { traceFixture } from './trace-fixture.mjs';

const target = 'https://second.test/page?omit-query';
function navigation() {
  const dump = traceFixture(), t = dump.session.startedAt;
  const [first, landing] = dump.chunks;
  landing.tabId = first.tabId;
  landing.events[0].data.href = target;
  landing.events[1].timestamp = t + 10000;
  dump.steps = dump.steps.filter(s => s.tabId !== 42);
  dump.steps.push({ ts: t + 9000, kind: 'nav', tabId: 41, url: target, label: 'Opened page' });
  return dump;
}

function track(dump) {
  const model = buildSession(dump);
  const { tabs, project, redact, data } = handoffModel(model, {
    detect: globalThis.ABX.detect, opts: { terms: ['second'] }, isPrivate: () => false,
  });
  return playbackPages(tabs[0], project(tabs[0]), { steps: dump.steps, start: data.start, end: data.end, blocked: () => false, redact });
}

test('a commit without a matching, complete public document never revives the previous page', () => {
  for (const kind of ['no metadata', 'no snapshot', 'late outgoing', 'wrong scheme', 'wrong port', 'unknown origin']) {
    const dump = navigation(), t = dump.session.startedAt, landing = dump.chunks[1];
    if (kind === 'no metadata') landing.events.shift();
    if (kind === 'no snapshot') landing.events.splice(1, 1);
    if (kind === 'late outgoing') landing.events[0].data.href = dump.chunks[0].events[0].data.href;
    if (kind === 'wrong scheme') landing.events[0].data.href = 'http://second.test/page';
    if (kind === 'wrong port') landing.events[0].data.href = 'https://second.test:9000/page';
    if (kind === 'unknown origin') landing.events[0].data.href = 'about:blank';
    const lane = track(dump);
    assert.deepEqual(lane.views.map(v => [v.label, v.until]), [['atlas.example', t + 9000]], kind);
    assert.ok(lane.events.every(e => e.timestamp < t + 9000), kind);
    assert.doesNotMatch(JSON.stringify(lane), /Mars|omit-query/);
  }
});

test('a trim inside the navigation gap does not turn the previous snapshot into the landing page', () => {
  for (const from of [9100, 9601, 10000, 10100]) {
    const dump = navigation(), t = dump.session.startedAt;
    dump.session.trim = { from: t + from, to: t + 15000 };
    const lane = track(dump);
    assert.deepEqual(lane.views.map(v => v.ts), [t + Math.max(10000, from)]);
    assert.equal(lane.events[1].timestamp, lane.views[0].ts);
    assert.match(JSON.stringify(lane), /Mars has two moons/);
    assert.doesNotMatch(JSON.stringify(lane), /Venus|omit-query|second\.test/);
  }
});

test('the next commit supersedes an unfinished navigation, and capture gaps remain timed', () => {
  const dump = navigation(), t = dump.session.startedAt;
  dump.steps.push({ ts: t + 9700, kind: 'nav', tabId: 41, url: 'https://third.test/' });
  dump.session.damaged = { from: t + 4200, to: t + 4600, chunks: 1 };
  const lane = track(dump);
  assert.deepEqual(lane.gaps, [[t + 4200, t + 4600]]);
  assert.deepEqual(lane.views.map(v => v.until), [t + 9000]);
  assert.doesNotMatch(JSON.stringify(lane), /Mars|second\.test|third\.test/);
});
