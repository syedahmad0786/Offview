import assert from 'node:assert/strict';
import test from 'node:test';
import { codingChoice, mergeConsent } from '../extension/agent/consent.js';
import { createRouter } from '../extension/agent/router.js';
import { MEDIA_LIMITS } from '../extension/agent/media-protocol.js';
import { agentTrace } from '../extension/core/agent-trace.js';
import { changeReader, changePanels, changeStats } from '../extension/core/code-changes.js';
import { maskChat } from '../extension/core/conversation.js';
import { buildMediaTimeline } from '../extension/core/media-timeline.js';
import { buildReplayOverview, buildSession } from '../extension/core/session.js';
import { buildSkill } from '../extension/core/skill.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { traceProblems } from '../extension/core/trace-problems.js';
import { portableDump } from '../extension/db.js';
import { handoffModel } from '../extension/handoff/model.js';
import { fakeDeps } from './agent-fakes.mjs';

const added = { file: 'orbits/test.js', op: 'add', hunks: [{ oldStart: 0, newStart: 1, lines: ['+runTest();'] }] };
const diff = { file: 'orbits/calc.js', op: 'update', hunks: [
  { oldStart: 42, newStart: 46, lines: [' let n = 0;', '-send("qa@example.org");', '+send("reviewed");', '+assert(n);', ' finish();'] },
  { oldStart: 60, newStart: 65, lines: ['-```', '+<div>'] },
] };
const msg = (ts, text, intent, fields = {}) => ({ kind: 'chat', tabId: 0, ts, role: intent === 'instruction' ? 'person' : 'agent', intent, text, src: 'codex', task: 1, ...fields });
const rows = [
  msg(1000, 'Check the calculation', 'instruction'),
  msg(1200, 'OMIT reasoning', 'thinking'),
  msg(1500, 'Used apply_patch', 'action', { change: diff, trace: { tool: 'apply_patch' } }),
  msg(1500, 'Changed a file', 'action', { change: added }),
  msg(1500, 'Changed a file', 'action', { change: { op: 'update', file: '.env.local', hunks: [{ lines: ['+OMIT'] }] } }),
  msg(1500, 'Changed a file', 'action', { change: { op: 'delete', file: 'old.js', hunks: [], hidden: 'unavailable' } }),
  msg(3000, 'Done.', 'result'),
];
const session = { id: 'run', name: 'Orbit check', startedAt: 1000, endedAt: 3000 };
const dump = patch => ({ session: { ...session, ...patch }, steps: rows, tabs: [], chunks: [] });
const opts = { blur: true, detect: globalThis.ABX.detect, opts: {}, isPrivate: () => false };

test('each old allow needs a new choice; unrelated settings and the other agent do not grant it', () => {
  const old = { enabled: true, claudeChat: true, codexChat: true, codexChatVersion: 1 };
  let value = mergeConsent(old, { allowExport: true });
  for (const kind of ['claude', 'codex']) assert.equal(codingChoice(value, kind), null);
  value = mergeConsent(value, { claudeChat: true });
  assert.equal(codingChoice(value, 'claude'), true);
  assert.equal(codingChoice(value, 'codex'), null);
  value = mergeConsent(value, { enabled: false });
  assert.equal(codingChoice(value, 'claude'), false);
  value = mergeConsent(value, { enabled: true, codexChat: false });
  assert.equal(codingChoice(value, 'claude'), true);
  assert.equal(codingChoice(value, 'codex'), false);
  assert.equal(codingChoice({ ...old, claudeChat: false }, 'claude'), false);
  assert.equal(codingChoice(mergeConsent(value, { codexChat: true }), 'codex'), true);
});

