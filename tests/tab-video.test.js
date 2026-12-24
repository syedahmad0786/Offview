import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { deserialize, serialize } from 'node:v8';
import { liveTabs, loadLevel, machineLoad, pickLive, pictureBudget, pictureRates, tabVideo as startTabVideo, videoNote } from '../agent/tab-video.mjs';
import { publicStatus } from '../agent/tasks.mjs';
import { pageTargets } from '../agent/page-targets.mjs';
import '../extension/shared/sanitize.js';
import { EXTENSION_ID } from '../extension/agent/protocol.js';
import { TAB_VIDEO, endPart, fitParts, partAt, partLabel, pictureSpans, startPart, steadyVideo, tabVideo, withoutPages } from '../extension/core/tab-video.js';
import { upperBound } from '../extension/core/session.js';
import { attachTabVideo, screenLaneTab, withTabVideoLanes, withoutScreens } from '../extension/core/screen-model.js';
import { getLanes } from '../extension/screen/store.js';
import { cleanFileName, cleanIndex, cleanLanes, laneSurface } from '../extension/core/clean-export.js';

test('a short gap holds the last checked picture; one that hides something, and a long one, show the rebuilt page', () => {
  const lane = (...parts) => tabVideo({ parts: parts.map(([from, to, kind, reason]) => ({ from, to, kind, ...(reason && { reason }) })), endedAt: 100000 }, 0, 100000);
  const show = v => v.parts.map(p => [p.from, p.to, p.kind, p.reason].filter(x => x !== undefined).join(' '));
  const flips = lane([0, 5000, 'video'], [5000, 5400, 'gap', 'page-change'], [5400, 9000, 'video'], [9300, 12000, 'still'], [12000, 15500, 'gap', 'busy'], [15500, 20000, 'video']);
  const steady = steadyVideo(flips);
  assert.deepEqual(show(steady), ['0 5000 video', '5000 5400 still held', '5400 9000 video', '9000 9300 still held', '9300 12000 still', '12000 15500 gap busy', '15500 20000 video']);
  assert.deepEqual(steady.gaps, [{ from: -Infinity, to: 0 }, { from: 12000, to: 15500 }, { from: 20000, to: Infinity }]);
  assert.deepEqual(show(flips).length, 6, 'the recorded parts themselves stay as they are');
  assert.equal(partLabel(steady.parts[1]), 'Tab video');
  for (const reason of ['password', 'access', 'card', 'excluded', 'strict', 'something new']) {
    assert.deepEqual(show(steadyVideo(lane([0, 5000, 'video'], [5000, 5400, 'gap', 'page-change'], [5400, 5600, 'gap', reason], [5600, 9000, 'video'])))[1], '5000 5400 gap page-change', reason);
  }
});

test('a page the person excluded has no picture of its own video, also not one that is held', async () => {
  await import('../extension/shared/privacy.js');
  const { Stage } = await import('../extension/stage/stage.js');
  const video = steadyVideo(tabVideo({ parts: [{ from: 0, to: 5000, kind: 'video' }, { from: 6000, to: 9000, kind: 'video' }], endedAt: 9000 }, 0, 9000));
  const tab = { tabId: 4, video, url: 'https://open.example/', firstUrl: 'https://secret.example/', navs: [{ ts: 0, url: 'https://secret.example/a' }, { ts: 5100, url: 'https://open.example/' }] };
  const seen = (exclusions, shown = true) => { const s = Object.create(Stage.prototype); Object.assign(s, { o: { pictures: { shown: () => shown }, settings: { exclusions } }, model: { session: {} } }); return [1000, 5500, 7000].map(T => s.filmed(tab, T)); };
  assert.deepEqual(seen([]), [true, true, true]);
  assert.deepEqual(seen(['secret.example']), [false, false, true]);
  assert.deepEqual(seen([], false), [false, false, false], 'blur is on, or something is hidden by hand');
});

test('start and status say which tabs are filmed, also on a small computer', () => {
  const few = (n, what) => `Offview can use only ${n} on this computer, so it records the pages ${what}. With 4 or more it films every tab.`;
  assert.equal(videoNote('auto', 1), few('1 processor', 'but films no tab'));
  for (const cpus of [2, 3]) assert.equal(videoNote('auto', cpus), few(cpus + ' processors', 'of every tab but films one tab at a time, a chat page first'));
  for (const cpus of [4, 16]) assert.match(videoNote('auto', cpus), /^Real video of every tab: up to about 650 MB an hour/);
  for (const cpus of [1, 2, 3, 4]) {
    assert.match(videoNote('off', cpus), /^No tab is filmed, as asked/);
    assert.match(videoNote('all', cpus), /^Real video of every tab, as asked/);
  }
  const task = { id: 's1', startedAt: Date.now(), state: 'recording', tabVideo: videoNote('auto', 1) };
  assert.equal(publicStatus(task).tabVideo, task.tabVideo);
  assert.equal('tabVideo' in publicStatus({ ...task, state: 'saving' }), false, 'after Stop nothing is filmed any more');
});

test('the last picture of an excluded page is not held over the next page, also when it was taken just after the change', async () => {
  await import('../extension/shared/privacy.js');
  const { Stage } = await import('../extension/stage/stage.js');
  const video = steadyVideo(tabVideo({ startedAt: 0, act: Uint8Array.from([5, 5, 5, 5, 5, 0, 5, 5, 5]), parts: [{ from: 0, to: 5046, kind: 'video' }, { from: 6200, to: 9000, kind: 'video' }], endedAt: 9000 }, 0, 9000));
  const tab = { tabId: 4, video, url: 'https://open.example/', firstUrl: 'https://secret.example/', navs: [{ ts: 0, url: 'https://secret.example/a' }, { ts: 5000, url: 'https://open.example/' }] };
  const s = Object.assign(Object.create(Stage.prototype), { o: { pictures: { shown: () => true }, settings: { exclusions: [] } }, model: { session: {} } });
  const seen = () => [1000, 5020, 5100, 6100, 6300, 8000].map(T => s.filmed(tab, T));
  assert.deepEqual(seen(), [true, true, true, true, true, true]);
  assert.equal(s.videoOf(tab), video, 'nothing excluded, nothing changed');
  s.o.settings = { exclusions: ['secret.example'] };
  assert.deepEqual(seen(), [false, false, false, false, true, true]);
  assert.equal(s.videoOf(tab), s.videoOf(tab), 'made once');
  s.o.settings = { exclusions: [] };
  assert.equal(s.videoOf(tab), video, 'and back');
});

