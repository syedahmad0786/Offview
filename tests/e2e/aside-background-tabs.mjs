// An Aside "Record this" task records every background tab that it and its helpers open, without being handed any:
// other windows, tabs opened from a page, two tasks at once, and the person's own tabs left out. What could not be
// recorded is named. Run on stock Chrome and Chrome for Testing with no display. Aside itself is a stand-in that
// writes its two files (tests/aside-browser.mjs).
import assert from 'node:assert/strict';
import { asideBrowser, browsers, sleep, until } from '../aside-browser.mjs';
import { runSkill } from './aside-addresses.mjs';

if (process.platform === 'win32') process.exit(0);
const main = 'taskMAIN01', helper = 'helperAAA1', deep = 'helperBBB2', other = 'taskOTHER3';
const names = tabs => tabs.filter(t => t.status !== 'uncaptured').map(t => new URL(t.url).pathname.slice(1)).sort();
const clicks = data => data.steps.filter(s => s.kind === 'click').map(s => s.tabId).sort();
const chat = data => data.steps.filter(s => s.kind === 'chat').sort((a, b) => a.ts - b.ts);

async function twoTasks(a) {
  for (const [id, parent, call] of [[main], [helper, main, 'call_one|fc_1'], [deep, helper, 'call_two'], [other]]) a.session(id, { parent, call });
  a.person(main, [{ type: 'text', text: 'Record this: compare the two prices' }, { type: 'image', data: 'AAAA' }]);
  a.turn(main);
  a.person(other, 'Record this: file the report');
  a.turn(other);
  const early = await a.newTab(a.site + '/early', { grouped: false });
  // two tabs of an earlier turn, of which this recording's work uses one again; and a tab of the person's in its chat
  const [before, leftover, attached] = [await a.open(main, 'before', { note: false }), await a.open(main, 'leftover', { note: false }), await a.newTab(a.site + '/attached', { grouped: false })];
  for (const tab of [before, leftover]) a.note(main, tab, { at: Date.now() - 60000 });
  const first = await a.start('key-main', main, 'first');
  const active = await a.active();
  const second = await a.start('key-other', other, 'second');
  a.spawn(main, 'call_one|fc_1');
  a.spawn(helper, 'call_two');
  a.turn(helper);
  a.turn(deep);

  const mine = [before, first, await a.open(main, 'prices'), await a.open(helper, 'stock'), await a.open(deep, 'terms', { window: true }), await a.open(main, 'late', { note: false })];
  await sleep(600);
  a.note(main, mine[5]);
  const theirs = [second, await a.open(other, 'report')];
  const his = [early, await a.newTab(a.site + '/his', { grouped: false }), await a.newTab(a.site + '/prices', { grouped: false })];
  a.note(main, attached, { ownership: 'borrowed', source: 'attachment' });
  const ready = async (key, n) => until(async () => (await a.command(`cmd=health&check=pages&key=${key}`)).tabCounts?.capturedTabs === n, `${n} tabs of ${key}`, 30000);
  await ready('key-main', 5);
  await a.run(before.targetId, 'location.reload()');
  a.note(main, before);
  await ready('key-main', 6);
  await ready('key-other', 2);
  assert.deepEqual((await a.active()).filter(([id]) => id === active[0][0]), active, 'no tab was selected');
  await a.press(mine[2], 240);
  await ready('key-main', 7);
  for (const tab of [...mine, ...theirs, ...his]) await a.press(tab);
  a.agent(helper, '', [{ id: 'told', name: 'message_agent', arguments: { message: 'The shop has 12 left.\n  Price: 40' } }]);
  await sleep(50);
  a.agent(deep, 'Returns are free.');
  await until(async () => {
    const data = chat(await a.read((await a.command('cmd=status&key=key-main')).sessionId));
    return ['Price: 40', 'Returns'].every(words => data.some(m => m.actor && m.text.includes(words)));
  }, 'the helpers’ messages before Stop', 30000);

  // the same address in both tasks: neither may guess
  const shared = await a.open(main, 'shared', { note: false }), theirShared = await a.open(other, 'shared');
  a.note(main, shared);
  // on the list, but in no window the extension sees
  a.note(helper, { targetId: 'F'.repeat(32) }, { url: a.site + '/hidden' });
  const health = await until(async () => {
    const h = await a.command('cmd=health&key=key-main');
    return h.problems.filter(p => p.code === 'task_tab_missed').length === 2 && h;
  }, 'both missed tabs in health', 30000);
  assert.match(health.recordingAlert, /This task also used 1 tab attached to its chat/);
  assert.match(health.recordingAlert, /2 tabs of this Aside task are not recorded: .*at the same address.*opened by a helper \(not found/);

  for (const id of [helper, deep]) a.turn(id, false);
  a.agent(main, 'Result: the first shop is cheaper.');
  const stopped = await a.command('cmd=stop&export=none&key=key-main');
  assert.match(stopped.recordingAlert, /2 tabs of this Aside task are not recorded/);
  assert.doesNotMatch(stopped.recordingAlert, /Not recorded: tab/, 'each missed tab is named once');
  assert.equal(stopped.recordingSummary.aside.chat.reply, 'pending');
  a.agent(main, 'Saved. The first shop is cheaper by 3.');
  a.turn(main, false);
  await a.shut(theirShared);
  const saved = await until(async () => {
    const data = await a.read(stopped.sessionId);
    return data.session.asideReport.chat.reply !== 'pending' && data;
  }, 'the closing reply', 30000);
  assert.equal(saved.session.asideReport.chat.reply, 'saved');
  assert.deepEqual(names(saved.tabs), ['before', 'first', 'late', 'prices', 'prices-more', 'stock', 'terms']);
  assert.deepEqual(clicks(saved), [...mine.map(t => t.id), mine[2].id].sort());
  for (const name of ['before', 'first', 'prices', 'stock', 'terms', 'late']) assert.ok(saved.text.includes('Done ' + name), 'the page after the click in ' + name);
  assert.deepEqual(saved.tabs.filter(t => t.status === 'uncaptured').map(t => t.uncapturedReason).sort(), ['task_gone', 'task_unsure']);
  for (const word of ['/his', '/early', '/leftover', '/attached', '/report', '/second', 'Done report']) assert.ok(!saved.text.includes(word), word);
  assert.deepEqual(chat(saved).filter(m => m.intent !== 'trace').map(m => [m.actor?.id ?? 1, m.text]), [
    [1, 'Record this: compare the two prices\n[1 image attached]'], [1, 'Started Subagent 1'], [2, 'Started Subagent 2'],
    [2, 'The shop has 12 left.\n  Price: 40'], [3, 'Returns are free.'], [1, 'Result: the first shop is cheaper.'], [1, 'Saved. The first shop is cheaper by 3.'],
  ]);

  const sources = await a.sources(stopped.sessionId, process.argv[2] && `${process.argv[2]}/${a.browser.browser.testing ? 'testing' : 'stock'}.png`);
  assert.match(sources, /Replay captured · 7 of 9 tabs/);
  for (const reason of ['not found among the open tabs', 'not told apart from another tab at the same address']) assert.ok(sources.includes(reason), sources);

  await a.command('cmd=stop&export=none&key=key-other');
  const report = await a.read((await a.command('cmd=status&key=key-other')).last.id);
  assert.deepEqual(names(report.tabs), ['report', 'second']);
  assert.deepEqual(clicks(report), theirs.map(t => t.id).sort());
  assert.ok(!/prices|stock|12 left/.test(report.text));
  assert.deepEqual(chat(report).map(m => m.text), ['Record this: file the report']);
  return { tabs: names(saved.tabs).length, clicks: clicks(saved).length };
}

// A helper starts the recording after its task ended the turn to wait: the whole task is in it, beside another task's.
async function helperStarts(a) {
  const task = 'taskWHOLE7', sibling = 'helperSIB7', starter = 'helperREC7', apart = 'taskAPART8';
  for (const [id, parent, call] of [[task], [sibling, task, 'call_sib'], [starter, task, 'call_rec'], [apart]]) a.session(id, { parent, call, title: id });
  const one = `${task}/${sibling}`, two = `${task}/${starter}`;
  a.person(task, 'Compare two shops and record it');
  a.turn(task);
  a.spawn(task, 'call_sib');
  await sleep(20);
  a.spawn(task, 'call_rec');
  a.turn(task, false);
  for (const id of [one, two]) { a.person(id, 'Look at one shop'); a.turn(id); }
  a.person(apart, 'Record this: something else');
  a.turn(apart);
  await sleep(50);
  const first = await a.start('key-rec', starter, 'rec-first');
  const alien = await a.start('key-apart', apart, 'apart-first');
  for (const id of [sibling, task, starter]) {
    const refused = await a.ask(`cmd=start&key=key-again&asideTask=${id}`);
    assert.equal(refused.error?.code, 'conflict', id + ' ' + JSON.stringify(refused));
  }
  const mine = [first, await a.open(task, 'rec-main'), await a.open(sibling, 'rec-sibling')], theirs = [alien, await a.open(apart, 'apart-second')];
  await until(async () => (await a.command('cmd=health&check=pages&key=key-rec')).tabCounts?.capturedTabs === 3, 'the whole task’s tabs', 30000);
  await until(async () => (await a.command('cmd=health&check=pages&key=key-apart')).tabCounts?.capturedTabs === 2, 'the other task’s tabs', 30000);
  for (const tab of [...mine, ...theirs]) await a.press(tab);
  a.agent(one, 'Shop one costs 40.');
  await sleep(20);
  a.agent(two, 'Shop two costs 37.');
  a.agent(apart, 'An unrelated answer.');
  const asked = await a.command('cmd=stop&export=none&key=key-rec');
  assert.equal(asked.waitingForHelpers?.helpers, 1, 'the other helper still works; the one that stops does not count');
  a.agent(one, 'Shop one is closed today.');
  a.turn(one, false);
  await until(async () => (await a.read(asked.sessionId)).session.endedAt, 'the end once the other helper is done', 30000);
  await sleep(50);
  a.agent(two, 'Shop two is cheaper.');
  a.turn(two, false);
  const saved = await until(async () => {
    const data = await a.read(asked.sessionId);
    return data.session.asideReport?.chat?.reply === 'saved' && data;
  }, 'the closing words of the helper that recorded', 30000);
  assert.deepEqual(names(saved.tabs), ['rec-first', 'rec-main', 'rec-sibling']);
  assert.deepEqual(clicks(saved), mine.map(t => t.id).sort());
  assert.deepEqual(saved.session.agents.map(x => [x.id, x.parentId, x.title]), [[1, null, task], [2, 1, sibling], [3, 1, starter]]);
  assert.deepEqual(Object.fromEntries(saved.tabs.map(t => [new URL(t.url).pathname.slice(1), t.agents.map(u => u.id)])), { 'rec-first': [3], 'rec-main': [1], 'rec-sibling': [2] });
  assert.deepEqual(chat(saved).filter(m => m.intent !== 'trace').map(m => [m.actor?.id ?? 1, m.text]), [
    [1, 'Compare two shops and record it'], [1, 'Started Subagent 1'], [1, 'Started Subagent 2'],
    [2, 'Shop one costs 40.'], [3, 'Shop two costs 37.'], [2, 'Shop one is closed today.'], [3, 'Shop two is cheaper.'],
  ]);
  a.turn(apart, false);
  const { sessionId } = await a.command('cmd=stop&export=none&key=key-apart');
  const other = await a.read(sessionId);
  assert.deepEqual(names(other.tabs), ['apart-first', 'apart-second']);
  assert.ok(!/shop|rec-/i.test(other.text));
}

// A restarted worker goes on finding tabs; a main agent that ended its turn to wait for a helper keeps its recording.
async function waiting(a) {
  a.session('taskWAIT04');
  a.session('helperCCC3', { parent: 'taskWAIT04', call: 'call_wait' });
  a.person('taskWAIT04', 'Record this: ask a helper');
  a.turn('taskWAIT04');
  await a.start('key-wait', 'taskWAIT04', 'wait');
  a.spawn('taskWAIT04', 'call_wait');
  a.turn('helperCCC3');
  a.agent('helperCCC3', 'Looking');
  a.agent('taskWAIT04', 'I am waiting for the helper.');
  a.turn('taskWAIT04', false);
  await a.stopWorker();
  const tab = await a.open('helperCCC3', 'after-restart');
  await sleep(85000);
  const live = await a.command('cmd=status&key=key-wait');
  assert.equal(live.recording, true, 'the helper is still working');
  await a.press(tab);
  a.agent('helperCCC3', 'Found it');
  a.turn('helperCCC3', false);
  const ended = await until(async () => {
    const s = await a.command('cmd=status&key=key-wait');
    return !s.recording && s.last && s;
  }, 'the end, a minute after the helper', 110000);
  assert.equal(ended.stopped.reason, 'task_ended');
  const data = await a.read(ended.last.id);
  assert.deepEqual(names(data.tabs), ['after-restart', 'wait']);
  assert.deepEqual(clicks(data), [tab.id]);
  assert.ok(chat(data).some(m => m.text === 'Found it' && m.actor));
  assert.equal(ended.last.aside.tabs.missed.length, 0);
}

// What the installed skill asks for: one call to start, one to stop, with its own code. Tabs, the helper and the chat come by themselves, a
// complete recording carries no warning, and no other browser is opened.
async function twoCalls(a) {
  a.session('taskSHORT6', { title: 'Look up both', model: { provider: 'anthropic', modelId: 'claude-opus-5-6', thinkingLevel: 'high' } });
  a.session('helperDDD4', { parent: 'taskSHORT6', call: 'call_short', title: 'Second page' });
  a.person('taskSHORT6', 'Record this: look up both');
  a.turn('taskSHORT6');
  const front = await a.active();
  const [choice] = await runSkill({ session: {}, openTab: a.openTab });
  assert.deepEqual([choice.ok, choice.result.waiting, Number.isInteger(choice.result.number), choice.result.recording], [true, true, true, undefined], 'without a task ID the person is asked');
  let own, helped, pictures;
  const printed = await runSkill({ session: { id: 'taskSHORT6' }, openTab: a.openTab, work: async started => {
    assert.equal(started.ok, true, JSON.stringify(started.error));
    assert.equal(started.result.recording, true);
    assert.deepEqual(await a.active(), front, 'the start took no focus');
    own = await a.open('taskSHORT6', 'lookup');
    a.spawn('taskSHORT6', 'call_short');
    a.person('helperDDD4', 'Read the second page');
    a.turn('helperDDD4');
    helped = await a.open('helperDDD4', 'helped');
    await sleep(4000);
    for (const tab of [own, helped]) await a.press(tab);
    pictures = await a.inPage(async () => [(await chrome.scripting.getRegisteredContentScripts({ ids: ['offview-pictures'] })).length,
      (await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })).length]);
    a.agent('helperDDD4', '', [{ id: 'read_1', name: 'read_file', arguments: { path: 'notes/page.txt' } }]);
    await sleep(50);
    a.result('helperDDD4', 'read_1', 'read_file', { content: [{ type: 'image', data: 'AAAA', mimeType: 'image/png' }] });
    await sleep(50);
    a.agent('helperDDD4', 'Mine is done.');
    a.turn('helperDDD4', false);
    await sleep(50);
    a.agent('taskSHORT6', 'Result: both found.');
  } });
  assert.equal(printed.length, 2);
  assert.doesNotMatch(JSON.stringify(printed), /[a-z0-9]{32}(?![a-z0-9])/, 'the key is never printed');
  const stopped = printed[1].result;
  assert.equal(stopped.saved, true);
  assert.match(stopped.recordingAlert, /^Partial workspace coverage: no browser or app window video\./, 'window video is off here');
  assert.doesNotMatch(stopped.recordingAlert, /not recorded|missing|Aside chat|tab of/i, 'nothing of the task is missing');
  assert.deepEqual(pictures, [0, 0], 'the video of an agent browser never starts here');
  assert.equal(stopped.recordingSummary.tabVideo, undefined);
  a.agent('taskSHORT6', 'Both found and recorded.');
  a.turn('taskSHORT6', false);
  const data = await until(async () => {
    const d = await a.read(stopped.sessionId);
    return d.session.asideReport.chat.reply === 'saved' && d;
  }, 'the closing reply', 30000);
  assert.deepEqual(names(data.tabs), ['helped', 'lookup']);
  assert.deepEqual(clicks(data), [own.id, helped.id].sort());
  assert.deepEqual(chat(data).filter(m => m.intent !== 'trace').map(m => m.text), ['Record this: look up both', 'Started Subagent 1', 'Mine is done.', 'Result: both found.', 'Both found and recorded.']);
  assert.equal(a.profiles().length, 1, 'only the browser that plays Aside');
  // the main task and the helper, each as its own part
  const [task, aide] = data.session.agents;
  assert.deepEqual([task.id, task.parentId, task.title, task.state, task.model, task.effort], [1, null, 'Look up both', 'active', 'claude-opus-5-6', 'high']);
  assert.deepEqual([aide.id, aide.parentId, aide.title, aide.state, aide.inputs.map(m => m.text), aide.turns.length], [2, 1, 'Second page', 'complete', ['Read the second page'], 1]);
  assert.ok(aide.startedAt <= aide.turns[0].from && aide.endedAt === aide.turns[0].to && aide.endedAt <= data.session.endedAt);
  const users = Object.fromEntries(data.tabs.map(t => [new URL(t.url).pathname.slice(1), t.agents]));
  assert.deepEqual([users.lookup.map(u => u.id), users.helped.map(u => u.id)], [[1], [2]]);
  const opened = data.tabs.find(t => t.url.endsWith('/helped')).firstSeen;
  assert.ok(Math.abs(users.helped[0].from - opened) < 1500, `the helper has its tab from when it opened: ${users.helped[0].from - opened} ms`);
  const read = data.steps.find(s => s.did?.read);
  assert.deepEqual([read.ok, read.did, read.files, read.endedAt >= read.ts, read.task], [true, { read: 1 }, [{ kind: 'image' }], true, 2]);
}

