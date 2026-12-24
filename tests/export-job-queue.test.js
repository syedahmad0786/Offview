// Export jobs (agent/jobs.mjs): who may ask, what a killed runner leaves, and what "done" promises.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cancelJob, createJob, readJob, retryJob, runJobs, waitForJob } from '../agent/jobs.mjs';
import { lockProfile, profileFolder, readRecord, taskRoot, writeRecord } from '../agent/tasks.mjs';
import { makeZip } from '../extension/core/zip.js';
import { jobFiles } from '../agent/job-files.mjs';
import { libraryHost, lockLibrary } from '../agent/library.mjs';
import { permissionFile, permissionRecord } from '../agent/permission.mjs';

const OWNER = 'a'.repeat(64), KEY = 'b'.repeat(64);
const ID = 's1766457114000042', OTHER = 's1766457114000043', OLD = 's1766457114000';

function place(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'agent'), out = path.join(base, 'out');
  fs.mkdirSync(out);
  const before = process.env.OFFVIEW_EXPORT_DIR;
  process.env.OFFVIEW_EXPORT_DIR = out;
  t.after(() => { if (before === undefined) delete process.env.OFFVIEW_EXPORT_DIR; else process.env.OFFVIEW_EXPORT_DIR = before; });
  const folder = profileFolder(taskRoot(dir));
  const tasks = path.join(dir, 'library', 'tasks');
  const allow = yes => (yes ? fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 }) : fs.rmSync(permissionFile(dir)));
  fs.mkdirSync(tasks, { recursive: true, mode: 0o700 });
  const finished = (id, owner = OWNER) => writeRecord(path.join(tasks, id + '.json'), { v: 1, id, owner, key: KEY, state: 'saved' });
  finished(ID);
  allow(true);
  const jobs = path.join(dir, 'library', 'jobs');
  // the library is held while a job is written, so no controller process starts in these tests
  const held = async fn => {
    fs.mkdirSync(jobs, { recursive: true, mode: 0o700 });
    const unlock = lockLibrary(path.join(dir, 'library'));
    try { return await fn(); } finally { unlock(); }
  };
  const ask = (args = {}) => held(() => createJob({ dir, owner: OWNER, recording: ID, as: 'guide', ...args }));
  const read = jobId => readRecord(path.join(jobs, jobId + '.json'));
  return { base, dir, out, folder, jobs, finished, held, ask, read, allow };
}

// The recording's browser: guard() answers what the recording is now, call() what the browser makes.
function browser({ guard = () => ({ rev: 'r1', hidden: 'h1' }), call = async () => ({ markdown: '# Guide\n' }), evaluate } = {}) {
  const seen = { opened: 0, released: 0, stages: [] };
  const open = async () => {
    seen.opened++;
    return {
      key: KEY, stage: folder => seen.stages.push(folder), release: async () => { seen.released++; },
      control: {
        client: key => { assert.equal(key, KEY); return { call }; },
        evaluate: async text => text.includes('.guard(') ? guard(text) : evaluate(text),
      },
    };
  };
  return { open, seen };
}

test('only the task that owns the recording can export it, and an unknown ID answers the same', async t => {
  const p = place(t);
  p.finished(OTHER, 'c'.repeat(64));
  p.finished(OLD);
  const errors = [];
  for (const recording of [OTHER, 's1766457114999999', '../x', 'latest']) {
    errors.push(await p.ask({ recording }).then(() => null, e => [e.code, e.message]));
  }
  assert.ok(errors.every(e => e[0] === 'not_found'));
  assert.equal(new Set(errors.map(e => e[1])).size, 1);
  const { jobId, ...rest } = await p.ask({ recording: OLD });
  assert.deepEqual(rest, { recording: OLD, as: 'guide', state: 'queued' });
  for (const call of [readJob, cancelJob, waitForJob]) {
    await assert.rejects(p.held(() => call({ dir: p.dir, owner: 'c'.repeat(64), jobId })), { code: 'not_found' });
    await assert.rejects(p.held(() => call({ dir: p.dir, owner: OWNER, jobId: '../../x' })), { code: 'not_found' });
  }
  assert.equal(fs.existsSync(path.join(p.jobs, jobId + '.cancel')), false);
  await assert.rejects(p.ask({ recording: undefined }), { code: 'conflict', message: new RegExp(OLD) });
});

test('a recording the library has not confirmed is refused', async t => {
  const p = place(t);
  writeRecord(path.join(p.folder, 'active.json'), { id: 's1766457114000077', owner: OWNER, key: KEY, state: 'recording' });
  await assert.rejects(p.ask({ recording: 's1766457114000077' }), { code: 'conflict' });
});

test('formats, options and output names are checked before a job exists', async t => {
  const p = place(t);
  const out = path.join(p.base, 'new.md');
  fs.writeFileSync(path.join(p.base, 'there.md'), 'mine');
  for (const args of [{ as: 'pdf' }, { as: undefined }, { options: { fps: 30 } }, { as: 'tabs', options: { fps: 24 } }, { as: 'walkthrough', options: { zoom: 'no' } },
    { options: { other: 1 } }, { out: path.join(p.base, 'x.mp4') }, { out: path.join(p.base, 'there.md') }, { out: path.join(p.base, 'none', 'x.md') }, { out: path.join(p.dir, 'x.md') }]) {
    await assert.rejects(p.ask(args), { code: 'bad_request' }, JSON.stringify(args));
  }
  assert.deepEqual(fs.readdirSync(p.jobs).filter(n => n.endsWith('.json')), []);
  const { jobId } = await p.ask({ as: 'walkthrough', out: path.join(p.base, 'v.mp4'), options: { fps: 30, cut: 'full', zoom: false } });
  assert.deepEqual(p.read(jobId).options, { fps: 30, cut: 'full', zoom: false });
  assert.equal(p.read((await p.ask({ out })).jobId).out, fs.realpathSync(p.base) + path.sep + 'new.md');
});

test('a done job names complete private files; its record holds no key, and readers do not see the owner', async t => {
  const p = place(t);
  const { jobId } = await p.ask();
  const b = browser();
  assert.equal(await runJobs({ dir: p.dir, open: b.open }), true);
  const job = await readJob({ dir: p.dir, owner: OWNER, jobId });
  assert.equal(job.state, 'done');
  const [file] = job.result.files;
  assert.equal(fs.readFileSync(file.path, 'utf8'), '# Guide\n');
  assert.equal(file.bytes, 8);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file.path).mode & 0o777, 0o600);
  assert.ok(!('owner' in job) && !('guard' in job) && !('commit' in job));
  assert.ok(!fs.readFileSync(path.join(p.jobs, jobId + '.json'), 'utf8').includes(KEY));
  assert.deepEqual(b.seen.stages, [path.join(p.jobs, jobId + '.part'), null]);
  assert.equal(b.seen.released, 1);
  assert.equal(fs.existsSync(path.join(p.jobs, jobId + '.part')), false);
});

test('jobs run one at a time, oldest first, and one whose browser is busy waits without holding up the rest', async t => {
  const p = place(t);
  p.finished(OTHER);
  const first = await p.ask({ recording: OTHER });
  await new Promise(r => setTimeout(r, 5));
  const second = await p.ask();
  const b = browser();
  let running = 0, busy = 1;
  const order = [];
  await runJobs({ dir: p.dir, async open(id) {
    if (id === OTHER && busy-- > 0) throw Object.assign(new Error('in use'), { code: 'busy' });
    assert.equal(++running, 1);
    order.push(id);
    const r = await b.open();
    return { ...r, release: async () => { running--; } };
  } });
  assert.deepEqual(order, [ID, OTHER]);
  for (const { jobId } of [first, second]) assert.equal(p.read(jobId).state, 'done');
});

