import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { cleanFileName, cleanFrameTime, cleanIndex, cleanLanes, cleanReview, cleanScenePlan, laneSurface, sameReview } from '../extension/core/clean-export.js';
import { ownerExports } from '../extension/agent/owner-render.js';
import { toRequest } from '../agent/offview.mjs';
import { cleanArgs } from '../agent/clean-export.mjs';

const model = {
  start: 1000, end: 31000,
  session: { id: 's1', startedAt: 1000, endedAt: 31000 },
  tabs: [
    { tabId: 1, start: 1200, end: 31000, closedAt: null, spans: [{ firstFull: 1500 }] },
    { tabId: 2, start: 5000, end: 12000, closedAt: 12000, spans: [{ firstFull: 5200 }] },
    { tabId: 3, start: 2000, end: 9000, closedAt: null, spans: [{ firstFull: 2100 }] },
    { tabId: 4, start: 3000, end: 4000, emptyReplay: true, spans: [] },
    { tabId: -1, kind: 'screen', start: 2000, end: 29000, screen: { firstFrameAt: 2500 } },
  ],
};

test('each lane runs on its own clock; hidden, blank and left-out window lanes are listed, never blocking', () => {
  const { lanes, skipped } = cleanLanes(model, { hidden: [3] });
  assert.deepEqual(lanes, [
    { tabId: 1, kind: 'page', from: 1500, to: 31000 },
    { tabId: 2, kind: 'page', from: 5200, to: 12000 },
    { tabId: -1, kind: 'window', from: 2500, to: 29000 },
  ]);
  assert.deepEqual(skipped, [{ tabId: 3, kind: 'page', reason: 'hidden' }, { tabId: 4, kind: 'page', reason: 'blank' }]);
  const pagesOnly = cleanLanes(model, { screens: false });
  assert.deepEqual(pagesOnly.lanes.map(l => l.tabId), [1, 2, 3]);
  assert.deepEqual(pagesOnly.skipped.at(-1), { tabId: -1, kind: 'window', reason: 'window-left-out' });
  // a recording whose last page event precedes Stop: open lanes still run to Stop
  assert.deepEqual(cleanLanes({ ...model, end: 20000 }).lanes.find(l => l.tabId === 1), { tabId: 1, kind: 'page', from: 1500, to: 31000, holdAfter: 20000 });
  assert.equal(cleanLanes({ ...model, end: 20000 }).lanes.find(l => l.kind === 'window').holdAfter, undefined);
  // a trim bounds every lane; a tab still open at Stop runs to Stop (its last picture held)
  const trimmed = cleanLanes({ ...model, session: { ...model.session, trim: { from: 6000, to: 20000 } } });
  assert.deepEqual(trimmed.lanes.map(l => [l.from, l.to]), [[6000, 20000], [6000, 12000], [6000, 20000], [6000, 20000]]);
});

test('the plan is one uncut scene per lane at 1x, with no cards', () => {
  const { lanes } = cleanLanes(model);
  const plan = cleanScenePlan(lanes, 30);
  assert.equal(plan.scenes.length, lanes.length);
  for (const [i, s] of plan.scenes.entries()) {
    assert.equal(s.cardFrames, 0);
    assert.equal(s.spans.length, 1);
    assert.equal(s.spans[0].from, lanes[i].from);
    assert.equal(s.spans[0].to, lanes[i].to);
    assert.equal(s.frames, Math.round((lanes[i].to - lanes[i].from) * 30 / 1000));
  }
  assert.equal(plan.frames, plan.scenes.reduce((n, s) => n + s.frames, 0));
});

test('Clean samples the page endpoint once before holding, without moving window clocks or crossing a trim', () => {
  for (const fps of [15, 30]) {
    const from = 1800000000000;
    const samples = (lane, end) => {
      const { frames, dt } = cleanScenePlan([lane], fps);
      return Array.from({ length: frames }, (_, i) => cleanFrameTime(lane, i, frames, dt, end));
    };
    const page = { kind: 'page', from, to: from + 2000 };
    const clock = samples({ ...page, kind: 'window' }, page.to);
    assert.deepEqual(clock, Array.from({ length: fps * 2 }, (_, i) => from + i * (1000 / fps)));
    for (const holdAfter of [from, from + 1000, from + 1012, page.to - 1]) {
      const times = samples({ ...page, holdAfter }, holdAfter);
      const index = Math.min(clock.length - 1, Math.ceil((holdAfter - from) * fps / 1000));
      assert.deepEqual(times, clock.with(index, holdAfter));
    }
    assert.deepEqual(samples(page, from + 1012), clock);
    assert.deepEqual(samples(page, page.to + 100), clock.with(-1, page.to));
    assert.deepEqual(samples(page, page.to - 5), clock.with(-1, page.to - 5));
  }
});

