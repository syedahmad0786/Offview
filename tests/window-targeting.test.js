// Window targeting for “Record this” against a simulated browser and a simulated Windows helper port: which branch
// missed (codes, never titles), the caller-tab race, a window minimized at Start that is filmed once restored, two
// tasks in one window, and never another window.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const consent = { enabled: true, windowVideo: true };
globalThis.indexedDB = {
  open() {
    const r = {};
    queueMicrotask(() => {
      r.result = { transaction: () => ({ objectStore: () => ({ get() {
        const q = {};
        queueMicrotask(() => { q.result = { ...consent }; q.onsuccess(); });
        return q;
      } }) }) };
      r.onsuccess();
    });
    return r;
  },
};

let wins, calls;
const listeners = () => ({ fns: new Set(), addListener(fn) { this.fns.add(fn); }, removeListener(fn) { this.fns.delete(fn); } });
const view = ({ onRead, ...w }, populate) => (populate ? structuredClone(w) : (({ tabs, ...rest }) => structuredClone(rest))(w));
globalThis.chrome = {
  runtime: { sendMessage: async () => {} },
  windows: {
    onBoundsChanged: listeners(), onFocusChanged: listeners(), onRemoved: listeners(),
    async get(id, o) { calls.push('get'); const w = wins.find(w => w.id === id); if (!w) throw new Error('No window'); w.onRead?.(); return view(w, o?.populate); },
    async getAll(o) { calls.push('getAll'); return wins.filter(w => (o?.windowTypes || ['normal']).includes(w.type)).map(w => view(w, o?.populate)); },
    async getLastFocused(o) { calls.push('getLastFocused'); return view(wins.find(w => w.focused) || wins[0], o?.populate); },
  },
};

const { startWindow, stopWindows, screenPort, heldWindow, recheck, hasNative } = await import('../extension/screen/native-capture.js');

const sent = [];
const port = { postMessage: m => sent.push(m), onMessage: { addListener(fn) { this.fn = fn; }, removeListener() {} } };
const reply = (start, m) => port.onMessage.fn({ type: 'screen', v: 1, id: start.id, ...m });
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const db = { transaction: (stores, mode) => { if (mode === 'readwrite') throw new Error('read-only stub'); return { objectStore: () => ({ index: () => ({ getAll() {
  const q = {};
  queueMicrotask(() => { q.result = []; q.onsuccess(); });
  return q;
} }) }) }; } };
const normal = (id, tabs, extra = {}) => ({ id, type: 'normal', state: 'normal', left: 40 * id, top: 30, width: 900, height: 640, tabs: tabs.map((t, i) => ({ id: t, active: i === 0 })), ...extra });
let log;
const events = {
  touch: async () => {}, ended: async () => {},
  started: async lane => { log.push(['started', lane]); },
  missed: async (id, reason, code) => { log.push(['missed', id, reason, code]); },
  unmatched: async (id, code) => { log.push(['unmatched', id, code]); },
  waiting: async (id, code) => { log.push(['waiting', id, code]); },
};
const task = (sessionId, windowId, callerId, startedAt = Date.now() - 5000) => ({ sessionId, startedAt, capture: { windowId, callerId } });
const starts = id => sent.filter(m => m.op === 'start' && m.sessionId === id);

async function ambiguous(choice) {
  wins = [normal(61, [9, 11], { state: 'maximized' })];
  const state = task('triple', 61, 11);
  Object.assign(state.capture, { asideTaskWindow: true, choice });
  const offers = [];
  await startWindow(db, state, { ...events, async offerWindow(windowId, valid, accept) {
    offers.push({ windowId, valid, accept });
    return { number: 7, remove: () => {} };
  } });
  const [first] = starts('triple');
  reply(first, { op: 'ended', reason: 'unavailable', code: 'ambiguous', endedAt: Date.now() });
  await settle();
  assert.equal(heldWindow('triple'), 'identity');
  return offers;
}

beforeEach(async () => {
  screenPort(null);
  await stopWindows();
  screenPort(port);
  sent.length = 0;
  calls = [];
  log = [];
  consent.windowVideo = true;
});

