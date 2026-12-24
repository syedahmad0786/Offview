import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { AGAIN, CLOSING_MS, LATE_MS, RecordedText, chatLane, chatReport, chatTally, expectedChat, turnInText, withoutHiddenChat } from '../extension/core/chat-lane.js';
import { chatMessages, chatSubtitles, cleanChat, cleanFileName, cleanFrameTime, cleanIndex, cleanLanes, cleanReview, cleanScenePlan, laneNumber, laneSurface } from '../extension/core/clean-export.js';
import { hideAccess } from '../extension/core/conversation.js';
import { buildSession } from '../extension/core/session.js';
import { appendedRows, chatSource } from '../extension/agent/chat-source.js';
import { chatUrl, logReply, markedChat, openChat, refusal, sentToSignIn } from '../agent/chat-source.mjs';
import { waitCut } from '../agent/keeper.mjs';
import { publicStatus } from '../agent/tasks.mjs';

const from = 1766457114000, end = from + 60000;
const say = (at, role, text, more) => ({ ts: from + at, role, text, src: 'post', intent: '', ...more });
const session = more => ({ id: 's1', startedAt: from, endedAt: end, ...more });
const page = (id, more) => ({ tabId: id, start: from + 500, end, closedAt: null, spans: [{ firstFull: from + 600 }], navs: [], ...more });
const posted = { v: 1, expected: 'posted', source: 'posted', tabId: null };
const opened = { v: 1, expected: 'page', source: 'page', tabId: 2, page: 'opened', from: from + 600 };

test('the page is the picture where there is one; otherwise the messages are drawn and say from what', () => {
  const chat = [say(0, 'person', 'Compare the orchards')];
  const tabs = [page(1), page(2)];
  assert.deepEqual(chatLane({ session: session({ chatSource: { ...opened, confirmed: true } }), tabs, chat }), { tabId: 2, picture: 'page', confirmed: true, label: 'Chat page', note: 'The recorded page' });
  assert.match(chatLane({ session: session({ chatSource: opened }), tabs, chat }).note, /not confirmed/);
  const drawn = chatLane({ session: session({ chatSource: posted }), tabs, chat });
  assert.deepEqual([drawn.tabId, drawn.picture, drawn.label], [0, 'rendering', 'Posted turns']);
  assert.match(drawn.note, /Chat page not recorded/);
  for (const [src, label, note] of [['claude', 'Claude Code', /not a picture of the terminal/], ['codex', 'Codex', /terminal/], ['aside', 'Aside task', /not a picture of the sidebar/]]) {
    const lane = chatLane({ session: session(), tabs, chat: [say(0, 'person', 'Hi', { src, task: 1 })] });
    assert.equal(lane.label, label);
    assert.match(lane.note, note);
  }
  assert.equal(chatLane({ session: session({ chatSource: { ...opened, page: 'refused' } }), tabs, chat }).picture, 'rendering', 'a refused page is no picture of the chat');
  assert.equal(chatLane({ session: session({ chatHidden: true, chatSource: opened }), tabs, chat }), null);
  assert.equal(chatLane({ session: session(), tabs, chat: [] }), null);
});

test('Clean: the chat is lane 0, runs to its last message, and leaves the numbers of the other lanes alone', () => {
  const chat = [say(0, 'person', 'Compare'), say(64000, 'agent', 'Done', { src: 'claude', task: 1, intent: 'result' })];
  const model = { start: from, end, session: session(), tabs: [page(1), page(2)], chat, said: chat };
  const { lanes, skipped } = cleanLanes(model);
  assert.deepEqual(lanes.map((l, i) => [cleanFileName(laneNumber(lanes, i) - 1, l, 'a.example'), l.kind]), [['lane-00-chat.mp4', 'chat'], ['lane-01-a-example.mp4', 'page'], ['lane-02-a-example.mp4', 'page']]);
  assert.deepEqual([lanes[0].from, lanes[0].to], [from, from + 66000], 'a reply after Stop is in the picture');
  assert.equal(skipped.length, 0);
  assert.equal(cleanLanes({ ...model, start: from + 30000, chat: chat.slice(1), said: chat.slice(1) }).lanes[0].from, from + 30000, 'nothing is drawn before Studio’s own clock starts');
  assert.equal(cleanScenePlan(lanes, 15).scenes[0].tabId, 0);
  assert.deepEqual(cleanLanes(model, { chat: false }).skipped, [{ tabId: 0, kind: 'chat', reason: 'chat-left-out' }]);
  const plain = cleanLanes({ ...model, chat: [], said: [] }).lanes;
  assert.deepEqual(plain.map((l, i) => laneNumber(plain, i)), [1, 2]);
  const trimmed = cleanLanes({ ...model, session: session({ trim: { from: from + 1000, to: from + 5000 } }) }).lanes[0];
  assert.deepEqual([trimmed.from, trimmed.to], [from + 1000, from + 5000]);
});