test('a page the person excluded after the recording is cut out of the tab file', () => {
  const video = steadyVideo(tabVideo({ laneId: -2, frames: 9, parts: [{ from: 0, to: 5000, kind: 'video' }, { from: 6000, to: 9000, kind: 'video' }], endedAt: 9000 }, 0, 9000));
  const tab = { tabId: 4, video, firstUrl: 'https://a.example/', url: 'https://a.example/', navs: [{ ts: 0, url: 'https://a.example/' }, { ts: 2000, url: 'https://secret.example/x' }, { ts: 5500, url: 'https://a.example/' }] };
  const secret = url => url.includes('secret');
  const [page, film] = withTabVideoLanes({ tabs: [tab] }, secret).tabs;
  assert.deepEqual(page.video.parts.map(p => [p.from, p.to, p.kind, p.reason]), [[0, 2000, 'video', undefined], [2000, 5000, 'gap', 'excluded'], [5000, 6000, 'gap', 'excluded'], [6000, 9000, 'video', undefined]], 'nor is its last picture held');
  assert.equal(film.screen, page.video);
  assert.deepEqual(page.video.gaps, [{ from: -Infinity, to: 0 }, { from: 2000, to: 6000 }, { from: 9000, to: Infinity }]);
  assert.equal(withTabVideoLanes({ tabs: [tab] }).tabs[1].screen, video, 'nothing excluded, nothing changed');
  assert.equal(withTabVideoLanes({ tabs: [tab] }, () => true).tabs.length, 1, 'and no lane where nothing is left');
});

test('pictures of a moment between two stretches without any are left out, but not the only ones there are', () => {
  const lane = (...parts) => tabVideo({ parts: parts.map(([from, to, kind, reason]) => ({ from, to, kind, ...(reason && { reason }) })), endedAt: 100000 }, 0, 100000);
  const video = lane([0, 4000, 'gap', 'busy'], [4000, 4500, 'video'], [4500, 8000, 'gap', 'busy'], [8000, 12000, 'video']);
  assert.deepEqual(steadyVideo(video).parts.filter(p => p.kind !== 'gap').map(p => p.from), [8000]);
  assert.deepEqual(steadyVideo(video, { short: false }).parts.filter(p => p.kind !== 'gap').map(p => p.from), [4000, 8000], 'a tab that cannot be rebuilt keeps every picture');
  const only = lane([1000, 1800, 'video']);
  assert.equal(steadyVideo(only), only);
});

test('the number of live tabs follows the processors', () => {
  assert.deepEqual([1, 2, 3, 4, 16].map(liveTabs), [0, 1, 1, 2, 2]);
});

test('the chat keeps a place, the other goes to the tab acted on last and stays ten seconds', () => {
  const tabs = [{ id: 'chat', chat: true }, { id: 'a', actedAt: 1000 }, { id: 'b', actedAt: 5000 }, { id: 'c' }];
  assert.deepEqual(pickLive(tabs, new Map(), 2, 5000), ['chat', 'b']);
  assert.deepEqual(pickLive(tabs, new Map([['chat', { at: 0 }], ['a', { at: 1000 }]]), 2, 10999), ['chat', 'a']);
  assert.deepEqual(pickLive(tabs, new Map([['chat', { at: 0 }], ['a', { at: 1000 }]]), 2, 11000), ['chat', 'b']);
  assert.deepEqual(pickLive(tabs.slice(1), new Map(), 2, 5000), ['b', 'a']);
  assert.deepEqual(pickLive(tabs, new Map(), 1, 5000), ['chat']);
  assert.deepEqual(pickLive(tabs, new Map(), 0, 5000), []);
  assert.deepEqual(pickLive([{ id: 'c' }], new Map(), 2, 5000), [], 'a tab Offview cannot name yet has no live video');
});

test('every tab gets a live turn, and the tab an agent works in hardly loses its place for it', () => {
  // act(second) names the tabs acted on in that second; the others are only open
  const watch = (count, limit, seconds, act) => {
    const tabs = Array.from({ length: count }, (_, i) => ({ id: 't' + i, tabId: i })), held = new Map(), live = Object.fromEntries(tabs.map(t => [t.id, 0]));
    let place;
    for (let now = 0; now < seconds * 1000; now += 250) {
      if (now === 11000) place = tabs.findIndex(t => held.has(t.id));
      if (now % 1000 === 0) act(now / 1000, place).forEach((i, n) => { tabs[i].actedAt = now + n + 1; });
      const picked = pickLive(tabs, held, limit, now), last = Math.max(...tabs.map(t => t.actedAt || 0));
      assert.ok(picked.length <= limit);
      for (const t of tabs) {
        if (picked.includes(t.id)) {
          live[t.id] += 250;
          if (!held.has(t.id)) { held.set(t.id, { at: now, turn: !t.turned && t.actedAt !== last }); t.turned = true; }
        } else held.delete(t.id);
      }
    }
    return Object.values(live);
  };
  for (const limit of [2, 1]) {
    const seconds = limit === 2 ? 60 : 150; // with one place, eleven others need thirteen seconds each
    const even = watch(12, limit, seconds, s => [0, 1, 2, 3].map(n => (s * 4 + n) % 12));
    assert.ok(Math.min(...even) >= 3000, `twelve tabs acted on in turn, ${limit} places: ` + even);
    const one = watch(12, limit, seconds, () => [11]);
    assert.ok(Math.min(...one) >= 3000, `one tab worked in, ${limit} places: ` + one);
    assert.ok(one[11] >= seconds * (limit === 2 ? 1000 : 750), 'the tab worked in: ' + one[11]);
  }
  // the agent starts to work in whichever tab has its turn at 11 seconds, and stays there
  const moved = watch(3, 1, 60, (s, picked) => s < 11 ? [0] : [picked ?? 0]);
  assert.ok(Math.min(...moved) >= 3000, 'work in a tab that has its turn does not end the others\' turns: ' + moved);
  const both = [{ id: 'moves', tabId: 1 }, { id: 'acted', tabId: 2, actedAt: 1 }, { id: 'latest', tabId: 3, actedAt: 9 }];
  assert.deepEqual(pickLive(both, new Map(), 2, 10), ['latest', 'acted'], 'a tab acted on comes before one that only moves');
});

test('video steps down only after two seconds of late pictures and waits longer after each relapse', () => {
  const load = loadLevel();
  let now = 0;
  const run = (ms, until) => { for (; now < until; now += 100) load.note(ms, now); };
  run(20, 5000);
  load.note(1500, now);
  run(20, 6000);
  assert.equal(load.level, 0, 'one late picture is nothing');
  run(900, 9000);
  assert.equal(load.level, 1);
  run(900, 30000);
  assert.equal(load.level, 4, 'the last step is no pictures at all');
  const climb = () => { const from = now, { level } = load; while (load.level === level) run(10, now + 100); return now - from; };
  const first = climb();
  assert.ok(first >= 8000 && first < 10000, 'calm is needed before a step up: ' + first);
  run(900, now + 5000);
  assert.equal(load.level, 4);
  assert.ok(climb() >= 16000, 'a step up that did not hold makes the next one wait');
});

