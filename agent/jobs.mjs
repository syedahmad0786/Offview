// Export jobs: one queue per account, one export at a time. A job is a private file in
// library/jobs, so any shell can read or cancel it, and it outlives the command, the agent's browser and the runner.
// Commands create jobs, read them and leave cancel requests; only the runner inside the library controller (agent/library.mjs) changes them.
// A finished file is made in a private work folder first. It is put in place only after the recording was checked
// again, and "done" is written only after every file is on disk.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ERROR_CODES } from '../extension/agent/protocol.js';
import { OffviewError } from './client.mjs';
import { createPrivate, preparePrivateFile } from './files.mjs';
import { laneNumber } from '../extension/core/clean-export.js';
import { filmFacts, realSentence, realShots } from './film-facts.mjs';
import { BROKE, SLOW, filmPace, filmRoom } from './film-time.mjs';
import { packFile, wakeJobs } from './library.mjs';
import { agentDir } from './paths.mjs';
import { agentPermission, requirePermission } from './permission.mjs';
import { activeTasks, lockProfile, privateDir, readRecord, taskRoot, writeRecord } from './tasks.mjs';

const EXTENSION = { walkthrough: '.mp4', html: '.html', guide: '.md', file: '.offview' };
const FILE_NAME = { walkthrough: 'walkthrough', html: 'recording', guide: 'guide', file: 'recording' };
export const EXPORT_KINDS = ['tabs', 'walkthrough', 'html', 'guide', 'skill', 'file'];
const OPTIONS = {
  fps: { kinds: ['tabs', 'walkthrough'], ok: v => v === 15 || v === 30, hint: 'Use 15 or 30 frames per second.' },
  cut: { kinds: ['walkthrough'], ok: v => v === 'walkthrough' || v === 'full', hint: 'Use walkthrough or full.' },
  zoom: { kinds: ['walkthrough'], ok: v => typeof v === 'boolean', hint: 'Use true or false.' },
  presentation: { kinds: ['walkthrough'], ok: v => v === 'plain' || v === 'guided', hint: 'Use plain or guided.' },
};
const RECORDING = /^s\d{13}(\d{3})?$/;
const JOB = /^[a-f0-9]{32}$/;
const VERSION = 1;
const MAX_TRIES = 5;   // restarts in a row that finished no file, and changes of the recording
const BUSY_RETRY_MS = 2000;
const GUARD_MS = 2000;
const SETTLE_MS = 90000;
const DIRECT_MS = 10 * 60000;
// incomplete: some of the files could not be made. The others are in place, and retryJob makes only the missing ones.
const ended = record => ['done', 'incomplete', 'failed', 'cancelled'].includes(record.state);
const jobFile = (root, id) => path.join(root, id + '.json');
const cancelFile = (root, id) => path.join(root, id + '.cancel');
const workFolder = (root, id) => path.join(root, id + '.part');

function jobsRoot(dir) {
  return privateDir(path.join(privateDir(path.join(privateDir(path.resolve(dir)), 'library')), 'jobs'));
}

function readJobFile(file) {
  const record = readRecord(file);
  if (record && (record.v ?? 1) > VERSION) throw new OffviewError('unavailable', 'This job was made by a newer Offview.', 'Update Offview and try again.');
  return record;
}

// The recordings of this account's agents: a task file in the library means its copy is confirmed; anything else is
// still with the browser that made it.
function recordings(dir) {
  const found = new Map();
  for (const { task } of activeTasks(taskRoot(dir))) if (RECORDING.test(task.id)) found.set(task.id, { task, unsaved: true });
  const saved = path.join(path.resolve(dir), 'library', 'tasks');
  for (const name of fs.existsSync(saved) ? fs.readdirSync(saved) : []) {
    const task = name.endsWith('.json') && RECORDING.test(name.slice(0, -5)) && readRecord(path.join(saved, name));
    if (task?.state === 'saved') found.set(task.id, { task });
  }
  return found;
}

function ownRecording(dir, owner, id) {
  const all = recordings(dir);
  if (id === undefined || id === null) {
    const mine = [...all.values()].filter(({ task, unsaved }) => task.owner === owner && !unsaved);
    if (mine.length > 1) throw new OffviewError('conflict', 'More than one recording is yours: ' + mine.map(x => x.task.id).join(', ') + '.', 'Name the recording to export.');
    if (mine.length) return mine[0].task;
  }
  const found = typeof id === 'string' && RECORDING.test(id) ? all.get(id) : null;
  if (!found || found.task.owner !== owner) {
    throw new OffviewError('not_found', 'No finished recording with that ID belongs to this task.', 'Use the task that started the recording, or set OFFVIEW_TASK_TOKEN.');
  }
  // Stop can answer "saving" for a long recording: the job waits for the library's copy
  if (found.unsaved && found.task.state !== 'saving') throw new OffviewError('conflict', 'This recording is not in the library yet.', 'Stop it first, or run status if its browser closed unexpectedly.');
  return found.task;
}

function checkOptions(as, options) {
  const out = {};
  for (const [name, value] of Object.entries(options || {})) {
    if (value === undefined) continue;
    if (name === 'withVideo') {
      if (value !== true && value !== false) throw new OffviewError('bad_request', 'withVideo must be true or false.');
      // tabs and file always contain it
      if (value && as !== 'tabs' && as !== 'file') out.withVideo = true;
      continue;
    }
    // without a choice an export is as the person's blur setting says; either word decides for this one
    if (name === 'blurred' || name === 'unblurred') {
      if (value !== true && value !== false) throw new OffviewError('bad_request', `${name} must be true or false.`);
      if (value) {
        if (options.blurred && options.unblurred) throw new OffviewError('bad_request', 'Choose blurred or unblurred, not both.');
        if (as === 'file' && name === 'unblurred') continue;
        if (as === 'file') throw new OffviewError('bad_request', '--as file is the complete original and is never blurred.', 'For a covered version, use another format with --blurred.');
        out[name] = true;
      }
      continue;
    }
    const rule = Object.hasOwn(OPTIONS, name) && OPTIONS[name];
    if (!rule || !rule.kinds.includes(as)) throw new OffviewError('bad_request', `${name} does not apply to --as ${as}.`, 'Remove that option.');
    if (!rule.ok(value)) throw new OffviewError('bad_request', `Invalid ${name}.`, rule.hint);
    out[name] = value;
  }
  return out;
}