test('Clean: a chat page goes on after the work has stopped, and a hidden chat takes its page with it', () => {
  const chatSource = { ...opened, confirmed: true, stoppedAt: from + 40000 };
  const model = { start: from, end, session: session({ chatSource }), tabs: [page(1), page(2)], chat: [], said: [] };
  const { lanes } = cleanLanes(model);
  assert.deepEqual(lanes.map(l => [l.tabId, l.kind, l.picture, l.to]), [[2, 'chat', 'page', end], [1, 'page', undefined, from + 40000]]);
  const { frames } = cleanScenePlan(lanes, 15).scenes[0];
  assert.equal(cleanFrameTime(lanes[0], frames - 1, frames, 1000 / 15, end), end, 'its last picture is sampled like a page’s');
  assert.equal(cleanReview({ model, session: model.session, fps: 15, lanes, skipped: [] }).lanes[0].surface, 'chat');
  const hidden = { ...model, session: session({ chatSource, chatHidden: true }), tabs: [page(1)] };
  const out = cleanLanes(hidden);
  assert.deepEqual(out.lanes.map(l => l.tabId), [1]);
  assert.deepEqual(out.skipped, [{ tabId: 2, kind: 'chat', reason: 'conversation-hidden' }]);
  assert.equal(cleanChat(hidden, end).saved, 'left out');
});

test('Clean: the video of the chat page is part of lane 0, and goes with it', () => {
  const chatSource = { ...opened, confirmed: true, stoppedAt: from + 40000 };
  const lane = (laneId, of) => ({ tabId: laneId, of, kind: 'screen', start: from + 700, end: of === 2 ? end - 100 : from + 39000, screen: { laneId, source: 'tab-video', parts: [] }, spans: [] });
  const model = { start: from, end, session: session({ chatSource }), tabs: [page(1), lane(-1, 1), page(2), lane(-2, 2)], chat: [], said: [] };
  const { lanes } = cleanLanes(model);
  assert.deepEqual(lanes.map((l, i) => cleanFileName(laneNumber(lanes, i) - 1, { ...l, surface: laneSurface(model.tabs.find(t => t.tabId === l.tabId)) }, 'a.example')),
    ['lane-00-chat.mp4', 'lane-01-a-example.mp4']);
  assert.deepEqual(lanes.map(l => l.real), [-2, -1]);
  assert.ok(lanes[0].to >= end - 100, 'it goes on after the work has stopped');
  for (const options of [{ chat: false }, { hidden: [2] }]) assert.deepEqual(cleanLanes(model, options).lanes.map(l => [l.tabId, l.real]), [[1, -1]]);
  assert.deepEqual(cleanLanes({ ...model, session: session({ chatSource, chatHidden: true }), tabs: [page(1), lane(-1, 1)] }).lanes.map(l => [l.tabId, l.real]), [[1, -1]]);
});

test('a hidden conversation leaves every reader without its page, and showing it brings the page back', () => {
  const events = (tabId, at) => ({ tabId, pageId: 'p' + tabId, seq: 0, t0: at, t1: at + 50, events: [
    { type: 4, timestamp: at, data: { href: 'https://a.example/' + tabId, width: 800, height: 600 } }, { type: 2, timestamp: at + 10, data: { node: { id: 1, type: 0, childNodes: [] } } }, { type: 3, timestamp: at + 50, data: { source: 1, positions: [] } }] });
  const dump = { session: session({ chatSource: opened }), tabs: [{ tabId: 1 }, { tabId: 2 }], chunks: [events(1, from + 100), events(2, from + 200)],
    steps: [{ tabId: 1, ts: from + 120, kind: 'click' }, { tabId: 2, ts: from + 220, kind: 'click' }] };
  assert.deepEqual(buildSession(dump).tabs.map(t => t.tabId), [1, 2]);
  const hidden = buildSession({ ...dump, session: session({ chatSource: opened, chatHidden: true }) });
  assert.deepEqual([hidden.tabs.map(t => t.tabId), hidden.steps.map(s => s.tabId)], [[1], [1]]);
  assert.equal(withoutHiddenChat(dump), dump);
});