test('every tab has its share of the pictures, the tab worked in the most, a page that only animates the least', () => {
  assert.deepEqual([1, 2, 3, 4, 16].map(pictureBudget), [0, 0, 0, 30, 30]);
  const now = 100000, tab = (id, more) => ({ id, ...more });
  const rates = (tabs, budget = 30) => Object.fromEntries(pictureRates(tabs, { budget, now }));
  const moves = { movedAt: now - 100, movingSince: now - 60000 }, starts = { movedAt: now - 100, movingSince: now - 1000 };
  assert.deepEqual(rates([tab('still'), tab('animated', moves), tab('changed', starts), tab('chat', { chat: true, ...moves }), tab('before', { actedAt: now - 5000 }), tab('last', { actedAt: now - 10 })]),
    { still: 5, animated: 1, changed: 5, chat: 5, before: 5, last: 10 });
  assert.equal(rates([tab('last', { actedAt: now - 10, leadAt: now - 500 }), tab('b'), tab('c'), tab('d')]).last, 5, 'one click in passing is not work in a tab');
  assert.deepEqual(rates([tab('chat', { chat: true, ...moves }), tab('a', { actedAt: 5, ...moves }), tab('b', { actedAt: now, leadAt: now, ...moves })]), { chat: 10, a: 1, b: 10 }, 'of three tabs two are filmed at the full rate, as under load');
  assert.equal(rates([tab('last', { actedAt: now - 600000, ...moves }), tab('b', moves)]).last, 10, 'also while the agent thinks for long');
  const many = Array.from({ length: 40 }, (_, i) => tab('t' + i, { ...starts, actedAt: i + 1 })), all = rates(many);
  assert.ok(Object.values(all).reduce((a, b) => a + b) <= 30 + 1e-9, 'all together within the budget');
  assert.ok(Math.min(...Object.values(all)) > 0.7, 'and none without: ' + Math.min(...Object.values(all)));
  assert.ok(Math.min(...Object.values(rates(many.slice(0, 12), 6))) >= 0.5, 'under load twelve tabs still get one every two seconds');
});

test('the smallest part of the budget is left only after twenty seconds of late pictures', () => {
  const load = loadLevel({ steps: 7, patient: 2 });
  let now = 0;
  const run = (ms, until) => { for (; now < until; now += 100) load.note(ms, now); };
  run(900, 6000);
  assert.equal(load.level, 2);
  run(900, 22000);
  assert.equal(load.level, 2, 'twelve pages that load at once do not take the video from any tab');
  run(900, 26000);
  assert.equal(load.level, 3);
});

test('when the budget cannot be kept, video goes to two tabs by itself, the others say why, and all come back', async t => {
  const pipe = new EventEmitter(), saved = [], casting = new Set();
  let n = 0;
  pipe.send = async (method, params, session) => {
    if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'E', url: `chrome-extension://${EXTENSION_ID}/screen/share.html` }] };
    if (method === 'Target.attachToTarget') return { sessionId: 'encoder' };
    if (method === 'Runtime.evaluate') return { result: { objectId: 'o' } };
    if (method === 'Runtime.callFunctionOn') {
      saved.push({ at: Date.now(), name: params.functionDeclaration.match(/this\.(\w+)/)[1], ...params.arguments[0]?.value });
      return { result: { value: { ok: true } } };
    }
    if (method === 'Page.startScreencast') {
      casting.add(session);
      setImmediate(() => pipe.emit('event', { method: 'Page.screencastFrame', sessionId: session, params: { data: 'p' + n++, sessionId: n, metadata: { timestamp: Date.now() / 1000 } } }));
    }
    if (method === 'Page.stopScreencast') casting.delete(session);
    return {};
  };
  const ids = ['1', '2', '3', '4', '5'], load = { level: 0, note() {} }, logs = [];
  const pages = { ids: () => ids, session: id => 'S' + id, check: async id => ({ reason: null, clearAt: 1, readyAt: 1, sessionId: 's1', tabId: Number(id), rich: false }) };
  const video = await startTabVideo({ pipe, control: { evaluate: async () => true }, pages, id: 's1', cpus: 4, load, log: (_, row) => logs.push(row) });
  t.after(() => pipe.emit('close'));
  video.acted('1');
  const during = async ms => { const from = saved.length; await new Promise(r => setTimeout(r, ms)); return saved.slice(from); };
  const filmed = rows => [...new Set(rows.filter(r => r.name === 'picture' && r.kind === 'video').map(r => r.tabId))].sort();
  assert.deepEqual(filmed(await during(1500)), [1, 2, 3, 4, 5]);
  assert.deepEqual(video.live().sort(), [1, 2, 3, 4, 5]);
  load.level = 3;
  await during(600);
  assert.equal(video.live().length, 2);
  assert.ok(video.live().includes(1), 'the tab worked in stays');
  const named = [...new Set(saved.filter(r => r.name === 'gap' && r.reason === 'load').map(r => r.tabId))];
  assert.deepEqual(named.length, 3, 'three tabs say that the machine was busy');
  load.level = 0;
  const again = filmed(await during(1800));
  for (const id of [1, 2, 3, 4, 5]) if (!video.live().includes(id) || named.includes(id) && !again.includes(id)) assert.fail('filmed again: ' + again + ', live: ' + video.live());
  assert.equal(logs[0].live, 'all');
});

test('late pictures on a machine at rest never lower the video, and a lowered one always comes back', () => {
  const load = loadLevel();
  let now = 0;
  for (; now < 60000; now += 100) load.note(1500, now, false);
  assert.equal(load.level, 0, 'a graphics card that hands out pictures late is no load');
  for (let i = 0; i < 12; i++) {
    for (const from = now; now < from + 12000; now += 100) load.note(1500, now, true);
    const { level } = load, from = now;
    assert.ok(level > 0);
    for (; load.level === level && now < from + 120000; now += 100) load.note(1500, now, false);
    assert.ok(now - from < 62000, 'tried again within a minute');
  }
});

test('how much of the machine is taken comes from its processors', async () => {
  let idle = 0;
  const cpus = () => Array.from({ length: 4 }, () => ({ times: { idle } }));
  const began = Date.now(), taken = machineLoad(cpus, 4), limited = machineLoad(cpus, 2);
  await new Promise(r => setTimeout(r, 1050));
  idle = (Date.now() - began) / 2;
  assert.ok(Math.abs(taken() - 0.5) < 0.05);
  assert.ok(limited() > 0.95, 'half of four processors is all that a process kept to two may use');
});