// An export that is not blurred says so in its name, also when the caller chose the name. Only the finished files tell.
function sayUnblurred(name, ending) {
  const base = name.slice(0, name.length - ending.length).replace(/[\\/]+$/, '');
  return /unblurred/i.test(path.basename(base)) ? base + name.slice(name.length - ending.length) : base + '-unblurred' + name.slice(name.length - ending.length);
}

function checkOut(as, out, dir) {
  if (out === undefined || out === null) return null;
  if (EXTENSION[as] && path.extname(String(out)).toLowerCase() !== EXTENSION[as]) {
    throw new OffviewError('bad_request', `--as ${as} writes a ${EXTENSION[as]} file.`, `Use an output name that ends in ${EXTENSION[as]}.`);
  }
  const { file } = preparePrivateFile(out, { dir });
  if (!fs.statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory()) throw new OffviewError('bad_request', 'The output folder does not exist.', 'Create it first, or leave the output out.');
  if ([file, ...(as === 'skill' ? [] : [sayUnblurred(file, EXTENSION[as] || '')])].some(name => fs.existsSync(name))) throw new OffviewError('bad_request', 'The output already exists.', 'Choose a new name. Offview does not replace files.');
  return file;
}

function missing(id, { files, failed = [], changed = [] }) {
  const videos = files.filter(file => /\.(mp4|webm)$/.test(file.path)).length, again = `offview job ${id} --retry`;
  return [
    failed.length && `${failed.length} of ${videos + failed.length} files are missing: ${failed.map(f => `${f.file} (${f.tabId == null ? '' : `tab ${f.tabId}: `}${f.reason})`).join('; ')}. ${changed.length ? '' : 'The others are in place. '}To make only the missing ones: ${again}`,
    changed.length && `Changed after the export, and left as they are: ${changed.join(', ')}`,
    !failed.length && !changed.length && `No file is missing, but the last try did not end well, and the index may not list them all. To write it again: ${again}`,
  ].filter(Boolean).join('. ');
}

function publicJob({ id, recording, as, out, state, reason, createdAt, startedAt, endedAt, updatedAt, attempt, progress, result }) {
  return { ...(state === 'incomplete' && { missing: missing(id, result) }), jobId: id, recording, as, state, ...(out && { out }), ...(reason && { reason }), createdAt, ...(startedAt && { startedAt }), ...(endedAt && { endedAt }),
    updatedAt, attempt, progress, ...(result && { result }) };
}

export async function createJob({ dir = agentDir(), owner, recording, as, out, options } = {}) {
  requirePermission(dir);
  if (!EXPORT_KINDS.includes(as)) throw new OffviewError('bad_request', 'Unknown export format.', 'Use --as ' + EXPORT_KINDS.join('|') + '.');
  const task = ownRecording(dir, owner, recording);
  const chosen = checkOptions(as, options);
  const file = checkOut(as, out, dir);
  const root = jobsRoot(dir);
  const now = Date.now();
  const record = {
    v: VERSION, id: randomBytes(16).toString('hex'), recording: task.id, owner, as, options: chosen, out: file,
    // the default folder is settled here, because the runner may have been started from another shell
    folder: path.resolve(process.env.OFFVIEW_EXPORT_DIR || path.join(os.homedir(), 'Offview exports')),
    state: 'queued', createdAt: now, updatedAt: now, attempt: 1, progress: { frac: 0, text: 'Waiting' },
  };
  writeRecord(jobFile(root, record.id), record);
  await wakeJobs(dir);
  return { jobId: record.id, recording: task.id, as, state: 'queued' };
}

function ownJob(dir, owner, jobId) {
  const root = jobsRoot(dir);
  const record = typeof jobId === 'string' && JOB.test(jobId) ? readJobFile(jobFile(root, jobId)) : null;
  if (!record || record.owner !== owner) throw new OffviewError('not_found', 'No job with that ID belongs to this task.', 'Use the task that asked for the export.');
  return { root, record };
}

export async function readJob({ dir = agentDir(), owner, jobId }) {
  const { record } = ownJob(dir, owner, jobId);
  if (!ended(record)) await wakeJobs(dir);
  return publicJob(record);
}

export async function cancelJob({ dir = agentDir(), owner, jobId }) {
  const { root, record } = ownJob(dir, owner, jobId);
  if (ended(record)) return publicJob(record);
  fs.closeSync(fs.openSync(cancelFile(root, jobId), 'a', 0o600));
  try { return await waitForJob({ dir, owner, jobId }, { timeoutMs: 10000 }); }
  catch (e) {
    if (e.code !== 'timeout') throw e;
    return publicJob(ownJob(dir, owner, jobId).record);
  }
}

// Makes the missing files of an incomplete export and puts them beside the others.
export async function retryJob({ dir = agentDir(), owner, jobId }) {
  requirePermission(dir);
  const { root, record } = ownJob(dir, owner, jobId);
  if (!ended(record)) return publicJob(record);
  if (record.state !== 'incomplete') throw new OffviewError('conflict', 'This job has no missing files.', 'To export again, use offview export.');
  const { redo, result } = record;
  if (!sameFile(redo.index)) throw new OffviewError('conflict', 'The index of this export was changed or moved.', 'Export the recording again.');
  delete record.redo;
  delete record.endedAt;
  delete record.reason;
  save(root, record, { state: 'queued', attempt: record.attempt + 1, progress: { frac: 0, text: 'Waiting' },
    before: { result, redo, files: redo.files.filter(file => inFolder(redo, file)) }, parts: { guard: redo.guard, plan: redo.plan, files: [] } });
  await wakeJobs(dir);
  return publicJob(record);
}

export async function waitForJob({ dir = agentDir(), owner, jobId }, { signal, timeoutMs } = {}) {
  const until = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs;
  const hint = 'The export continues. Ask again with the same job ID.';
  for (let i = 0; ; i++) {
    const { record } = ownJob(dir, owner, jobId);
    if (ended(record)) return publicJob(record);
    if (i % 20 === 0) await wakeJobs(dir);
    if (signal?.aborted) throw new OffviewError('cancelled', 'Stopped waiting.', hint);
    if (Date.now() >= until) throw new OffviewError('timeout', 'The export has not finished yet.', hint);
    await delay(250, undefined, { signal }).catch(() => {});
  }
}