test('a second runner leaves the queue to the first', async t => {
  const p = place(t);
  await p.ask();
  const unlock = lockProfile(p.jobs);
  try { assert.equal(await runJobs({ dir: p.dir, open: () => assert.fail('opened') }), false); } finally { unlock(); }
});

test('a deleted recording fails the job, and a changed one is exported again as it is now', async t => {
  const p = place(t);
  const gone = await p.ask();
  let asked = 0;
  await runJobs({ dir: p.dir, open: browser({ guard: () => asked++ ? null : { rev: 'r', hidden: 'h' } }).open });
  assert.equal(p.read(gone.jobId).reason.code, 'recording_gone');
  const missing = await p.ask();
  await runJobs({ dir: p.dir, open: async () => { throw Object.assign(new Error('x'), { code: 'not_found' }); } });
  assert.equal(p.read(missing.jobId).reason.code, 'recording_gone');
  assert.deepEqual(fs.readdirSync(p.out), []);

  const trimmed = await p.ask();
  let rev = 1;
  await runJobs({ dir: p.dir, open: browser({ guard: () => ({ rev: 'r' + rev, hidden: 'h' }), call: async () => {
    if (rev === 1) { rev = 2; return { markdown: 'old' }; }
    return { markdown: 'new' };
  } }).open });
  const job = p.read(trimmed.jobId);
  assert.deepEqual([job.state, job.attempt, job.guard.rev], ['done', 2, 'r2']);
  assert.equal(fs.readFileSync(job.result.files[0].path, 'utf8'), 'new');

  const restless = await p.ask();
  let n = 0;
  await runJobs({ dir: p.dir, open: browser({ guard: () => ({ rev: 'r', hidden: String(n++) }) }).open });
  assert.equal(p.read(restless.jobId).reason.code, 'recording_changed');
});

test('a killed runner: the job starts again, a limited number of times', async t => {
  const p = place(t);
  const { jobId } = await p.ask();
  const file = path.join(p.jobs, jobId + '.json'), work = path.join(p.jobs, jobId + '.part');
  writeRecord(file, { ...p.read(jobId), state: 'running' });
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'guide.md'), 'half');
  await runJobs({ dir: p.dir, open: browser().open });
  assert.deepEqual([p.read(jobId).state, p.read(jobId).attempt], ['done', 2]);
  const last = await p.ask();
  writeRecord(path.join(p.jobs, last.jobId + '.json'), { ...p.read(last.jobId), state: 'running', attempt: 5, tries: 4 });
  await runJobs({ dir: p.dir, open: () => assert.fail('opened') });
  assert.deepEqual([p.read(last.jobId).state, p.read(last.jobId).reason.code], ['failed', 'interrupted']);
});

test('killed while files are put in place: complete means done, incomplete is taken away and made again', async t => {
  const p = place(t);
  const { jobId } = await p.ask();
  await runJobs({ dir: p.dir, open: browser().open });
  const done = p.read(jobId), file = path.join(p.jobs, jobId + '.json');
  const { result, endedAt, ...rest } = done;
  writeRecord(file, { ...rest, state: 'running', commit: result });
  await runJobs({ dir: p.dir, open: () => assert.fail('opened') });
  assert.equal(p.read(jobId).state, 'done');
  assert.deepEqual(p.read(jobId).result, result);

  const target = result.files[0].path;
  const beside = path.join(path.dirname(target), `.offview-${jobId}.md`);
  fs.writeFileSync(beside, 'ha');
  const missing = path.join(path.dirname(target), 'second.json');
  writeRecord(file, { ...rest, state: 'running', commit: { ...result, files: [...result.files, { path: missing, bytes: 1, sha256: '0' }] } });
  await runJobs({ dir: p.dir, open: browser().open });
  assert.deepEqual([p.read(jobId).state, p.read(jobId).attempt], ['done', 2]);
  assert.equal(fs.existsSync(beside), false);
  assert.equal(fs.readFileSync(target, 'utf8'), '# Guide\n');
});

test('a name taken meanwhile is never replaced, and nothing half-written stays', async t => {
  const p = place(t);
  const out = path.join(p.base, 'v.mp4');
  const { jobId } = await p.ask({ as: 'walkthrough', out });
  const make = async cmd => {
    assert.equal(cmd, 'media.direct');
    const work = path.join(p.jobs, jobId + '.part');
    for (const ext of ['mp4', 'json', 'md']) fs.writeFileSync(path.join(work, 'walkthrough-x.' + ext), ext === 'mp4' ? 'video' : 'see walkthrough-x.mp4');
    fs.writeFileSync(out, 'mine');
    const file = ext => ({ path: path.join(work, 'walkthrough-x.' + ext) });
    return { status: 'done', video: file('mp4'), sidecar: file('json'), sop: file('md') };
  };
  await runJobs({ dir: p.dir, open: browser({ call: make }).open });
  assert.equal(p.read(jobId).reason.code, 'write_failed');
  assert.equal(fs.readFileSync(out, 'utf8'), 'mine');
  assert.deepEqual(fs.readdirSync(p.base).sort(), ['agent', 'out', 'v.mp4']);
});

// A browser that draws the walkthrough and may have Studio's film of it too.
function films(p, { blurred = false, film, frames = 300 } = {}) {
  const asked = [], evaluated = [];
  let run;
  const b = browser({
    call: async (cmd, args) => {
      asked.push(args);
      const work = path.join(p.jobs, fs.readdirSync(p.jobs).find(f => f.endsWith('.part')), ID);
      fs.mkdirSync(work, { recursive: true });
      for (const ext of ['mp4', 'json', 'md']) fs.writeFileSync(path.join(work, 'walkthrough-x.' + ext), ext === 'mp4' ? 'drawn' : ext === 'md' ? 'see walkthrough-x.mp4' : JSON.stringify({ clips: [0, 5000, 10000, 15000].map(at => ({ lane: 1, site: 'shop.test', outFromMs: at, outToMs: at + 5000, srcFromMs: at + 1000, srcToMs: at + 6000, speed: 1 })), omitted: [{ lane: 1, outFromMs: 1000, outToMs: 6000, srcMs: 900 }], held: [{ lane: 1, outFromMs: 8000, outToMs: 9000, srcMs: 7900 }] }));
      const file = ext => ({ path: path.join(work, 'walkthrough-x.' + ext) });
      return { status: 'done', blurred, warnings: ['Kept.'], video: { ...file('mp4'), frames }, sidecar: file('json'), sop: file('md') };
    },
    evaluate: async text => {
      evaluated.push(text);
      if (text.includes('startTabs')) { run = JSON.parse('[' + text.slice(text.indexOf('(') + 1, -1) + ']')[2]; return true; }
      if (!text.includes('tabsState')) return;
      const work = path.join(p.jobs, fs.readdirSync(p.jobs).find(f => f.endsWith('.part')), ID), file = path.join(work, 'real.mp4');
      if (!film.error) fs.writeFileSync(file, 'real');
      return { ended: true, plan: null, ...(film.error ? { error: film.error } : { result: { zip: { path: file, bytes: 4 }, frames, real: 3, clips: 4, ...film } }) };
    },
  });
  return { ...b, asked, evaluated, options: () => run };
}
const walkthrough = async (p, b, ask = {}) => {
  const { jobId } = await p.ask({ as: 'walkthrough', ...ask });
  await runJobs({ dir: p.dir, open: b.open });
  const { state, result } = p.read(jobId);
  assert.equal(state, 'done');
  return { ...result, video: fs.readFileSync(result.files[0].path, 'utf8'), report: fs.readFileSync(result.files[2].path, 'utf8'), name: path.basename(result.files[0].path) };
};