test('parts run back to back, and the same part goes on', () => {
  let parts = startPart([], 100, { kind: 'gap', reason: 'page-change' });
  parts = startPart(parts, 200, { kind: 'video', fps: 10 });
  assert.equal(startPart(parts, 250, { kind: 'video', fps: 10 }), parts);
  parts = startPart(parts, 300, { kind: 'video', fps: 5, reason: 'load' });
  parts = startPart(parts, 400, { kind: 'gap', reason: 'password' });
  parts = endPart(parts, 500);
  assert.deepEqual(parts.map(p => [p.from, p.to, p.kind, p.reason]), [[100, 200, 'gap', 'page-change'], [200, 300, 'video', undefined], [300, 400, 'video', 'load'], [400, 500, 'gap', 'password']]);
  assert.deepEqual(startPart(startPart([], 100, { kind: 'video' }), 100, { kind: 'still' }).map(p => p.kind), ['still'], 'a part without length is dropped');
  const video = { parts };
  assert.equal(partAt(video, 99), null);
  assert.equal(partAt(video, 350).fps, 5);
  assert.equal(partAt(video, 500), null);
  assert.deepEqual([null, parts[1], parts[2], parts[3]].map(partLabel), ['Rebuilt page', 'Tab video', 'Tab video (fewer pictures: the machine was busy)', 'Video gap: a password was readable']);
});

test('the parts of a tab stay few for hours, and nothing protected or of another page becomes video', () => {
  const long = (rounds, each, hole = 0) => {
    let parts = [], t = 1000;
    const seen = [];
    const add = (ms, part) => { parts = fitParts(startPart(parts, t, part)); seen.push({ ...part, from: t, to: t + ms }); t += ms; };
    for (let i = 0; i < rounds; i++) {
      each(add, i);
      if (hole) { parts = fitParts(endPart(parts, t)); t += hole; }
    }
    return { parts, seen, t };
  };
  const video = { kind: 'video', fps: 10 }, gap = reason => ({ kind: 'gap', reason });
  const at = ({ parts }, T) => parts.find(p => p.from <= T && (p.to === null || T < p.to));
  const check = (name, r) => {
    assert.ok(r.parts.length <= 450, name + ': ' + r.parts.length);
    assert.ok(r.parts.every((p, i) => !i || p.from >= r.parts[i - 1].to), name + ': in order');
    const row = { parts: r.parts, act: new Uint8Array(8 * 3600).fill(9), decoderConfig: { description: new Uint8Array(200) } };
    assert.ok(serialize(deserialize(serialize(row))).length < 61000, name + ': the row after eight hours, read and written back');
    for (const s of r.seen) for (const T of [s.from, s.to - 1]) {
      const now = at(r, T);
      if (['password', 'card'].includes(s.reason)) assert.equal(now?.kind, 'gap', name + ': a protected moment is a gap');
      if (s.reason === 'page-change') assert.ok(!now || now.kind === 'gap', name + ': a page change is never video');
    }
  };
  const share = r => r.parts.filter(p => p.kind === 'video').reduce((ms, p) => ms + (p.to ?? r.t) - p.from, 0) / r.seen.filter(s => s.kind === 'video').reduce((ms, s) => ms + s.to - s.from, 0);
  const asked = long(20000, (add, i) => { add(700 + i % 50, video); add(100 + i % 90, i % 500 === 499 ? gap('password') : gap(i % 2 ? 'busy' : 'unconfirmed')); });
  check('a page that often cannot be asked', asked);
  assert.ok(share(asked) > 0.95, 'keeps its video: ' + share(asked));
  check('a page that is left all the time', long(20000, (add, i) => { add(700 + i % 50, video); add(100 + i % 90, gap('page-change')); }));
  check('5,000 turns with time between them', long(5000, (add, i) => add(3000 + i % 40, video), 20000));
  check('turns with page changes', long(5000, (add, i) => { add(300, gap('page-change')); add(2000 + i % 40, video); if (i % 9 === 0) add(200, gap('password')); }, 9000));
  const rates = long(6000, (add, i) => add(4000 + i % 40, i % 2 ? video : { kind: 'video', fps: 5, reason: 'load' }));
  check('a machine that is busy again and again', rates);
  assert.ok(share(rates) > 0.999, 'keeps all of its video');
  check('only protected moments', long(3000, (add, i) => { add(500, video); add(500, gap(i % 2 ? 'password' : 'card')); }));
  check('protected moments with time between them', long(3000, (add, i) => add(500, gap(i % 2 ? 'password' : 'card')), 700));
  // a password shown twice a minute, and the page drawn afresh after each: two gaps in a row, and the video stays
  const typed = long(240, add => { add(28000, video); add(1500, gap('password')); add(500, gap('page-change')); });
  check('a password again and again', typed);
  assert.ok(share(typed) > 0.9, 'most of it is still video: ' + share(typed));
  const few = [{ from: 0, to: 5, kind: 'video' }, { from: 5, to: null, kind: 'gap', reason: 'page-change' }];
  assert.equal(fitParts(few), few);
});

const lane = { sessionId: 's1', laneId: -2, tabId: 7, source: TAB_VIDEO, kind: 'tab', surface: 'tab', state: 'ended', startedAt: 1000, endedAt: 9000, firstFrameAt: 1200, lastFrameAt: 8000,
  frames: 40, w: 1280, h: 720, parts: [{ from: 1000, to: 1200, kind: 'gap', reason: 'page-change' }, { from: 1200, to: 4000, kind: 'video', fps: 10 }, { from: 6000, to: null, kind: 'still' }] };

test('a saved lane shows pictures only inside its picture parts and inside a trim', () => {
  const video = tabVideo(lane, 2000, 8000);
  assert.deepEqual(video.parts.map(p => [p.from, p.to]), [[2000, 4000], [6000, 8000]]);
  const shown = t => !video.gaps.some(g => t >= g.from && t < g.to);
  assert.deepEqual([1500, 2000, 3999, 4000, 5999, 6000, 7999, 8000].map(shown), [false, true, true, false, false, true, true, false]);
  assert.deepEqual(pictureSpans(video, 1000, 9000).map(s => [s.from, s.to, s.kind]), [[1000, 2000, 'rebuilt'], [2000, 4000, 'video'], [4000, 6000, 'rebuilt'], [6000, 8000, 'still'], [8000, 9000, 'rebuilt']]);
  assert.equal(tabVideo(lane, 4100, 5000), null);
});