test('file names and index.json', () => {
  assert.equal(cleanFileName(0, { kind: 'page' }, 'shop.example.com'), 'lane-01-shop-example-com.mp4');
  assert.equal(cleanFileName(11, { kind: 'window' }, null), 'lane-12-window.mp4');
  assert.equal(cleanFileName(2, { kind: 'page' }, ''), 'lane-03-page.mp4');
  const index = JSON.parse(cleanIndex({ recording: 's1', fps: 15, width: 1920, height: 1080, startedAt: 1000, pageBlur: 'on', windowMasks: () => 2,
    files: [{ file: 'lane-01-window.mp4', lane: 1, kind: 'window', tabId: -1, host: null, from: 2500, to: 29000, frames: 398, held: 0 },
      { file: 'lane-02-page.mp4', lane: 2, kind: 'page', tabId: 2, host: '[company]', from: 5200, to: 12000, frames: 102, held: 400, gaps: [{ missing: 'pictures', from: 5200, to: 6000 }, { missing: 'page', from: 6000, to: 7000.4 }] }],
    skipped: [{ tabId: 3, kind: 'page', reason: 'hidden' }] }));
  assert.equal(index.format, 'offview-clean');
  assert.deepEqual(index.lanes.map(l => [l.file, l.startMs, l.endMs, l.durationMs, l.host]), [
    ['lane-01-window.mp4', 1500, 28000, 26500, null], ['lane-02-page.mp4', 4200, 11000, 6800, '[company]']]);
  assert.equal(index.lanes[0].masks, 2);
  assert.equal(index.lanes[1].heldMs, 400);
  assert.equal(index.lanes[0].gaps, undefined);
  assert.deepEqual(index.lanes[1].gaps, [{ missing: 'pictures', startMs: 4200, endMs: 5000 }, { missing: 'page', startMs: 5000, endMs: 6000 }]);
  assert.deepEqual(index.notIncluded, [{ tabId: 3, kind: 'page', reason: 'hidden' }]);
  assert.match(index.windowLanes, /raw video/);
});

test('CLI: video ID --clean --per-lane is the owner route, without session keys or edit options', () => {
  assert.deepEqual(toRequest(['video', 's123', '--clean', '--per-lane']), { ownerIds: ['s123'], clean: true, client: { agent: undefined, out: undefined, timeout: undefined, dir: undefined } });
  assert.equal(toRequest(['video', 's1', 's2', '--clean', '--per-lane', '--fps', '30']).fps, 30);
  for (const bad of [['video', 's1', '--clean'], ['video', 's1', '--per-lane'], ['render', 's1', '--clean', '--per-lane'],
    ['video', '--clean', '--per-lane'], ['video', 's1', '--clean', '--per-lane', '--session-key', 'k'], ['video', 's1', '--clean', '--per-lane', '--fps', '24'],
    ['video', 's1', '--clean', '--per-lane', '--speed', '2']]) assert.throws(() => toRequest(bad), bad.join(' '));
  assert.throws(() => cleanArgs(['latest']));
  assert.throws(() => cleanArgs(['s1'], 24));
  assert.deepEqual(cleanArgs(['s1'], 15), { ids: ['s1'], fps: 15 });
});