test('the walkthrough shows the real video of the tabs when Studio can make it, with the same report', async t => {
  const p = place(t), b = films(p, { film: { film: { filmed: [[0, 15000]], held: [], omitted: [[16000, 20000]], gaveWay: [] } } }), made = await walkthrough(p, b);
  assert.deepEqual([made.video, made.rawPixels, made.report], ['real', true, '> The video is missing 4 seconds of page footage.\n\nsee ' + made.name]);
  assert.deepEqual(made.omitted.slice(0, 2), ['Kept.', 'The video is missing 4 seconds of page footage.']);
  assert.match(made.omitted[2], /^Real video: 3 of 4 shots show the real video of their tab\. The others show the rebuilt page/);
  assert.equal(b.options().film, true);
  const facts = JSON.parse(fs.readFileSync(made.files[1].path, 'utf8'));
  assert.deepEqual([facts.omitted, facts.held], [[{ lane: 1, outFromMs: 16000, outToMs: 20000, srcMs: 17000 }], undefined], 'what the film lacks, not what the drawn one lacked');
  const all = place(t);
  assert.match((await walkthrough(all, films(all, { film: { real: 4 } }))).omitted[1], /^Real video: every shot shows/);
});

test('without it the drawn walkthrough is there, and the answer says why', async t => {
  for (const [film, why] of [[{ error: { code: 'unavailable', message: 'No real video of the tabs fits this walkthrough.' } }, /No real video of the tabs fits/], [{ frames: 250 }, /did not have the same length/], [{ film: { filmed: [], held: [], omitted: [], gaveWay: [] } }, /No real picture of the tabs could be shown/]]) {
    const p = place(t), made = await walkthrough(p, films(p, { film }));
    assert.deepEqual([made.video, made.rawPixels], ['drawn', false]);
    assert.match(made.omitted[1], /^Real video: this film is drawn from the rebuilt pages\. .*--as tabs\. /);
    assert.match(made.omitted[1], why);
    assert.ok(!fs.readdirSync(path.dirname(made.files[0].path)).some(f => /real/.test(f)));
  }
});

test('with blur, or with a choice only the drawn one knows, Studio is never asked', async t => {
  for (const [options, blurred] of [[{ blurred: true }, true], [{ presentation: 'plain' }, false], [{ cut: 'full' }, false], [{ zoom: false }, false], [{}, true]]) {
    const p = place(t), b = films(p, { film: {}, blurred }), made = await walkthrough(p, b, { options });
    assert.equal(made.video, 'drawn', JSON.stringify(options));
    assert.ok(!b.evaluated.some(x => x.includes('startTabs')));
    assert.equal(made.omitted.length, blurred ? 1 : 2);
  }
});

test('a browser that goes away while Studio makes the film leaves the drawn walkthrough, and the film is not begun again', async t => {
  for (const gone of [false, true]) {
    const p = place(t), b = films(p, { film: {} }), begun = [];
    const { jobId } = await p.ask({ as: 'walkthrough' });
    const open = async (...args) => {
      const r = await b.open(...args), real = r.control.evaluate;
      let lost = false;
      return { ...r, control: { ...r.control, evaluate: async (text, o) => {
        if (text.includes('startTabs')) { begun.push(text); lost = gone; throw Object.assign(new Error('Browser disconnected'), { lost: true }); }
        if (lost) throw Object.assign(new Error('Browser disconnected'), { lost: true });
        return real.call(r.control, text, o);
      } } };
    };
    await runJobs({ dir: p.dir, open });
    const { state, result, attempt } = p.read(jobId);
    assert.deepEqual([state, begun.length, attempt, result.rawPixels, fs.readFileSync(result.files[0].path, 'utf8')], ['done', 1, gone ? 2 : 1, false, 'drawn']);
    assert.match(result.omitted[1], /Studio could not finish the film with the real video\.$/);
  }
});

test('the browser going away starts the job again; its own refusal fails it with the reason', async t => {
  const p = place(t);
  const lost = await p.ask();
  let tries = 0;
  await runJobs({ dir: p.dir, open: browser({ call: async () => {
    if (!tries++) throw Object.assign(new Error('The browser worker restarted before it answered.'), { code: 'unavailable', sent: true, lost: true });
    return { markdown: 'ok' };
  } }).open });
  assert.deepEqual([p.read(lost.jobId).state, p.read(lost.jobId).attempt], ['done', 2]);
  const refused = await p.ask();
  await runJobs({ dir: p.dir, open: browser({ call: async () => { throw Object.assign(new Error('Exports are off.'), { code: 'forbidden', sent: true }); } }).open });
  assert.deepEqual(p.read(refused.jobId).reason, { code: 'forbidden', note: 'Exports are off.' });
  const odd = await p.ask();
  await runJobs({ dir: p.dir, open: browser({ call: async () => { throw new Error('https://secret.example/page'); } }).open });
  assert.equal(p.read(odd.jobId).reason.code, 'export_failed');
  assert.ok(!p.read(odd.jobId).reason.note.includes('secret'));
});

test('a cancel request ends a queued and a running job; a wait that stops cancels nothing', async t => {
  const p = place(t);
  const queued = await p.ask();
  fs.writeFileSync(path.join(p.jobs, queued.jobId + '.cancel'), '');
  await runJobs({ dir: p.dir, open: () => assert.fail('opened') });
  assert.equal(p.read(queued.jobId).state, 'cancelled');
  assert.equal(fs.existsSync(path.join(p.jobs, queued.jobId + '.cancel')), false);

  const { jobId } = await p.ask({ as: 'tabs' });
  t.after(lockLibrary(path.join(p.dir, 'library')));   // stands in for the controller
  let cancelled = false;
  const b = browser({ evaluate: async text => {
    if (text.includes('startTabs')) return true;
    if (text.includes('cancelTabs')) { cancelled = true; return; }
    return cancelled ? { ended: true, error: { code: 'cancelled', message: 'x' } } : { ended: false, frac: 0.4, rendering: true, plan: { lanes: [{ tabId: 1, kind: 'page' }], skipped: [] } };
  } });
  const run = runJobs({ dir: p.dir, open: b.open });
  while (p.read(jobId).progress.frac !== 0.4) await new Promise(r => setTimeout(r, 20));
  const stop = new AbortController();
  const wait = waitForJob({ dir: p.dir, owner: OWNER, jobId }, { signal: stop.signal });
  stop.abort();
  await assert.rejects(wait, { code: 'cancelled' });
  await assert.rejects(waitForJob({ dir: p.dir, owner: OWNER, jobId }, { timeoutMs: 0 }), { code: 'timeout' });
  assert.equal(p.read(jobId).state, 'running');
  assert.equal((await cancelJob({ dir: p.dir, owner: OWNER, jobId })).state, 'cancelled');
  await run;
  assert.equal(cancelled, true);
  assert.deepEqual(fs.readdirSync(p.out), []);
});

