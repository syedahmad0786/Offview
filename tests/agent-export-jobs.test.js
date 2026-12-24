// The worker's half of an agent export job (extension/agent/export-jobs.js, unattended in owner-render.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { exportJobs } from '../extension/agent/export-jobs.js';
import { ownerExports } from '../extension/agent/owner-render.js';
import { AgentError, stillSaving } from '../extension/agent/protocol.js';

const ID = 's1766457114000';
const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));

test('the guard changes with the content and with every hiding choice, and holds none of the hidden words', async () => {
  let session = { id: ID, endedAt: 5, sourceRevision: 'one', pageBlur: { enabled: true, overrides: [['names:Zelda', false]] } };
  let settings = { blur: { terms: ['Hyrule'] }, quality: 'full' }, viewer = {};
  const jobs = exportJobs({ getSession: async () => session, getSettings: async () => settings, prepare: async () => {}, exports: {},
    browser: { storage: { local: { get: async () => ({ abxViewer: viewer }) } } } });
  const first = await jobs.guard(ID, true);
  assert.ok(!/Zelda|Hyrule/.test(JSON.stringify(first)));
  const differs = async (key, change) => {
    const before = [session, settings, viewer];
    change();
    const now = await jobs.guard(ID);
    assert.notEqual(now[key], first[key]);
    [session, settings, viewer] = before;
    assert.deepEqual(await jobs.guard(ID), first);
  };
  await differs('rev', () => { session = { ...session, sourceRevision: 'two' }; });
  for (const patch of [{ chatHidden: true }, { codeHidden: true }, { pageBlur: { enabled: false } }, { screenBlur: [1] }, { blurNodes: [2] }, { trim: { from: 1, to: 2 } }]) {
    await differs('hidden', () => { session = { ...session, ...patch }; });
  }
  await differs('hidden', () => { settings = { ...settings, blur: { terms: [] } }; });
  await differs('hidden', () => { viewer = { ['exportHidden:' + ID]: [3] }; });
  settings = { ...settings, quality: 'lite' };
  assert.deepEqual(await jobs.guard(ID), first, 'another setting is not a hiding choice');
  session = { ...session, discardedAt: 9 };
  assert.equal(await jobs.guard(ID), null);
});

test('a recording still being saved is said to be, and a deleted one is gone', async () => {
  let error = stillSaving('Saving.');
  const jobs = exportJobs({ getSession: async () => undefined, getSettings: async () => ({}), prepare: async () => { throw error; }, exports: {}, browser: {} });
  assert.deepEqual(await jobs.guard(ID, true), { saving: true });
  error = new AgentError('not_found', 'x');
  assert.equal(await jobs.guard(ID, true), null);
  error = new Error('broken');
  await assert.rejects(jobs.guard(ID, true), /broken/);
});

function owner({ agent = true, consent = { enabled: true, allowExport: true }, answer, skipped = [{ tabId: 2, kind: 'page', reason: 'hidden', name: 'Private page' }] } = {}) {
  const runtime = { id: 'test', getURL: p => 'extension://' + p };
  const log = [], store = { abxExportJobs: [] };
  let api, tabId = 0;
  const review = { id: ID, revision: 'r', endedAt: 5, lanes: [{ tabId: 1, kind: 'page' }], skipped };
  const browser = { runtime, storage: { local: { get: async () => store } }, tabs: {
    async create({ url, active }) {
      assert.equal(active, false);
      const id = ++tabId, token = new URL(url.replace('extension://', 'https://x/')).searchParams.get('owner');
      log.push('open');
      setTimeout(() => {
        const sender = { id: 'test', frameId: 0, url: url.replace('extension://', 'https://x/').replace('https://x/', 'extension://'), tab: { id } };
        const say = (m, later) => { let r; api.message({ token, ...m }, sender, later || (x => { r = x; })); return r; };
        answer(say, { store, review, log });
      }, 5);
      return { id };
    },
    async remove() { log.push('close'); },
  } };
  api = ownerExports({ browser, agentBrowser: async () => agent, settings: async () => consent, getSession: async () => ({ id: ID, endedAt: 5, sourceRevision: 'r' }), media: { stops: () => 0 },
    cancelExport: async id => { log.push('cancel ' + id); store.abxExportJobs = [{ id, status: 'cancelled' }]; }, dismissExport: async id => { log.push('dismiss ' + id); },
    limits: { pollMs: 5, claimMs: 2000 } });
  return { api, log, store };
}
const studio = (say, { store, review }) => {
  const claim = say({ ownerClean: 'claim' });
  if (claim.phase === 'plan') say({ ownerClean: 'plan', review });
  else if (claim.phase === 'run') {
    store.abxExportJobs = [{ id: 'job1', status: 'done', where: '/work/a.zip', bytes: 7, lanes: [{ kind: 'page' }] }];
    say({ ownerClean: 'started', job: 'job1' });
  }
};