function fixture() {
  const runtime = { id: 'test', getURL: path => 'extension://' + path, sendMessage: async () => null };
  const opened = [], removed = [], cancelled = [];
  let jobs = [];
  const browser = { runtime,
    tabs: { async create({ url, active }) { assert.equal(active, false); if (url.includes('owner-export')) return { id: 7 }; opened.push(url); return { id: 40 + opened.length }; }, async remove(id) { removed.push(id); } },
    storage: { local: { async get() { return { abxExportJobs: jobs }; } } } };
  const s = { id: 's123', endedAt: 1000, sourceRevision: 'r' };
  const api = ownerExports({ browser, settings: async () => ({ enabled: true, allowExport: true }), media: { stops: () => 0 }, getSession: async () => s,
    render: async () => { throw new Error('not the page render'); }, cancelExport: async id => { cancelled.push(id); }, limits: { pollMs: 1, claimMs: 2000 } });
  const prompt = async () => {
    const port = { name: 'owner-export', sender: { id: runtime.id, frameId: 0, url: runtime.getURL('owner-export.html'), tab: { id: 7 } },
      disconnect() {}, postMessage(data) { port.data = data; }, onDisconnect: { addListener() {} }, onMessage: { addListener(fn) { port.answer = fn; } } };
    await api.connect(port);
    return port;
  };
  const studio = (tabId, url, msg) => new Promise(resolve => api.message(msg, { url, frameId: 0, tab: { id: tabId } }, resolve));
  return { api, s, prompt, studio, opened, removed, cancelled, setJobs: j => { jobs = j; } };
}
const until = async (fn) => { for (let i = 0; i < 200 && !fn(); i++) await new Promise(r => setTimeout(r, 2)); };
const REVIEW = { id: 's123', revision: 'r', endedAt: 1000, fps: 30, lanes: [{ tabId: 1, kind: 'page', surface: 'page', name: 'shop.example.com', from: 0, to: 900 }], skipped: [], pageBlur: { editable: true, enabled: true, categories: ['emails'], revealed: 0, added: 0, sig: '[]' } };
// Studio's describing tab (phase 'plan'): it claims the token and hands back what the owner will review.
async function plan(f, review = REVIEW, n = f.opened.length + 1) {
  await until(() => f.opened.length >= n);
  const url = new URL(f.opened[n - 1]);
  const token = url.searchParams.get('owner'), studioUrl = 'extension://viewer.html?session=' + url.searchParams.get('session');
  const claim = await f.studio(40 + n, studioUrl, { ownerClean: 'claim', token });
  assert.equal(claim.phase, 'plan');
  await f.studio(40 + n, studioUrl, { ownerClean: 'plan', token, review });
  await until(() => f.removed.includes(40 + n));
  return { token, studioUrl, claim };
}

test('owner.clean: approved once, claimed only by the Studio tab it opened, finished only with the ZIP on disk', async () => {
  const f = fixture();
  const reply = f.api.handle({ cmd: 'owner.clean', args: { ids: ['s123'], fps: 30 }, client: 'mcp' });
  await plan(f);
  await turn();
  const page = await f.prompt();
  assert.deepEqual(page.data, { ids: ['s123'], clean: true, reviews: [REVIEW] });
  page.answer({ approve: true });
  const { batch } = (await reply).result;
  await until(() => f.opened.length > 1);
  const url = new URL(f.opened[1]);
  assert.ok(f.opened[1].startsWith('extension://viewer.html?session=s123&'), f.opened[1]);
  assert.equal(url.searchParams.get('export'), 'clean');
  const token = url.searchParams.get('owner');
  const studioUrl = 'extension://viewer.html?session=s123';
  assert.deepEqual(await f.studio(99, studioUrl, { ownerClean: 'claim', token }), { ok: false }, 'another tab');
  assert.deepEqual(await f.studio(42, 'extension://viewer.html?session=s999', { ownerClean: 'claim', token }), { ok: false }, 'another recording');
  assert.deepEqual(await f.studio(42, studioUrl, { ownerClean: 'claim', token: 'guess' }), { ok: false });
  assert.deepEqual(await f.studio(42, studioUrl, { ownerClean: 'claim', token }), { ok: true, fps: 30, phase: 'run', review: REVIEW }, 'the approved review goes to the rendering Studio');
  f.setJobs([{ id: 'a'.repeat(32), status: 'running' }]);
  await f.studio(42, studioUrl, { ownerClean: 'started', token, job: 'a'.repeat(32) });
  const status = () => f.api.handle({ cmd: 'owner.status', args: { batch }, client: 'mcp' });
  assert.equal((await status()).result.finished, false);
  f.setJobs([{ id: 'a'.repeat(32), status: 'done', where: '/exports/videos/s123/x-clean-aaaaaaaa.zip', bytes: 42, delivery: 'bridge-verified', lanes: [{ file: 'lane-01-page.mp4', lane: 1, kind: 'page', frames: 9 }] }]);
  await until(() => f.removed.length > 1);
  const done = (await status()).result;
  assert.equal(done.finished, true);
  assert.deepEqual(done.results[0], { id: 's123', status: 'done', clean: true, job: 'a'.repeat(32), delivery: 'bridge-verified',
    zip: { path: '/exports/videos/s123/x-clean-aaaaaaaa.zip', bytes: 42 }, lanes: [{ file: 'lane-01-page.mp4', lane: 1, kind: 'page', frames: 9 }], frames: undefined, durationMs: undefined });
  assert.deepEqual(f.removed, [41, 42], 'both Studio tabs are closed');
});