test('the report says what was saved, what is pending and what is missing', () => {
  const turns = [say(0, 'person', 'Compare the orchards'), say(500, 'agent', 'I will', { intent: 'plan' })];
  const report = (s, rows, now = end) => chatReport(session(s), { rows, now });
  const wait = report({ chatSource: posted }, turns);
  assert.deepEqual([wait.expected, wait.saved, wait.page, wait.turns], ['posted', 'posted', 'chat page not recorded', 2]);
  assert.deepEqual([wait.firstTurn, wait.lastTurn], [{ at: from, role: 'person' }, { at: from + 500, role: 'agent' }]);
  assert.deepEqual(wait.pending, { what: 'closing reply', until: end + CLOSING_MS });
  const late = report({ chatSource: posted }, turns, end + CLOSING_MS);
  assert.equal(late.pending, undefined);
  assert.equal(late.gap.reason, 'closing_reply_missing');
  assert.deepEqual(late.missing, [late.gap.note]);
  const full = report({ chatSource: posted }, [...turns, say(900, 'agent', 'The eastern one grew')], end + CLOSING_MS);
  assert.deepEqual([full.pending, full.gap, full.missing], [undefined, undefined, undefined]);

  const log = { v: 1, expected: 'log', source: 'log', kind: 'claude', tabId: null };
  const row = (at, more) => say(at, 'agent', 'Text', { src: 'claude', task: 1, ...more });
  assert.ok(report({ chatSource: log, stopReason: 'agent' }, [row(100, { intent: 'result' })]).pending, 'a result before Stop is not the closing reply');
  assert.equal(report({ chatSource: log, stopReason: 'agent' }, [row(65000, { intent: 'result' })]).pending, undefined);
  assert.equal(report({ chatSource: log, stopReason: 'idle' }, [row(100, { intent: 'result' })]).pending, undefined);
  const unlinked = report({ chatSource: log, stopReason: 'agent' }, [], end + CLOSING_MS);
  assert.equal(unlinked.saved, 'none');
  assert.match(unlinked.missing[0], /Claude Code’s chat log/);
  const early = report({ chatSource: log, stopReason: 'agent' }, []);
  assert.ok(early.pending);
  assert.match(early.missing[0], /^No chat is saved yet: .*Claude Code’s chat log.*Post both sides with say/, 'Stop says it at once');
  assert.match(expectedChat(posted).note, /^No chat is recorded by itself.*Post both sides with say/);
  assert.match(report({ chatSource: log }, turns).missing[0], /Expected Claude Code’s chat log, which was not saved/);

  const only = report({ chatSource: { ...opened, closing: 'quiet', to: end } }, []);
  assert.deepEqual([only.saved, only.page, only.turnBoundaries, only.covers], ['page', 'chat page opened, not confirmed', 'unknown', { from: from + 600, to: end }]);
  assert.equal(report({ chatSource: { ...opened, confirmed: true, closing: 'in' } }, turns).page, 'chat page recorded');
  assert.equal(report({ chatSource: { ...opened, confirmed: true, closing: 'in' } }, turns).transcript, 'posted');
  assert.match(report({ chatSource: { ...opened, closing: 'missing' } }, []).gap.note, /within three minutes/);
  assert.match(report({ chatSource: opened }, []).gap.note, /stopped being recorded at Stop/);
  assert.equal(report({ endedAt: null, chatSource: { ...opened, stoppedAt: end } }, []).pending.until, end + CLOSING_MS, 'pending while the page is still recorded');
  const refused = report({ chatSource: { ...posted, expected: 'page', page: 'refused', site: 'chat.example' } }, turns, end + CLOSING_MS);
  assert.deepEqual([refused.saved, refused.label, refused.page], ['posted', 'Posted turns', 'chat page not recorded']);
  assert.match(refused.missing[0], /chat\.example refused the hidden browser/);
  assert.equal(chatReport(session()), null);
  for (const source of ['page', 'log', 'posted', 'aside', 'none']) assert.equal(report({ chatSource: { v: 1, source, tabId: source === 'page' ? 2 : null } }, []).expected, source, 'the shared chat mark alone is enough');
  assert.doesNotMatch(JSON.stringify([wait, late, full, only, refused]), /orchards|eastern/, 'no words in a report');
  assert.deepEqual(publicStatus({ id: 's1', startedAt: from, state: 'recording', chat: { source: 'page', url: 'https://chat.example/secret-thread', report: expectedChat(opened) } }).chat, expectedChat(opened));
});

test('index.json: the chat entry and the report, on the recording’s clock', () => {
  const chat = [say(0, 'person', 'Compare'), say(900, 'agent', 'Done')];
  const model = { session: session({ chatSource: { ...posted, tally: chatTally(chat) } }), chat, said: chat };
  const index = JSON.parse(cleanIndex({ recording: 's1', fps: 15, width: 1, height: 1, startedAt: from, pageBlur: 'on', chat: cleanChat(model, end),
    files: [{ ...chatLane(model), file: 'lane-00-chat.mp4', lane: 0, kind: 'chat', from, to: end, frames: 900 }] }));
  assert.deepEqual([index.lanes[0].lane, index.lanes[0].picture, index.lanes[0].label, index.lanes[0].startMs], [0, 'drawn', 'Posted turns', 0]);
  assert.deepEqual([index.chat.firstTurn.ms, index.chat.lastTurn.ms, index.chat.page], [0, 900, 'chat page not recorded']);
});