test('a per-tab job needs no approval page, keeps nothing for a Retry, and names left-out tabs only by number', async () => {
  const { api, log } = owner({ answer: studio });
  const run = api.unattended(ID, { fps: 15 });
  assert.throws(() => api.unattended(ID), { code: 'conflict' });
  const result = await run.finished;
  assert.deepEqual(run.plan().lanes, [{ tabId: 1, kind: 'page' }]);
  assert.deepEqual(result.zip, { path: '/work/a.zip', bytes: 7 });
  assert.deepEqual(run.plan().skipped, [{ tabId: 2, kind: 'page', reason: 'hidden' }]);
  assert.deepEqual(log, ['open', 'close', 'open', 'dismiss job1', 'close']);
  await api.unattended(ID).finished;
});

test('for a job that makes one file at a time Studio opens once, and again when the recording changed', async () => {
  const lanes = [];
  const answer = (say, x) => {
    const wait = () => new Promise(resolve => { x.next = resolve; assert.equal(say({ ownerClean: 'next' }, resolve), undefined); });
    if (say({ ownerClean: 'claim' }).phase !== 'lanes') return;
    say({ ownerClean: 'plan', review: { ...x.review, lanes: [{ tabId: 1, kind: 'page' }, { tabId: 3, kind: 'page' }] } });
    (async () => {
      for (let next; (next = await wait()).ok;) {
        lanes.push(next.lane);
        x.store.abxExportJobs = [{ id: 'job' + next.lane, status: next.lane === 7 ? 'failed' : 'done', where: '/work/a.zip', bytes: 7 }];
        say({ ownerClean: 'started', job: 'job' + next.lane });
      }
      x.log.push('told to stop');
    })();
  };
  const { api, log } = owner({ answer });
  for (const lane of [0, 1]) await api.unattended(ID, { lane, keep: 'r1' }).finished;
  assert.deepEqual(log, ['open', 'dismiss job0', 'dismiss job1']);
  await api.unattended(ID, { lane: 1, keep: 'r2' }).finished;
  assert.deepEqual(lanes, [0, 1, 1]);
  await tick(5);
  assert.deepEqual(log.slice(3), ['told to stop', 'close', 'open', 'dismiss job1'].sort((a, b) => log.indexOf(a, 3) - log.indexOf(b, 3)));
  await assert.rejects(api.unattended(ID, { lane: 5, keep: 'r2' }).finished, { code: 'not_found' });
  assert.equal(log.at(-1) === 'close' || log.at(-2) === 'close', true, 'a lane that fails closes it');
  await api.unattended(ID, { lane: 0, keep: 'r2' }).finished;
  await api.endUnattended();
  assert.equal(log.filter(x => x === 'open').length, log.filter(x => x === 'close').length);
});

test('a left-out terminal keeps its label, which names no page', async () => {
  const { api } = owner({ answer: studio, skipped: [{ tabId: 1000000001, kind: 'terminal', reason: 'hidden', name: 'Command output · Codex' }] });
  const run = api.unattended(ID);
  await run.finished;
  assert.deepEqual(run.plan().skipped, [{ tabId: 1000000001, kind: 'terminal', reason: 'hidden', label: 'Command output · Codex' }]);
});

test('exports turned off refuse the job before anything opens', async () => {
  const { api, log } = owner({ consent: { enabled: true, allowExport: false }, answer: studio });
  await assert.rejects(api.unattended(ID).finished, { code: 'forbidden' });
  assert.deepEqual(log, []);
  const person = owner({ agent: false, answer: studio });
  await assert.rejects(person.api.unattended(ID).finished, { code: 'forbidden' }, 'a person’s own browser always asks');
  assert.deepEqual(person.log, []);
});

test('a cancel while Studio is starting the render still ends that render', async () => {
  let run;
  const { api, log, store } = owner({ answer(say, x) {
    const claim = say({ ownerClean: 'claim' });
    if (claim.phase === 'plan') return void say({ ownerClean: 'plan', review: x.review });
    store.abxExportJobs = [{ id: 'job1', status: 'running' }];
    run.cancel();
    assert.equal(say({ ownerClean: 'started', job: 'job1' }).ok, true);
  } });
  run = api.unattended(ID);
  await assert.rejects(run.finished, { code: 'cancelled' });
  assert.ok(log.includes('cancel job1') && log.includes('dismiss job1'));
});

test('a cancel before that starts nothing', async () => {
  const { api, log } = owner({ answer() {} });
  const run = api.unattended(ID);
  await tick(20);
  run.cancel();
  await assert.rejects(run.finished);
  assert.deepEqual(log, ['open', 'close']);
});

test('one lane can be asked for alone, and a video that stopped early is not passed off as whole', async () => {
  const claims = [];
  const { api } = owner({ answer(say, x) {
    claims.push(say({ ownerClean: 'claim' }));
    if (claims.at(-1).phase === 'plan') return void say({ ownerClean: 'plan', review: x.review });
    x.store.abxExportJobs = [{ id: 'job1', status: 'done', where: '/work/a.zip', bytes: 7, partial: claims.length > 2 }];
    say({ ownerClean: 'started', job: 'job1' });
  } });
  await api.unattended(ID, { lane: 0 }).finished;
  assert.deepEqual(claims.map(c => c.lane), [0, 0]);
  await assert.rejects(api.unattended(ID, { lane: 0 }).finished, /stopped before its end/);
  await assert.rejects(api.unattended(ID, { lane: 5 }).finished, { code: 'not_found' });
});