test('a tab keeps its own pictures: no lane of its own in Studio, and part of its one file in a clean export', () => {
  assert.equal(screenLaneTab(lane, []), null);
  const page = { tabId: 7, kind: undefined, host: 'example.com', name: 'Example', firstUrl: 'https://example.com/', start: 900, end: 8500, events: [{ type: 2, timestamp: 900 }], spans: [] };
  const tabs = [page, { ...page, tabId: 8, host: 'other.test' }];
  attachTabVideo(tabs, [lane, { ...lane, laneId: -3, tabId: 99 }], null);
  assert.equal(tabs[0].video.laneId, -2);
  assert.equal(tabs[1].video, undefined);
  const model = { tabs, session: { endedAt: 9000 }, start: 900, end: 9000, steps: [] };
  assert.equal(withTabVideoLanes({ ...model, tabs: [tabs[1]] }).tabs.length, 1);
  const all = withTabVideoLanes(model);
  assert.deepEqual(all.tabs.map(t => [t.tabId, t.of]), [[7, undefined], [-2, 7], [8, undefined]]);
  assert.equal(laneSurface(all.tabs[1]), 'tab');
  const { lanes } = cleanLanes(all);
  assert.deepEqual(lanes.map(l => [l.tabId, l.kind, l.from]), [[7, 'page', 900], [8, 'page', 900]]);
  assert.deepEqual(lanes.map(l => l.real), [-2, undefined]);
  const blank = cleanLanes({ ...all, tabs: all.tabs.map(t => ({ ...t, emptyReplay: t.tabId === 7 })) });
  assert.deepEqual([blank.lanes.map(l => [l.tabId, l.real, l.from]), blank.skipped], [[[7, -2, 1200], [8, undefined, 900]], []], 'a page that cannot be rebuilt still has its video');
  assert.deepEqual(cleanLanes(all, { hidden: [7] }).lanes.map(l => l.tabId), [8], 'hiding a tab hides its pictures');
  const blurred = cleanLanes(all, { tabVideo: false });
  assert.deepEqual(blurred.lanes.map(l => l.tabId), [7, 8], 'it cannot be blurred, so an export with blur on leaves it out');
  assert.deepEqual(blurred.skipped, [{ tabId: 7, kind: 'tab-video', reason: 'not-blurred' }]);
  assert.deepEqual(cleanLanes(all, { marked: [7] }).skipped, [{ tabId: 7, kind: 'tab-video', reason: 'hidden-by-hand' }], 'nor may it show what was hidden by hand');
  assert.deepEqual(withoutScreens(all).tabs.map(t => t.tabId), [7, 8]);
  const file = (l, i, extra) => ({ ...l, file: 'f' + i, lane: i, frames: 10, host: 'example.com', ...extra });
  const index = JSON.parse(cleanIndex({ recording: 's1', fps: 15, width: 1920, height: 1080, startedAt: 0, pageBlur: 'on',
    files: [file(lanes[0], 1, { video: tabs[0].video, width: 1280, height: 720 })] }));
  assert.equal(index.rawPixels, true);
  assert.deepEqual(index.lanes.map(l => [l.kind, l.tabId, l.width]), [['page', 7, 1280]]);
  assert.deepEqual(index.lanes[0].shows.map(s => [s.kind, s.startMs, s.endMs, s.reason]), [['rebuilt', 900, 1000, undefined], ['rebuilt', 1000, 1200, 'page-change'], ['video', 1200, 4000, undefined], ['still', 4000, 6000, 'held'], ['still', 6000, 9000, undefined]]);
  assert.equal(JSON.parse(cleanIndex({ recording: 's1', fps: 15, startedAt: 0, files: [file(lanes[1], 1)] })).rawPixels, false);
});