test('a page is confirmed only by the words of a known turn', () => {
  const turn = 'Compare the **harvest totals** of the two northern orchards and tell me which one grew.';
  assert.ok(turnInText(turn, 'You Compare the harvest totals of the two northern orchards and tell me which one grew. Agent'));
  assert.ok(!turnInText(turn, 'Sign in to compare the harvest and tell me'));
  assert.ok(turnInText('Yes, expand it', 'You: yes, expand it next'));
  assert.ok(!turnInText('ok', 'ok ok ok'), 'too short to tell anything');
  assert.ok(!turnInText('', 'text'));
});

test('recorded text follows the page: snapshots, additions in any order, removals and changed words', () => {
  const t = (id, textContent) => ({ id, type: 3, textContent }), el = (id, tagName, ...childNodes) => ({ id, type: 2, tagName, childNodes });
  const r = new RecordedText();
  r.apply({ type: 2, data: { node: { id: 1, type: 0, childNodes: [el(2, 'body', el(3, 'style', t(4, 'color')), el(5, 'p', t(6, 'first')))] } } });
  assert.equal(r.text(' '), 'first');
  r.apply({ type: 3, data: { source: 0, removes: [], attributes: [], texts: [{ id: 6, value: 'one' }], adds: [{ parentId: 7, nextId: null, node: t(8, 'two') }, { parentId: 2, nextId: 5, node: el(7, 'p') }] } });
  assert.equal(r.text(' '), 'two one');
  r.apply({ type: 3, data: { source: 0, removes: [{ parentId: 2, id: 5 }], adds: [], texts: [], attributes: [] } });
  assert.equal(r.text(''), 'two');
});

function recorder(row = {}) {
  let session = { id: 's1', startedAt: from, ...row };
  const tabs = new Map([[1, { tabId: 1, status: 'live' }], [2, { tabId: 2, status: 'live' }], [3, { tabId: 3, status: 'excluded' }]]);
  const store = {}, steps = [];
  let events = [];
  const chats = chatSource({
    getSession: async () => session, edit: async (_id, change) => { session = { ...session, ...change(session) }; },
    putTab: async (_id, tabId, patch) => { tabs.set(tabId, { ...tabs.get(tabId), ...patch }); }, getTabs: async () => [...tabs.values()], getSteps: async () => steps,
    async* pageEvents() { yield* events; }, now: () => from + 1000,
    live: { get: async k => ({ [k]: store[k] }), set: async v => { Object.assign(store, v); }, remove: async k => { delete store[k]; } },
  });
  return { chats, store, tabs, steps, get session() { return session; }, set events(v) { events = v; } };
}
const shown = text => [{ type: 2, timestamp: from + 2000, data: { node: { id: 1, type: 0, childNodes: [{ id: 2, type: 2, tagName: 'p', childNodes: [{ id: 3, type: 3, textContent: text }] }] } } }];

test('one mark at a time, written to the tab, the session and the live store together', async () => {
  const r = recorder();
  await r.chats.expect('s1', { coding: { kind: 'codex', log: 'a'.repeat(24) } });
  assert.deepEqual([r.session.chatSource.expected, r.session.chatSource.source, r.session.chatSource.tabId], ['log', 'log', null]);
  assert.equal((await r.chats.mark('s1', 1, 'start')).source, 'page');
  assert.deepEqual(r.tabs.get(1).chat, { v: 1, source: 'page', at: from + 1000, by: 'start' });
  assert.deepEqual(r.store.offviewChatTab, { sessionId: 's1', tabId: 1 });
  await r.chats.mark('s1', 2, 'mark');
  assert.deepEqual([...r.tabs.values()].filter(t => t.chat).map(t => t.tabId), [2]);
  assert.equal(r.session.chatSource.tabId, 2);
  for (const bad of [0, 3, 99, '1']) assert.equal(await r.chats.mark('s1', bad, 'mark'), null);
  assert.equal(r.session.chatSource.tabId, 2, 'a refused mark changes nothing');
});