// ---------- the runner ----------

const pending = root => fs.readdirSync(root).filter(name => JOB.test(name.replace(/\.json$/, '')) && name.endsWith('.json'))
  .map(name => { try { return readJobFile(path.join(root, name)); } catch { return null; } })
  .filter(record => record && !ended(record)).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));

const stillSaving = () => { throw new OffviewError('busy', 'The recording is still being saved.'); };

class JobError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const STOPPED = new JobError('interrupted', 'The export was interrupted.');
const CANCELLED = new JobError('cancelled', 'The export was cancelled.');
const GONE = new JobError('recording_gone', 'The recording was deleted.');
const REFUSED = new JobError('forbidden', 'The person does not allow this on this computer any more.');
const CHANGED = new JobError('recording_changed', 'The recording kept changing while it was exported.');
const OUTDATED = new JobError('recording_changed', 'This recording would now be exported as other files. Export it again.');
const NOT_THERE = 'It is not in the folder any more.';

// Runs every waiting job, oldest first, and resolves when none is left. Resolves false at once if another runner has
// the queue. open(recordingId) resolves with { control, key, stage(folder), release() }; it throws code 'not_found'
// when the recording is gone and 'busy' when its browser is in use, which leaves the job waiting.
export async function runJobs({ dir = agentDir(), open, signal }) {
  const root = jobsRoot(dir);
  let ran = false;
  while (!signal?.aborted && (!ran || pending(root).length)) {
    let unlock;
    for (let i = 0; !unlock; i++) {
      try { unlock = lockProfile(root); } catch (e) {
        if (e.code !== 'busy') throw e;
        if (i === 5) return ran;
        await delay(100);
      }
    }
    ran = true;
    try {
      for (const record of pending(root)) recoverJob(root, record);
      const later = new Map();
      for (let jobs; !signal?.aborted && (jobs = pending(root)).length;) {
        const next = jobs.find(job => !(later.get(job.id) > Date.now()) || fs.existsSync(cancelFile(root, job.id)));
        if (!next) { await delay(250); continue; }
        if (await runJob(dir, root, next, id => recordings(dir).get(id)?.unsaved ? stillSaving() : open(id), signal) === 'busy') later.set(next.id, Date.now() + BUSY_RETRY_MS);
      }
    } finally { unlock(); }
  }
  return true;
}

function save(root, record, patch) {
  Object.assign(record, patch, { updatedAt: Date.now() });
  writeRecord(jobFile(root, record.id), record);
}

function finish(root, record, state, patch) {
  delete record.commit;
  delete record.parts;
  delete record.tries;
  delete record.film;
  delete record.changes;
  delete record.before;
  delete record.redo;
  save(root, record, { state, endedAt: Date.now(), ...patch });
  fs.rmSync(workFolder(root, record.id), { recursive: true, force: true });
  fs.rmSync(cancelFile(root, record.id), { force: true });
}
// Every file this job could make is in place. parts: what another try for the missing ones starts from.
function placed(root, record, result, parts) {
  if (record.before) return standing(root, record);
  const whole = !result.failed?.length;
  finish(root, record, whole ? 'done' : 'incomplete', { progress: { frac: 1, text: whole ? 'Saved' : INCOMPLETE }, result, ...(!whole && { redo: { ...parts, index: result.files[0] } }) });
}
function fail(root, record, error) {
  // hint: what the browser says can be done about it, where it says so (a recording that says overflow)
  const reason = { code: error.code, note: String(error.message).slice(0, 300), ...(typeof error.hint === 'string' && error.hint && { hint: error.hint.slice(0, 400) }) };
  if (record.before) return standing(root, record, reason);
  finish(root, record, error.code === 'cancelled' ? 'cancelled' : 'failed', { reason });
}

// Another try is over, well or not: every file in the person's folder stays as it is, and what is missing is what is not
// there now.
const INCOMPLETE = 'Saved, with files missing';
const sizeOf = file => { try { const at = fs.lstatSync(file); return at.isFile() ? at.size : null; } catch { return null; } };
const inFolder = ({ index }, { name }) => sizeOf(path.join(path.dirname(index.path), name)) !== null;
function standing(root, record, reason) {
  const { before, commit } = record, from = commit || before.result, listed = !!commit && sameFile(commit.files[0]);
  const { guard, plan, files } = record.redo || before.redo, redo = { guard, plan, files, index: listed ? commit.files[0] : before.redo.index };
  const failed = [], changed = [], there = [], words = files.find(({ row }) => row.srt)?.row.chat.subtitles;
  const look = (name, bytes, gone) => {
    const file = path.join(path.dirname(redo.index.path), name), size = sizeOf(file);
    if (size === null) return gone?.();
    if (bytes !== undefined && size !== bytes) changed.push(name);
    there.push({ path: file, bytes: size }); // no checksum: the file may be another one by now
  };
  look(path.basename(redo.index.path));
  plan.lanes.forEach(({ tabId }, lane) => {
    const made = files.find(file => file.lane === lane), name = made?.name || laneFile(plan, lane);
    look(name, made?.bytes, () => failed.push(from.failed?.find(f => f.lane === lane) || { file: name, lane, tabId, reason: NOT_THERE }));
  });
  if (words) look(words);
  const whole = listed && !failed.length && !changed.length && !reason;
  const result = { ...blurOf(from), files: there, rawPixels: from.rawPixels, omitted: from.omitted, ...(failed.length && { failed }), ...(changed.length && { changed }) };
  finish(root, record, whole ? 'done' : 'incomplete', { progress: { frac: 1, text: whole ? 'Saved' : INCOMPLETE }, ...(reason && { reason }), result, ...(!whole && { redo }) });
}

// A runner that was killed left its job running. If its files are already in place the job has ended; otherwise what
// it put there is taken away and the job starts again.
function recoverJob(root, record) {
  if (record.state !== 'running') return;
  const { before, commit } = record;
  if (before ? commit && sameFile(commit.files[0]) : commit?.files.every(sameFile)) return placed(root, record, commit, record.redo);
  for (const file of commit?.files || []) {
    if (!before && sameFile(file)) fs.rmSync(file.path, { force: true });
    fs.rmSync(besideName(record, file), { force: true });
  }
  requeue(root, record, STOPPED);
}