test('an ambiguous maximized task stays held without a proof; recheck and a late choice after Stop cannot film', async () => {
  const [offer] = await ambiguous();
  assert.equal(offer.windowId, 61);
  await recheck();
  assert.equal(await offer.accept(null), false);
  assert.equal(starts('triple').length, 1);
  await stopWindows('triple');
  assert.equal(heldWindow('triple'), null);
  assert.equal(offer.valid(), false);
  assert.equal(await offer.accept({ proof: 'c'.repeat(32), valid: async () => true }), false);
  assert.deepEqual(log.at(-1), ['missed', 'triple', 'window', 'identity']);
});

test('a prior task choice without proof never creates a second choice', async () => {
  assert.deepEqual(await ambiguous({ binding: null }), []);
  await recheck();
  assert.equal(starts('triple').length, 1);
  await stopWindows('triple');
});

test('a stale popup during start discards the binding, waits, and cannot retry by geometry', async () => {
  const [offer] = await ambiguous();
  let current = true;
  assert.ok(await offer.accept({ proof: 'a'.repeat(32), valid: async () => current }));
  const second = starts('triple')[1];
  assert.equal(second.target.hwnd, '0');
  current = false;
  reply(second, { op: 'started', surface: 'window', hwnd: '7001' });
  await settle();
  assert.ok(sent.some(m => m.id === second.id && m.op === 'stop'));
  await recheck();
  assert.equal(heldWindow('triple'), 'identity');
  assert.equal(starts('triple').length, 2);
  await stopWindows('triple');
});

test('the caller tab listed a moment late: a brief retry targets the caller window by id, no miss', async () => {
  const w1 = normal(1, [5]), w2 = normal(2, [9], { focused: true });
  let reads = 0;
  w1.onRead = () => { if (++reads === 3) w1.tabs.push({ id: 11, active: false }); };
  wins = [w1, w2];
  assert.equal(await startWindow(db, task('s1', 1, 11), events), true);
  assert.deepEqual(starts('s1').map(m => m.target), [{ kind: 'aside', bounds: { left: 40, top: 30, width: 900, height: 640 } }]);
  assert.deepEqual(log.filter(e => e[0] !== 'started'), []);
  assert.ok(!calls.includes('getLastFocused'));
});

test('the caller tab never appears: the miss names the branch and nothing is filmed', async () => {
  wins = [normal(1, [5]), normal(2, [11], { focused: true })];
  await startWindow(db, task('s2', 1, 11), events);
  assert.deepEqual(starts('s2'), []);
  assert.deepEqual(log, [['missed', 's2', 'window', 'caller_tab']]);
});

test('never another window: the caller window is gone while another is focused', async () => {
  wins = [normal(2, [11], { focused: true })];
  await startWindow(db, task('s3', 1, 11), events);
  assert.deepEqual(sent, []);
  assert.deepEqual(log, [['missed', 's3', 'window', 'window_gone']]);
  assert.ok(!calls.includes('getLastFocused'));
});

test('other branches are named: not a normal window, unusable bounds that never settle, no window id', async () => {
  wins = [normal(1, [11], { type: 'popup' })];
  await startWindow(db, task('s4', 1, 11), events);
  wins = [normal(1, [11]), normal(2, [3])];
  await startWindow(db, { sessionId: 's5', startedAt: 1, capture: { windowId: -1, callerId: 11 } }, events);
  assert.deepEqual(log, [['missed', 's4', 'window', 'not_normal'], ['missed', 's5', 'window', 'no_window_id']]);
  wins = [normal(1, [11], { width: 0 }), normal(2, [3])];
  await startWindow(db, task('s6', 1, 11), events);
  assert.deepEqual(log.at(-1), ['waiting', 's6', 'bounds']);
  await stopWindows('s6');
  assert.deepEqual(log.at(-1), ['missed', 's6', 'minimized', 'bounds']);
  assert.deepEqual(sent, []);
});