test('a page that never showed the conversation gives way to the source there was before', async () => {
  const r = recorder();
  await r.chats.expect('s1', {});
  const said = await r.chats.page('s1', 'refused', 'chat.example');
  assert.deepEqual([said.expected, said.source, said.page, said.site], ['page', 'posted', 'chat page not recorded', 'chat.example']);
  assert.match(said.note, /refused the hidden browser.*Posted turns/);
  assert.equal(r.store.offviewChatTab, undefined);
  await r.chats.mark('s1', 1, 'start');
  assert.equal(r.session.chatSource.page, 'opened', 'the conversation can still appear after a sign-in');
});

test('confirming reads the recorded page; a page sent to a sign-in afterwards never passes', async () => {
  for (const [text, away, pass] of [['You asked: compare the orchards for me', false, true], ['Another conversation altogether', false, false], ['You asked: compare the orchards for me', true, false]]) {
    const r = recorder();
    await r.chats.expect('s1', {});
    await r.chats.mark('s1', 1, 'start');
    r.steps.push({ ...say(0, 'person', 'Compare the orchards for me'), kind: 'chat' });
    if (away) await r.chats.page('s1', 'sign-in', 'chat.example');
    r.events = shown(text);
    await r.chats.confirm('s1');
    assert.equal(r.session.chatSource.confirmed, pass);
    assert.deepEqual([r.session.chatSource.from, r.session.chatSource.to], [from + 2000, from + 2000]);
    assert.equal(r.store.offviewChatTab, undefined, 'the tab video slot is free again');
  }
  const empty = recorder();
  await empty.chats.expect('s1', {});
  await empty.chats.mark('s1', 1, 'start');
  await empty.chats.confirm('s1');
  assert.deepEqual([empty.session.chatSource.page, empty.session.chatSource.source, empty.session.chatSource.tabId], ['not-captured', 'posted', null]);
});

test('a late reply is taken only for the three minutes after Stop', () => {
  const rows = [-1, 0, 500, CLOSING_MS, CLOSING_MS + 1].map(at => ({ ts: end + at, role: 'agent', text: 'Reply ' + at, intent: 'result', task: 1 }));
  assert.deepEqual(appendedRows([...rows, null, { ts: end + 5, role: 'system', text: 'x' }], { endedAt: end }), rows.slice(1, 4));
  assert.deepEqual(appendedRows('x', { endedAt: end }), []);
});

test('addresses, redirects and answers of a chat site', () => {
  assert.equal(chatUrl('https://chat.example/t/1'), 'https://chat.example/t/1');
  for (const bad of ['', 'chat.example', 'file:///etc/passwd', 'javascript:1', 'https://me:pw@chat.example/']) assert.throws(() => chatUrl(bad));
  const asked = 'https://chat.example/thread/1';
  for (const to of ['https://chat.example/sign-in?x', 'https://login.idp.example/', 'https://chat.example/auth/start', 'https://accounts.idp.example/v3/signin']) assert.ok(sentToSignIn(asked, to), to);
  for (const to of [asked, 'https://chat.example/captain/1', 'https://chat.example/thread/1?login=1', 'https://chat.example/authors/1', 'about:blank']) assert.ok(!sentToSignIn(asked, to), to);
  assert.ok(!sentToSignIn('https://chat.example/login/help', 'https://chat.example/login/help/2'), 'the word was asked for');
  assert.ok(refusal({ status: 403 }) && refusal({ status: 200, headers: { 'CF-Mitigated': 'challenge' } }));
  assert.ok(!refusal({ status: 200, headers: {} }) && !refusal({ status: 304 }));
});

test('nothing that controls the browser or the task enters a recording', () => {
  const secret = 'a1'.repeat(32);
  for (const text of [`Use ws://127.0.0.1:41000/${secret} now`, `curl http://127.0.0.1:41000/${secret}/json/version`, `OFFVIEW_TASK_TOKEN=${secret} offview stop`, `{"OFFVIEW_TASK_TOKEN": "${secret}"}`]) {
    assert.ok(!hideAccess(text).includes(secret), hideAccess(text));
  }
  assert.equal(hideAccess(`sha256 ${secret} ok http://127.0.0.1:3000/app`), `sha256 ${secret} ok http://127.0.0.1:3000/app`);
});