test('owner.clean: declined or malformed requests open nothing; the page render stays CLI only', async () => {
  const f = fixture();
  assert.equal((await f.api.handle({ cmd: 'owner.render', args: { ids: ['s123'] }, client: 'mcp' })).error.code, 'forbidden');
  for (const args of [{ ids: ['s123'], fps: 24 }, { ids: ['s123'], speed: 2 }, { ids: [] }]) {
    assert.equal((await f.api.handle({ cmd: 'owner.clean', args, client: 'cli' })).error.code, 'bad_request');
  }
  const reply = f.api.handle({ cmd: 'owner.clean', args: { ids: ['s123'] }, client: 'cli' });
  await plan(f);
  await turn();
  (await f.prompt()).answer({ approve: false });
  assert.equal((await reply).error.code, 'forbidden');
  assert.equal(f.opened.length, 1, 'only the describing Studio tab opened, and it is closed; nothing rendered');
  assert.deepEqual(f.removed, [41]);
});

// The approval names what each lane shows, the blur and reveals, masks and exact lanes, and binds them.
const surfaceModel = {
  start: 1000, end: 31000,
  session: { id: 's1', startedAt: 1000, endedAt: 31000, sourceRevision: 'rev1' },
  tabs: [
    { tabId: 1, host: 'shop.example.com', start: 1200, end: 31000, spans: [{ firstFull: 1500 }] },
    { tabId: 2, host: 'docs.example.com', start: 1200, end: 31000, spans: [{ firstFull: 1500 }] },
    { tabId: -1, kind: 'screen', name: 'Screen', start: 2000, end: 29000, screen: { surface: 'monitor', source: 'session-share', firstFrameAt: 2500 } },
    { tabId: -2, kind: 'screen', name: 'Notepad', start: 2000, end: 29000, screen: { surface: 'window', source: 'agent-app', native: true, firstFrameAt: 2500 } },
    { tabId: -3, kind: 'screen', name: 'Aside window', start: 2000, end: 29000, screen: { surface: 'window', source: 'session-share', native: true, firstFrameAt: 2500 } },
    { tabId: -4, kind: 'screen', name: 'Aside window', start: 2000, end: 29000, screen: { surface: 'window', source: 'session-share', firstFrameAt: 2500 } },
  ],
};

test('a monitor is not called a window; app, Aside and shared windows are told apart, in the review, files and index', () => {
  assert.deepEqual(surfaceModel.tabs.map(laneSurface), ['page', 'page', 'monitor', 'app', 'aside', 'window']);
  assert.equal(cleanFileName(2, { kind: 'window', surface: 'monitor' }, null), 'lane-03-screen.mp4');
  assert.equal(cleanFileName(3, { kind: 'window', surface: 'app' }, null), 'lane-04-app.mp4');
  assert.equal(cleanFileName(4, { kind: 'window', surface: 'aside' }, null), 'lane-05-aside-window.mp4');
  const index = JSON.parse(cleanIndex({ recording: 's1', fps: 15, width: 1920, height: 1080, startedAt: 1000, pageBlur: 'on',
    files: [{ file: 'lane-01-screen.mp4', lane: 1, kind: 'window', surface: 'monitor', tabId: -1, from: 2500, to: 29000, frames: 1 }] }));
  assert.equal(index.lanes[0].surface, 'monitor');
});