test('a record from a newer Offview is left alone', async t => {
  const p = place(t);
  const { jobId } = await p.ask();
  writeRecord(path.join(p.jobs, jobId + '.json'), { ...p.read(jobId), v: 2 });
  await runJobs({ dir: p.dir, open: () => assert.fail('opened') });
  assert.equal(p.read(jobId).state, 'queued');
  await assert.rejects(readJob({ dir: p.dir, owner: OWNER, jobId }), { code: 'unavailable' });
});

test('a job’s files go to its work folder, and nowhere once it ended; a person’s export at the same time keeps its place', t => {
  const p = place(t);
  const work = path.join(p.base, 'work'), media = path.join(p.base, 'media');
  const before = process.env.OFFVIEW_MEDIA_DIR;
  process.env.OFFVIEW_MEDIA_DIR = media;
  t.after(() => { if (before === undefined) delete process.env.OFFVIEW_MEDIA_DIR; else process.env.OFFVIEW_MEDIA_DIR = before; });
  const files = jobFiles();
  let last;
  const host = libraryHost(p.dir, files)({ toBrowser: m => { last = m; return true; }, onReply: () => {} });
  const send = (n, name, target) => {
    const m = { type: 'file', xfer: `00000000-0000-4000-8000-00000000000${n}`, ...(target && { target }) };
    host.onBrowser({ ...m, op: 'open', recording: ID, name });
    host.onBrowser({ ...m, op: 'chunk', seq: 0, data: 'YWJj' });
    host.onBrowser({ ...m, op: 'close', bytes: 3 });
    return last.ok ? last.path : null;
  };
  files.stage(work);
  assert.ok(send(1, 'a.zip', 'job').startsWith(work));
  assert.ok(send(2, 'walkthrough-1.mp4', 'job').startsWith(work));
  assert.ok(send(3, 'mine.zip', 'exports').startsWith(p.out));
  assert.ok(send(4, 'video.mp4').startsWith(media));
  files.stage(null);
  assert.equal(send(5, 'late.zip', 'job'), null);
  host.close();
});

test('tab video asked for where a format cannot carry it is listed as left out', async t => {
  const p = place(t);
  const asked = await p.ask({ options: { withVideo: true } });
  const plain = await p.ask({ options: { withVideo: false } });
  await runJobs({ dir: p.dir, open: browser().open });
  assert.match(p.read(asked.jobId).result.omitted.join(), /Tab video/);
  assert.deepEqual(p.read(plain.jobId).result.omitted, []);
});

test('a disk without hard links still never replaces a file', async t => {
  const p = place(t);
  const free = await p.ask({ out: path.join(p.base, 'free.md') });
  const taken = await p.ask({ out: path.join(p.base, 'taken.md') });
  t.mock.method(fs, 'linkSync', (from, to) => {
    if (to.endsWith('taken.md')) fs.writeFileSync(to, 'mine');
    throw Object.assign(new Error('no links'), { code: 'EPERM' });
  });
  await runJobs({ dir: p.dir, open: browser().open });
  assert.equal(p.read(free.jobId).state, 'done');
  assert.equal(fs.readFileSync(path.join(p.base, 'free.md'), 'utf8'), '# Guide\n');
  assert.equal(p.read(taken.jobId).reason.code, 'write_failed');
  assert.equal(fs.readFileSync(path.join(p.base, 'taken.md'), 'utf8'), 'mine');
});

test('a render job keeps its own command, whatever its session key looks like', t => {
  const render = '12345678-1234-4234-8234-123456789012';
  const { status, stdout } = spawnSync(process.execPath, ['agent/offview.mjs', 'job', render, '--session-key', 'a'.repeat(32), '--dir', path.join(os.tmpdir(), 'no-offview-here')], { encoding: 'utf8' });
  assert.notEqual(status, 0);
  assert.equal(JSON.parse(stdout).error.code, 'unavailable', 'it reached the bridge client, not the export jobs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const args of [['--dir', dir, 'b'.repeat(32)], ['--wait', '--dir', dir, 'b'.repeat(32)], ['b'.repeat(32), '--dir', dir]]) {
    const r = spawnSync(process.execPath, ['agent/offview.mjs', 'job', ...args], { encoding: 'utf8' });
    assert.equal(JSON.parse(r.stdout).error.code, 'not_found', args.join(' '));
  }
});

// A browser that makes lanes: each run delivers a ZIP of index.json and one video into the work folder.
function lanes(p, plan, { fail = {}, drop = () => {}, pageBlur = 'on', asked = [], gaps = {} } = {}) {
  const made = [];
  let run;
  const b = browser({ evaluate: async text => {
    if (text.includes('startTabs')) {
      const [, jobId, options] = JSON.parse('[' + text.slice(text.indexOf('(') + 1, -1) + ']');
      run = { id: jobId.split('/')[0], lane: options.lane };
      made.push(run.lane);
      asked.push(options);
      return true;
    }
    if (text.includes('cancelTabs')) return;
    const { id, lane } = run;
    drop(lane, made);
    if (fail[lane]) return { ended: true, plan, error: { code: 'unavailable', message: fail[lane] } };
    const file = plan.lanes[lane].file || `lane-01-${plan.lanes[lane].kind === 'window' ? 'window-unblurred' : 'site-' + plan.lanes[lane].tabId}.mp4`;
    const folder = path.join(p.jobs, id + '.part', ID);
    fs.mkdirSync(folder);
    const zip = path.join(folder, 'x.zip');
    fs.writeFileSync(zip, makeZip([{ name: 'index.json', data: JSON.stringify({ format: 'offview-clean', pageBlur: typeof pageBlur === 'function' ? pageBlur(lane) : pageBlur, lanes: [{ file, lane: 1, tabId: plan.lanes[lane].tabId, ...plan.lanes[lane].row, ...(gaps[lane] && { startMs: 1000, gaps: gaps[lane] }) }] }) }, { name: file, data: 'video ' + lane }]));
    return { ended: true, plan, result: { zip: { path: zip, bytes: fs.statSync(zip).size } } };
  } });
  return { ...b, made };
}
const PLAN = { lanes: [{ tabId: 4, kind: 'page' }, { tabId: 7, kind: 'page' }, { tabId: 9, kind: 'window' }], skipped: [{ tabId: 2, kind: 'page', reason: 'hidden' }, { tabId: 7, kind: 'tab-video', reason: 'not-blurred' }] };
const lost = () => { throw Object.assign(new Error('gone'), { lost: true }); };

test('a Studio run that an earlier job gave up is waited for; the tabs export does not fail on it', async t => {
  const p = place(t), b = lanes(p, { lanes: [{ tabId: 4, kind: 'page' }], skipped: [] }), { jobId } = await p.ask({ as: 'tabs' });
  let refused = 0;
  const open = async (...args) => {
    const r = await b.open(...args), real = r.control.evaluate;
    return { ...r, control: { ...r.control, evaluate: async (text, o) => text.includes('startTabs') && refused < 2 ? (refused++, false) : real.call(r.control, text, o) } };
  };
  await runJobs({ dir: p.dir, open });
  assert.deepEqual([p.read(jobId).state, refused], ['done', 2]);
});