// Stop while a helper still works: the recording goes on, says so, and saves itself when the helper is done. And a tab
// is the task's only when Aside lists it as its own: never by its address or number.
async function stopEarly(a) {
  const task = 'taskEARLY7', aide = 'helperEEE5', key = 'key-early';
  a.session(task);
  a.session(aide, { parent: task, call: 'call_early' });
  a.session('taskSECOND8');
  const foreign = async (tab, query = `cmd=tabs.add&key=${key}`) => a.ask(`${query}&tabIds=${tab.id}`);
  const old = [await a.newTab(a.site + '/start', { grouped: false }), await a.newTab(a.site + '/start', { grouped: false, window: true })];
  for (const tab of old) {
    const { ok, error } = await foreign(tab, `cmd=start&scope=tabs&key=${key}&asideTask=${task}`);
    assert.deepEqual([ok, error?.code], [false, 'not_yours']);
    assert.ok(!JSON.stringify(error).includes('/start'), 'the refusal does not describe the tab');
  }
  a.person(task, 'Record this: ask a helper');
  a.turn(task);
  await a.start(key, task, 'start');
  a.spawn(task, 'call_early');
  a.turn(aide);
  const later = [await a.newTab(a.site + '/start', { grouped: false }), await a.newTab(a.site + '/start', { grouped: false, window: true }), await a.open('taskSECOND8', 'second-task')];
  for (const tab of [...old, ...later]) assert.deepEqual((await foreign(tab)).result.tabs.map(t => t.outcome), ['not_yours']);
  const mine = await a.open(aide, 'aide');
  assert.match((await foreign(mine)).result.tabs[0].outcome, /^(added|already)$/);
  a.agent(task, 'Result: the helper is on it.');
  const from = Date.now(), first = await a.command(`cmd=stop&export=none&key=${key}`);
  assert.deepEqual([first.recording, first.saved, first.waitingForHelpers.helpers], [true, false, 1]);
  assert.match(first.recordingAlert, /Not saved yet: a helper is still working/);
  assert.ok(Date.now() - from < 10000);
  assert.equal((await a.command(`cmd=status&key=${key}`)).waitingForHelpers.helpers, 1);
  await a.press(mine);
  a.agent(aide, 'I am done now.');
  a.turn(aide, false);
  const ended = await until(async () => {
    const s = await a.command(`cmd=status&key=${key}`);
    return !s.recording && s.last && s;
  }, 'the end after the helper', 40000);
  const data = await until(async () => {
    const d = await a.read(ended.last.id);
    return d.session.asideReport.chat && d.steps.some(s => s.text === 'I am done now.') && d;
  }, 'the helper’s last words');
  assert.deepEqual(names(data.tabs), ['aide', 'start']);
  assert.deepEqual(clicks(data), [mine.id]);
  assert.deepEqual([data.session.stopReason, data.session.asideReport.chat.helpersWorking], ['agent', undefined]);
}