test('the review shows blur off, reveals, masks per lane and the exact lanes; any change makes it differ', () => {
  const { lanes, skipped } = cleanLanes(surfaceModel, { hidden: [2] });
  const blur = { enabled: false, categories: { names: true, emails: true, amounts: false }, overrides: [['names:ada lovelace', false], ['amounts:$5', true]] };
  const boxes = [{ laneId: -1, x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, { laneId: -1, x: 0.5, y: 0.5, w: 0.1, h: 0.1 }];
  const review = cleanReview({ model: surfaceModel, session: surfaceModel.session, fps: 15, lanes, skipped, blur, boxes });
  assert.equal(review.revision, 'rev1');
  assert.deepEqual(review.lanes.map(l => [l.tabId, l.surface, l.name, l.masks]), [[1, 'page', 'shop.example.com', undefined], [-1, 'monitor', 'Screen', 2], [-2, 'app', 'Notepad', 0], [-3, 'aside', 'Aside window', 0], [-4, 'window', 'Aside window', 0]]);
  assert.deepEqual(review.skipped.map(l => [l.tabId, l.reason, l.name]), [[2, 'hidden', 'docs.example.com']]);
  assert.deepEqual({ ...review.pageBlur, sig: undefined }, { editable: true, enabled: false, categories: ['emails', 'names'], revealed: 1, added: 1, sig: undefined });
  const again = cleanReview({ model: surfaceModel, session: surfaceModel.session, fps: 15, lanes, skipped, blur, boxes });
  assert.ok(sameReview(review, again));
  const variants = [
    { blur: { ...blur, enabled: true } },
    { blur: { ...blur, overrides: [] } },
    { boxes: boxes.slice(1) },
    { boxes: [{ ...boxes[0], x: 0.3 }, boxes[1]] },
    { session: { ...surfaceModel.session, sourceRevision: 'rev2' } },
    { fps: 30 },
    cleanLanes(surfaceModel, {}),
  ];
  for (const v of variants) assert.ok(!sameReview(review, cleanReview({ model: surfaceModel, session: surfaceModel.session, fps: 15, lanes, skipped, blur, boxes, ...v })), JSON.stringify(Object.keys(v)));
});

test('a recording changed after approval is refused at render with a request to review again', async () => {
  const f = fixture();
  const reply = f.api.handle({ cmd: 'owner.clean', args: { ids: ['s123'] }, client: 'cli' });
  await plan(f);
  await turn();
  (await f.prompt()).answer({ approve: true });
  const { batch } = (await reply).result;
  await until(() => f.opened.length > 1);
  const token = new URL(f.opened[1]).searchParams.get('owner');
  const studioUrl = 'extension://viewer.html?session=s123';
  assert.deepEqual((await f.studio(42, studioUrl, { ownerClean: 'claim', token })).review, REVIEW);
  await f.studio(42, studioUrl, { ownerClean: 'started', token, changed: true, message: 'changed' });
  await until(() => f.removed.includes(42));
  const done = (await f.api.handle({ cmd: 'owner.status', args: { batch }, client: 'cli' })).result;
  assert.equal(done.results[0].status, 'failed');
  assert.equal(done.results[0].error.code, 'conflict');
});

test('a re-saved recording between approval and render opens no render tab', async () => {
  const f = fixture();
  const reply = f.api.handle({ cmd: 'owner.clean', args: { ids: ['s123'] }, client: 'cli' });
  await plan(f);
  await turn();
  f.s.sourceRevision = 'r2';
  (await f.prompt()).answer({ approve: true });
  const { batch } = (await reply).result;
  await turn();
  await until(() => false);
  const done = (await f.api.handle({ cmd: 'owner.status', args: { batch }, client: 'cli' })).result;
  assert.equal(done.results[0].error.code, 'conflict');
  assert.equal(f.opened.length, 1, 'no Studio tab renders a recording that changed');
});

test('imported recordings are refused before anything opens, as documented', async () => {
  const f = fixture();
  f.s.imported = true;
  const out = await f.api.handle({ cmd: 'owner.clean', args: { ids: ['s123'] }, client: 'cli' });
  assert.equal(out.error.code, 'conflict');
  assert.match(out.error.message, /not imported ones: s123/);
  assert.deepEqual(f.opened, []);
});

test('the approval page lists lane kinds, blur state, masks and left-out lanes', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../extension/owner-export.js', import.meta.url), 'utf8');
  for (const re of [/Entire screen/, /App window/, /Aside window/, /Page blur: OFF/, /revealed/, /mask/, /Not included/, /you are asked again/]) assert.match(src, re);
});

test('the bridge waits long enough for Studio to describe every recording and for the owner to approve', async () => {
  const { requestTimeoutMs } = await import('../agent/wire.mjs');
  assert.equal(requestTimeoutMs('owner.clean', { ids: ['s1'] }), 120000 + 90000 + 30000);
  assert.equal(requestTimeoutMs('owner.clean', { ids: ['s1', 's2', 's3'] }), 3 * 120000 + 90000 + 30000);
  assert.equal(requestTimeoutMs('owner.status', {}), 120000);
});