function requeue(root, record, error) {
  const count = error === CHANGED ? 'changes' : 'tries';
  record[count] = (record[count] || 0) + 1;
  if (record[count] >= MAX_TRIES || error === CHANGED && record.before) return fail(root, record, error);
  if (error === CHANGED) { delete record.parts; delete record.film; }
  if (!record.parts) fs.rmSync(workFolder(root, record.id), { recursive: true, force: true });
  delete record.commit;
  delete record.redo;
  delete record.guard;
  save(root, record, { state: 'queued', attempt: record.attempt + 1, progress: { frac: 0, text: 'Starting again' } });
}

// The record says little about an unexpected error; this private file says where it happened. No addresses.
function logError(root, record, error) {
  try {
    const file = path.join(root, 'errors.log');
    if (fs.statSync(file, { throwIfNoEntry: false })?.size > 128 * 1024) fs.renameSync(file, file + '.1');
    const text = String(error?.stack || error).replace(/(?:wss?|https?):\S+/gi, '[address]').slice(0, 1000);
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), job: record.id, as: record.as, error: text }) + '\n', { mode: 0o600 });
  } catch {}
}

// The person's answer at install is read again for every job and while it runs: a browser that is already open would
// go on with the answer it started with.
async function runJob(dir, root, record, open, outer) {
  // an answer from before the question named videos without blur covers only blurred ones
  if (record.as !== 'file' && !agentPermission(dir).unblurredVideo) {
    record.options.blurred = true;
    delete record.options.unblurred;
  }
  const allowed = () => {
    const { granted, unblurredVideo } = agentPermission(dir);
    if (!granted || record.as !== 'file' && !record.options.blurred && !unblurredVideo) throw REFUSED;
  };
  const cancelled = () => fs.existsSync(cancelFile(root, record.id));
  if (cancelled()) return fail(root, record, CANCELLED);
  const controller = new AbortController();
  const stop = error => controller.abort(error);
  const quit = () => stop(STOPPED);
  const { signal } = controller;
  const watchCancel = setInterval(() => { if (cancelled()) stop(CANCELLED); }, 250);
  outer?.addEventListener('abort', quit, { once: true });
  let recording, watchGuard, check;
  try {
    allowed();
    try { recording = await open(record.recording); }
    catch (e) {
      if (e.code === 'busy') {
        const text = 'Waiting for the recording to be saved';
        if (record.progress.text !== text) save(root, record, { progress: { frac: 0, text } });
        return 'busy';
      }
      throw e.code === 'not_found' ? GONE : e;
    }
    const work = workFolder(root, record.id);
    if (!record.parts) fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    recording.stage(work);
    save(root, record, { state: 'running', startedAt: Date.now(), progress: { frac: 0, text: 'Preparing' } });
    const read = settle => recording.control.evaluate(`ABX.exportJobs.guard(${JSON.stringify(record.recording)}, ${settle})`, { repeat: true });
    let guard = await read(true);
    for (const until = Date.now() + SETTLE_MS; guard?.saving && Date.now() < until && !signal.aborted; guard = await read(true)) await delay(500);
    signal.throwIfAborted();
    if (!guard) throw GONE;
    if (guard.saving) throw new OffviewError('conflict', 'The recording has not finished saving.');
    keepParts(record, work, guard);
    save(root, record, { guard });
    check = async () => {
      allowed();
      const now = await read(false);
      if (!now) throw GONE;
      if (now.rev !== guard.rev || now.hidden !== guard.hidden) throw CHANGED;
    };
    let checking = false;
    watchGuard = setInterval(() => {
      if (checking) return;
      checking = true;
      check().catch(e => { if (e instanceof JobError) stop(e); }).finally(() => { checking = false; });
    }, GUARD_MS);
    let written = 0;
    const progress = (frac, text) => {
      frac = Math.round(Math.min(1, Math.max(0, frac)) * 100) / 100;
      if (Date.now() - written < 1000 || frac === record.progress.frac && text === record.progress.text) return;
      written = Date.now();
      save(root, record, { progress: { frac, text } });
    };
    const made = await makers[record.as]({ ...recording, record, work, signal, progress, check, keep: () => save(root, record, { tries: 0 }), begun: () => save(root, record, { film: true }) });
    if (record.options.withVideo && !made.rawPixels && !(record.as === 'walkthrough' && realFilm(record.options) && !made.blurred)) made.omitted = [...made.omitted, record.as === 'walkthrough' ? 'Tab video: a walkthrough has it only without blur, and not with presentation plain, cut or zoom.' : `Tab video: ${record.as} exports cannot contain it yet. Use tabs or file.`];
    await check();
    if (cancelled()) throw CANCELLED;
    signal.throwIfAborted();
    placed(root, record, await place(root, record, made, allowed), made.parts);
  } catch (e) {
    let error = signal.aborted ? signal.reason : e;
    if (!(error instanceof JobError)) logError(root, record, e);
    if (!(error instanceof JobError)) {
      // what the browser says about the recording now explains a failure better than the failure itself
      const now = check ? await check().then(() => null, reason => reason) : null;
      if (now instanceof JobError) error = now;
      else if (now || e.lost || /Browser disconnected|browser worker|database connection is clos/.test(e.message)) error = STOPPED;
    }
    if (error === STOPPED || error === CHANGED) requeue(root, record, error);
    else if (error instanceof JobError) fail(root, record, error);
    else fail(root, record, { code: Object.hasOwn(ERROR_CODES, error.code) ? error.code : 'export_failed', message: Object.hasOwn(ERROR_CODES, error.code) ? error.message : 'Offview could not make this export.', ...(Object.hasOwn(ERROR_CODES, error.code) && { hint: error.hint }) });
  } finally {
    clearInterval(watchCancel);
    clearInterval(watchGuard);
    outer?.removeEventListener('abort', quit);
    recording?.stage(null);
    await recording?.release();
  }
}

// The files an interrupted attempt finished are used again if the recording is still the same; anything half-made goes.
function keepParts(record, work, guard) {
  const { parts } = record, same = parts && parts.guard.rev === guard.rev && parts.guard.hidden === guard.hidden;
  if (record.before && !same) throw new JobError('recording_changed', 'The recording changed after this export. Export it again.');
  if (!same) record.parts = { guard, plan: null, files: [] };
  else parts.files = parts.files.filter(({ name, bytes, sha256 }) => sameFile({ path: path.join(work, name), bytes, sha256 }));
  const known = new Set(record.parts.files.flatMap(({ name }) => [name, name + '.json']));
  for (const name of fs.readdirSync(work)) if (!known.has(name)) fs.rmSync(path.join(work, name), { recursive: true, force: true });
}