test('only bounded attributed lines enter the model; both the file name and every changed and context line are scrubbed', () => {
  const read = changeReader(t => t.replaceAll('typed-value', '[typed]'));
  const lines = [' typed-value', '-typed-value', '+typed-value'];
  const change = read({ op: 'update', file: 'typed-value.js', originalFile: 'OMIT', hunks: [{ input: 'OMIT', lines }] });
  assert.doesNotMatch(JSON.stringify(change), /OMIT|typed-value/);
  assert.equal(change.file, '[typed].js');
  assert.deepEqual(change.hunks[0].lines, [' [typed]', '-[typed]', '+[typed]']);
  for (const file of ['.env', '.ssh/config', 'id_ed25519', 'db.key', 'credentials.json', 'api-key.json', 'key.pem', 'a.pfx', '.netrc']) {
    assert.deepEqual(read({ ...added, file }), { op: 'add', file: 'Sensitive file', hidden: 'sensitive', hunks: [] });
  }
  assert.equal(read({ ...added, hunks: [{ lines: Array(81).fill('+one') }] }), undefined);
  assert.equal(read({ ...added, hunks: [{ lines: ['+a\nb'] }] }), undefined);
  assert.equal(read({ ...added, hunks: [{ lines: ['+' + 'é'.repeat(4100)] }] }).hidden, 'limit');
  assert.equal(read({ ...added, file: '/home/user/dev.js' }), undefined);
  const cap = changeReader();
  assert.equal(Array.from({ length: 65 }, () => cap(added)).filter(Boolean).length, 64);
  const fake = { ...dump(), steps: rows.map(r => ({ ...r, src: 'import' })) };
  assert.equal(buildSession(fake).chat.some(m => m.change), false);
});