test('the Task view and each subagent are lanes after all others, uncut, and the index says who and what is in them', async () => {
  const { indexAgents, largeSpans, taskEnd, ANSWER_MS } = await import('../extension/core/task-lanes.js');
  const actor = { actor: { id: 2, parentId: 1, kind: 'aside', call: 'c'.repeat(24) }, task: 2 };
  const chat = [{ ts: 1000, role: 'person', intent: 'instruction', text: 'Go', task: 1 }, { ts: 6000, role: 'agent', intent: '', text: 'I look', ...actor }, { ts: 16000, role: 'agent', intent: 'result', text: 'Found', ...actor }, { ts: 30000, role: 'agent', intent: 'result', text: 'Done', task: 1 }].map(m => ({ src: 'aside', ...m }));
  const task = { ...model, steps: [], session: { ...model.session, name: 'Plan' }, chat, agents: [{ id: 1, parentId: null, title: 'Plan', state: 'active', startedAt: 1000 }, { id: 2, parentId: 1, title: 'Trains & fares', model: 'claude-opus-5-6', state: 'complete', startedAt: 5000, endedAt: 16000 }],
    tabs: model.tabs.map(t => (t.tabId === 2 ? { ...t, agents: [{ id: 2, from: 5000, to: 12000 }] } : t)) };
  assert.ok(!cleanLanes(task).lanes.some(l => l.kind === 'task'), 'only where asked for');
  const { lanes, skipped } = cleanLanes(task, { tasks: true }), [short, ...added] = lanes.filter(l => l.kind === 'task');
  assert.deepEqual(lanes.slice(-3), [short, ...added]);
  assert.deepEqual([short.part, short.from, short.to], ['short', added[0].from, added[0].to], 'the film without the waits comes first of them');
  assert.deepEqual(added.map(l => [l.part, l.agent, l.from, l.to]), [['whole', undefined, 1000, taskEnd(31000, chat)], ['agent', 2, 5000, 16000 + ANSWER_MS]]);
  assert.equal(taskEnd(31000, chat), 30000 + ANSWER_MS, 'the last answer is held to be read');
  assert.deepEqual(added.map((l, i) => cleanFileName(i, l)), ['task-full.mp4', 'agent-01-trains-fares.mp4']);
  assert.deepEqual([cleanFileName(0, short), cleanFileName(0, { ...short, unblurred: true }), cleanFileName(0, { ...added[0], unblurred: true })], ['task.mp4', 'task-unblurred.mp4', 'task-full-unblurred.mp4']);
  assert.ok(!skipped.some(s => s.kind === 'task'));
  const owner = (await import('node:fs')).readFileSync(new URL('../extension/owner-export.js', import.meta.url), 'utf8');
  assert.match(owner, /task: 'Task view'/, 'the approval page names them');
  assert.deepEqual(cleanLanes({ ...task, session: { ...task.session, chatHidden: true } }, { tasks: true }).skipped.filter(s => s.kind === 'task'), [{ tabId: null, kind: 'task', reason: 'conversation-hidden' }]);
  assert.deepEqual(cleanLanes(task, { tasks: true, chat: false }).lanes.filter(l => l.kind === 'task'), []);

  const slots = [{ t: 1200, slots: [{ agent: 1, tabId: 1 }] }, { t: 6000, slots: [{ agent: 1, tabId: 1 }, { agent: 2, tabId: 2 }] }, { t: 17000, slots: [{ agent: 1, tabId: 1 }, { agent: 1, tabId: -1 }] }];
  const large = largeSpans(slots, 1000, 31000);
  assert.deepEqual(large, [{ tabId: 1, agent: 1, from: 1200, to: 31000 }, { tabId: 2, agent: 2, from: 6000, to: 17000 }, { tabId: -1, agent: 1, from: 17000, to: 31000 }]);
  assert.deepEqual(largeSpans(slots, 8000, 9000).map(s => [s.tabId, s.from, s.to]), [[1, 8000, 9000], [2, 8000, 9000]]);
  const files = [{ ...lanes.find(l => l.tabId === 1), file: 'a.mp4', lane: 1, frames: 10 }, { ...lanes.find(l => l.tabId === 2), file: 'b.mp4', lane: 2, frames: 10 }, { ...added[0], large, file: 'task.mp4', lane: 3, frames: 10 }];
  const index = JSON.parse(cleanIndex({ recording: 's1', fps: 15, width: 1920, height: 1080, startedAt: 1000, files, agents: indexAgents(task, 1000, t => t.replace('Trains', '[name]')) }));
  assert.deepEqual(index.agents, [{ id: 1, parentId: null, kind: 'aside', title: 'Plan', state: 'active', startedMs: 0 }, { id: 2, parentId: 1, kind: 'aside', title: '[name] & fares', model: 'Claude Opus 5.6', state: 'complete', startedMs: 4000, endedMs: 15000 }]);
  assert.deepEqual(index.lanes[1].agents, [{ id: 2, fromMs: 4000, toMs: 11000 }]);
  const part = (start, end) => { const x = indexAgents({ ...task, start, end, session: { ...task.session, trim: { from: start, to: end } } }, 1000); return [x.agents.map(a => [a.id, a.state, a.startedMs, a.endedMs]), x.users.get(2)]; };
  assert.deepEqual(part(1000, 4000), [[[1, 'active', 0, undefined]], undefined], 'a trimmed recording says nothing of what came later');
  assert.deepEqual(part(8000, 10000), [[[1, 'active', 7000, undefined], [2, 'active', 7000, undefined]], [{ id: 2, fromMs: 7000, toMs: 9000 }]]);
  assert.deepEqual(part(20000, 31000), [[[1, 'active', 19000, undefined]], undefined], 'nor of what came before');
  const last = index.lanes[2];
  assert.deepEqual([last.kind, last.picture, last.part, last.title, 'tabId' in last, 'host' in last], ['task', 'drawn', 'whole', 'Plan', false, false]);
  assert.equal(index.rawPixels, false);
  const real = JSON.parse(cleanIndex({ recording: 's1', fps: 15, width: 1920, height: 1080, startedAt: 1000, files: files.map(f => f.kind === 'task' ? { ...f, filmed: true } : f) }));
  assert.deepEqual([real.lanes[2].picture, real.rawPixels], ['video', true], 'a Task film with the real picture of a tab says so');
  assert.deepEqual(last.large, [{ fromMs: 200, toMs: 30000, lane: 1, agent: 1 }, { fromMs: 5000, toMs: 16000, lane: 2, agent: 2 }], 'a tab without a file is not named');
});