test('minimized at Start as the only browser window, beside two minimized Aside app windows: no request without bounds; the lane waits, then films that window once restored', async () => {
  const w1 = normal(1, [11], { state: 'minimized' });
  wins = [w1, normal(2, [7], { type: 'app', state: 'minimized' }), normal(3, [8], { type: 'app', state: 'minimized' })];
  const st = task('s7', 1, 11);
  assert.equal(await startWindow(db, st, events), true);
  assert.deepEqual(sent, []);
  assert.equal(heldWindow('s7'), 'minimized');
  assert.deepEqual(log, [['waiting', 's7', 'minimized']]);
  assert.ok(chrome.windows.onFocusChanged.fns.size === 1);
  await recheck();
  assert.deepEqual(sent, [], 'still minimized: nothing');
  w1.state = 'normal';
  const before = Date.now();
  await recheck();
  const [start] = starts('s7');
  assert.deepEqual(start.target, { kind: 'aside', bounds: { left: 40, top: 30, width: 900, height: 640 } });
  assert.equal(start.startedAt, st.startedAt, 'the lane spans the whole recording');
  const lane = log.find(e => e[0] === 'started')[1];
  assert.equal(lane.waitedFor, 'minimized');
  assert.equal(lane.gaps.length, 1);
  assert.deepEqual([lane.gaps[0].from, lane.gaps[0].reason], [st.startedAt, 'minimized']);
  assert.ok(lane.gaps[0].to >= before, 'the minimized span is a gap up to the restore');
  assert.equal(heldWindow('s7'), null);
  assert.ok(hasNative('s7'));
  assert.equal(chrome.windows.onFocusChanged.fns.size, 0, 'no watch left once nothing waits');
});

test('minimized, then closed: an honest miss, never a rebind', async () => {
  wins = [normal(1, [11], { state: 'minimized' }), normal(2, [7])];
  await startWindow(db, task('s8', 1, 11), events);
  wins = [normal(2, [7])];
  await recheck();
  assert.deepEqual(sent, []);
  assert.deepEqual(log.at(-1), ['missed', 's8', 'window', 'window_gone']);
  assert.equal(heldWindow('s8'), null);
});

test('stopped while still minimized: the receipt says the window stayed minimized', async () => {
  wins = [normal(1, [11], { state: 'minimized' }), normal(2, [7])];
  await startWindow(db, task('s9', 1, 11), events);
  await stopWindows('s9', Date.now());
  assert.deepEqual(log.at(-1), ['missed', 's9', 'minimized', 'minimized']);
  assert.equal(heldWindow('s9'), null);
  assert.deepEqual(sent, []);
});

test('two tasks in one window: each gets its own lane of that window, the second marked shared', async () => {
  wins = [normal(1, [11, 12]), normal(2, [7], { focused: true })];
  assert.equal(await startWindow(db, task('sa', 1, 11), events), true);
  assert.equal(await startWindow(db, task('sb', 1, 12), events), true);
  const bounds = { left: 40, top: 30, width: 900, height: 640 };
  assert.deepEqual([...starts('sa'), ...starts('sb')].map(m => m.target), [{ kind: 'aside', bounds }, { kind: 'aside', bounds }]);
  const lanes = log.filter(e => e[0] === 'started').map(e => e[1]);
  assert.deepEqual(lanes.map(l => [l.sessionId, !!l.sharedWindow]), [['sa', false], ['sb', true]]);
  assert.ok(hasNative('sa') && hasNative('sb'));
  assert.deepEqual([...starts('sa'), ...starts('sb')].map(m => [m.fps, m.maxLong, m.bitrate]), [[30, 2880, 2025000], [30, 2880, 2025000]], 'up to 30 fps at the window\'s own size while it changes');
  assert.deepEqual(lanes.map(l => l.fps), [30, 30]);
});

test('an Aside app window at the same place as the task window: still asked by bounds, marked so a refusal is explained', async () => {
  wins = [normal(1, [11]), normal(5, [3], { type: 'app', left: 44 })];
  await startWindow(db, task('sd', 1, 11), events);
  assert.equal(starts('sd').length, 1);
  assert.equal(log.find(e => e[0] === 'started')[1].boundsShared, true);
});