// The bridge does not answer in time when Stop asks about helpers: the recording goes on, and ends once it is known.
async function unsure(a) {
  const task = 'taskUNSURE8', aide = 'helperFFF6', key = 'key-unsure', bridge = a.bridge();
  a.session(task);
  a.session(aide, { parent: task, call: 'call_unsure' });
  a.person(task, 'Record this: ask a helper');
  a.turn(task);
  await a.start(key, task, 'unsure');
  a.spawn(task, 'call_unsure');
  a.turn(aide);
  const mine = await a.open(aide, 'unsure-aide');
  await until(async () => (await a.command(`cmd=health&check=pages&key=${key}`)).tabCounts?.capturedTabs === 2, 'both tabs', 30000);
  a.agent(task, 'Result: the helper is on it.');
  process.kill(bridge, 'SIGSTOP');
  try {
    const from = Date.now(), first = await a.command(`cmd=stop&export=none&key=${key}`);
    assert.ok(Date.now() - from < 10000);
    assert.deepEqual([first.recording, first.saved, first.waitingForHelpers.helpers, first.waitingForHelpers.unsure], [true, false, 0, true]);
    assert.match(first.recordingAlert, /Not saved yet: Offview could not tell yet whether a helper is still working/);
  } finally { process.kill(bridge, 'SIGCONT'); }
  await until(async () => { const { waitingForHelpers: w } = await a.command(`cmd=status&key=${key}`); return w?.helpers === 1 && !w.unsure; }, 'the helper, once the bridge answers', 30000);
  await a.press(mine);
  a.agent(aide, 'I am done now.');
  a.turn(aide, false);
  const ended = await until(async () => { const s = await a.command(`cmd=status&key=${key}`); return !s.recording && s.last && s; }, 'the end after the helper', 40000);
  const data = await until(async () => { const d = await a.read(ended.last.id); return d.steps.some(s => s.text === 'I am done now.') && d; }, 'the helper’s last words');
  assert.deepEqual(clicks(data), [mine.id]);
}