// A browser reduced to what the chat page needs: one frame whose text a test changes.
function browser({ status = 200, to } = {}) {
  const pipe = new EventEmitter(), calls = [];
  const state = { text: 'You asked something', reply: null, held: { gaps: [] } };
  pipe.send = async (method, params, session) => {
    calls.push([method, params]);
    if (method === 'Target.createTarget') return { targetId: 'chat' };
    if (method === 'Target.attachToTarget') return { sessionId: 'S' };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Runtime.evaluate') return { result: { value: state.text } };
    if (method === 'Page.navigate') {
      const url = to || params.url;
      pipe.emit('event', { method: 'Network.responseReceived', sessionId: session, params: { type: 'Document', frameId: 'F', response: { status, headers: {} } } });
      pipe.emit('event', { method: 'Page.frameNavigated', sessionId: session, params: { frame: { id: 'F', url } } });
    }
    return {};
  };
  const worker = async expression => {
    calls.push(['worker', expression]);
    if (expression.includes('holdChat')) return state.held;
    if (expression.includes('chat.reply')) return state.reply;
    if (expression.includes('chat.mark')) return { source: 'page' };
    return { source: 'posted' };
  };
  const open = () => openChat({ pipe, worker, id: 's1', url: 'https://chat.example/t/1', identity: async () => ({ sessionId: 's1', tabId: 4 }), hide: id => calls.push(['hide', id]) });
  const told = name => calls.filter(([m, e]) => m === 'worker' && e.includes(name)).map(([, e]) => e);
  return { calls, state, open, told };
}

test('the chat page: opened and marked, kept off the agent’s list of tabs, or named as refused', async () => {
  const good = browser(), chat = await good.open();
  assert.ok(chat.recording());
  assert.match(good.told('chat.mark')[0], /"s1", 4, 'start'/);
  assert.ok(good.calls.findIndex(([m]) => m === 'hide') < good.calls.findIndex(([m]) => m === 'Page.navigate'));
  for (const [options, state] of [[{ status: 403 }, 'refused'], [{ to: 'https://chat.example/sign-in' }, 'sign-in']]) {
    const b = browser(options), lost = await b.open();
    assert.ok(!lost.recording());
    assert.deepEqual(b.told('chat.mark'), []);
    assert.match(b.told('chat.page')[0], new RegExp(`"${state}", "chat.example"`));
    assert.equal(b.calls.some(([m]) => m === 'Target.closeTarget'), state === 'refused', 'a human check is not asked again');
  }
});

test('after Stop the page is kept for the closing reply, and what was seen of it is named', async () => {
  const closing = async (change, options = {}) => {
    const b = browser(), chat = await b.open();
    const done = chat.finish({ waitMs: 6000, quietMs: 60000, ...options });
    change?.(b.state);
    const result = await done;
    assert.match(b.told('chat.closing')[0] || '', new RegExp(result.closing));
    return { ...result, b };
  };
  const [known, quiet, none, busy, ended] = await Promise.all([
    closing(s => setTimeout(() => { s.text += ' The eastern orchard grew by nine percent this year.'; s.reply = 'The eastern orchard grew by nine percent this year.'; }, 1200)),
    closing(s => setTimeout(() => { s.text += ' Something new'; }, 1200), { quietMs: 1500 }),
    closing(s => { let n = 0; const t = setInterval(() => { s.text = 'You asked something ' + ++n; }, 300); setTimeout(() => clearInterval(t), 7000); }),
    closing(s => { const t = setInterval(() => { s.text += ' more'; }, 300); setTimeout(() => clearInterval(t), 7000); }),
    closing(s => { s.text += ' x'; }, { ended: () => true }),
  ]);
  assert.equal(known.closing, 'in');
  assert.equal(quiet.closing, 'quiet');
  assert.equal(none.closing, 'missing', 'a running clock is not a reply');
  assert.equal(busy.closing, 'unsettled');
  assert.equal(ended.closing, 'cut');
});

test('a tab the agent marked itself is held for the closing reply too, and is not closed', async () => {
  const pipe = new EventEmitter(), sent = [], said = [];
  let text = 'You asked something', held = { gaps: [] };
  pipe.send = async (method, params = {}) => {
    sent.push([method, params.targetId]);
    if (method === 'Target.getTargets') return { targetInfos: [{ type: 'page', targetId: 'work' }, { type: 'worker', targetId: 'w' }, { type: 'page', targetId: 'talk' }] };
    if (method === 'Target.attachToTarget') return { sessionId: 'S' };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
    return { result: { value: text } };
  };
  const worker = async expression => { said.push(expression); return expression.includes('holdChat') ? held : null; };
  const open = tabId => markedChat({ pipe, worker, id: 's1', tabId, identity: async t => ({ targetId: t, sessionId: 's1', tabId: t === 'talk' ? 7 : 3 }) });
  assert.equal(await open(9), null);
  const chat = await open(7);
  assert.deepEqual(sent.filter(([m]) => m === 'Target.attachToTarget'), [['Target.attachToTarget', 'talk']]);
  setTimeout(() => { text += ' and here is the answer'; }, 500);
  let waits = 0;
  assert.equal((await chat.finish({ waitMs: 6000, quietMs: 1500, waiting: () => { waits++; } })).closing, 'quiet');
  assert.equal(waits, 1);
  assert.match(said.at(-1), /chat\.closing\("s1", "quiet"\)/);
  chat.close();
  assert.ok(!sent.some(([m]) => m === 'Target.closeTarget'));
  held = null;
  assert.equal((await (await open(7)).finish({ waiting: () => { waits++; } })).closing, 'cut');
  assert.equal(waits, 1, 'Stop does not say it waits for a page that is not held');
  const gone = await open(7);
  pipe.emit('event', { method: 'Target.targetDestroyed', params: { targetId: 'talk' } });
  assert.ok(!gone.recording());
});