test('the whole task goes on to a reply that came after Stop, and a trim still ends it', async () => {
  const { indexAgents, taskStop, ANSWER_MS } = await import('../extension/core/task-lanes.js');
  const row = (ts, text, role = 'agent') => ({ ts, role, intent: '', text, src: 'post' }), said = [row(1000, 'Go', 'person'), row(9000, 'I look'), row(32000, 'Here it is')];
  const late = { ...model, steps: [], end: 17000, session: { ...model.session, endedAt: 20000 }, chat: said.slice(0, 2), said };
  const whole = m => cleanLanes(m, { tasks: true }).lanes.find(l => l.kind === 'task' && l.part === 'whole');
  assert.equal(taskStop(late), 32000);
  assert.deepEqual([whole(late).from, whole(late).to], [late.start, 32000 + ANSWER_MS]);
  assert.equal(whole({ ...late, said: said.slice(0, 2) }).to, 20000, 'without one it ends at Stop, as the pages do');
  assert.equal(whole({ ...late, end: 15000, session: { ...late.session, trim: { from: 1000, to: 15000 } }, said: said.slice(0, 2) }).to, 15000);
  const page = { tabId: 7, kind: 'chat', picture: 'page', from: 1000, to: 20000, file: 'lane-00-chat.mp4', lane: 0, frames: 10 };
  const task = { ...whole(late), large: [{ tabId: 7, agent: 1, from: 1000, to: 9000 }], file: 'task.mp4', lane: 1, frames: 10 };
  const index = JSON.parse(cleanIndex({ recording: 's1', fps: 15, width: 1920, height: 1080, startedAt: 1000, files: [page, task], agents: indexAgents(late, 1000) }));
  assert.deepEqual(index.lanes[1].large, [{ fromMs: 0, toMs: 8000, lane: 0, agent: 1 }], 'the chat page is lane 0');
  const without = JSON.parse(cleanIndex({ recording: 's1', fps: 15, width: 1920, height: 1080, startedAt: 1000, files: [], agents: null }));
  assert.ok(!('agents' in without), 'no words of a chat that was left out');
});