// Chrome puts the tabs of a collapsed group to sleep. One left from an earlier turn that the agent only clicks in wakes
// for nobody: it is named as not recorded. Once a page loads in it, it is recorded, also when Aside writes the new
// address down a moment later. The one that sleeps on keeps no other tab waiting, nor one opened afterwards.
async function asleep(a) {
  const task = 'taskSLEEP9', key = 'key-sleep';
  a.session(task);
  a.person(task, 'Record this: go on in the old tabs');
  a.turn(task);
  const [clicked, loaded, later] = [await a.open(task, 'clicked', { note: false }), await a.open(task, 'loaded', { note: false }), await a.open(task, 'later', { note: false })];
  const old = [clicked, loaded, later];
  for (const tab of old) a.note(task, tab, { at: Date.now() - 60000 });
  await sleep(1000);
  await a.inPage(async id => { const { groupId } = await chrome.tabs.get(id); for (const collapsed of [false, true]) await chrome.tabGroups.update(groupId, { collapsed }); }, loaded.id);
  const sleeps = tab => a.inPage(async id => (await chrome.tabs.get(id)).frozen, tab.id);
  if (!await until(async () => (await Promise.all(old.map(sleeps))).every(Boolean), 'the old tabs asleep').catch(() => false)) {
    a.turn(task, false);
    return false;
  }
  await a.start(key, task, 'awake');
  await a.press(clicked);
  for (const [tab, name] of [[loaded, '/loaded-again'], [later, '/later-again']]) await a.run(tab.targetId, `location.href = "${name}"`);
  a.note(task, loaded, { url: a.site + '/loaded-again' });
  await sleep(300);
  a.note(task, later, { url: a.site + '/later-again' });
  const recorded = async (n, label) => until(async () => (await a.command(`cmd=health&check=pages&key=${key}`)).tabCounts?.capturedTabs === n, label, 30000);
  await recorded(3, 'the pages loaded in old tabs');
  const after = await a.open(task, 'after');
  await recorded(4, 'a tab opened afterwards');
  const mine = [loaded, later, after];
  for (const tab of mine) await a.press(tab);
  a.agent(task, 'Result: done.');
  const stopped = await a.command(`cmd=stop&export=none&key=${key}`);
  assert.match(stopped.recordingAlert, new RegExp(`Not recorded: tab ${clicked.id} `));
  const data = await a.read(stopped.sessionId);
  assert.deepEqual(clicks(data), mine.map(t => t.id).sort());
  a.turn(task, false);
  return true;
}