test('each tab becomes its own file, with one index', async t => {
  const p = place(t);
  const { jobId } = await p.ask({ as: 'tabs' });
  await runJobs({ dir: p.dir, open: lanes(p, PLAN).open });
  const { result } = p.read(jobId);
  assert.deepEqual(result.files.map(f => path.basename(f.path)), ['index.json', 'lane-01-site-4.mp4', 'lane-02-site-7.mp4', 'lane-03-window-unblurred.mp4']);
  assert.deepEqual(result.files.slice(1).map(f => fs.readFileSync(f.path, 'utf8')), ['video 0', 'video 1', 'video 2']);
  const index = JSON.parse(fs.readFileSync(result.files[0].path, 'utf8'));
  assert.deepEqual(index.lanes.map(l => [l.lane, l.file, l.tabId]), [[1, 'lane-01-site-4.mp4', 4], [2, 'lane-02-site-7.mp4', 7], [3, 'lane-03-window-unblurred.mp4', 9]]);
  assert.deepEqual(index.notIncluded.map(({ note, ...l }) => l), [{ tabId: 2, kind: 'page', reason: 'hidden' }, { tabId: 7, kind: 'tab-video', reason: 'not-blurred' }]);
  assert.match(index.notIncluded[1].note, /cannot be blurred.*--as file/);
  assert.equal(index.rawPixels, true, 'also when only a later file has real pixels');
  assert.deepEqual([result.rawPixels, result.omitted, result.failed], [true, ['Tab 2: hidden', 'Real video of tab 7: ' + index.notIncluded[1].note], undefined]);
  assert.equal(fs.existsSync(path.join(p.jobs, jobId + '.part')), false);
});

test('the answer names the film of the whole task first, the one without the waits when there is one', async t => {
  const film = (file, row) => ({ tabId: null, kind: 'task', file, row: { kind: 'task', ...row } });
  const short = film('task.mp4', { part: 'short', videoMs: 41900, uncut: 'task-full.mp4', parts: [{ fromMs: 0, toMs: 20000, videoMs: 0 }] });
  const agent = film('agent-01-trains.mp4', { part: 'agent', videoMs: 20000 });
  for (const [films, note] of [[[short, film('task-full.mp4', { part: 'whole', videoMs: 140000 }), agent], 'Watch this one first: the whole task in 0:42, without the waits. task-full.mp4 has every second.'],
    [[film('task.mp4', { part: 'whole', videoMs: 61000 }), agent], 'Watch this one first: the whole task in 1:01.'], [[], null]]) {
    const p = place(t), { jobId } = await p.ask({ as: 'tabs' });
    await runJobs({ dir: p.dir, open: lanes(p, { lanes: [{ tabId: 4, kind: 'page' }, ...films], skipped: [] }).open });
    const { result, state } = p.read(jobId);
    assert.equal(state, 'done');
    if (!note) { assert.equal(result.watch, undefined); continue; }
    assert.equal(Object.keys(result)[0], 'watch', 'before everything else');
    assert.equal(result.watch.note, note);
    assert.ok(result.files.some(f => f.path === result.watch.path) && path.basename(result.watch.path) === 'task.mp4');
  }
});

test('the answer promises no uncut film that could not be made', async t => {
  const row = { kind: 'task', part: 'short', videoMs: 30000, uncut: 'task-full.mp4', parts: [{ fromMs: 0, toMs: 20000, videoMs: 0 }] };
  const plan = { lanes: [{ tabId: null, kind: 'task', file: 'task.mp4', row }, { tabId: null, kind: 'task', file: 'task-full.mp4', row: { kind: 'task', part: 'whole', videoMs: 90000 } }], skipped: [] };
  const p = place(t), { jobId } = await p.ask({ as: 'tabs' });
  await runJobs({ dir: p.dir, open: lanes(p, plan, { fail: { 1: 'It could not be drawn.' } }).open });
  const { result, state } = p.read(jobId);
  assert.equal(state, 'incomplete');
  assert.equal(result.watch.note, 'Watch this one first: the whole task in 0:30, without the waits.');
  assert.equal(result.failed[0].file, 'task-full.mp4');
});

test('a terminal that was left out is named by whose commands it shows', async t => {
  const p = place(t), plan = { lanes: [{ tabId: 4, kind: 'page' }], skipped: [{ tabId: 1000000001, kind: 'terminal', reason: 'hidden', label: 'Command output · Codex' }] };
  const { jobId } = await p.ask({ as: 'tabs' });
  await runJobs({ dir: p.dir, open: lanes(p, plan).open });
  assert.deepEqual(p.read(jobId).result.omitted, ['Command output · Codex: hidden']);
});

test('a no at install stops exports at once, also in a library that is already open', async t => {
  const p = place(t);
  const waiting = (await p.ask()).jobId;
  p.allow(false);
  await assert.rejects(p.ask(), { code: 'forbidden' });
  const idle = browser();
  await runJobs({ dir: p.dir, open: idle.open });
  assert.deepEqual([p.read(waiting).state, p.read(waiting).reason.code, idle.seen.opened], ['failed', 'forbidden', 0]);
  p.allow(true);
  const running = (await p.ask()).jobId;
  const b = browser({ call: async () => { p.allow(false); return { markdown: '# Guide\n' }; } });
  await runJobs({ dir: p.dir, open: b.open });
  assert.deepEqual([p.read(running).state, p.read(running).reason.code], ['failed', 'forbidden']);
  assert.deepEqual(fs.readdirSync(p.out, { recursive: true }), [], 'nothing was written');

  // the no comes while a file is being copied: it never gets its name
  p.allow(true);
  const copying = (await p.ask()).jobId, named = [];
  let copied = false;
  const sync = t.mock.method(fs, 'fsyncSync', () => {
    if (fs.readdirSync(p.out, { recursive: true }).some(f => f.includes('.offview-' + copying))) { copied = true; fs.rmSync(permissionFile(p.dir), { force: true }); }
  });
  const seen = t.mock.method(fs, 'linkSync', (from, to) => { named.push(to); });
  await runJobs({ dir: p.dir, open: browser().open });
  sync.mock.restore();
  seen.mock.restore();
  assert.deepEqual([p.read(copying).state, p.read(copying).reason.code, named, copied], ['failed', 'forbidden', [], true]);

  // the no comes right after it got its name
  p.allow(true);
  const placing = (await p.ask()).jobId;
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (...args) => { link(...args); p.allow(false); });
  await runJobs({ dir: p.dir, open: browser().open });
  assert.deepEqual([p.read(placing).state, p.read(placing).reason.code], ['failed', 'forbidden']);
  assert.deepEqual(fs.readdirSync(p.out, { recursive: true }).filter(f => f.endsWith('.md')), [], 'and what was already there is taken back');
});

test('an answer from before the question named videos without blur gives blurred files', async t => {
  const p = place(t);
  fs.writeFileSync(permissionFile(p.dir), JSON.stringify({ v: 1, agentBrowser: true }), { mode: 0o600 });
  const { jobId } = await p.ask({ as: 'tabs' }), asked = [];
  await runJobs({ dir: p.dir, open: lanes(p, PLAN, { asked }).open });
  assert.deepEqual([p.read(jobId).state, p.read(jobId).result.blurred, p.read(jobId).result.tellPerson], ['done', true, undefined]);
  assert.ok(asked.length === 3 && asked.every(options => options.blurred === true && !options.unblurred));
  assert.ok((await p.ask({ as: 'file' })).jobId, 'the complete original was named in every question');
});