test('the film without its waits says what it plays and how its time belongs to the recording', async () => {
  const { cleanScenePlan, laneTime } = await import('../extension/core/clean-export.js');
  const row = (ts, text, role = 'agent') => ({ ts, role, intent: role === 'person' ? 'instruction' : 'result', text, src: 'aside', task: 1 });
  const START = 1000, end = START + 120000, tabs = [{ ...model.tabs.find(t => t.tabId === 1), start: START, end, closedAt: null, navs: [] }];
  const slow = { ...model, start: START, end, tabs, steps: [], act: [], videoEventActivity: [], videoChanges: [], session: { ...model.session, startedAt: START, endedAt: end }, chat: [row(START + 100, 'Go', 'person'), row(START + 80000, 'Done')] };
  const tasks = cleanLanes(slow, { tasks: true }).lanes.filter(l => l.kind === 'task'), [short, whole] = tasks;
  assert.deepEqual(tasks.map(l => [l.part, cleanFileName(0, l)]), [['short', 'task.mp4'], ['whole', 'task-full.mp4']]);
  const fps = 15, plan = cleanScenePlan(tasks, fps), [film, full] = plan.scenes;
  assert.ok(film.frames < full.frames / 3 && plan.frames === film.frames + full.frames && full.outputFrame === film.frames);
  assert.deepEqual([full.spans.length, full.spans[0].from, full.spans[0].to], [1, whole.from, whole.to], 'the other one is uncut');
  const changed = [0, 20, film.spans[0].frames, film.spans[0].frames + 5];
  const index = JSON.parse(cleanIndex({ recording: 's1', fps, width: 1920, height: 1080, startedAt: START, files: [{ ...short, file: 'task.mp4', lane: 1, frames: film.frames, changed }, { ...whole, file: 'task-full.mp4', lane: 2, frames: full.frames }] }));
  const [a, b] = index.lanes;
  assert.deepEqual([a.part, a.uncut, b.part, 'parts' in b], ['short', 'task-full.mp4', 'whole', false]);
  assert.match(a.note, /watch first/);
  assert.ok(Math.abs(a.videoMs - a.durationMs) <= 1 && a.videoMs < 40000 && a.endMs - a.startMs === b.endMs - b.startMs);
  let frame = 0;
  a.parts.forEach((p, i) => {
    assert.equal(p.videoMs, Math.round(frame * 1000 / fps), 'a part begins where the one before it ends');
    assert.ok(Math.abs(laneTime(short, frame, 1000 / fps) - START - p.fromMs) <= 1);
    if (i) assert.ok(p.fromMs > a.parts[i - 1].toMs);
    frame += film.spans[i].frames;
  });
  assert.equal(a.cutMs, a.parts.slice(1).reduce((ms, p, i) => ms + p.fromMs - a.parts[i].toMs, 0), 'what was cut is what lies between the parts');
  assert.ok(a.still.length > 1 && a.still.every(s => a.parts.some(p => s.fromMs >= p.fromMs && s.toMs <= p.toMs)), 'a still stretch lies inside a part: ' + JSON.stringify(a.still));
  const quick = { ...slow, end: START + 9000, session: { ...slow.session, endedAt: START + 9000 }, chat: [row(START + 100, 'Go', 'person'), row(START + 5000, 'Done')], tabs: [{ ...tabs[0], end: START + 9000 }] };
  assert.deepEqual(cleanLanes(quick, { tasks: true }).lanes.filter(l => l.kind === 'task').map(l => [l.part, cleanFileName(0, l)]), [['whole', 'task.mp4']], 'nothing to cut: one film');
});

test('a model is not taken for a person, but a word the owner marked is hidden in it', async () => {
  const { modelOpts, redactPlain } = await import('../extension/ui/mask.js');
  const { indexAgents } = await import('../extension/core/task-lanes.js');
  const label = (name, opts) => redactPlain(name, modelOpts(name, opts));
  for (const name of ['Claude Opus 5.6', 'Claude Haiku 4.5', 'GPT-6.2 Sol']) assert.equal(label(name, { names: true }), name);
  assert.equal(label('Claude Opus 5.6', { names: true, terms: ['Opus'] }), 'Claude [name] 5.6');
  assert.equal(label('Zephyr Private 7', { names: true, terms: ['Zephyr'] }), '[name] Private 7');
  const task = { ...model, chat: [{ ts: 1000, role: 'person', intent: 'instruction', text: 'Go', src: 'aside', task: 1 }], agents: [{ id: 1, parentId: null, title: 'Plan', model: 'Zephyr Private 7', startedAt: 1000 }] };
  assert.equal(indexAgents(task, 1000, text => label(text, { names: true, terms: ['Zephyr'] })).agents[0].model, '[name] Private 7');
});
