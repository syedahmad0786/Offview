import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from '../extension/agent/router.js';
import { MEDIA_LIMITS } from '../extension/agent/media-protocol.js';
import { asideFrame } from '../extension/core/aside-display.js';
import { compileEdit } from '../extension/core/edit-list.js';
import { buildMediaTimeline } from '../extension/core/media-timeline.js';
import { hasRecordedTask } from '../extension/core/recorded-order.js';
import { buildReplayOverview } from '../extension/core/session.js';
import { directStory } from '../extension/core/story.js';
import { fakeDeps } from './agent-fakes.mjs';

const task = { offviewEdit: 1, cards: { task: true } };

function recording(src, page = false) {
  const { db, deps, addSession } = fakeDeps({ hasAutomaticScreen: async () => false });
  const startedBy = { via: 'native', agent: 'custom-client', callerKey: 'run-key' };
  const session = addSession('run', { startedBy, endedAt: null, tabCount: +page, capturedTabs: +page });
  db.live.set('run', { sessionId: 'run', startedBy });
  if (!page) db.tabs.set('run', []);
  const chat = (ts, intent, text) => ({ kind: 'chat', tabId: 0, ts, intent, text, role: intent === 'instruction' ? 'person' : 'agent', src, agent: src, task: 1 });
  db.steps.set('run', [
    chat(1000, 'instruction', 'Test the change for qa@example.org'),
    chat(1000, 'thinking', 'PRIVATE reasoning'), chat(1000, 'checklist', 'PRIVATE list'), chat(1000, 'trace', 'PRIVATE trace'),
    chat(1000, 'action', 'Check the build'), chat(1200, 'command', 'node --test'), chat(1300, 'output', '3 tests passed'),
    ...(page ? [{ ts: 4000, tabId: 11, kind: 'click', target: 'Verify' }] : []),
    chat(9000, 'result', 'The build passed.'),
    { ...chat(9000, 'result', 'Posted summary'), src: 'post', task: undefined },
  ]);
  const edits = [], renders = [], guides = [];
  const buildSop = deps.buildSop;
  deps.buildSop = async (dump, opts) => { guides.push(dump); return buildSop(dump, opts); };
  deps.edits = { list: async () => edits, save: async (_, row) => { edits.push({ ...row, version: edits.length + 1 }); return edits.at(-1); } };
  deps.media = {
    limits: { ...MEDIA_LIMITS, renderWaitMs: 1 },
    async timeline(s) {
      const pages = page ? [{ tabId: 11, t0: 2000, firstFull: 2000, t1: 6000 }] : [];
      const model = buildReplayOverview({ session: s, pages, start: s.startedAt, end: s.endedAt }, db.tabs.get('run'), db.steps.get('run'));
      return buildMediaTimeline(model, { activity: [], changes: [] });
    },
    async render(spec) { renders.push(spec); return { finished: Promise.resolve() }; },
    view: () => ({ status: 'queued' }),
  };
  const router = createRouter(deps);
  const call = (cmd, args = {}) => router.handle({ v: 1, id: 'r', cmd, agent: startedBy.agent, args: { id: 'run', sessionKey: startedBy.callerKey, ...args } }, { via: 'native' });
  return { call, session, db, renders, edits, guides, person: router.person };
}