// A task whose chat and tabs cannot be read is recorded all the same, and says so.
async function unread(a) {
  a.events.exec('DELETE FROM bayside_events WHERE session = \'taskGONE05\'');
  await a.start('key-gone', 'taskGONE05', 'gone');
  a.state.exec('ALTER TABLE session_tabs RENAME TO session_pages');
  const stopped = await a.command('cmd=stop&export=none&key=key-gone');
  a.state.exec('ALTER TABLE session_pages RENAME TO session_tabs');
  assert.equal(stopped.saved, true);
  assert.match(stopped.recordingAlert, /list of this task’s tabs could not be read .*The Aside chat is not in this recording: this task was not found in Aside’s files/);
  assert.match(await a.sources(stopped.sessionId), /this task was not found in Aside’s files/);
}

for (const { name, exe } of browsers()) {
  const a = await asideBrowser(exe);
  try {
    const { tabs, clicks } = await twoTasks(a);
    console.log(`PASS ${name} ${a.browser.browser.version}: ${tabs} tabs and ${clicks} clicks of one task and two helpers, a second task and the person’s tabs apart, 2 missed tabs named, chat complete.`);
    await twoCalls(a);
    console.log(`PASS ${name}: one call to start and one to stop recorded a task, its helper and the chat, with no warning and no other browser.`);
    await helperStarts(a);
    console.log(`PASS ${name}: a recording that a helper started has its whole task, every helper’s tabs and words, and nothing of another task.`);
    await stopEarly(a);
    console.log(`PASS ${name}: Stop waited for a helper, and tabs at the same address stayed out by number.`);
    await unsure(a);
    console.log(`PASS ${name}: when Offview could not tell whether a helper worked, the recording went on until it could.`);
    console.log(await asleep(a) ? `PASS ${name}: an old tab that was asleep is recorded once a page loads in it, and named when it was only clicked.`
      : `SKIP ${name}: this browser does not put the tabs of a collapsed group to sleep.`);
    await unread(a);
    console.log(`PASS ${name}: a task whose chat and tab list could not be read says so in the result and in Studio.`);
    await waiting(a);
    console.log(`PASS ${name}: a restarted worker found a helper’s tab, and the recording lasted as long as the helper.`);
  } finally { await a.close(); }
}