test('a picture is confirmed only when every frame of the page answers for itself', async t => {
  const origin = 'chrome-extension://' + EXTENSION_ID;
  const pipe = new EventEmitter();
  const emit = (method, params, sessionId) => pipe.emit('event', { method, params, sessionId });
  const context = (session, frameId, uniqueId) => emit('Runtime.executionContextCreated', { context: { origin, uniqueId, auxData: { type: 'isolated', frameId } } }, session);
  const answers = { top: { at: 10, reason: null, since: null, clearAt: 5, pageId: 'p', documentId: 'd', tabId: 3, sessionId: 's1', readyAt: 1 }, child: { at: 10, reason: null, since: null, clearAt: 8 } };
  let during = null, redraws = 0;
  const attached = [];
  let hold = null, refuse = false;
  // Chrome announces a frame of another site as a target of its own, in the page it is in
  const announce = () => emit('Target.targetCreated', { targetInfo: { type: 'iframe', targetId: 'pay', parentId: 'T' } });
  pipe.send = async (method, params, session) => {
    if (method === 'Target.attachToTarget') {
      attached.push(params.targetId);
      await hold;
      if (refuse) throw new Error('No target with given id found');
      return { sessionId: params.targetId === 'pay' ? 'C' : 'S' };
    }
    if (method === 'Target.setAutoAttach') throw new Error('Offview must not change how Chrome attaches: that ends the agent\'s own sessions on a frame that is starting');
    if (method === 'Page.getFrameTree') return { frameTree: { frame: session === 'S' ? { id: 'main', url: 'https://example.test/', loaderId: 'L' } : { id: 'pay', url: 'https://pay.test/', loaderId: 'P' } } };
    if (method === 'Runtime.enable') context(session, session === 'S' ? 'main' : 'pay', session === 'S' ? 'top' : 'child');
    if (method === 'Runtime.evaluate' && params.expression.includes('redraw')) redraws++;
    if (method === 'Runtime.evaluate' && params.expression.includes('check(')) {
      during?.();
      return { result: { value: await answers[params.uniqueContextId] } };
    }
    return {};
  };
  const pages = await pageTargets(pipe, () => {}, { frames: true });
  t.after(pages.close);
  const settle = () => new Promise(r => setImmediate(r));
  emit('Target.targetCreated', { targetInfo: { type: 'page', targetId: 'T' } });
  await settle();
  assert.deepEqual([(await pages.check('T')).reason, (await pages.check('T')).tabId], [null, 3]);

  emit('Page.frameAttached', { frameId: 'pay', parentFrameId: 'main' }, 'S');
  assert.equal((await pages.check('T')).reason, 'unconfirmed', 'a frame that has not answered yet');
  announce();
  emit('Page.frameDetached', { frameId: 'pay', reason: 'swap' }, 'S');
  await settle();
  assert.deepEqual(attached, ['T', 'pay'], 'Offview attaches to the frame itself');
  const both = await pages.check('T');
  assert.deepEqual([both.reason, both.clearAt, both.pageId], [null, 8, 'p']);
  // the empty document the frame began with, in its parent's session, is told of late and then goes
  context('S', 'pay', 'began');
  emit('Page.frameDetached', { frameId: 'pay', reason: 'swap' }, 'S');
  emit('Runtime.executionContextDestroyed', { executionContextUniqueId: 'began' }, 'S');
  assert.equal((await pages.check('T')).reason, null, 'the frame still answers from its own session');

  Object.assign(answers.child, { reason: 'card', since: 9, clearAt: null });
  const held = await pages.check('T');
  assert.deepEqual([held.reason, held.since, held.clearAt], ['card', 9, null]);
  Object.assign(answers.child, { reason: null, since: null, clearAt: 8 });

  during = () => { during = null; emit('Page.frameDetached', { frameId: 'pay', reason: 'remove' }, 'S'); };
  redraws = 0;
  assert.equal((await pages.check('T')).reason, 'page-change', 'a frame that goes while being asked');
  assert.equal(redraws, 1, 'what the frame showed can still be on screen: the rest of the page is drawn again first');
  assert.equal((await pages.check('T')).reason, null);

  // the frame's own process goes, and Chrome ends Offview's session on it: the frame no longer answers
  // While Offview is still attaching to a frame that Chrome has announced, nothing is confirmed: the frame's first,
  // empty document in its parent's process answers, and that answer says nothing about what the frame will show.
  emit('Page.frameAttached', { frameId: 'pay', parentFrameId: 'main' }, 'S');
  context('S', 'pay', 'began');
  answers.began = { at: 10, reason: null, since: null, clearAt: 8 };
  assert.equal((await pages.check('T')).reason, null, 'before Chrome announces the frame, its empty document is all there is');
  let attach;
  hold = new Promise(resolve => { attach = resolve; });
  during = () => { during = null; announce(); };
  assert.equal((await pages.check('T')).reason, 'page-change', 'a check under way ends when the frame is announced');
  assert.equal((await pages.check('T')).reason, 'unconfirmed', 'and none passes while Offview attaches');
  attach();
  hold = null;
  await settle();
  await settle();
  assert.equal((await pages.check('T')).reason, null);
  emit('Target.detachedFromTarget', { sessionId: 'C', targetId: 'pay' });
  assert.equal((await pages.check('T')).reason, 'unconfirmed', 'a frame whose session has ended has not answered');
  emit('Target.targetDestroyed', { targetId: 'pay' });
  emit('Page.frameDetached', { frameId: 'pay', reason: 'remove' }, 'S');
  assert.equal((await pages.check('T')).reason, null);

  // Chrome refuses the attach: the frame has not answered, and stays so until Chrome says the frame is gone
  emit('Page.frameAttached', { frameId: 'pay', parentFrameId: 'main' }, 'S');
  context('S', 'pay', 'began');
  refuse = true;
  announce();
  await settle();
  await settle();
  assert.equal((await pages.check('T')).reason, 'unconfirmed', 'a frame Offview could not attach to has not answered');
  refuse = false;
  emit('Target.targetDestroyed', { targetId: 'pay' });
  emit('Page.frameDetached', { frameId: 'pay', reason: 'remove' }, 'S');
  assert.equal((await pages.check('T')).reason, null);

  emit('Page.frameAttached', { frameId: 'pay', parentFrameId: 'main' }, 'S');
  announce();
  await settle();
  answers.child = new Promise(() => {});
  const cut = pages.check('T');
  await settle();
  emit('Page.frameDetached', { frameId: 'pay', reason: 'remove' }, 'S');
  assert.equal((await Promise.race([cut, new Promise(r => setTimeout(r, 500, { reason: 'still waiting' }))])).reason, 'page-change', 'Chrome never answers for a frame that is gone');

  during = () => { during = null; emit('Page.frameNavigated', { frame: { id: 'main', url: 'https://example.test/', loaderId: 'L2' } }, 'S'); };
  assert.equal((await pages.check('T')).reason, 'page-change', 'the same address, another page');
  answers.top.sessionId = null;
  context('S', 'main', 'top');
  assert.equal((await pages.check('T')).reason, 'unconfirmed');
});

test('a frame that never gets a page is confirmed while its first, empty document holds nothing', async t => {
  const origin = 'chrome-extension://' + EXTENSION_ID, pipe = new EventEmitter();
  const emit = (method, params, sessionId) => pipe.emit('event', { method, params, sessionId });
  const top = { at: 10, reason: null, since: null, clearAt: 5, pageId: 'p', documentId: 'd', tabId: 3, sessionId: 's1', readyAt: 1 };
  let empty = { at: 10, reason: null, since: null, clearAt: 9 }, asked = 0;
  pipe.send = async (method, params) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'S' };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://example.test/', loaderId: 'L' }, childFrames: [{ frame: { id: 'pixel', parentId: 'main', url: '' } }] } };
    if (method === 'Runtime.enable') emit('Runtime.executionContextCreated', { context: { origin, uniqueId: 'top', auxData: { type: 'isolated', frameId: 'main' } } }, 'S');
    if (method === 'Page.createIsolatedWorld') { asked++; return { executionContextId: params.frameId === 'pixel' ? 7 : 8 }; }
    if (method === 'Runtime.evaluate') return { result: { value: params.uniqueContextId === 'top' ? top : params.contextId === 7 ? empty : undefined } };
    return {};
  };
  const pages = await pageTargets(pipe, () => {}, { frames: true });
  t.after(pages.close);
  emit('Target.targetCreated', { targetInfo: { type: 'page', targetId: 'T' } });
  await new Promise(r => setImmediate(r));
  let state = await pages.check('T');
  assert.deepEqual([state.reason, state.clearAt, state.tabId], [null, 9, 3], 'pictures from before it was first looked at do not count');
  // Chrome tells of a world for extensions there, but no content script answers in it
  emit('Runtime.executionContextCreated', { context: { origin, uniqueId: 'none', auxData: { type: 'isolated', frameId: 'pixel' } } }, 'S');
  assert.equal((await pages.check('T')).reason, null);
  empty = { at: 11, reason: 'unconfirmed', since: null, clearAt: null };
  assert.equal((await pages.check('T')).reason, 'unconfirmed', 'the page has put something into it');
  empty = { at: 12, reason: null, since: null, clearAt: 12 };
  emit('Page.frameNavigated', { frame: { id: 'pixel', parentId: 'main', url: 'https://ads.test/', loaderId: 'A' } }, 'S');
  emit('Runtime.executionContextDestroyed', { executionContextUniqueId: 'none' }, 'S');
  asked = 0;
  assert.equal((await pages.check('T')).reason, 'unconfirmed', 'it has a page now, which must answer for itself');
  assert.equal(asked, 0);
});