test('a keeper that dies during the wait leaves no reply pending for ever', () => {
  const report = { saved: 'log', turns: 2, pending: { what: 'closing reply', until: end + CLOSING_MS } };
  const cut = waitCut(report);
  assert.equal(cut.pending, undefined);
  assert.deepEqual([cut.gap.reason, cut.gap.from, cut.missing], ['closing_reply_missing', end, [cut.gap.note]]);
  assert.deepEqual([waitCut({ saved: 'log' }), waitCut(undefined)], [{ saved: 'log' }, undefined]);
  assert.equal(publicStatus({ id: 's1', startedAt: from, state: 'closing' }).state, 'saving');
});

test('the last reply of a logged chat is read after Stop and added to the saved recording once', async () => {
  const to = Date.now() - 1000, kind = 'claude';
  const usage = { sessionCostUSD: 1 };
  const reply = { ok: true, log: 'a'.repeat(24), done: true, messages: [
    { role: 'agent', text: 'Before Stop', at: to - 500, kind: 'result', task: 1 }, { role: 'person', text: 'Another request', at: to + 60, task: 2 },
    { role: 'agent', text: 'The eastern orchard grew', at: to + 50, kind: 'result', task: 1, trace: { usage } }] };
  const follow = async (replies, options = {}) => {
    const asked = [], added = [];
    const result = await logReply({ coding: { kind, call: 'b'.repeat(24) }, id: 's1', key: 'k', from: to - 5000, to, everyMs: 1,
      read: async q => { asked.push(q); return replies[Math.min(asked.length, replies.length) - 1]; },
      append: async (rows, src) => { added.push([src, rows.map(r => r.text)]); return { added: rows.length, chat: { saved: 'log', ...(!added.some(a => a[1].length) && { pending: true }) } }; }, ...options });
    return { result, asked, added };
  };
  const late = await follow([{ ok: false }, { ok: true, messages: [] }, reply]);
  assert.deepEqual(late.added, [['claude', ['The eastern orchard grew']]]);
  assert.deepEqual(late.result, { added: 1, chat: { saved: 'log' } });
  assert.deepEqual([late.asked[0].recording, late.asked[0].key, late.asked[0].to, late.asked[0].call], ['s1', 'k', to, 'b'.repeat(24)]);
  const none = await follow([{ ok: false }], { waitMs: 1100 });
  assert.deepEqual(none.added, [['claude', []]], 'with no reply the recording is only asked for its report');
  const off = await follow([reply], { allowed: () => false });
  assert.deepEqual([off.asked.length, off.result.added], [0, 0], 'a permission taken back ends the reading');
  assert.deepEqual(off.added, [], 'and the library is not started again to ask, as after uninstall');
});

test('a chat that could not be read at Stop is read whole first, then its closing reply', async () => {
  const to = Date.now() - 1000, whole = { ok: true, log: 'a'.repeat(24), messages: [{ role: 'agent', text: 'Before Stop', at: to - 500, task: 1 }] };
  const tailed = { ok: true, done: true, log: 'a'.repeat(24), messages: [{ role: 'agent', text: 'The eastern orchard grew', at: to + 50, kind: 'result', task: 1 }] };
  const follow = async (replies, options = {}) => {
    const asked = [], given = [], added = [];
    const result = await logReply({ coding: { kind: 'claude' }, id: 's1', key: 'k', from: to - 5000, to, everyMs: 1, waitMs: 1050, lateMs: 1050,
      read: async q => { asked.push(q.tailTo == null ? 'whole' : 'tail'); return q.tailTo == null ? replies[Math.min(given.length + asked.length, replies.length) - 1] : tailed; },
      whole: async (kind, reply) => { given.push([kind, reply.messages[0].text]); return { linked: true, added: 1, chat: { saved: 'log', pending: { what: 'closing reply' } } }; },
      append: async rows => { added.push(rows.map(r => r.text)); return { added: rows.length, chat: { saved: 'log' } }; }, ...options });
    return { result, asked, given, added };
  };
  const late = await follow([null, { ok: false, code: 'error' }, whole], { lateMs: 60000 });
  assert.deepEqual([late.asked, late.given, late.added, late.result.added], [['whole', 'whole', 'whole', 'tail'], [['claude', 'Before Stop']], [['The eastern orchard grew']], 2]);
  const ended = await follow([whole], { tail: false });
  assert.deepEqual([ended.asked, ended.result.chat.saved], [['whole'], 'log'], 'a recording that ended by itself waits for no reply');
  const lasting = await follow([{ ok: false, code: 'ambiguous' }], { lateMs: 60000 });
  assert.deepEqual([lasting.asked, lasting.given], [['whole'], []], 'two sessions that fit stay two');
  const never = await follow([{ ok: false, code: 'error' }]);
  assert.ok(never.asked.length > 1 && !never.asked.includes('tail') && !never.given.length);
  const none = await follow([{ ok: false, code: 'unavailable' }], { lateMs: 60000 });
  assert.ok(!none.given.length && !none.asked.includes('tail'), 'where there is no log, three minutes are enough');
});