// ---------- making the files ----------
// Each resolves with { files: [{ file, suffix? }], rawPixels, omitted, failed?, folder? }. The first file is the export itself.

// How the four one-file formats are asked: false follows the recording, whose blur the person may have switched on.
const cover = ({ options }) => (options.unblurred ? { unblurred: true } : { blurred: options.blurred === true });

function textFile(work, name, text, redacted) {
  const file = path.join(work, name);
  fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  return { files: [{ file }], rawPixels: false, omitted: [], blurred: redacted !== false };
}

const BUSY_MS = 150000; // longer than the worker waits for a Studio that does not answer (owner-render.js claimMs)
async function renderLane(control, record, name, lane, signal, seen) {
  const ask = (name, ...args) => control.evaluate(`ABX.exportJobs.${name}(${args.map(a => JSON.stringify(a)).join(',')})`, { repeat: name !== 'startTabs' });
  signal.throwIfAborted();
  const run = `${record.id}/${record.attempt}/${name}`;
  const options = { ...record.options, lane, keep: `${record.id}/${record.attempt}/${record.guard.rev}/${record.guard.hidden}` };
  // a film given up by an earlier job (renderFilm) can still be ending in the browser
  for (const until = Date.now() + BUSY_MS; !await ask('startTabs', record.recording, run, options);) {
    if (Date.now() > until) throw new OffviewError('conflict', 'Another per-tab export is still ending.', 'Ask for this export again.');
    await delay(1000, undefined, { signal }).catch(() => {});
    signal.throwIfAborted();
  }
  for (let cancelling = false; ;) {
    const state = await ask('tabsState', run);
    if (!state) throw STOPPED;
    if (state.ended) {
      signal.throwIfAborted();
      return state;
    }
    if (signal.aborted && !cancelling) { cancelling = true; await ask('cancelTabs', run); }
    seen(state);
    await delay(500, undefined, { signal: cancelling ? undefined : signal }).catch(() => {});
  }
}

// Studio's own walkthrough, with the real video of the tabs, as one MP4. room: how long it may take.
// -> { path, real, clips }, or { why } when there is none or it would take too long (agent/film-time.mjs); the drawn one is used then.
const realFilm = o => !o.blurred && o.presentation !== 'plain' && o.cut == null && o.zoom == null;
const FILM_END_MS = 15000;
async function renderFilm(control, record, signal, room, seen) {
  const ask = (name, ...args) => control.evaluate(`ABX.exportJobs.${name}(${args.map(a => JSON.stringify(a)).join(',')})`, { repeat: name !== 'startTabs' });
  const run = `${record.id}/${record.attempt}/film`, pace = filmPace(Date.now(), room);
  if (!await ask('startTabs', record.recording, run, { ...(record.options.fps && { fps: record.options.fps }), ...(record.options.unblurred && { unblurred: true }), film: true })) return { why: 'Studio was busy.' };
  for (let why = null, given = 0; ;) {
    const state = await ask('tabsState', run);
    if (!state) return { why: BROKE };
    if (state.ended) {
      signal.throwIfAborted();
      if (state.result?.zip?.path) return { path: state.result.zip.path, bytes: state.result.zip.bytes, frames: state.result.frames, real: state.result.real, clips: state.result.clips, film: state.result.film || null };
      return { why: why || String(state.error?.message || 'It could not be made.').slice(0, 300) };
    }
    const now = Date.now();
    if (why == null && (why = signal.aborted ? BROKE : pace(now, state.frac)) != null) { given = now; await ask('cancelTabs', run); }
    if (why != null && now - given > FILM_END_MS) { signal.throwIfAborted(); return { why }; }
    if (why == null) seen(state.frac);
    await delay(500, undefined, { signal: why == null ? signal : undefined }).catch(() => {});
  }
}

const laneKeys = plan => JSON.stringify(plan.lanes.map(({ tabId, kind, video, agent }) => [tabId, kind, !!video, ...(agent != null ? [agent] : [])]));
const laneFile = (plan, lane) => plan.lanes[lane].kind === 'task' && plan.lanes[lane].file || laneName(plan, lane, /^lane-\d+-([a-z0-9-]+\.mp4)$/.exec(plan.lanes[lane].file)?.[1] || plan.lanes[lane].kind + '.mp4');
// A file with a moment in it that could not be drawn is whole, and says where.
const undrawn = lanes => lanes.flatMap(({ file, startMs, gaps = [] }) => gaps.filter(gap => gap.missing === 'page').map(gap =>
  `In ${file} the page could not be drawn from second ${((gap.startMs - startMs) / 1000).toFixed(1)} to ${((gap.endMs - startMs) / 1000).toFixed(1)}. The video shows a note there.`));
const laneName = (plan, lane, rest) => `lane-${String(laneNumber(plan.lanes, lane)).padStart(2, '0')}-${rest}`;

const RAW_LEFT_OUT = 'A video cannot be blurred, so it is left out of a blurred export. It is part of an export without blur, and of --as file, the complete original.';
const BY_HAND = 'It would show something the person hid by hand, and a video cannot be blurred.';
const leftOut = (lane, unblurred) => lane.reason === 'hidden-by-hand' || lane.reason === 'window-left-out' && unblurred ? { ...lane, reason: 'hidden-by-hand', note: BY_HAND }
  : ['not-blurred', 'window-left-out'].includes(lane.reason) ? { ...lane, reason: 'not-blurred', note: RAW_LEFT_OUT } : lane;