test('fields the guard knows by name', () => {
  const source = readFileSync(new URL('../extension/screen/picture-guard.js', import.meta.url), 'utf8');
  const rule = name => { const [, body, flags] = source.match(new RegExp(`const ${name} = /(.*)/(\\w*);`)); return new RegExp(body, flags); };
  const card = rule('CARD_NAME'), password = rule('PASSWORD'), token = autocomplete => /^(?:number|code|expiry)$/.test(ABX.sanitize.cardKind({ autocomplete }));
  for (const name of ['cardNumber', 'card_number', 'card-no', 'ccnum', 'cc-csc', 'cvc', 'card_cvc', 'CVV2', 'securityCode', 'Security code', 'Card number']) assert.ok(card.test(name), name);
  for (const name of ['card title', 'discount', 'zip code', 'message', 'search', 'scorecard notes']) assert.ok(!card.test(name), name);
  for (const name of ['password', 'new-passwd', 'user_pwd', 'passphrase', 'PassCode']) assert.ok(password.test(name), name);
  for (const name of ['passenger', 'compass', 'bypass']) assert.ok(!password.test(name), name);
  assert.ok(token('billing cc-number') && token('cc-exp-month') && !token('cc-name'));
});

test('a tab whose screencast Chrome still has open gets pictures again', async t => {
  const pipe = new EventEmitter();
  let active = false, starts = 0, refused = 0, lose = true;
  const saved = [];
  pipe.send = async (method, params, session) => {
    if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'E', url: `chrome-extension://${EXTENSION_ID}/screen/share.html` }] };
    if (method === 'Target.attachToTarget') return { sessionId: 'encoder' };
    if (method === 'Runtime.evaluate') return { result: { objectId: 'o' } };
    if (method === 'Runtime.callFunctionOn') {
      const name = params.functionDeclaration.match(/this\.(\w+)/)[1];
      saved.push([name, params.arguments[0]?.value]);
      return { result: { value: { ok: true } } };
    }
    if (method === 'Page.startScreencast') {
      if (active) { refused++; throw new Error('Screencast is already active'); }
      active = true;
      starts++;
      setImmediate(() => pipe.emit('event', { method: 'Page.screencastFrame', sessionId: session, params: { data: 'p' + starts, sessionId: 1, metadata: { timestamp: Date.now() / 1000 } } }));
    }
    if (method === 'Page.stopScreencast') {
      if (lose) { lose = false; throw new Error('Browser command timed out.'); }
      active = false;
    }
    return {};
  };
  const pages = { ids: () => ['T'], session: () => 'S', check: async () => ({ reason: null, clearAt: 1, readyAt: 1, sessionId: 's1', tabId: 3, rich: true }) };
  const video = await startTabVideo({ pipe, control: { evaluate: async () => true }, pages, id: 's1', cpus: 4 });
  t.after(() => pipe.emit('close'));
  video.acted('T');
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual([saved.at(-1)[0], saved.at(-1)[1].tabId, saved.at(-1)[1].kind], ['picture', 3, 'video']);
  const before = saved.length;
  await video.finish();
  assert.equal(refused, 1);
  assert.ok(saved.slice(before).some(([name, v]) => name === 'picture' && v.kind === 'still'), 'the last still is there although one stop was lost');
  assert.ok(!saved.some(([name, v]) => name === 'gap' && v.reason === 'hidden'));
});

test('a page Chrome takes for hidden never has its old picture saved, and is drawn again', async t => {
  const pipe = new EventEmitter(), saved = [];
  let focused = false, casting = false, n = 0;
  const frame = data => pipe.emit('event', { method: 'Page.screencastFrame', sessionId: 'S', params: { data, sessionId: 1, metadata: { timestamp: Date.now() / 1000 } } });
  const seen = visible => pipe.emit('event', { method: 'Page.screencastVisibilityChanged', sessionId: 'S', params: { visible } });
  pipe.send = async (method, params) => {
    if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'E', url: `chrome-extension://${EXTENSION_ID}/screen/share.html` }] };
    if (method === 'Target.attachToTarget') return { sessionId: 'encoder' };
    if (method === 'Runtime.evaluate') return { result: { objectId: 'o' } };
    if (method === 'Runtime.callFunctionOn') {
      const name = params.functionDeclaration.match(/this\.(\w+)/)[1];
      saved.push([name, params.arguments[0]?.value, params.arguments[1]?.value]);
      return { result: { value: { ok: true } } };
    }
    if (method === 'Page.startScreencast') { casting = true; setImmediate(() => { seen(focused); frame(focused ? 'new' + n++ : 'old'); }); }
    if (method === 'Page.stopScreencast') casting = false;
    if (method === 'Emulation.setFocusEmulationEnabled') { focused = true; if (casting) setTimeout(() => { seen(true); frame('new' + n++); }, 50); }
    return {};
  };
  const pages = { ids: () => ['T'], session: () => 'S', check: async () => ({ reason: null, clearAt: 1, readyAt: 1, sessionId: 's1', tabId: 3 }) };
  const video = await startTabVideo({ pipe, control: { evaluate: async () => true }, pages, id: 's1', cpus: 4 });
  t.after(() => pipe.emit('close'));
  video.acted('T');
  await new Promise(r => setTimeout(r, 1500));
  const words = JSON.stringify(saved);
  assert.ok(focused && words.includes('new'), 'the page is told it has the focus, and its pictures come: ' + words);
  assert.ok(!words.includes('"old"'), 'the picture from before it was hidden is not video');
});

test('a tab chosen before Offview is attached to it gets live video once it is', async t => {
  const pipe = new EventEmitter(), kinds = [];
  let session;
  pipe.send = async (method, params, sessionId) => {
    if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'E', url: `chrome-extension://${EXTENSION_ID}/screen/share.html` }] };
    if (method === 'Target.attachToTarget') return { sessionId: 'encoder' };
    if (method === 'Runtime.evaluate') return { result: { objectId: 'o' } };
    if (method === 'Runtime.callFunctionOn') {
      if (params.functionDeclaration.includes('this.picture')) kinds.push(params.arguments[0].value.kind);
      return { result: { value: { ok: true } } };
    }
    if (method === 'Page.startScreencast') setImmediate(() => pipe.emit('event', { method: 'Page.screencastFrame', sessionId, params: { data: 'p', sessionId: 1, metadata: { timestamp: Date.now() / 1000 } } }));
    return {};
  };
  const pages = { ids: () => ['T'], session: () => session, check: async () => ({ reason: null, clearAt: 1, readyAt: 1, sessionId: 's1', tabId: 3 }) };
  const video = await startTabVideo({ pipe, control: { evaluate: async () => true }, pages, id: 's1', cpus: 4 });
  t.after(() => pipe.emit('close'));
  video.acted('T');
  await new Promise(r => setTimeout(r, 100));
  assert.deepEqual(kinds, []);
  session = 'S';
  await new Promise(r => setTimeout(r, 500));
  assert.deepEqual(kinds, ['video']);
});