test('the report says that a chat is still being read, and afterwards how to ask for it', () => {
  const s = { v: 1, expected: 'log', source: 'log', kind: 'claude', unread: true }, at = now => chatReport(session({ stopReason: 'agent', chatSource: s }), { now });
  const soon = at(end + CLOSING_MS + 1), done = at(end + LATE_MS + 1);
  assert.deepEqual([soon.saved, soon.pending], ['none', { what: 'chat', from: end, until: end + LATE_MS }]);
  assert.match(soon.missing[0], /too busy to read Claude Code’s chat log at Stop.*goes on reading/);
  assert.equal(done.pending, undefined);
  assert.match(done.missing[0], /^No chat was saved\..*offview show/);
  assert.deepEqual(waitCut(soon).missing, ['The chat could not be read at Stop, and reading it later was cut short. ' + AGAIN]);
  const read = chatReport(session({ stopReason: 'agent', chatSource: s }), { now: end + 1, rows: [say(0, 'person', 'Hi', { src: 'claude', task: 1 })] });
  assert.equal(read.saved, 'log');
  assert.equal(read.pending.what, 'closing reply', 'once it is in, only the reply is waited for');
});

test('chat.srt holds what was said, on the recording\u2019s clock, only while the chat is one of the files', () => {
  const chat = [say(0, 'person', 'Compare the orchards for ada@example.org'), say(900, 'agent', 'First line\n\nSecond --> line'), say(900, 'agent', 'npm test', { intent: 'command' }),
    say(1200, 'agent', 'Thinking', { intent: 'thinking' }), say(3723456, 'agent', 'Done', { intent: 'result' })];
  const model = { start: from, end, session: session(), chat, said: chat };
  const files = [{ kind: 'chat', from, to: from + 3800000, frames: 57000 }];
  const said = chatMessages(model, files, t => t.replace(/\S+@\S+/g, '[email]'), 15);
  assert.deepEqual(said.map(m => [m.atMs, m.role, m.agent, m.text]), [[0, 'person', null, 'Compare the orchards for [email]'], [900, 'agent', 1, 'First line\n\nSecond --> line'], [3723456, 'agent', 1, 'Done']]);
  assert.equal(chatSubtitles(said), `1
00:00:00,000 --> 00:00:01,000
You: Compare the orchards for [email]

2
00:00:00,900 --> 00:00:02,900
Agent: First line
Second \u2192 line

3
01:02:03,456 --> 01:02:05,456
Agent: Done
`);
  const named = { ...model, said: undefined, chat: [say(0, 'agent', 'The report is in /home/jordan-examplesson/project/report.md')] };
  assert.equal(chatMessages(named, files, t => t, 15)[0].text, 'The report is in [local file]', 'no folder of the person beside the videos');
  assert.deepEqual(chatMessages(model, [{ kind: 'page', from, to: end, frames: 900 }], t => t, 15), [], 'the chat was left out');
  assert.deepEqual(chatMessages({ ...model, session: session({ chatHidden: true }) }, files, t => t, 15), []);
  assert.equal(chatMessages(model, [{ ...files[0], frames: 8 }], t => t, 15).length, 1, 'an export stopped after eight pictures holds only the first message');
  const index = more => JSON.parse(cleanIndex({ recording: 's1', fps: 15, width: 1, height: 1, startedAt: from, pageBlur: 'on', files: [], chat: { saved: 'posted' }, ...more })).chat;
  assert.equal(index({ subtitles: true }).subtitles, 'chat.srt');
  assert.equal(index({ subtitles: true, pageBlur: 'off' }).subtitles, 'chat-unblurred.srt');
  assert.deepEqual(index({}), { saved: 'posted' });
});