test('exports are not blurred unless asked, and every one says what it is', async t => {
  const p = place(t);
  for (const as of ['tabs', 'walkthrough', 'html', 'guide', 'skill', 'file']) {
    assert.deepEqual(p.read((await p.ask({ as, options: { unblurred: true } })).jobId).options, as === 'file' ? {} : { unblurred: true });
    if (as !== 'file') assert.deepEqual(p.read((await p.ask({ as, options: { blurred: true } })).jobId).options, { blurred: true });
  }
  await assert.rejects(p.ask({ as: 'file', options: { blurred: true } }), { code: 'bad_request', message: /never blurred/ });
  await assert.rejects(p.ask({ as: 'tabs', options: { blurred: true, unblurred: true } }), { code: 'bad_request', message: /not both/ });
  await assert.rejects(p.ask({ as: 'tabs', options: { blurred: 'yes' } }), { code: 'bad_request' });

  const q = place(t), out = name => path.join(q.base, name);
  const make = async (ask, options) => { const { jobId } = await q.ask({ as: 'tabs', ...ask }); await runJobs({ dir: q.dir, open: lanes(q, PLAN, options).open }); return q.read(jobId).result; };
  const folder = result => path.basename(path.dirname(result.files[0].path));
  const open = await make({ out: out('film') }, { pageBlur: 'off' });
  assert.deepEqual([open.blurred, open.tellPerson, folder(open)], [false, 'Names and emails are visible in these files. For a covered version, export again with --blurred.', 'film-unblurred']);
  const covered = await make({ out: out('film'), options: { blurred: true } }).catch(e => e);
  assert.equal(covered.message, 'The output already exists.', 'either name is taken');
  const other = await make({ out: out('covered'), options: { blurred: true } });
  assert.deepEqual([other.blurred, other.tellPerson, folder(other)], [true, undefined, 'covered']);
  assert.match(folder(await make({}, { pageBlur: 'off' })), /^tabs-unblurred-/);
  // one file that is not blurred is enough
  assert.equal((await make({}, { pageBlur: lane => (lane ? 'on' : 'off') })).blurred, false);
});

test('an interrupted job goes on with the first file that is missing', async t => {
  const p = place(t);
  const { jobId } = await p.ask({ as: 'tabs' });
  let breaks = 1;
  const b = lanes(p, PLAN, { drop: lane => { if (lane === 1 && breaks-- > 0) lost(); } });
  await runJobs({ dir: p.dir, open: b.open });
  assert.deepEqual(b.made, [0, 1, 1, 2]);
  assert.deepEqual([p.read(jobId).state, p.read(jobId).attempt], ['done', 2]);
});

test('a killed runner keeps finished files, but not one that no longer matches', async t => {
  const p = place(t);
  const { jobId } = await p.ask({ as: 'tabs' });
  const stop = new AbortController();
  await runJobs({ dir: p.dir, signal: stop.signal, open: lanes(p, PLAN, { drop: lane => { if (lane === 2) { stop.abort(); lost(); } } }).open });
  const file = path.join(p.jobs, jobId + '.json'), record = p.read(jobId);
  assert.deepEqual(record.parts.files.map(f => f.lane), [0, 1]);
  writeRecord(file, { ...record, state: 'running' });
  fs.writeFileSync(path.join(p.jobs, jobId + '.part', 'lane-01-site-4.mp4'), 'torn');
  const b = lanes(p, PLAN);
  await runJobs({ dir: p.dir, open: b.open });
  assert.deepEqual(b.made, [0, 2]);
  assert.equal(p.read(jobId).state, 'done');
});

test('restarts that keep finishing files are not counted against the job; ones that finish nothing are', async t => {
  const p = place(t);
  const plan = { lanes: Array.from({ length: 8 }, (_, i) => ({ tabId: i, kind: 'page' })), skipped: [] };
  const long = await p.ask({ as: 'tabs' });
  const seen = new Set();
  await runJobs({ dir: p.dir, open: lanes(p, plan, { drop: lane => { if (!seen.has(lane)) { seen.add(lane); lost(); } } }).open });
  assert.deepEqual([p.read(long.jobId).state, p.read(long.jobId).attempt], ['done', 9]);
  const stuck = await p.ask({ as: 'tabs' });
  await runJobs({ dir: p.dir, open: lanes(p, plan, { drop: lane => { if (lane === 1) lost(); } }).open });
  assert.equal(p.read(stuck.jobId).reason.code, 'interrupted');
});