test('window video off in Settings: nothing is requested and the reason is the setting', async () => {
  consent.windowVideo = false;
  wins = [normal(1, [11])];
  assert.equal(await startWindow(db, task('sc', 1, 11), events), false);
  assert.deepEqual(sent, []);
  assert.deepEqual(log, [['missed', 'sc', 'off', undefined]]);
});

test('receipts: waiting while minimized, a late start counted, and a window that stayed minimized', async () => {
  const { windowReceipt } = await import('../extension/core/window-coverage.js');
  const { recordingResult } = await import('../extension/agent/recording-alert.js');
  const t = 1_800_000_000_000;
  const session = { startedAt: t, startedBy: { screen: 'window', workspace: true, via: 'page' }, windowMissCode: 'minimized' };
  const wait = windowReceipt(session, [], { browserWaiting: 'minimized' });
  assert.deepEqual([wait.state, wait.coverage, wait.reason, wait.targetCode], ['waiting', 'partial', 'minimized', 'minimized']);
  assert.equal(wait.message.split('. ')[0] + '.', 'Window video starts when the Aside window is restored (it can stay behind other windows, but not minimized).');
  const alert = recordingResult('status', {}, { screen: 'window', workspaceCoverage: 'partial', windowCapture: wait }).recordingAlert;
  assert.match(alert, /Window video starts when the Aside window is restored/);

  const lane = { source: 'session-share', surface: 'window', native: true, state: 'live', frames: 40, gaps: [{ from: t, to: t + 8000, reason: 'minimized' }],
    startedAt: t, waitedFor: 'minimized', firstFrameAt: t + 8100, lastFrameAt: t + 20000 };
  const late = windowReceipt(session, [lane]);
  assert.deepEqual([late.coverage, late.gaps], ['partial', 1]);
  assert.match(late.message, /1 minimized gap, 8 s without video/);
  const done = windowReceipt({ ...session, endedAt: t + 30000 }, [{ ...lane, state: 'ended', endedAt: t + 30000, endReason: 'stopped' }]);
  assert.equal(done.coverage, 'partial');
  assert.equal(done.targetCode, 'minimized');

  const stayed = windowReceipt({ ...session, endedAt: t + 30000, windowMissed: 'minimized' }, []);
  assert.deepEqual([stayed.coverage, stayed.reason, stayed.targetCode], ['missing', 'minimized', 'minimized']);
  assert.match(stayed.message, /stayed minimized, so its video never started/);
  const branch = windowReceipt({ ...session, endedAt: t + 1, windowMissed: 'window', windowMissCode: 'caller_tab' }, []);
  assert.deepEqual([branch.reason, branch.targetCode], ['window', 'caller_tab']);
  assert.doesNotMatch(JSON.stringify([wait, late, stayed, branch]), /title/i);
});