for (const [src, label] of [['claude', 'Claude Code'], ['codex', 'Codex']]) {
  test(`${label}: native stop and direct render the actual task without a page`, async () => {
    const { call, session, renders, edits, guides, person } = recording(src);
    const stop = await call('stop', { export: { walkthrough: true } });
    assert.equal(stop.result.walkthrough.status, 'queued', JSON.stringify(stop));
    assert.deepEqual(edits[0].edit, task);
    const { result: tl } = await call('media.timeline');
    assert.ok(tl.conversation.some(m => m.src === src && m.task === 1));
    assert.ok(tl.conversation.every(m => !('agent' in m)));
    const { result: board } = await call('media.storyboard');
    assert.equal(board.cut.ok, true);
    assert.deepEqual(board.cut.sequence, ['m1', 'm2', 'm3', 'm4', 'm5']);
    const again = await call('media.direct', { cut: 'walkthrough', fps: 30 });
    assert.equal(again.result.status, 'queued');
    for (const [i, spec] of renders.entries()) {
      const c = spec.compiled;
      assert.equal(c.fps, i ? 30 : 15);
      assert.deepEqual(c.chat.map(m => m.intent), ['instruction', 'action', 'command', 'output', 'result']);
      assert.match(c.chat[0].text, /\[email\]/);
      assert.equal(c.chat.at(-1).text, 'The build passed.');
      assert.deepEqual(c.items.map(it => asideFrame(it, 0, c.fps).through), [1, 2, 3, 4, 5]);
      assert.ok(c.items.every(it => it.kind === 'card' && it.title === label && it.frames >= 2 * c.fps));
      assert.deepEqual(spec.sidecar({}).clips, []);
      assert.doesNotMatch(JSON.stringify([tl, board, c, spec.sidecar({})]), /PRIVATE|qa@example|custom-client|Aside/);
    }
    assert.match(await renders[0].sop(), /^# /);
    assert.deepEqual(guides[0].tabs, []);
    assert.ok(guides[0].steps.some(s => s.kind === 'chat' && s.text === 'The build passed.'));
    const studio = await person.walkthrough(session, { fps: 30, speed: 4 });
    assert.equal(studio.frames, renders[1].compiled.frames);
  });
}

test('mixed task: page work stays between the chat and the final answer; privacy choices bind', async () => {
  const { call, renders, db, session } = recording('codex', true);
  await call('stop');
  const direct = await call('media.direct');
  assert.equal(direct.result.label, 'As recorded');
  const c = renders[0].compiled;
  assert.deepEqual(c.items.map(i => i.asideThrough ?? -i.lane), [2, 3, 4, -1, 5]);
  assert.ok(c.items.some(i => i.from <= 3000 && i.to > 3000 && i.speed === 1));
  assert.doesNotMatch(JSON.stringify(c), /PRIVATE|Posted summary|qa@example/);
  const shorter = await call('media.direct', { cut: 'walkthrough' });
  assert.ok(shorter.result.output.cards.every(c => c.title === 'Codex'));
  assert.equal(renders[1].compiled.chat.at(-1).text, 'The build passed.');
  session.chatHidden = true;
  await call('media.direct');
  assert.ok(renders[2].compiled.chat.every(m => m.text === '[hidden]'));
  db.settings.chatInVideo = false;
  await call('media.direct');
  assert.deepEqual(renders[3].compiled.chat, []);
  assert.ok(renders[3].compiled.items.every(i => i.kind === 'clip'));
});

test('only nonempty recorded task cards can replace page clips, even at zero duration', () => {
  const action = { t: 0, src: 'claude', task: 1, role: 'agent', kind: 'action', text: 'Inspect changes' };
  const tl = { durationMs: 0, lanes: [], steps: [], conversation: [action] };
  const c = compileEdit(task, tl);
  assert.deepEqual(c.errors, []);
  assert.equal(c.items[0].asideThrough, 1);
  assert.ok(c.durationMs >= 2000);
  assert.equal(compileEdit(task, tl, { maxOutputMs: 1000 }).ok, false);
  assert.equal(compileEdit(task, { ...tl, chatInVideo: false }).ok, false);
  assert.equal(compileEdit({ offviewEdit: 1, segments: [{ card: { title: 'Manual', asideAt: 0 } }] }, tl).ok, false);
  for (const override of [{ src: 'post', agent: 'claude' }, { src: 'import', agent: 'codex' }, { src: 'post', agent: 'aside' }, { task: undefined }, { text: ' ' }, { kind: 'thinking' }, { kind: 'checklist' }, { kind: 'trace' }]) {
    const invalid = { ...action, ...override };
    const empty = { ...tl, conversation: [invalid] };
    assert.equal(hasRecordedTask([{ ...invalid, intent: invalid.kind }]), false);
    assert.equal(compileEdit(task, empty).ok, false);
    assert.equal(directStory(empty).ok, false);
  }
});