test('same-clock changes keep independent line offsets, step links, counts and fenced guide sections; no fake loop', () => {
  const model = buildSession(dump());
  const changes = model.chat.filter(m => m.change);
  assert.deepEqual(changes.map(m => m.change.file), ['orbits/calc.js', 'orbits/test.js', 'Sensitive file', 'old.js']);
  assert.deepEqual(changeStats(diff), { added: 3, removed: 2 });
  const panels = changePanels(diff);
  assert.deepEqual(panels.map(p => p.rows.map(r => r.number)), [[42, 43, 44], [46, 47, 48, 49], [60], [65]]);
  assert.ok(!panels[0].rows.some(r => r.mark === '+') && !panels[1].rows.some(r => r.mark === '-'));
  assert.equal(changePanels(added)[0].label, 'After');
  const trace = agentTrace(model);
  assert.deepEqual(trace.steps.map(s => s.codeIndex), [2, 3, 4, 5]);
  assert.equal(trace.tools[0].count, 1);
  assert.deepEqual(traceProblems(model), []);
  assert.deepEqual(trace.steps[0].reason, { text: 'OMIT reasoning', hidden: true });
  assert.doesNotMatch(JSON.stringify(trace), /runTest|reviewed/);
  const md = buildSopMarkdown(model, opts);
  assert.match(md, /orbits\/calc.js · Modified · Trace step 1 · 0:00\.5/);
  assert.match(md, /Before\*\* · line 42[\s\S]*\[email\][\s\S]*After\*\* · line 46[\s\S]*reviewed/);
  assert.match(md, /\n````\n```\n````\n/);
  assert.match(md, /orbits\/test.js · Added · Trace step 2/);
  assert.match(md, /Contents withheld for a sensitive file/);
  assert.match(md, /No changed lines were recorded/);
  assert.doesNotMatch(md, /OMIT|qa@example|\.env/);
  for (const o of [{ chat: false }, { range: { from: 1501, to: 3000 } }]) assert.doesNotMatch(buildSopMarkdown(model, o), /Code changes|runTest|reviewed/);
  assert.doesNotMatch(JSON.stringify(handoffModel(model, opts)), /runTest|reviewed|\.env|OMIT/);
  assert.doesNotMatch(JSON.stringify(buildSkill(model, { D: opts.detect, opts: {} })), /runTest|reviewed|\.env|OMIT/);
});

test('either visibility choice removes code from replay, raw agent rows, portable copies and guides without mutating the source', () => {
  for (const key of ['codeHidden', 'chatHidden']) {
    const data = dump({ [key]: true });
    const model = buildSession(data);
    const raw = maskChat(data.steps, data.session);
    const visible = JSON.stringify([model.chat, model.traceRows, raw, portableDump(data), buildSopMarkdown(model, opts)]);
    assert.doesNotMatch(visible, /runTest|reviewed|orbits\/|Code changes/);
    assert.equal(raw[0].text, key === 'codeHidden' ? rows[0].text : '[hidden]');
    assert.equal(rows[2].change, diff);
  }
  assert.equal(buildSession(dump()).chat.filter(m => m.change).length, 4);
});

test('mixed walkthrough keeps a protected scene per file between page actions, not in public metadata, sidecar or edit history', async () => {
  const { db, deps, addSession } = fakeDeps({ hasAutomaticScreen: async () => false });
  const startedBy = { via: 'native', agent: 'codex', callerKey: 'orbit' };
  const s = addSession('run', { startedBy, endedAt: 4000, capturedTabs: 1, tabCount: 1 });
  db.steps.set('run', [...rows, ...[1200, 2100].map(ts => ({ kind: 'click', ts, tabId: 11, target: 'Check' }))]);
  const renders = [], edits = [];
  deps.edits = { list: async () => edits, save: async (_, row) => { edits.push({ ...row, version: edits.length + 1 }); return edits.at(-1); } };
  deps.media = {
    limits: { ...MEDIA_LIMITS, renderWaitMs: 1 },
    async timeline(session) {
      const pages = [{ tabId: 11, t0: 1000, firstFull: 1000, t1: 4000 }];
      return buildMediaTimeline(buildReplayOverview({ session, pages, start: 1000, end: 4000 }, db.tabs.get('run'), db.steps.get('run')));
    },
    async render(spec) { renders.push(spec); return { finished: Promise.resolve() }; },
    view: () => ({ status: 'queued' }),
  };
  const router = createRouter(deps);
  const call = async (cmd, args = {}) => {
    const reply = await router.handle({ v: 1, id: 'r', cmd, agent: 'codex', args: { id: 'run', sessionKey: 'orbit', ...args } }, { via: 'native' });
    assert.ok(reply.result, JSON.stringify(reply));
    return reply.result;
  };
  const out = await call('media.direct');
  const spec = renders[0], c = spec.compiled;
  assert.deepEqual(c.items.map(i => i.asideThrough ?? -i.lane), [1, -1, 2, 3, 4, 5, -1, 6]);
  assert.deepEqual(c.chat.filter(m => m.change).map(m => m.change.file), ['orbits/calc.js', 'orbits/test.js', 'Sensitive file', 'old.js']);
  assert.match(JSON.stringify(c.chat), /\[email\]/);
  assert.doesNotMatch(JSON.stringify(c.chat), /OMIT|qa@example|\.env/);
  assert.doesNotMatch(JSON.stringify([await call('media.timeline'), out, spec.sidecar({}), edits, await router.person.walkthrough(s)]), /runTest|reviewed|orbits\/|qa@example/);
  await call('media.direct', { cut: 'walkthrough' });
  assert.deepEqual(renders.at(-1).compiled.items, c.items);
  await call('media.direct', { cut: 'full' });
  assert.ok(renders.at(-1).compiled.items.some(item => item.kind === 'clip'));
  assert.ok(renders.at(-1).compiled.items.every(item => item.asideThrough == null));
  for (const key of ['codeHidden', 'chatHidden']) {
    s[key] = true;
    await call('media.direct');
    assert.doesNotMatch(JSON.stringify(renders.at(-1).compiled), /runTest|reviewed|orbits\//);
    delete s[key];
  }
  db.settings.chatInVideo = false;
  await call('media.direct');
  assert.equal(renders.at(-1).compiled.chat.length, 0);
});