test('the Aside skill requests the task window; pages only only on the person’s words', async () => {
  const { configureAgent } = await import('../agent/install-agents.mjs');
  const skill = configureAgent('aside', null, null);
  assert.match(skill, /Only if the person said “pages only” or “no video”, write `screen=off` in place of `screen=window&workspace=true`/);
  assert.equal(skill.match(/chrome-extension:\/\/[^\s`]+/g).length, 1, 'every command goes to the one page');
  const commands = skill.match(/(?<=')(start|stop|open|choose-task)\b[^\s`']*/g);
  assert.deepEqual(commands, ['start&asideTask=', 'choose-task', 'open&url=', 'stop&export=none']);
  assert.match(skill, /\(offviewTask \? 'start&asideTask=' \+ offviewTask : 'choose-task'\) \+ '&screen=window&workspace=true'\)/, 'start in this window, or let the person choose: never in a page that was open');
  assert.equal(skill.match(/&screen=/g).length, 1, 'one place to say pages only, for both');
  assert.match(skill, /Without a choice, nothing is recorded/);
  assert.doesNotMatch(skill, /&screen=off|tabIds/);
});

test('Stop while a restored window is being started: nothing is sent after Stop', async () => {
  const w1 = normal(1, [11], { state: 'minimized' });
  wins = [w1, normal(2, [7])];
  let stopped;
  const slow = { transaction: () => ({ objectStore: () => ({ index: () => ({ getAll() {
    const q = {};
    stopped ||= stopWindows('se', Date.now());
    queueMicrotask(() => { q.result = []; q.onsuccess(); });
    return q;
  } }) }) }) };
  await startWindow(slow, task('se', 1, 11), events);
  w1.state = 'normal';
  await recheck();
  await stopped;
  assert.ok(stopped, 'Stop arrived inside the start');
  assert.deepEqual(starts('se'), []);
  assert.ok(!hasNative('se'));
  assert.equal(heldWindow('se'), null);
  assert.deepEqual(log.at(-1), ['missed', 'se', 'minimized', 'minimized']);
});

test('a personal recording that waits keeps the window it found, not whichever is focused later', async () => {
  const w1 = normal(1, [11], { state: 'minimized', focused: true }), w2 = normal(2, [7]);
  wins = [w1, w2];
  assert.equal(await startWindow(db, { sessionId: 'sp', startedAt: Date.now() - 1000, scope: {} }, events), true);
  assert.equal(heldWindow('sp'), 'minimized');
  w1.focused = false;
  w2.focused = true;
  await recheck();
  assert.deepEqual(sent, [], 'the newly focused window is never filmed');
  wins = [w2];
  await recheck();
  assert.deepEqual(sent, []);
  assert.equal(heldWindow('sp'), null, 'its window closed: the wait ends');
});

// The helper picks the window at the requested bounds a moment after the lookup (agent/window-origin.cs). Its pick is
// kept only while the browser window is still there at those bounds; the handle it reports then pins that window.
test('the window the helper picked is pinned: a later lane of that window asks for that exact window, even beside an equal one', async () => {
  const w = normal(41, [11, 12]);
  wins = [w];
  await startWindow(db, task('pa', 41, 11), events);
  const [first] = starts('pa');
  assert.equal(first.target.hwnd, undefined, 'nothing pinned before the helper has picked');
  reply(first, { op: 'started', surface: 'window', hwnd: '7001', app: 'Aside' });
  await settle();
  wins = [w, normal(42, [13], { left: w.left })];
  await startWindow(db, task('pb', 41, 12), events);
  assert.deepEqual(starts('pb').map(m => m.target), [{ kind: 'aside', bounds: { left: 1640, top: 30, width: 900, height: 640 }, hwnd: '7001' }]);
  await startWindow(db, task('pc', 42, 13), events);
  assert.equal(starts('pc')[0].target.hwnd, undefined, 'the pin belongs to its own window only');
});

for (const [name, change, hwnd, code] of [
  ['moved between the lookup and the helper\'s pick', w => { w.left += 300; }, '7002', 'moved_at_start'],
  ['minimized between the lookup and the helper\'s pick', w => { w.state = 'minimized'; }, '7003', 'moved_at_start'],
  ['closed between the lookup and the helper\'s pick', (w, all) => { all.splice(all.indexOf(w), 1); }, '7004', 'window_gone'],
  ['a pick with no window handle', () => {}, undefined, 'pin_mismatch'],
]) {
  test(`${name}: the helper's pick is refused, stopped at once and named, with nothing kept`, async () => {
    const w = normal(43, [11]);
    wins = [w, normal(44, [7])];
    await startWindow(db, task('pm', 43, 11), events);
    const [start] = starts('pm');
    change(w, wins);
    log.length = 0;
    const ended = [];
    events.ended = async (lane, result) => { ended.push(result); };
    reply(start, { op: 'started', surface: 'window', app: 'Aside', ...(hwnd && { hwnd }) });
    await settle();
    events.ended = async () => {};
    assert.deepEqual(ended.map(r => [r.endReason, r.endCode, r.frames]), [['unavailable', code, 0]]);
    assert.ok(sent.some(m => m.id === start.id && m.op === 'stop'), 'the helper is told to stop');
    assert.ok(!hasNative('pm'));
    w.left = 40 * 43; w.state = 'normal';
    wins = [w];
    await startWindow(db, task('pn', 43, 11), events);
    assert.equal(starts('pn')[0].target.hwnd, undefined, 'a refused pick is never pinned');
  });
}