test('a chat marked a moment before Stop goes on, and has its place before the tabs an agent works in', async t => {
  for (const wait of [300, 1600]) {
    const pipe = new EventEmitter(), pictures = [];
    let n = 0;
    pipe.send = async (method, params, sessionId) => {
      if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 'E', url: `chrome-extension://${EXTENSION_ID}/screen/share.html` }] };
      if (method === 'Target.attachToTarget') return { sessionId: 'encoder' };
      if (method === 'Runtime.evaluate') return { result: { objectId: 'o' } };
      if (method === 'Runtime.callFunctionOn') {
        if (params.functionDeclaration.includes('this.picture')) pictures.push(params.arguments[0].value);
        return { result: { value: { ok: true } } };
      }
      if (method === 'Page.startScreencast') setImmediate(() => pipe.emit('event', { method: 'Page.screencastFrame', sessionId, params: { data: 'p' + n++, sessionId: 1, metadata: { timestamp: Date.now() / 1000 } } }));
      return {};
    };
    const numbers = { W1: 1, W2: 2, C: 7 };
    const pages = { ids: () => Object.keys(numbers), session: id => id, check: async id => ({ reason: null, clearAt: 1, readyAt: 1, sessionId: 's1', tabId: numbers[id] }) };
    const video = await startTabVideo({ pipe, control: { evaluate: async e => e.includes('offviewChatTab') ? 7 : true }, pages, id: 's1', cpus: 4 });
    t.after(() => pipe.emit('close'));
    video.acted('W1');
    video.acted('W2');
    await new Promise(r => setTimeout(r, wait));
    if (wait > 1000) assert.ok(video.live().includes(7), 'the chat has live video while two other tabs are worked in');
    await video.only(7);
    const stopped = pictures.length;
    await new Promise(r => setTimeout(r, 1500));
    assert.deepEqual([...new Set(pictures.slice(stopped).map(p => p.tabId))].filter(id => id !== 7), []);
    assert.deepEqual(video.live(), [7], 'after Stop only the chat goes on: ' + wait);
    pipe.emit('close');
  }
});

test('after a page that is not to be seen, its last picture is gone until one of the next page was taken', () => {
  const visits = [[0, 'https://chart.test/'], [5000, 'https://bank.test/'], [9000, 'https://chart.test/']], address = t => visits.findLast(([at]) => at <= t)?.[1] ?? visits[0][1], excluded = url => url.includes('bank');
  const cut = (parts, act) => withoutPages(steadyVideo(tabVideo({ startedAt: 0, act: Uint8Array.from(act), parts: parts.map(([from, to, kind, reason]) => ({ from, to, kind, ...(reason && { reason }) })), endedAt: 16000 }, 0, 16000)), visits.slice(1).map(v => v[0]), address, excluded);
  const real = v => v.parts.filter(p => p.kind !== 'gap').map(p => [p.from, p.to]);
  const every = Array(16).fill(5);
  assert.deepEqual(real(cut([[0, 16000, 'video']], every)), [[0, 5000], [11000, 16000]]);
  assert.deepEqual(real(cut([[0, 9010, 'video'], [9010, 9200, 'gap', 'busy'], [9200, 16000, 'video']], every)), [[0, 5000], [11000, 16000]], 'a part that begins at once can still be of the page before');
  // the last picture came just after the change, and the next page was long in coming: what is held is the old page
  const late = cut([[0, 9010, 'video'], [9010, 11900, 'gap', 'page-change'], [11900, 16000, 'video']], every.with(9, 1).with(10, 0));
  assert.deepEqual(real(late), [[0, 5000], [11900, 16000]]);
  assert.ok(late.gaps.some(g => g.from <= 9000 && g.to >= 11900));
  assert.deepEqual(real(cut([[0, 16000, 'video']], [...Array(9).fill(5), 1, 0, 0, 0, 0, 0, 0])), [[0, 5000]], 'no picture of the next page: none is shown');
  assert.deepEqual(real(withoutPages(tabVideo({ startedAt: 0, parts: [{ from: 0, to: 16000, kind: 'video' }], endedAt: 16000 }, 0, 16000), [5000, 9000], address, excluded)), [[0, 5000]], 'nor where that is not known');
});

test('a tab that leaves an excluded page keeps its video in a recording that came back from its file', async () => {
  const lane = { laneId: -1, startedAt: 0, endedAt: 12000, parts: [{ from: 0, to: 4000, kind: 'video' }, { from: 4000, to: 8000, kind: 'video' }, { from: 8000, to: 12000, kind: 'video' }], act: new Uint8Array(12).fill(9) };
  const answer = (row) => { const req = { result: [row] }; queueMicrotask(() => req.onsuccess()); return req; };
  const real = async (row) => {
    const [l] = await getLanes({ transaction: () => ({ objectStore: () => ({ index: () => ({ getAll: () => answer(row) }) }) }) }, 's');
    const page = t => t >= 4000 && t < 8000 ? 'https://chart.test/' : 'https://bank.test/';
    return withoutPages(steadyVideo(tabVideo(l, 0, 12000)), [4000, 8000], page, url => url.includes('bank')).parts.filter(p => p.kind !== 'gap').map(p => [p.from, p.to]);
  };
  assert.deepEqual(await real(lane), [[6000, 8000]]);
  assert.deepEqual(await real(JSON.parse(JSON.stringify(lane))), [[6000, 8000]]);
});

test('an excluded page stays out also where hours of page changes left only some of the parts', () => {
  let parts = [], t = 0;
  const visits = [], act = new Uint8Array(20000), wait = [200, 1700, 400, 3100, 900], first = [];
  const add = (ms, part) => { parts = fitParts(startPart(parts, t, part)); t += ms; };
  for (let i = 0; i < 2500; i++) {
    visits.push([t, i % 2 ? 'https://bank.test/' : 'https://chart.test/']);
    if (i) add(wait[i % 5], { kind: 'gap', reason: 'page-change' });
    first.push(t);
    for (let k = 0; k < 4; k++) act[Math.floor((t + k * 700) / 1000)]++;
    add(2800 + i % 300, { kind: 'video', fps: 10 });
  }
  assert.ok(parts.length <= 450);
  const address = at => visits[Math.max(0, upperBound(visits.map(v => ({ ts: v[0] })), at) - 1)][1];
  const video = withoutPages(steadyVideo(tabVideo({ startedAt: 0, act, parts, endedAt: t }, 0, t)), visits.map(v => v[0]).slice(1), address, url => url.includes('bank'));
  const real = video.parts.filter(p => p.kind !== 'gap');
  assert.ok(real.length > 20, 'the other page still has its video');
  for (const p of real) for (let i = 1; i < visits.length; i++) {
    const [from, url] = visits[i], to = url.includes('bank') ? visits[i + 1]?.[0] ?? t : first[i];
    if (url.includes('bank') || i > 1) assert.ok(p.to <= from || p.from >= to, `nothing of the bank, nor its last picture after it: ${[p.from, p.to]} in visit ${i}, ${[from, to]}`);
  }
});