test('a per-tab export of many hours says so while it runs, and a short one does not', async t => {
  for (const [ms, said] of [[24 * 3600000, /^Rendering file 1 of 2 \(about 24 hours of video in all.*--as file/], [60000, /^Rendering file 1 of 2$/]]) {
    const p = place(t), { jobId } = await p.ask({ as: 'tabs' }), texts = [];
    const plan = { ms, lanes: [{ tabId: 1, kind: 'page' }, { tabId: 2, kind: 'page' }], skipped: [] }, b = lanes(p, plan);
    const open = async () => {
      const r = await b.open(), { evaluate } = r.control;
      let asked = 0;
      r.control.evaluate = async text => {
        texts.push(p.read(jobId).progress.text);
        return text.includes('.tabsState(') && !asked++ ? { ended: false, frac: .5, rendering: true, plan } : evaluate(text);
      };
      return r;
    };
    await runJobs({ dir: p.dir, open });
    assert.equal(p.read(jobId).state, 'done');
    assert.ok(texts.some(text => said.test(text)), JSON.stringify([...new Set(texts)]));
  }
});

test('files made before the recording changed are made again', async t => {
  const p = place(t);
  const { jobId } = await p.ask({ as: 'tabs' });
  let rev = 1;
  const b = lanes(p, PLAN, { drop: (lane, made) => { if (made.length === 2) { rev = 2; lost(); } } });
  const open = async () => {
    const r = await b.open();
    const { evaluate } = r.control;
    r.control.evaluate = text => text.includes('.guard(') ? { rev: 'r' + rev, hidden: 'h' } : evaluate(text);
    return r;
  };
  await runJobs({ dir: p.dir, open });
  assert.deepEqual(b.made, [0, 1, 0, 1, 2]);
  assert.equal(p.read(jobId).state, 'done');
});

test('a file with a moment that could not be drawn is there, and the job says which moment', async t => {
  const p = place(t), { jobId } = await p.ask({ as: 'tabs' });
  const gaps = { 1: [{ missing: 'pictures', startMs: 1000, endMs: 1500 }, { missing: 'page', startMs: 4000, endMs: 5600 }] };
  await runJobs({ dir: p.dir, open: lanes(p, { ...PLAN, skipped: [] }, { gaps }).open });
  const { state, result } = p.read(jobId);
  assert.deepEqual([state, result.files.length], ['done', 4]);
  const hole = 'In lane-02-site-7.mp4 the page could not be drawn from second 3.0 to 4.6. The video shows a note there.';
  assert.deepEqual([result.omitted, result.blurred, result.tellPerson], [[hole], true, hole]);
  const { jobId: open } = await p.ask({ as: 'tabs' });
  await runJobs({ dir: p.dir, open: lanes(p, { ...PLAN, skipped: [] }, { pageBlur: 'off', gaps: { 0: Array(5).fill(gaps[1][1]) } }).open });
  const visible = p.read(open).result;
  assert.equal(visible.omitted.length, 5);
  assert.match(visible.tellPerson, /^Names and emails are visible in these files\..* In lane-01-site-4\.mp4 .* 2 more such moments are named in the result\.$/);
});

test('a file that cannot be made is named first, tried again, and can be made later beside the others', async t => {
  const p = place(t);
  const why = 'A page could not be drawn.', { jobId } = await p.ask({ as: 'tabs' });
  const plan = { ...PLAN, lanes: PLAN.lanes.map((lane, i) => ({ ...lane, file: ['lane-01-site-4.mp4', 'lane-02-site-7.mp4', 'lane-03-window-unblurred.mp4'][i] })) };
  const first = lanes(p, plan, { fail: { 1: why } });
  await runJobs({ dir: p.dir, open: first.open });
  assert.deepEqual(first.made, [0, 1, 2, 1], 'it gets a second chance at the end');
  const target = { dir: p.dir, owner: OWNER, jobId };
  const job = await p.held(() => readJob(target));
  assert.equal(job.state, 'incomplete');
  assert.equal(Object.keys(job)[0], 'missing');
  assert.equal(job.missing, `1 of 3 files are missing: lane-02-site-7.mp4 (tab 7: ${why}). The others are in place. To make only the missing ones: offview job ${jobId} --retry`);
  const folder = path.dirname(job.result.files[0].path), read = () => JSON.parse(fs.readFileSync(path.join(folder, 'index.json'), 'utf8'));
  assert.deepEqual(read().failed, [{ file: 'lane-02-site-7.mp4', lane: 1, tabId: 7, reason: why }]);
  assert.deepEqual(read().lanes.map(l => l.lane), [1, 3]);

  await assert.rejects(p.held(() => retryJob({ ...target, owner: 'c'.repeat(64) })), { code: 'not_found' });
  const untouched = fs.statSync(path.join(folder, 'lane-01-site-4.mp4')).ino;
  // another failure, and one that ends early, leave what is there
  assert.equal((await p.held(() => retryJob(target))).state, 'queued');
  await runJobs({ dir: p.dir, open: lanes(p, plan, { fail: { 1: why } }).open });
  assert.equal(p.read(jobId).state, 'incomplete');
  await p.held(() => retryJob(target));
  await runJobs({ dir: p.dir, open: browser({ guard: () => ({ rev: 'other', hidden: 'h1' }) }).open });
  assert.deepEqual([p.read(jobId).state, p.read(jobId).reason.code, read().lanes.length], ['incomplete', 'recording_changed', 2]);

  await p.held(() => retryJob(target));
  const last = lanes(p, plan);
  await runJobs({ dir: p.dir, open: last.open });
  assert.deepEqual(last.made, [1], 'only the missing file is made');
  const done = await p.held(() => readJob(target));
  assert.deepEqual([done.state, done.missing, done.result.failed, read().failed], ['done', undefined, undefined, undefined]);
  assert.deepEqual(done.result.files.map(f => path.basename(f.path)), ['index.json', 'lane-01-site-4.mp4', 'lane-02-site-7.mp4', 'lane-03-window-unblurred.mp4']);
  assert.deepEqual(read().lanes.map(l => [l.lane, l.file]), [[1, 'lane-01-site-4.mp4'], [2, 'lane-02-site-7.mp4'], [3, 'lane-03-window-unblurred.mp4']]);
  assert.equal(fs.statSync(path.join(folder, 'lane-01-site-4.mp4')).ino, untouched);
  assert.deepEqual(fs.readdirSync(folder).sort(), ['index.json', 'lane-01-site-4.mp4', 'lane-02-site-7.mp4', 'lane-03-window-unblurred.mp4']);
  await assert.rejects(p.held(() => retryJob(target)), { code: 'conflict', message: 'This job has no missing files.' });
});

test('a runner killed while files are put in place never makes a missing file look made', async t => {
  const p = place(t), { jobId } = await p.ask({ as: 'tabs' }), target = { dir: p.dir, owner: OWNER, jobId };
  const file = path.join(p.jobs, jobId + '.json'), idle = () => assert.fail('nothing is left to make');
  await runJobs({ dir: p.dir, open: lanes(p, PLAN, { fail: { 1: 'No.' } }).open });
  const folder = path.dirname(p.read(jobId).result.files[0].path), names = () => fs.readdirSync(folder).sort();
  // killed after the last file was in place, before the job was marked as ended
  const { result, endedAt, ...rest } = p.read(jobId);
  writeRecord(file, { ...rest, state: 'running', commit: result });
  await runJobs({ dir: p.dir, open: idle });
  let job = await p.held(() => readJob(target));
  assert.deepEqual([job.state, /lane-02/.test(job.missing)], ['incomplete', true]);

  // killed during another try, with the new video in place and the index not yet replaced
  await p.held(() => retryJob(target));
  const rename = fs.renameSync, killed = new Error('killed');
  t.mock.method(fs, 'renameSync', (from, to) => { if (to === path.join(folder, 'index.json')) { fs.copyFileSync(file, file + '.at'); throw killed; } rename(from, to); });
  await runJobs({ dir: p.dir, open: lanes(p, PLAN).open });
  t.mock.restoreAll();
  const late = path.join(folder, 'lane-02-site-7.mp4'), { ino } = fs.statSync(late);
  fs.renameSync(file + '.at', file);
  assert.equal(p.read(jobId).state, 'running');
  const again = lanes(p, PLAN);
  await runJobs({ dir: p.dir, open: again.open });
  job = await p.held(() => readJob(target));
  assert.deepEqual([job.state, job.missing, names().length, fs.statSync(late).ino], ['done', undefined, 4, ino], 'the video that was in place stays');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder, 'index.json'), 'utf8')).lanes.map(l => l.lane), [1, 2, 3]);
});

test('the files of two plans never go together', async t => {
  const p = place(t), { jobId } = await p.ask({ as: 'tabs' }), target = { dir: p.dir, owner: OWNER, jobId };
  await runJobs({ dir: p.dir, open: lanes(p, PLAN, { fail: { 1: 'No.' } }).open });
  const files = p.read(jobId).result.files.map(f => f.path), folder = path.dirname(files[0]), read = () => files.map(f => fs.readFileSync(f, 'utf8')), before = read();
  const [a, b, c] = PLAN.lanes, now = lanes(p, { ...PLAN, lanes: [b, a, c] });
  await p.held(() => retryJob(target));
  await runJobs({ dir: p.dir, open: now.open });
  assert.deepEqual([p.read(jobId).state, p.read(jobId).reason.code, read(), fs.readdirSync(folder).length], ['incomplete', 'recording_changed', before, 3]);

  // a first export starts again with the new plan instead
  const other = await p.ask({ as: 'tabs' });
  let runs = 0;
  await runJobs({ dir: p.dir, open: () => (runs++ ? now : lanes(p, PLAN, { drop: lane => { if (lane === 1) lost(); } })).open() });
  assert.equal(p.read(other.jobId).state, 'done');
  assert.deepEqual(JSON.parse(fs.readFileSync(p.read(other.jobId).result.files[0].path, 'utf8')).lanes.map(l => l.tabId), [7, 4, 9]);
});