// The browser hands one lane over as a ZIP of index.json, one video and, with the chat, its subtitles, stored without
// compression. The video goes to a file of its own, its part of the index and the subtitles beside it, and the ZIP is removed.
function takeLane(zip, work, plan, lane) {
  // Only what this job was handed is read and removed: work/<recording>/<file>.
  const folder = path.dirname(zip.path);
  if (path.dirname(folder) !== work) throw new Error('The rendered file is not in the work folder of this job.');
  const found = {};
  const fd = fs.openSync(zip.path, 'r');
  try {
    if (fs.fstatSync(fd).size !== zip.bytes) throw new Error('The rendered file is not complete.');
    const head = Buffer.alloc(30);
    for (let at = 0; fs.readSync(fd, head, 0, 30, at) === 30 && head.readUInt32LE(0) === 0x04034b50;) {
      const size = head.readUInt32LE(22), named = head.readUInt16LE(26), start = at + 30 + named + head.readUInt16LE(28);
      const name = Buffer.alloc(named);
      fs.readSync(fd, name, 0, named, at + 30);
      if (head.readUInt16LE(8) !== 0) throw new Error('The rendered file cannot be read.');
      found[name] = { start, size };
      at = start + size;
    }
    const read = ({ start, size }) => {
      const text = Buffer.alloc(size);
      fs.readSync(fd, text, 0, size, start);
      return text.toString();
    };
    const index = JSON.parse(read(found['index.json'])), srt = index.chat?.subtitles;
    if (srt && !/^chat[a-z-]*\.srt$/.test(srt)) throw new Error('The rendered file cannot be read.');
    const [row] = index.lanes, video = found[row.file];
    if (index.lanes.length !== 1 || !/^(lane-\d+-[a-z0-9-]+|task(-full)?(-unblurred)?|agent-\d+-[a-z0-9-]+)\.(mp4|webm)$/.test(row.file)) throw new Error('The rendered file cannot be read.');
    // the Task view's files have names of their own; a lane is numbered among all lanes of the job
    const name = row.kind === 'task' ? row.file : laneName(plan, lane, row.file.replace(/^lane-\d+-/, ''));
    const target = path.join(work, name);
    const out = fs.openSync(target, 'w', 0o600);
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      for (let at = 0; at < video.size;) {
        const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, video.size - at), video.start + at);
        if (!n) throw new Error('The rendered file is not complete.');
        for (let put = 0; put < n;) put += fs.writeSync(out, buffer, put, n - put);
        at += n;
      }
      fs.fsyncSync(out);
    } finally { fs.closeSync(out); }
    delete index.notIncluded;
    fs.writeFileSync(target + '.json', JSON.stringify({ ...index, ...(srt && { srt: read(found[srt]) }), lanes: [{ ...row, file: name, lane: laneNumber(plan.lanes, lane) }],
      ...(index.events && { events: index.events.map(event => event.lane === row.lane ? { ...event, lane: laneNumber(plan.lanes, lane) } : event) }) }), { mode: 0o600 });
    return { lane, name, ...hashFile(target) };
  } finally {
    fs.closeSync(fd);
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

// From here on an export of one file per tab says how much video it makes: every tab has its whole time as video.
const LONG_MS = 3 * 3600000;

const makers = {
  async html({ control, key, record, work, signal }) {
    const { html, redacted } = await control.client(key).call('recording.handoff', { id: record.recording, ...cover(record) }, { signal });
    return textFile(work, 'recording.html', html, redacted);
  },
  async guide({ control, key, record, work, signal }) {
    const { markdown, redacted } = await control.client(key).call('recording.sop', { id: record.recording, ...cover(record) }, { signal });
    return textFile(work, 'guide.md', markdown, redacted);
  },
  async skill({ control, key, record, work, signal }) {
    const { name, markdown, redacted } = await control.client(key).call('recording.skill', { id: record.recording, ...cover(record) }, { signal });
    if (!/^offview-[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{8}$/.test(name)) throw new Error('Invalid skill name.');
    return { ...textFile(work, 'SKILL.md', markdown, redacted), folder: name };
  },
  // Drawn from the rebuilt pages first: its report and timing file belong to both, and it is there when Studio's film,
  // the same cut with the tabs' real video, cannot be made.
  async walkthrough({ control, key, record, signal, progress, check, begun }) {
    const began = Date.now(), film = realFilm(record.options);
    let share = film && !record.film ? .4 : 1;
    const client = control.client(key, { agent: 'offview-export' });
    const { withVideo, blurred, unblurred, ...choices } = record.options;
    // not cut short: only its answer names the render that a cancel has to end
    let job = await client.call('media.direct', { id: record.recording, ...choices, ...cover(record) }, { timeoutMs: DIRECT_MS });
    const cancel = () => client.call('media.cancel', { jobId: job.jobId }).catch(() => {});
    if (job.delivery === 'download') throw new OffviewError('unavailable', 'This recording has window video, which this export cannot use.', 'Use --as tabs.');
    while (!['done', 'failed', 'cancelled'].includes(job.status)) {
      // no second film after a first one that takes so long: the bar is this one's alone
      if (job.progress > .02 && !filmRoom((Date.now() - began) / job.progress)) share = 1;
      progress((job.progress || 0) * share, job.status === 'delivering' && !film ? 'Saving the file' : 'Rendering the walkthrough');
      await delay(1000, undefined, { signal }).catch(() => {});
      if (signal.aborted) { await cancel(); throw signal.reason; }
      job = { ...job, ...await client.call('media.job', { jobId: job.jobId }) };
    }
    if (job.status !== 'done') throw new OffviewError(job.error?.code || 'export_failed', job.error?.message || 'The walkthrough was not rendered.');
    let said = job.blurred === false ? [DRAWN] : [], rawPixels = false;
    if (film && job.blurred === false) {
      const room = filmRoom(Date.now() - began);
      let made = { why: record.film ? BROKE : SLOW };
      if (!record.film && room) {
        await check();
        begun(); // once: a browser that goes away now does not make this film again
        made = await renderFilm(control, record, signal, room, frac => progress(share + frac * (1 - share), 'Rendering the walkthrough with real video'))
          .catch(e => { signal.throwIfAborted(); if (e instanceof JobError) throw e; return { why: BROKE }; });
      }
      // the report and the timing file count in the pictures of the drawn film
      const same = made.path && Math.abs(made.frames - job.video.frames) <= 1;
      const map = same && JSON.parse(fs.readFileSync(job.sidecar.path, 'utf8'));
      // what it showed can be less than was planned: a picture that did not come, a page that could not be drawn
      const real = same && made.film ? realShots(map, made.film) : made.real;
      if (same && !real) made.why = 'No real picture of the tabs could be shown.';
      if (same && real) {
        fs.renameSync(made.path, job.video.path);
        if (made.film) {
          const guide = job.sop?.path, facts = filmFacts({ map, report: guide ? fs.readFileSync(guide, 'utf8') : null, warnings: job.warnings }, made.film);
          fs.writeFileSync(job.sidecar.path, JSON.stringify(facts.map, null, 1), { mode: 0o600 });
          if (guide) fs.writeFileSync(guide, facts.report, { mode: 0o600 });
          job = { ...job, warnings: facts.warnings };
        }
        said = [realSentence(map, made.film || { filmed: [], omitted: [], gaveWay: [] }, real)];
        rawPixels = true;
      } else said = [`${DRAWN} ${made.why || 'The two films did not have the same length.'}`];
      if (made.path) fs.rmSync(made.path, { force: true });
    }
    return {
      files: [{ file: job.video.path }, { file: job.sidecar.path, suffix: '.json' }, ...(job.sop?.path ? [{ file: job.sop.path, suffix: '.md' }] : [])],
      rawPixels, omitted: [...(job.warnings || []), ...said], blurred: job.blurred !== false,
    };
  },
  // One file at a time. Each finished one is noted in the record and stays in the work folder, so an interrupted job
  // goes on with the first that is missing. A file that cannot be made is named, and the others are still made.
  async tabs({ control, record, work, signal, progress, check, keep }) {
    const { parts, before } = record;
    const errors = new Map();
    const make = async (lane, tries) => {
      const hours = () => parts.plan.ms >= LONG_MS ? ` (about ${Math.round(parts.plan.ms / 3600000)} hours of video in all, so this can take hours; --as file keeps the whole recording in one file)` : '';
      const total = () => parts.plan ? ` ${lane + 1} of ${parts.plan.lanes.length}${hours()}` : '';
      const state = await renderLane(control, record, `${lane}${tries ? '/again' : ''}`, lane, signal, now => {
        parts.plan ??= now.plan;
        progress((lane + now.frac) / (parts.plan?.lanes.length || 1), now.rendering ? `Rendering file${total()}` : 'Opening the recording');
      });
      parts.plan ??= state.plan;
      // a lane is known by its place in the plan, so the files of two plans never go together
      if (state.plan && laneKeys(state.plan) !== laneKeys(parts.plan)) throw before ? OUTDATED : CHANGED;
      errors.delete(lane);
      if (state.result) {
        parts.files.push(takeLane(state.result.zip, work, parts.plan, lane));
        return keep();
      }
      const error = new OffviewError(state.error.code, state.error.message);
      // nothing to name yet, or a refusal that holds for every file
      if (!parts.plan || ['forbidden', 'conflict', 'cancelled'].includes(error.code)) throw error;
      await check();
      errors.set(lane, error);
    };
    const end = () => control.evaluate('ABX.exportJobs.endTabs()', { repeat: true }).catch(() => {});
    const there = lane => parts.files.some(file => file.lane === lane) || before?.files.some(file => file.lane === lane);
    try {
      for (let lane = 0; lane < (parts.plan?.lanes.length ?? 1); lane++) if (!there(lane)) await make(lane);
      // a file that failed gets a second chance at the end, when nothing else waits
      for (const lane of [...errors.keys()]) await make(lane, 1);
    } finally { await end(); }
    if (!parts.files.length && errors.size) throw errors.values().next().value;
    const { plan } = parts, made = parts.files.map(({ lane, name, bytes }) => ({ lane, name, bytes, row: JSON.parse(fs.readFileSync(path.join(work, name + '.json'), 'utf8')) })).sort((a, b) => a.lane - b.lane);
    const failed = [...errors].sort(([a], [b]) => a - b).map(([lane, e]) => ({ file: laneFile(plan, lane), lane, tabId: plan.lanes[lane].tabId, reason: String(e.message).slice(0, 300) }));
    const done = [...made, ...(before?.files || [])].sort((a, b) => a.lane - b.lane), rows = done.map(({ row }) => row);
    const rawPixels = rows.some(row => row.rawPixels) || done.some(({ lane }) => plan.lanes[lane].kind === 'window' || plan.lanes[lane].video);
    const blurred = rows.every(row => row.pageBlur === 'on'), out = lane => leftOut(lane, !blurred), holes = undrawn(rows.flatMap(row => row.lanes));
    const film = rows.flatMap(row => row.lanes).find(row => row.kind === 'task' && row.part !== 'agent');
    const index = path.join(work, 'index.json'), { srt, notIncluded, events, ...first } = rows[0], words = srt && path.join(work, first.chat.subtitles);
    if (words) fs.writeFileSync(words, srt, { mode: 0o600 });
    fs.writeFileSync(index, JSON.stringify({ ...first, rawPixels, lanes: rows.flatMap(row => row.lanes),
      ...(rows.some(row => row.events) && { events: rows.flatMap(row => row.events || []).sort((a, b) => a.atMs - b.atMs) }),
      ...(plan.skipped.length && { notIncluded: plan.skipped.map(out) }), ...(failed.length && { failed }) }, null, 2) + '\n', { mode: 0o600 });
    return {
      files: [{ file: index }, ...made.map(({ name }) => ({ file: path.join(work, name) })), ...(words ? [{ file: words }] : [])], failed, rawPixels,
      parts: { guard: parts.guard, plan, files: done }, ...(film && { watch: { file: film.file, note: watchNote(film, rows.some(row => row.lanes.some(l => l.file === film.uncut))) } }),
      blurred, holes, omitted: [...holes, ...plan.skipped.map(out).map(({ tabId, kind, label, reason, note }) => `${kind === 'terminal' ? label : `${{ chat: 'Chat lane', page: 'Tab', window: 'Window video', 'tab-video': 'Real video of tab', task: 'Task view' }[kind] || kind}${tabId == null ? '' : ' ' + tabId}`}: ${note || reason.replaceAll('-', ' ')}`)],
    };
  },
  async file({ control, record, work }) {
    const { file, omitted, rawPixels } = await packFile({ control, id: record.recording, folder: work });
    return { files: [{ file }], rawPixels, omitted, blurred: false, tellPerson: FILE_VISIBLE };
  },
};

// ---------- putting them in place ----------

function hashFile(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let bytes = 0;
    for (let n; (n = fs.readSync(fd, buffer)) > 0; bytes += n) hash.update(buffer.subarray(0, n));
    return { bytes, sha256: hash.digest('hex') };
  } finally { fs.closeSync(fd); }
}

function sameFile({ path: file, bytes, sha256 }) {
  try { return fs.lstatSync(file).isFile() && fs.statSync(file).size === bytes && hashFile(file).sha256 === sha256; } catch { return false; }
}

// What the files show, said by the job that made them.
const VISIBLE = 'Names and emails are visible in these files. For a covered version, export again with --blurred.';
const FILE_VISIBLE = 'This is the complete original: names and emails are visible in it.';
const SAID = 3; // moments named to the person; all of them are in omitted
const DRAWN = 'Real video: this film is drawn from the rebuilt pages. The real video of the tabs, where there is any, is in --as tabs.';
const blurOf = ({ blurred, tellPerson, holes = [] }) => {
  const tell = [blurred === false ? tellPerson || VISIBLE : tellPerson, ...holes.slice(0, SAID), holes.length > SAID && `${holes.length - SAID} more such moments are named in the result.`].filter(Boolean).join(' ');
  return { blurred: blurred !== false, ...(tell && { tellPerson: tell }) };
};

const length = ms => `${Math.floor(Math.round(ms / 1000) / 60)}:${String(Math.round(ms / 1000) % 60).padStart(2, '0')}`;
const watchNote = ({ parts, videoMs, uncut }, there) => `Watch this one first: the whole task in ${length(videoMs)}${parts ? `, without the waits${there ? `. ${uncut} has every second` : ''}` : ''}.`;

function targets(record, made) {
  const open = made.blurred === false, named = file => file && open ? sayUnblurred(file, EXTENSION[record.as] || '') : file;
  if (record.as === 'tabs') {
    const folder = record.before ? path.dirname(record.before.redo.index.path) : named(record.out) || path.join(record.folder, record.recording, `tabs-${open ? 'unblurred-' : ''}${record.id.slice(0, 8)}`);
    return made.files.map(({ file }) => path.join(folder, path.basename(file)));
  }
  if (record.as === 'skill') return [path.join(record.out || path.join(record.folder, made.folder), 'SKILL.md')];
  const main = named(record.out) || path.join(record.folder, record.recording, `${FILE_NAME[record.as]}${open ? '-unblurred' : ''}-${record.id.slice(0, 8)}${EXTENSION[record.as]}`);
  const base = main.slice(0, -EXTENSION[record.as].length);
  return made.files.map(({ suffix }) => suffix ? base + suffix : main);
}

const besideName = (record, { path: file }) => path.join(path.dirname(file), `.offview-${record.id}${path.extname(file)}`);

// Copies one file beside its final name, checks it, and gives it that name only if nothing is there.
function putFile(from, { path: file, bytes, sha256 }, tmp, allowed) {
  try {
    const out = createPrivate(tmp);
    const source = fs.openSync(from, 'r');
    try {
      const buffer = Buffer.alloc(1024 * 1024);
      for (let n; (n = fs.readSync(source, buffer)) > 0;) for (let at = 0; at < n;) at += fs.writeSync(out, buffer, at, n - at);
      fs.fsyncSync(out);
    } finally { fs.closeSync(source); fs.closeSync(out); }
    if (!sameFile({ path: tmp, bytes, sha256 })) throw new Error('The copied file does not match.');
    allowed(); // copying a long video takes a while
    try { fs.linkSync(tmp, file); } catch (e) {
      if (e.code === 'EEXIST') throw e;
      fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL); // some disks have no hard links
    }
  } finally { fs.rmSync(tmp, { force: true }); }
}