test('another try leaves every file in the folder as it is, and names what is missing there now', async t => {
  const p = place(t), { linkSync: link } = fs, index = 'index.json', first = 'lane-01-site-4.mp4', late = 'lane-02-site-7.mp4', last = 'lane-03-window-unblurred.mp4';
  const plan = { ...PLAN, lanes: PLAN.lanes.map((lane, i) => ({ ...lane, file: [first, late, last][i] })) };
  const begin = async () => {
    const { jobId } = await p.ask({ as: 'tabs' }), target = { dir: p.dir, owner: OWNER, jobId };
    await runJobs({ dir: p.dir, open: lanes(p, plan, { fail: { 1: 'No.' } }).open });
    const folder = path.dirname(p.read(jobId).result.files[0].path), at = name => path.join(folder, name);
    const again = async options => { await p.held(() => retryJob(target)); const b = lanes(p, plan, options); await runJobs({ dir: p.dir, open: b.open }); t.mock.restoreAll(); return { made: b.made, ...await p.held(() => readJob(target)) }; };
    return { target, at, again, names: () => fs.readdirSync(folder).sort(), read: name => fs.readFileSync(at(name), 'utf8') };
  };
  const lacks = job => job.result.failed?.map(f => [f.file, f.reason]), named = job => job.result.files.map(f => path.basename(f.path));

  // a good file is moved away while the retry fails, and is made again by the next one
  let r = await begin();
  let job = await r.again({ fail: { 1: 'No.' }, drop: () => { if (fs.existsSync(r.at(first))) fs.renameSync(r.at(first), r.at('mine.mp4')); } });
  assert.deepEqual([job.state, lacks(job), named(job)], ['incomplete', [[first, 'It is not in the folder any more.'], [late, 'No.']], [index, last]]);
  assert.match(job.missing, /^2 of 3 files are missing: lane-01-site-4\.mp4 \(tab 4: It is not/);
  job = await r.again();
  assert.deepEqual([job.state, job.made, r.names(), JSON.parse(r.read(index)).lanes.length], ['done', [0, 1], [index, first, late, last, 'mine.mp4'], 3]);

  // the index is edited while the missing file is made: both stay
  r = await begin();
  job = await r.again({ drop: () => fs.writeFileSync(r.at(index), '{"mine":1}') });
  assert.deepEqual([job.state, job.reason.code, lacks(job), named(job), r.read(index)], ['incomplete', 'conflict', undefined, [index, first, late, last], '{"mine":1}']);
  assert.match(job.missing, /the index may not list them all/);
  await assert.rejects(p.held(() => retryJob(r.target)), { code: 'conflict' });

  // the new video is replaced by an edited copy right after it is put in place
  r = await begin();
  t.mock.method(fs, 'linkSync', (from, to) => { link(from, to); if (to === r.at(late)) { fs.rmSync(to); fs.writeFileSync(to, 'edited'); } });
  job = await r.again();
  assert.deepEqual([job.state, job.result.changed, r.read(late), r.names()], ['incomplete', [late], 'edited', [index, first, late, last]]);
  assert.equal(job.missing, 'Changed after the export, and left as they are: ' + late);

  // a good file was cut short: it is named, and neither replaced nor made again
  r = await begin();
  job = await r.again({ drop: () => fs.truncateSync(r.at(first)) });
  assert.deepEqual([job.state, lacks(job), job.result.changed, named(job), r.read(first)], ['incomplete', undefined, [first], [index, first, late, last], '']);
  job = await r.again();
  assert.deepEqual([job.state, job.made, job.result.changed], ['incomplete', [], [first]]);

  // another file of the same size: what is said of it is what was looked at
  r = await begin();
  job = await r.again({ drop: () => fs.writeFileSync(r.at(first), 'v1deo 0') });
  assert.deepEqual([job.state, r.read(first), job.result.files[1]], ['done', 'v1deo 0', { path: r.at(first), bytes: 7 }]);

  // a folder stands under the missing name
  r = await begin();
  fs.mkdirSync(r.at(late));
  job = await r.again();
  assert.deepEqual([job.state, lacks(job), r.names()], ['incomplete', [[late, 'It is not in the folder any more.']], [index, first, late, last]]);

  // the person says no in the moment the index is written: the files stay, and the job says why it ended
  r = await begin();
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => { rename(from, to); if (to === r.at(index)) fs.rmSync(permissionFile(p.dir)); });
  await p.held(() => retryJob(r.target));
  await runJobs({ dir: p.dir, open: lanes(p, plan).open });
  t.mock.restoreAll();
  fs.writeFileSync(permissionFile(p.dir), permissionRecord(), { mode: 0o600 });
  job = await p.held(() => readJob(r.target));
  assert.deepEqual([job.state, job.reason?.code, lacks(job), r.names()], ['incomplete', 'forbidden', undefined, [index, first, late, last]]);

  // a file the person put under the missing name counts as there, also when the retry fails
  r = await begin();
  fs.writeFileSync(r.at(late), 'theirs');
  job = await r.again({ fail: { 1: 'No.' } });
  assert.deepEqual([job.state, lacks(job), named(job), r.read(late)], ['incomplete', undefined, [index, first, late, last], 'theirs']);

  // the same when it is made
  r = await begin();
  fs.writeFileSync(r.at(late), 'theirs');
  job = await r.again();
  assert.deepEqual([job.state, job.made, job.result.changed, r.read(late), r.names()], ['incomplete', [1], [late], 'theirs', [index, first, late, last]]);
});

test('a retry is refused without the index it completes, and an export without any file fails', async t => {
  const p = place(t);
  const { jobId } = await p.ask({ as: 'tabs' });
  await runJobs({ dir: p.dir, open: lanes(p, PLAN, { fail: { 0: 'No.' } }).open });
  fs.rmSync(p.read(jobId).result.files[0].path);
  await assert.rejects(p.held(() => retryJob({ dir: p.dir, owner: OWNER, jobId })), { code: 'conflict', message: /changed or moved/ });
  const none = await p.ask({ as: 'tabs' });
  await runJobs({ dir: p.dir, open: lanes(p, PLAN, { fail: { 0: 'No.', 1: 'No.', 2: 'No.' } }).open });
  assert.deepEqual([p.read(none.jobId).state, p.read(none.jobId).reason], ['failed', { code: 'unavailable', note: 'No.' }]);
});

test('a file outside the job’s own folder is neither read nor removed', async t => {
  const p = place(t);
  const downloads = path.join(p.base, 'Downloads');
  fs.mkdirSync(downloads);
  fs.writeFileSync(path.join(downloads, 'mine.txt'), 'mine');
  const zip = path.join(downloads, 'x.zip');
  fs.writeFileSync(zip, makeZip([{ name: 'index.json', data: '{}' }]));
  const { jobId } = await p.ask({ as: 'tabs' });
  const b = browser({ evaluate: async text => text.includes('startTabs') || { ended: true, plan: PLAN, result: { zip: { path: zip, bytes: fs.statSync(zip).size } } } });
  await runJobs({ dir: p.dir, open: b.open });
  assert.equal(p.read(jobId).state, 'failed');
  assert.deepEqual(fs.readdirSync(downloads).sort(), ['mine.txt', 'x.zip']);
});

test('an export asked for while Stop is still saving waits for the library copy', async t => {
  const p = place(t);
  const id = 's1766457114000088', active = path.join(p.folder, 'active.json');
  writeRecord(active, { id, owner: OWNER, key: KEY, state: 'saving' });
  const { jobId } = await p.ask({ recording: id });
  const b = browser();
  const run = runJobs({ dir: p.dir, open: b.open });
  while (p.read(jobId).progress.text !== 'Waiting for the recording to be saved') await new Promise(r => setTimeout(r, 20));
  assert.equal(b.seen.opened, 0);
  p.finished(id);
  await run;
  assert.equal(p.read(jobId).state, 'done');
});