async function place(root, record, made, allowed) {
  const names = targets(record, made);
  renameInside(made.files, names);
  const files = made.files.map(({ file }, i) => ({ path: names[i], ...hashFile(file) }));
  const { before } = record;
  // the film a person should look at first, named before all other files
  const watch = made.watch && { path: path.join(path.dirname(names[0]), made.watch.file), note: made.watch.note };
  const result = { ...(watch && { watch }), ...blurOf(made), files, rawPixels: made.rawPixels, omitted: made.omitted, ...(made.failed?.length && { failed: made.failed }) };
  // the same skill saved before is the same file
  if (record.as === 'skill' && sameFile(files[0])) return result;
  save(root, record, { commit: result, ...((before || made.failed?.length) && { redo: made.parts }), progress: { frac: 1, text: 'Saving the file' } });
  const put = [];
  try {
    for (const file of files) fs.mkdirSync(path.dirname(file.path), { recursive: true, mode: 0o700 });
    // the export itself goes last: while it is missing, the job is not done
    for (let i = files.length - 1; i >= 0; i--) {
      allowed();
      // another try: its files go beside what is there, and only the index is replaced, last
      if (before && !i) {
        if (!sameFile(before.redo.index)) throw new JobError('conflict', 'The index of this export was changed or moved.');
        const tmp = besideName(record, files[0]);
        fs.rmSync(tmp, { force: true });
        fs.writeFileSync(tmp, fs.readFileSync(made.files[0].file), { mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, files[0].path);
      } else {
        try { putFile(made.files[i].file, files[i], besideName(record, files[i]), allowed); }
        catch (e) { if (!before || e.code !== 'EEXIST') throw e; } // what stands there stays
      }
      put.push(files[i]);
    }
    if (!before && !files.every(sameFile)) throw new Error('A saved file changed.');
    allowed(); // a no given since then takes back what was put in place
  } catch (e) {
    if (!before) for (const file of put) if (sameFile(file)) fs.rmSync(file.path, { force: true });
    if (record.as === 'tabs') try { fs.rmdirSync(path.dirname(files[0].path)); } catch {}
    if (e instanceof JobError) throw e;
    const why = { EEXIST: 'A file with that name already exists.', ENOSPC: 'The disk is full.', EDQUOT: 'The disk quota is used up.', EACCES: 'The folder cannot be written to.', EPERM: 'The folder cannot be written to.', EROFS: 'The folder cannot be written to.' };
    throw new JobError('write_failed', why[e.code] || 'The export could not be written.');
  }
  return result;
}

// The walkthrough's report and timing file name the video, which gets its final name here.
function renameInside(files, names) {
  const from = path.basename(files[0].file, path.extname(files[0].file)), to = path.basename(names[0], path.extname(names[0]));
  for (const { file, suffix } of files) {
    if (suffix) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll(from, to));
  }
}
