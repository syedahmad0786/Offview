import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { hidePaths } from '../extension/core/aside-display.js';
import { isMain } from './paths.mjs';
import { checkPage, extensionURL, openBrowser } from './browser.mjs';
import { chatUrl, logReply, markedChat, openChat } from './chat-source.mjs';
import { codingClient } from './coding-client.mjs';
import { AGAIN, CLOSING_MS } from '../extension/core/chat-lane.js';
import {
  RECORDING_ID, appendChat, ask, askLong, awaitSaved, clearPackage, ensureLibrary, exportFile, libraryRoot, openStudio, packageWritten, reserveId, savedRecord,
  serveLibrary, writePackage,
} from './library.mjs';
import { relay } from './relay.mjs';
import { tabVideo, videoNote } from './tab-video.mjs';
import { agentPermission, requirePermission, terminalPermission } from './permission.mjs';
import { endedEarly, recordTerminal } from './terminal.mjs';
import { connectWorker } from './worker.mjs';
import { powershellPath } from './winacl.mjs';
import {
  activeTasks, identity, lockProfile, profileFolder, publicStatus, readRecord, savingNote, secret,
  selectTask, taskRoot, writeRecord,
} from './tasks.mjs';

const activeFile = folder => path.join(folder, 'active.json');
const stopFile = (folder, task) => path.join(folder, `${task.instance}.stop`);
const resultFile = (folder, task) => path.join(folder, `${task.instance}.json`);
const callFile = /^[a-f0-9]{64}\.call-[a-f0-9]{32}\.json$/;
const dirOf = root => path.dirname(root);
const js = value => JSON.stringify(value);
const earlyGap = reason => ({ reason, note: 'An early action may be missing.' });
const PAUSE_MS = 4000;

export async function extensionPage(browser, page = 'agent.html') {
  const url = extensionURL + page;
  const { targetId } = await browser.pipe.send('Target.createTarget', { url });
  const { sessionId } = await browser.pipe.send('Target.attachToTarget', { targetId, flatten: true });
  const evaluate = expression => browser.evaluate(expression, sessionId);
  for (let i = 0; i < 100; i++) {
    if (await evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === "complete"`).catch(() => false)) {
      return { targetId, evaluate };
    }
    await delay(50);
  }
  throw new Error('Offview did not open its control page.');
}

// reserve(id) -> false when another browser of this account already has that ID: this start is undone and made again.
export async function begin(browser, task, name, show, { reserve = () => true, capture = {}, coding } = {}) {
  const client = browser.control.client(task.key, { client: 'cli', coding });
  for (let attempt = 0; ; attempt++) {
    const start = await client.start({
      ...capture, name, scope: 'all', screen: 'off', autopilot: { exportVideo: false, exportSop: false },
    }).catch(async error => {
      const begun = await client.status().catch(() => null);
      if (!begun?.recording) throw error;
      await client.stop({ id: begun.sessionId, export: { video: false, sop: false } });
      throw new Error('Offview did not confirm the start, so it ended that recording. Run start again.', { cause: error });
    });
    if (!start.recording || !start.sessionId) throw new Error('Offview did not start recording.');
    if (reserve(start.sessionId)) {
      const { source, from } = start.chat || {};
      Object.assign(task, { id: start.sessionId, startedAt: start.startedAt, lastActivity: start.startedAt,
        chat: { source: source || 'none', ...(from && { from }), ...(source === 'log' && { log: coding }), ...(start.chat && { report: start.chat }) } });
      break;
    }
    await client.stop({ id: start.sessionId, export: { video: false, sop: false } });
    await browser.control.evaluate(`ABX.sessions.waitForStop(${js(start.sessionId)}).then(() => ABX.handover.clear(${js(start.sessionId)}))`);
    if (attempt === 4) throw new Error('Offview could not reserve a recording ID. Run start again.');
  }
  const { targetId } = await browser.pipe.send('Target.createTarget', { url: 'about:blank', newWindow: !show });
  const { targetInfos } = await browser.pipe.send('Target.getTargets');
  for (const t of targetInfos) {
    if (t.type === 'page' && t.targetId !== targetId) await browser.pipe.send('Target.closeTarget', { targetId: t.targetId });
  }
}

async function endCapture(browser, task, interrupted, stage) {
  const { control } = browser;
  const client = control.client(task.key);
  let counts, coverage;
  // An unanswered Stop may have run: every attempt asks for the status first and stops only what is still recording.
  for (let attempt = 0; ; attempt++) {
    try {
      stage('worker-status');
      const status = await client.status();
      if (!status.recording) break;
      if (status.sessionId !== task.id) throw new Error('Recording changed before Stop.');
      stage('worker-stop');
      const result = await client.stop({ id: task.id, export: { video: false, sop: false } });
      const summary = result.recordingSummary;
      counts = { tabs: summary?.tabs, captured: summary?.capturedTabs, interactions: summary?.interactions };
      coverage = { ...(result.recordingAlert && { recordingAlert: result.recordingAlert }), ...(summary?.missedTabs && { missedTabs: summary.missedTabs }) };
      break;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  const id = JSON.stringify(task.id);
  stage('page-receipts');
  const drained = await control.evaluate(`ABX.sessions.waitForStop(${id})`, { repeat: true });
  if (!drained && !interrupted) throw new Error('The last page events were not confirmed.');
  if (drained?.error && !interrupted) throw new Error(drained.error);
  if (drained?.gaps?.length) {
    task.gap = { ...drained.gaps[0], note: drained.gaps[0].reason === 'write_failed' ? 'Some changes on a page could not be saved.' : 'A tab’s final changes could not be confirmed.' };
  }
  stage('capture-gaps');
  if (!task.gap && await control.evaluate(`chrome.storage.session.get('offviewEarlyAction').then(s => s.offviewEarlyAction === ${id})`, { repeat: true })) {
    task.gap = earlyGap('early_action');
  }
  if (interrupted) {
    stage('recovery');
    const timeout = task.gap?.reason === 'stop_timeout' ? task.gap : null;
    const mark = await control.evaluate(`ABX.sessions.markInterrupted(${id}, ${task.disconnectedAt || Date.now()}, ${JSON.stringify(timeout?.stage || null)})`, { repeat: true });
    if (!mark) throw new Error('The interrupted recording was not found.');
    task.gap = { reason: 'interrupted', ...timeout, ...mark, note: drained?.error || 'The final seconds may be missing.' };
  }
  stage('chat');
  const chat = (await control.evaluate(`ABX.sessions.chat.report(${id})`, { repeat: true }))?.saved;
  if (task.chat && chat) task.chat = { ...task.chat, report: chat };
  task.state = interrupted ? 'interrupted' : 'saving';
  task.endedAt = Date.now();
  return { id: task.id, state: task.state, counts, ...coverage, ...(chat && { chat }), gap: task.gap, ...(drained?.gaps?.length && { gaps: drained.gaps }), location: 'local browser profile' };
}

// Stop means saved: the ended recording goes to the one library of this account (agent/library.mjs), and only the
// library's own confirmation makes it "saved". Until then the original stays in this browser's profile; after it,
// this browser's copy goes. Safe to run again after any interruption: a package already written is not written
// twice, and the library takes each recording in once.
async function handOver(browser, task, folder, log) {
  const dir = dirOf(dirOf(folder));
  const id = js(task.id);
  const stage = (name, more) => {
    task.handover = { ...task.handover, stage: name, at: Date.now(), ...more };
    writeRecord(activeFile(folder), task);
    log('handover', { stage: name });
  };
  // How far a long hand-over has come, in the task file every few seconds: status and a Stop that is still waiting
  // read it there.
  let told = 0;
  const getting = part => ({ steps, bytes }) => {
    if (Date.now() - told < 3000) return;
    told = Date.now();
    task.handover = { ...task.handover, at: told, doing: part, steps, bytes };
    try { writeRecord(activeFile(folder), task); } catch {}
  };
  try {
    delete task.failure;
    let saved = savedRecord(dir, task.id);
    if (saved && saved.instance !== task.instance) throw Object.assign(new Error('The library already holds another recording with this ID.'), { code: 'conflict' });
    if (!saved) {
      if (!packageWritten(dir, task.id)) {
        stage('packing');
        const began = Date.now();
        const packed = await askLong(browser.control, `ABX.handover.packing(${id})`, { progress: getting('packing') });
        const written = Date.now();
        if (task.chat?.report?.pending) packed.chat.pending = true;
        // a copy that does not match is not copied again from the same packed file: the next try packs anew
        const manifest = await writePackage(libraryRoot(dir), task, packed,
          (name, offset, length) => ask(browser.control, `ABX.handover.read(${js(name)}, ${offset}, ${length})`, { repeat: true }))
          .catch(async error => { await ask(browser.control, `ABX.handover.drop(${js(packed.name)})`, { repeat: true }).catch(() => {}); throw error; });
        stage('packed', { sha256: manifest.recording.sha256 });
        log('package-took', { pack: written - began, copy: Date.now() - written, bytes: packed.bytes });
      }
      saved = await awaitSaved(dir, task, { progress: getting('library') });
    }
    stage('confirmed', { sha256: saved.saved.sha256 });
    if (saved.saved.took) log('library-took', saved.saved.took);
    const result = { saved: true, location: 'Offview library on this machine', takeAway: `offview export ${task.id} --as file` };
    // From here the recording is saved whatever happens. A copy this browser could not remove yet is removed by the
    // next command; until then the task file stays, so the profile is not started on top of it.
    if (browser) {
      try {
        const { attempts } = await ask(browser.control, `ABX.handover.clear(${id})`, { repeat: true });
        if (attempts > 1) log('handover-clear', { attempts });
      } catch (error) {
        log('handover-clear-pending', { reason: error.code || 'error' });
        result.cleanup = 'pending';
      }
    }
    return result;
  } catch (error) {
    // a package the library refused is of no use; one it has not answered for may still be taken in
    if (error.code !== 'timeout') try { clearPackage(dir, task.id); } catch {}
    task.failure = { reason: error.code || 'error', note: String(error.message).slice(0, 300), at: Date.now() };
    log('handover-failed', { reason: task.failure.reason });
    return { saved: false, failure: task.failure, location: 'agent browser profile (original kept)' };
  }
}

async function shutdown(browser, task, folder, { keep = false, recovering = false } = {}) {
  let stage, timer;
  const copy = { ...task };
  const progress = step => {
    stage = step;
    keeperLog(folder, 'stop-stage', { stage });
  };
  let result;
  try {
    result = await Promise.race([endCapture(browser, copy, recovering, progress), new Promise(resolve => { timer = setTimeout(resolve, 25000); })]);
  } finally {
    clearTimeout(timer);
  }
  if (result) {
    // Noted before anything else can fail: from here on the recording is whole, and what is left is to hand it to
    // the library and write the result.
    delete task.address;
    Object.assign(task, { state: copy.state, gap: copy.gap, chat: copy.chat, endedAt: copy.endedAt, handover: { stage: 'ended', at: Date.now() } });
    writeRecord(activeFile(folder), task);
    // without the chat: a chat still pending in a result tells Stop to answer now, before anything is saved
    const { chat, ...ended } = result;
    writeRecord(resultFile(folder, task), { ...ended, state: 'saving', owner: task.owner });
    return result;
  }
  const at = Date.now();
  const gap = { reason: 'stop_timeout', stage, at, note: 'Stop timed out. The local original was kept. Run status to recover it.' };
  keeperLog(folder, 'stop-timeout', { stage });
  delete task.address;
  Object.assign(task, { state: 'interrupted', disconnectedAt: at, gap });
  writeRecord(activeFile(folder), task);
  await Promise.race([browser.close(), delay(5500, null, { ref: false })]);
  const timeout = { id: task.id, state: task.state, gap, keptOpen: false, location: 'local browser profile' };
  writeRecord(resultFile(folder, task), { ...timeout, owner: task.owner });
  fs.rmSync(stopFile(folder, task), { force: true });
  return null;
}

// The ended recording handed to the library, and what Stop then reports: saved (or interrupted and saved) once the
// library confirmed, failed with the original kept where it was.
// A hand-over that fails is tried again by itself, twice, before anybody hears "failed": a part of the recording that
// could not be read in that moment, or a library that was just leaving, is often right a moment later. The original
// stays whole in this browser all the while. Not tried again: another recording under the same ID, and a library that
// never answered (that wait was long already).
const AGAIN_MS = [1000, 3000];
async function save(browser, task, folder, stopped, log, pauses = AGAIN_MS) {
  let handed = await handOver(browser, task, folder, log);
  for (const pause of pauses) {
    if (handed.saved || ['conflict', 'timeout'].includes(handed.failure?.reason)) break;
    log('handover-again', { after: handed.failure?.reason, in: pause });
    await delay(pause);
    handed = await handOver(browser, task, folder, log);
  }
  task.state = handed.saved ? stopped.state === 'interrupted' ? 'interrupted' : 'saved' : 'failed';
  return { ...stopped, ...handed, state: task.state };
}

// The recording was saved, but the wait for its closing reply ended with the keeper.
export function waitCut(report) {
  if (!report?.pending) return report;
  const { pending, ...rest } = report;
  if (pending.what === 'chat') return { ...rest, missing: ['The chat could not be read at Stop, and reading it later was cut short. ' + AGAIN] };
  const note = 'The wait for the closing reply was cut short. A reply that came later is not in it.';
  return { ...rest, gap: { reason: 'closing_reply_missing', from: pending.until - CLOSING_MS, note }, missing: [...rest.missing || [], note] };
}

function finish(folder, task, result) {
  writeRecord(resultFile(folder, task), { ...result, owner: task.owner });
  if (result.saved && !result.cleanup) fs.rmSync(activeFile(folder), { force: true });
  else writeRecord(activeFile(folder), result.saved ? { ...task, state: 'saving' } : task);
  fs.rmSync(stopFile(folder, task), { force: true });
}
// An unnamed profile is deleted once its recording is in the library. Its small folder (the last result and the
// keeper's log) stays for a day, for a command that still asks.
export function clearProfile(folder, env = process.env) {
  if (!folder.endsWith('.temp') || fs.existsSync(activeFile(folder))) return;
  const data = path.join(folder, 'data');
  // a browser that has just closed can hold its files a moment longer; what does not go now goes with the sweep
  try { fs.rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { return; }
  // On Linux, Chrome keeps the page cache of a profile under ~/.config in the same place under ~/.cache.
  if (process.platform !== 'linux') return;
  const config = path.resolve(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
  const inside = path.relative(config, data);
  if (inside && !inside.startsWith('..') && !path.isAbsolute(inside)) {
    fs.rmSync(path.join(path.resolve(env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')), inside), { recursive: true, force: true });
  }
}
// The task's own download folder goes only when it is empty: what an agent downloaded stays.
function clearDownloads(folder) {
  if (folder) try { fs.rmdirSync(folder); } catch {}
}
export function sweep(root) {
  for (const item of fs.readdirSync(root, { withFileTypes: true })) {
    if (!item.isDirectory() || !/^(?:[a-f0-9]{32}){1,2}\.temp$/.test(item.name)) continue;
    const folder = path.join(root, item.name);
    try {
      if (fs.existsSync(activeFile(folder)) || Date.now() - fs.statSync(folder).mtimeMs < 24 * 3600000) continue;
      lockProfile(folder)();
      clearProfile(folder);
      fs.rmSync(folder, { recursive: true, force: true });
    } catch {}
  }
}

// What a lost keeper or browser left behind, finished by the next command: a recording that never ended is ended as
// interrupted, and every ended one is handed to the library (or its handover is finished from where it stopped).
// A hand-over that failed is tried again when its owner runs stop, and by itself in a process of its own that start
// and status set going (rescue): never in the command itself, so nobody's start waits for somebody else's recording.
// A browser without a window is opened only when a recording needs it, and hiddenBrowser says so.
// Such a try carries a mark in the task file (rescue, the time it began) for as long as it runs. A marked task whose
// profile is free was cut off (its process ended, the computer restarted): that is a failed try and is written down
// as one by whoever finds it, so no command ever takes it for a hand-over of its own to finish.
const rescuable = task => task?.state === 'failed' && task.failure?.reason !== 'conflict' && (task.autoTries || 0) < 5 && Date.now() - (task.failure?.at || 0) >= 60000;
async function recover(root, notify, requested, { rescue = false } = {}) {
  const recovered = [];
  const dir = dirOf(root);
  for (const { folder, task: active } of activeTasks(root)) {
    if (requested && (active.owner !== requested.owner || requested.id && active.id !== requested.id)) continue;
    let unlock, browser, opened, rescuing = false;
    const report = (task, status) => recovered.push({ task, status: { ...status, ...(opened && { hiddenBrowser: true }) } });
    try {
      unlock = lockProfile(folder);
      const task = readRecord(activeFile(folder));
      if (!task) continue;
      if (task.state === 'open') {
        fs.rmSync(activeFile(folder), { force: true });
        clearProfile(folder);
        clearDownloads(task.downloads);
        continue;
      }
      // By itself a failed hand-over is tried not at once, not more than five times, and never when the library holds
      // another recording under this ID. The try is noted before the browser is opened, so that a browser that does
      // not start counts too; status then says saving, and failed again if it fails again.
      if (task.rescue) {
        const at = task.rescue;
        delete task.rescue;
        Object.assign(task, { state: 'failed', failure: { reason: 'interrupted', note: 'The try to save it was cut off.', at } });
        writeRecord(activeFile(folder), task);
      }
      if (task.state === 'failed' && !requested) {
        if (!rescue || !rescuable(task)) continue;
        const at = Date.now();
        Object.assign(task, { autoTries: (task.autoTries || 0) + 1, failure: { ...task.failure, at }, state: 'saving', rescue: at });
        writeRecord(activeFile(folder), task);
        rescuing = true;
      }
      const log = (event, details) => keeperLog(folder, event, details);
      log('recover', { previousPid: task.pid, state: task.state, stage: task.handover?.stage });
      const done = savedRecord(dir, task.id)?.instance === task.instance;
      if (!done || folder.endsWith('.named')) {
        browser = await openBrowser({ root, folder, notify });
        opened = true;
        // allowed when it started: this browser only finishes what was begun and records nothing new
        browser.control = await connectWorker(browser, dir, false, { recovering: true, chat: { key: task.key, coding: task.chat?.log } });
      }
      let stopped = { id: task.id, state: task.gap?.reason === 'interrupted' ? 'interrupted' : 'saving', gap: task.gap };
      // a task noted as whole (saving, or with its handover begun) is never ended a second time as interrupted
      if (!task.handover && task.state !== 'saving') {
        task.terminal = endedEarly(task.terminal);
        stopped = await shutdown(browser, task, folder, { recovering: true });
        if (!stopped) {
          report(task, publicStatus(task));
          continue;
        }
      }
      // Nobody waits for a reply from a log or a page any more. One posted with say can still be added.
      if (task.chat?.report && task.chat.source !== 'posted') task.chat = { ...task.chat, report: waitCut(task.chat.report) };
      if (task.chat?.report) stopped.chat = task.chat.report;
      if (task.terminal) stopped.terminal = task.terminal;
      const result = await save(browser, task, folder, stopped, log);
      await browser?.close();
      delete task.rescue;
      finish(folder, task, result);
      clearProfile(folder);
      clearDownloads(task.downloads);
      report(task, { ...publicStatus(task), saved: result.saved, location: result.location });
    } catch (error) {
      if (error.code !== 'busy') {
        const task = readRecord(activeFile(folder));
        // a try that could not even open its browser is a failed try like any other, and says so on disk
        if (task && rescuing) {
          const { rescue: mark, ...rest } = task;
          writeRecord(activeFile(folder), { ...rest, state: 'failed', failure: { reason: error.code || 'error', note: String(error.message).slice(0, 300), at: Date.now() } });
          keeperLog(folder, 'rescue-failed', { reason: error.code || 'error', tries: rest.autoTries });
        }
        if (task) report(task, { id: task.id, state: 'failed', gap: { reason: 'interrupted', note: 'Recovery pending. Retry status.' } });
      }
    } finally {
      await browser?.close();
      unlock?.();
    }
  }
  return recovered;
}

// What readLate needs in a process of its own. On Windows it is told through a private file under root.
export const lateOptions = more => ({ late: more, root: path.dirname(more.folder) });

// Reads the agent's own log for its last reply and adds it to the saved recording. The recording's browser is closed by
// then and its profile is free: this needs only the log and the library.
async function readLate({ task: { id, instance, owner, key, startedAt, chat }, folder, report, tail }, log) {
  const dir = dirOf(dirOf(folder));
  const { added, chat: after } = await logReply({
    coding: chat.log, id, key, from: startedAt, to: report.pending.from ?? report.pending.until - CLOSING_MS, tail, allowed: () => agentPermission(dir).granted,
    append: (rows, src) => appendChat({ dir, owner, id }, { rows, src, agent: src }),
    ...(report.saved !== 'log' && { whole: (kind, reply) => appendChat({ dir, owner, id }, { whole: { kind, reply } }) }),
  });
  log('late-reply', { added });
  const file = resultFile(folder, { instance });
  writeRecord(file, { ...readRecord(file), chat: waitCut(after || report) });
}

// The check that asks the recorder every second how the recording is doing has had no answer for SILENT_MS: what
// the log then says, once. Which question is open and since when; whether the worker answers at all, whether its
// settings storage does, whether the recording's database does (a write there that never ends was what made long
// recordings fall silent); and how much of a processor the browser's own process used meanwhile (null where that
// cannot be read without another program). Nothing is changed by looking.
export const SILENT_MS = 15000;
export function cpuSeconds(pid, read = fs.readFileSync) {
  try {
    const stat = read(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(fields[11]) + Number(fields[12]);
    return Number.isFinite(ticks) ? ticks / 100 : null;
  } catch { return null; }
}
export async function describeSilence(browser, id, since, { probeMs = 3000, cpu = cpuSeconds, now = Date.now } = {}) {
  const pid = browser.child?.pid;
  const [began, before] = [now(), cpu(pid)];
  const [worker, storage, database] = await Promise.all([
    browser.control.probe('1', probeMs),
    browser.control.probe('chrome.storage.local.get("abxActiveSessions")', probeMs),
    browser.control.probe(`ABX.sessions.chat.report(${JSON.stringify(id)})`, probeMs),
    delay(Math.min(1000, probeMs)),
  ]);
  const [seconds, after] = [(now() - began) / 1000, cpu(pid)];
  return { command: 'recording check', target: 'extension worker', since: new Date(since).toISOString(), waitedMs: now() - since, worker, storage, database,
    browserCpu: before == null || after == null || seconds <= 0 ? null : Math.round((after - before) / seconds * 100) / 100 };
}

async function observe(browser, task, folder, show, idleMs, ready, result, log, chatAt, coding, foreground) {
  const activity = () => { task.lastActivity = Date.now(); };
  const gap = reason => {
    task.gap = earlyGap(reason);
  };
  let video = null;
  result.tabVideo = videoNote(task.video);
  const server = await relay(browser.pipe, { show, activity, gap, frames: task.video !== 'off', acted: target => video?.acted(target), heard: () => video?.heard(),
    dir: path.dirname(path.dirname(folder)), downloads: browser.downloads });
  video = await tabVideo({ pipe: browser.pipe, control: browser.control, pages: server.pages, id: task.id, mode: task.video, log })
    .catch(error => {
      log('tab-video', { failure: error.message.slice(0, 200) });
      result.warning = ['No tab video: the encoder page did not open.', result.warning].filter(Boolean).join(' ');
      result.tabVideo = 'No tab is filmed: the encoder page did not open. Offview records the pages.';
      return null;
    });
  task.tabVideo = result.tabVideo;
  let quit = false, lost = false;
  const stop = () => { quit = true; };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, stop);
  browser.pipe.once('close', () => { lost = true; });
  const worker = expression => browser.control.evaluate(expression, { repeat: true });
  let chat, late, terminal;
  try {
    terminal = recordTerminal({
      coding, from: task.startedAt, log, known: [task.key, server.address], allowed: () => terminalPermission(dirOf(dirOf(folder))),
      append: (rows, status) => worker(`ABX.sessions.terminal.append(${js(task.id)}, ${js(rows)}, ${js(status)})`),
    });
    task.terminal = result.terminal = terminal.report();
    if (chatAt) {
      chat = await openChat({ pipe: browser.pipe, identity: server.identity, hide: server.hide, worker, id: task.id, url: chatAt, newWindow: !show, log });
      const report = chat.expected();
      task.chat = { ...task.chat, source: report?.source || 'none', url: chatAt, ...(report && { report }) };
    }
    if (task.chat?.report) result.chat = task.chat.report;
    task.address = server.address;
    task.state = 'recording';
    writeRecord(activeFile(folder), task);
    ready({ ...result, id: task.id, recording: true, address: task.address });
    let lastCheck = 0, lastChat, lastWritten = task.lastActivity, lastGap, checking, state, checkError, lastTurn = Date.now(), silent = false;
    const troubled = new Set();
    // A status file that cannot be read or written now is tried again on a later pass; it never ends the recording.
    const attempt = (file, run) => {
      try {
        const value = run();
        if (troubled.delete(file)) log('status-file-restored', { file });
        return value;
      } catch (error) {
        if (!troubled.has(file)) log('status-file-blocked', { file, code: error.code || error.name });
        troubled.add(file);
      }
    };
    const endVideo = async () => {
      if (video) log('tab-video', { saved: await video.finish() });
      video = null;
    };
    const hear = ({ expected, saved }) => { task.chat = { ...task.chat, source: expected?.source || 'none', report: { ...expected, ...saved } }; };
    // Stop answers at once; the recording is finished when its closing reply is in.
    const waiting = () => attempt('result', () => {
      // Not 'saving': the recording is still open, so a keeper that dies here leaves one to be ended by recovery.
      task.state = 'closing';
      task.chat.report = { ...task.chat.report, pending: { what: 'closing reply', until: Date.now() + CLOSING_MS } };
      delete task.address;
      writeRecord(activeFile(folder), task);
      writeRecord(resultFile(folder, task), { id: task.id, state: 'saving', chat: task.chat.report, location: 'local browser profile', owner: task.owner });
    });
    for (;;) {
      if (lost) throw new Error('Chrome disconnected.');
      const request = attempt('stop', () => readRecord(stopFile(folder, task)));
      const now = Date.now();
      // This loop runs four times a second. Seconds without a turn mean this process, and most likely the browser with
      // it, did not run: the computer slept or everything was stopped. The recording says so.
      if (task.state === 'recording' && now - lastTurn >= PAUSE_MS) {
        const pause = { reason: 'paused', from: lastTurn, to: now, note: `Nothing ran for ${Math.round((now - lastTurn) / 1000)} seconds (the computer may have slept). Changes in that time may be missing.` };
        log('paused', { ms: now - lastTurn });
        task.gap ||= pause;
        task.pauses = [...(task.pauses || []), { from: pause.from, to: pause.to }].slice(-20);
        browser.control.evaluate(`ABX.sessions.notePause(${js(task.id)}, ${pause.from}, ${pause.to})`, { repeat: true }).catch(() => {});
      }
      lastTurn = now;
      let ended = false;
      if (task.state === 'recording' && checkError && !request && !quit) throw checkError;
      if (task.state === 'recording' && !request && !quit && !checking && now - lastCheck >= 1000) {
        checking = browser.control.evaluate(`chrome.storage.local.get("abxActiveSessions").then(async ({abxActiveSessions}) => {
          const session = abxActiveSessions?.find(s => s.sessionId === ${JSON.stringify(task.id)});
          const { offviewEarlyAction } = await chrome.storage.session.get('offviewEarlyAction');
          return { lastActivity: session?.lastActivityAt, ended: !session, windowFailure: !!globalThis.offviewWindowFailure, offviewEarlyAction,
            isolated: (await chrome.tabs.query({})).some(tab => tab.incognito),
            unrecorded: (await chrome.tabs.query({})).some(tab => /^(?:data:|blob:)/i.test(tab.url || '')),
            chat: await ABX.sessions.chat.report(${JSON.stringify(task.id)}) };
        })`, { repeat: true }).then(value => {
          state = value;
          if (silent) log('recorder-answers', { afterMs: Date.now() - lastCheck });
        }, error => { checkError = error; }).finally(() => { checking = null; silent = false; });
        lastCheck = now;
      }
      if (checking && !silent && now - lastCheck >= SILENT_MS) {
        silent = true;
        describeSilence(browser, task.id, lastCheck).then(details => log('recorder-silent', details), () => {});
      }
      if (task.state === 'recording' && state) {
        ended = state.ended;
        if (!task.gap && state.offviewEarlyAction === task.id) gap('early_action');
        if (state.isolated && task.gap?.reason !== 'isolated_context') {
          task.gap = { reason: 'isolated_context', note: 'A tab in an isolated browser context is not recorded. Stop names it.' };
        }
        if (state.unrecorded && !task.gap) {
          task.gap = { reason: 'unrecorded_page', note: 'A tab that is not an ordinary web page is not recorded. Stop names it.' };
        }
        if (state.windowFailure && !task.gap) task.gap = { reason: 'window', note: 'A background tab may respond slowly.' };
        task.lastActivity = Math.max(task.lastActivity, state.lastActivity || 0);
        const ran = terminal.report();
        if (js(ran) !== js(task.terminal)) {
          task.terminal = ran;
          lastWritten = null;
        }
        const said = state.chat && JSON.stringify(state.chat);
        if (said && said !== lastChat) {
          lastChat = said;
          hear(state.chat);
          lastWritten = null;
        }
        if (task.lastActivity !== lastWritten || lastGap !== task.gap) {
          attempt('active', () => {
            writeRecord(activeFile(folder), task);
            lastWritten = task.lastActivity;
            lastGap = task.gap;
          });
        }
        state = null;
      }
      if (task.state === 'recording') answerCalls(browser, task, folder);
      const expired = now - task.startedAt >= 8 * 3600000 || (!server.connected() && now - task.lastActivity >= idleMs);
      if (quit || request || ended || expired) {
        log('stop', { reason: quit ? 'signal' : request ? 'command' : ended ? 'extension' : 'deadline' });
        if (task.state === 'open') {
          await browser.close();
          fs.rmSync(activeFile(folder), { force: true });
          fs.rmSync(stopFile(folder, task), { force: true });
          break;
        }
        const keep = request?.keepOpen && !quit && !expired;
        const waits = request && !quit && !ended && !expired;
        task.terminal = await terminal.stop();
        // The chat may be a tab marked during the task. It is found while the relay still knows the tabs.
        const told = waits ? await worker(`ABX.sessions.chat.report(${JSON.stringify(task.id)})`).catch(() => null) : null;
        if (told) hear(told);
        const marked = told?.tab;
        const talk = marked == null || marked === chat?.tab() ? chat
          : await markedChat({ pipe: browser.pipe, identity: server.identity, worker, id: task.id, tabId: marked, log }).catch(error => log('chat-page', { error: String(error?.message).slice(0, 120) }));
        const holds = waits && talk?.recording();
        // While a chat page waits for its closing reply, its own video goes on; the other tabs end with their last picture.
        if (holds) await video?.only(marked ?? chat.tab());
        else await endVideo();
        // the agent leaves now; what confirms the chat's pictures stays until the wait is over
        if (holds && !keep) server.disconnect();
        if (holds) {
          // the closing reply can still be posted, so that it is known what to look for on the page
          const says = setInterval(() => attempt('calls', () => answerCalls(browser, task, folder, isSay)), 250);
          const { gaps } = await talk.finish({ ended: () => quit || lost, waiting }).finally(() => clearInterval(says));
          if (gaps.length && !task.gap) task.gap = { ...gaps[0], note: 'A tab’s final changes could not be confirmed.' };
          await endVideo();
        }
        if (keep) server.release();
        else if (!ended) server.close();
        // The library is asked for now, so that it starts while the capture ends and the package is written. It
        // leaves again by itself if nothing comes.
        ensureLibrary(dirOf(dirOf(folder)), { handover: true }).catch(() => {});
        const stopped = await shutdown(browser, task, folder, { keep });
        if (!stopped) break;
        stopped.terminal = task.terminal;
        // The last reply of a logged chat is written after Stop. It is not waited for here: the recording is saved
        // first, and the reply is added to it in the library.
        let logged = task.chat?.source === 'log' && stopped.chat?.pending;
        // what a busy computer could not read at Stop is read however the recording ended
        const unread = logged && stopped.chat.saved !== 'log' && !quit;
        if (talk !== chat) talk?.close();
        chat?.close();
        chat = null;
        const result = await save(browser, task, folder, stopped, log);
        if (logged && !((waits || unread) && result.saved)) {
          result.chat = task.chat.report = waitCut(result.chat);
          logged = false;
        }
        const follow = () => {
          if (!logged) return;
          // a start in the foreground ends with its recording: what is read later gets a process of its own
          const { id, instance, owner, key, startedAt, chat } = task, more = { task: { id, instance, owner, key, startedAt, chat }, folder, report: result.chat, tail: !!waits };
          late = foreground ? launchDetached(lateOptions(more), () => {}) : readLate(more, log);
        };
        if (!keep || !result.saved || result.cleanup) {
          await browser.close();
          finish(folder, task, result);
          follow();
          break;
        }
        // --keep-open keeps the browser, not the recording: that is in the library now
        for (const key of ['handover', 'gap', 'endedAt']) delete task[key];
        task.state = 'open';
        fs.rmSync(stopFile(folder, task), { force: true });
        writeRecord(activeFile(folder), task);
        writeRecord(resultFile(folder, task), { ...result, owner: task.owner, keptOpen: true });
        follow();
      }
      await delay(250);
    }
    return { late };
  } finally {
    await terminal?.stop().catch(() => {});
    chat?.close();
    server.close();
    for (const signal of signals) process.off(signal, stop);
  }
}

// One extension command for this live recording, asked by another process of the same account (callTask). The key
// stays here: the caller names the recording and proves its task, and gets only the command's answer.
const answering = new Set();
const isSay = cmd => cmd === 'say';
function answerCalls(browser, task, folder, may = () => true) {
  for (const name of fs.readdirSync(folder)) {
    if (!callFile.test(name) || !name.startsWith(task.instance) || answering.has(name)) continue;
    const file = path.join(folder, name);
    const request = readRecord(file);
    fs.rmSync(file, { force: true });
    if (!request || typeof request.cmd !== 'string') continue;
    const reply = file.replace(/\.json$/, '.reply');
    // This process itself starts and stops the recording, so its library copy is confirmed.
    const refusal = request.cmd === 'stop' ? ['A running recording does not take "stop" this way.', `Run: offview stop ${task.id}`]
      : request.cmd === 'start' ? ['A running recording does not take "start" this way.', 'Run: offview start "Task name"']
        : !may(request.cmd) && ['The recording has stopped.', 'Run status, then read the saved recording.'];
    if (refusal) {
      writeRecord(reply, { ok: false, error: { code: 'conflict', message: refusal[0], hint: refusal[1] } });
      continue;
    }
    answering.add(name);
    browser.control.client(task.key).call(request.cmd, { ...request.args, id: task.id }).then(
      result => writeRecord(reply, { ok: true, result }),
      error => writeRecord(reply, { ok: false, error: { code: error.code || 'internal', message: String(error.message).slice(0, 500), ...(error.hint && { hint: error.hint }) } }),
    ).catch(() => {}).finally(() => answering.delete(name));
  }
}

function keeperLog(folder, event, details) {
  try {
    const file = path.join(folder, 'keeper.log');
    if (fs.statSync(file, { throwIfNoEntry: false })?.size > 128 * 1024) fs.renameSync(file, file + '.1');
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, event, ...details }) + '\n', { mode: 0o600 });
  } catch {}
}

// The first start after a while without use can be slow enough to fail once, however long the waits are. The browser's
// own program is read from a cold disk and does not say its version in time (browser.mjs ASK_MS); or its worker comes
// up late and is not ready for the keeper in time (worker.mjs READY_MS). By then the disk has given what was asked of
// it, and the same start right after it works: that is what a person did by hand. So a start whose browser could not be
// asked or reached is tried once more by itself, on the same folder, before anything is recorded and before any
// address was given out. Nothing else is tried twice.
export const slowStart = error => error?.code === 'ETIMEDOUT' || /^Offview could not reach its browser worker\./.test(String(error?.message || ''));
export async function onceMore(open, close, said = () => {}) {
  try { return await open(); } catch (error) {
    if (!slowStart(error)) throw error;
    said(error);
    await close();
    return open();
  }
}

async function keep(options, ready, notify) {
  if (options.library) return serveLibrary(options, ready, notify);
  if (options.rescue) {
    ready({ rescue: true });
    await recover(options.root, notify, null, { rescue: true });
    return;
  }
  if (options.late) {
    ready({ late: true });
    return readLate(options.late, (event, details) => keeperLog(options.late.folder, event, details));
  }
  const { root, name, show, profile, idleMs, owner, signin, chat, video = 'auto', capture } = options;
  const folder = profileFolder(root, profile);
  const unlock = lockProfile(folder);
  const task = {
    v: 1, instance: secret(), key: secret(), owner, pid: process.pid, profile: profile === undefined ? 'temp' : 'named',
    ...(chat && { chat: { source: 'page', url: chat } }), video,
  };
  const log = (event, details) => keeperLog(folder, event, details);
  let stage = 'launch';
  const failure = error => log('failure', { stage, state: task.state, code: error?.code,
    message: hidePaths(String(error?.message || error).replaceAll(task.key, '[key]').replaceAll(task.instance, '[instance]')
      .replace(/(?:wss?|https?):\S+/gi, '[address]')).slice(0, 300) });
  const exit = code => log('unexpected-exit', { stage, state: task.state, code });
  process.on('uncaughtExceptionMonitor', failure);
  process.on('exit', exit);
  let browser, downloads, after;
  try {
    if (fs.existsSync(activeFile(folder))) throw new Error('Profile has a pending recovery. Retry status.');
    log('launch', { profileLength: path.join(folder, 'data').length });
    if (!signin) downloads = task.downloads = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-downloads-'));
    let result;
    await onceMore(async () => {
      stage = 'launch';
      browser = await openBrowser({ ...options, folder, downloads, notify });
      if (downloads) browser.downloads = downloads;
      result = { browser: 'agent', version: browser.browser.version, executable: browser.browser.exe, fallback: browser.fallback, downloads };
      if (signin) return;
      log('browser', { version: result.version, testing: browser.browser.testing, pidChrome: browser.child.pid });
      browser.child.once('exit', (code, signal) => log('browser-exit', { code, signal, stage, state: task.state }));
      browser.pipe.once('close', () => log('pipe-closed', { stage, state: task.state }));
      stage = 'connect';
      browser.control = await connectWorker(browser, path.dirname(root), show);
    }, async () => {
      await browser?.close?.().catch(() => {});
      browser = null;
    }, error => {
      failure(error);
      log('start-again', { stage });
      notify('The browser was slow to start. Offview is trying once more.');
    });
    if (signin) return ready({ ...result, retried: browser.retried });
    stage = 'readiness';
    if (await checkPage(browser, notify)) result.retried = true;
    if (show) result.warning = 'Background tabs may respond slowly in the shared window.';
    task.browserPid = browser.child.pid;
    stage = 'start';
    await begin(browser, task, name, show, { reserve: id => reserveId(libraryRoot(dirOf(root)), id), capture, coding: options.coding || codingClient('offview', process.env) });
    stage = 'observe';
    log('recording');
    after = await observe(browser, task, folder, show, idleMs, ready, result, log, options.chat, options.coding, options.foreground);
  } catch (error) {
    failure(error);
    if (task.state === 'open') {
      fs.rmSync(activeFile(folder), { force: true });
    } else if (task.id) {
      delete task.address;
      if (task.state !== 'saving') Object.assign(task, { state: 'interrupted', disconnectedAt: Date.now() });
      writeRecord(activeFile(folder), task);
    }
    throw error;
  } finally {
    stage = 'close';
    await browser?.close?.();
    clearDownloads(downloads);
    log('closed', { state: task.state });
    process.off('uncaughtExceptionMonitor', failure);
    process.off('exit', exit);
    if (!signin) clearProfile(folder);
    unlock();
  }
  await after?.late?.catch(error => log('late-reply', { error: error.code || 'error' }));
}

// Some agents run each command in a Windows job object and end everything in it with the command. A process started
// the ordinary way stays in that job; one that Windows' management service (WMI) starts is outside it. So the keeper
// starts the ordinary way, and through WMI when it turns out to be in a job. Grok Build always gets WMI: its
// recorder ended with the command on a real laptop. Where WMI is refused too, a recording fails here instead of being
// lost later. Codex may then start inside, because its recordings outlived its commands there; start answers only once
// the recorder has gone on for some seconds more. The library may still start inside: it keeps the originals until it
// has saved them, and starts again.
export async function windowsKeeper(options, notify, launch = spawn) {
  const handoff = path.join(options.root, 'launch-' + secret().slice(0, 32));
  const response = handoff + '.reply';
  const receipt = handoff + '.pid';
  const hold = handoff + '.hold'; // while it is there, a started keeper waits: it may be in a job and be ended
  writeRecord(handoff, options);
  fs.writeFileSync(hold, '', { mode: 0o600 });
  try {
    const script = `$ErrorActionPreference = 'Stop'
      $receipt = $env:OFFVIEW_LAUNCH + '.pid'
      $arguments = '"' + $env:OFFVIEW_KEEPER + '" --launch "' + $env:OFFVIEW_LAUNCH + '"'
      function Start-Inside {
        $p = New-Object System.Diagnostics.ProcessStartInfo
        $p.UseShellExecute = $true
        $p.CreateNoWindow = $true
        $p.WindowStyle = 'Hidden'
        $p.FileName = $env:OFFVIEW_NODE
        $p.Arguments = $arguments
        $child = [System.Diagnostics.Process]::Start($p)
        if (!$child) { throw 'No process was returned.' }
        $child
      }
      function Start-Outside {
        # breakaway from WMI's own job, Unicode environment, a console of its own (hidden)
        $startup = New-CimInstance -CimClass (Get-CimClass -ClassName Win32_ProcessStartup) -ClientOnly -Property @{
          CreateFlags = [uint32](0x1000000 -bor 0x400 -bor 0x10)
          ShowWindow = [uint16]0
          EnvironmentVariables = [string[]]@(Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value })
        }
        $made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
          CommandLine = '"' + $env:OFFVIEW_NODE + '" ' + $arguments
          CurrentDirectory = [Environment]::CurrentDirectory
          ProcessStartupInformation = $startup
        }
        if ($made.ReturnValue -ne 0) { throw ('Windows answered with code ' + $made.ReturnValue) }
        $made.ProcessId
      }
      try {
        $held = [bool]$env:GROK_SESSION_ID
        if (!$held) {
          $job = $null
          try {
            $job = Add-Type -Namespace Offview -Name Job -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inside);'
          } catch {}
          $child = Start-Inside
          $id = $child.Id
          $inside = $false
          try { $held = $job::IsProcessInJob($child.Handle, [IntPtr]::Zero, [ref]$inside) -and $inside } catch {}
          if ($held) {
            $child.Kill()
            $child.WaitForExit()
          }
        }
        Remove-Item -LiteralPath ($env:OFFVIEW_LAUNCH + '.hold') -Force
        if ($held) {
          try { $id = Start-Outside } catch {
            if (${options.library ? '$false' : '$true'} -and ($env:GROK_SESSION_ID -or !$env:CODEX_THREAD_ID)) {
              throw ('This agent can end the recorder together with its command, and Windows did not let it start separately (' + $_.Exception.GetBaseException().Message + '). Nothing is being recorded.')
            }
            $id = [string](Start-Inside).Id + ' inside'
          }
        }
        [IO.File]::WriteAllText($receipt, [string]$id)
      } catch {
        [IO.File]::WriteAllText($receipt, $_.Exception.GetBaseException().Message)
        exit 1
      }`;
    const launcher = launch(powershellPath(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'ignore', windowsHide: true, timeout: 20000,
      env: { ...process.env, OFFVIEW_NODE: process.execPath, OFFVIEW_KEEPER: fileURLToPath(import.meta.url), OFFVIEW_LAUNCH: handoff },
    });
    const [code, signal] = await once(launcher, 'exit');
    const detail = fs.existsSync(receipt) ? fs.readFileSync(receipt, 'utf8').trim() : '';
    const [, number, inside] = /^(\d+)( inside)?$/.exec(detail) || [];
    const pid = Number(number);
    if (code !== 0 || !Number.isSafeInteger(pid) || pid <= 0) {
      const why = detail || `PowerShell exited (${signal || code}) without confirming a child process.`;
      throw new Error(`Windows could not launch the browser keeper: ${why} Try --foreground.`);
    }
    const deadline = Date.now() + 5000;
    let notices = 0;
    for (;;) {
      const result = readRecord(response);
      if (result) {
        if (result.pid !== pid) throw new Error('Unexpected browser keeper process.');
        while (notices < result.notices.length) notify(result.notices[notices++]);
        if (result.error) throw new Error(result.error);
        if (result.ready) {
          if (inside && !options.library) {
            await delay(3000);
            try { process.kill(pid, 0); } catch { throw new Error('The recorder ended right after it started. Nothing is being recorded. Try --foreground.'); }
          }
          return result.ready;
        }
      } else if (Date.now() >= deadline) {
        // It has not opened a browser yet. Left alone, it would start one that nobody asked for any more.
        try { process.kill(pid, 'SIGKILL'); } catch {}
        throw new Error(`Browser keeper ${pid} did not acknowledge launch within 5 seconds. It was ended. Run start again.`);
      }
      try { process.kill(pid, 0); } catch { throw new Error(`Browser keeper ${pid} exited before start.`); }
      await delay(100);
    }
  } finally {
    // the handoff first: a keeper still on hold then finds nothing to do
    for (const file of [handoff, hold, response, receipt]) fs.rmSync(file, { force: true });
  }
}

// A failed hand-over that may be tried again gets a process of its own, and the command that noticed goes on at once.
async function rescueBeside(root) {
  if (!activeTasks(root).some(({ task }) => rescuable(task))) return;
  await launchDetached({ rescue: true, root }, () => {}).catch(() => {});
}

export function launchDetached(options, notify) {
  if (process.platform === 'win32') return windowsKeeper(options, notify);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      windowsHide: true, detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Browser keeper exited before start.')));
    child.on('message', message => {
      if (message.notice) return notify(message.notice);
      child.disconnect();
      child.unref();
      if (message.error) reject(new Error(message.error));
      else resolve(message.ready);
    });
    child.send(options);
  });
}

async function stopSelected(root, owner, id, keepOpen, notify, recovered) {
  const selected = selectTask([...recovered, ...activeTasks(root).filter(({ task }) =>
    !recovered.some(item => item.task.instance === task.instance))], owner, id);
  if (selected.status) return selected.status;
  const { folder, task } = selected;
  writeRecord(stopFile(folder, task), { keepOpen });
  // capture ends within 40 seconds; the library's confirmation may take longer for a large recording
  let deadline = Date.now() + 40000, saving;
  for (let i = 0; Date.now() < deadline; i++) {
    await delay(100);
    const result = readRecord(resultFile(folder, task));
    if (result && (task.state !== 'open' || readRecord(activeFile(folder))?.instance !== task.instance)) {
      const { owner, ...publicResult } = result;
      // a chat page still waiting for its closing reply is saved after that: Stop answers now, status says saved later
      if (result.state !== 'saving' || result.chat?.pending) return task.state === 'open' ? { ...publicResult, keptOpen: false } : publicResult;
      if (!saving) deadline = Math.max(deadline, Date.now() + 25000);
      saving = publicResult;
    }
    if (i % 20 === 19) {
      const interrupted = (await recover(root, notify, task)).find(item => item.task.instance === task.instance);
      if (interrupted) return interrupted.status;
    }
  }
  if (saving) {
    const far = savingNote(readRecord(activeFile(folder))?.handover);
    return { ...saving, ...(far && { saving: far }), note: 'Still saving to the library' + (far ? ` (${far.words})` : '') + '. It goes on by itself, and you may leave. Run status for the result; the original is kept until the library confirms.' };
  }
  throw new Error('Stop was not confirmed. Check status; the original profile was kept.');
}

// Every task of this account, and how many task files could not be read (their recordings are untouched).
function listed(root, more = () => ({})) {
  let unreadable = 0;
  const tasks = activeTasks(root, () => { unreadable++; }).map(({ task }) => ({ ...publicStatus(task), ...more(task) }));
  return { tasks, ...(unreadable && { unreadable,
    note: `${unreadable} task file${unreadable === 1 ? '' : 's'} could not be read. The recordings are still in their browser profiles.` }) };
}

function request(code, message, hint) {
  return Object.assign(new Error(message), { code, ...(hint && { hint }) });
}
// A recording needs room for a browser profile (8 MB new, more once used) and its first minutes. Without it the
// browser's worker never comes up, and the only sign was a wait of two minutes. Where the room cannot be read,
// start goes on as before.
export const START_ROOM_MB = 50;
export function roomToStart(dir, statfs = fs.statfsSync) {
  let free;
  try {
    const { bavail, bsize } = statfs(dir);
    free = Number(bavail) * Number(bsize);
  } catch { return; }
  if (!(free < START_ROOM_MB * 1024 * 1024)) return;
  throw request('unavailable', `The disk is full: ${(free / 1024 / 1024).toFixed(1)} MB are free where Offview keeps its recordings, and a recording needs ${START_ROOM_MB} MB to start.`,
    'Make room on the disk, then start again.');
}
function checkVideo(mode = 'auto') {
  if (!['auto', 'all', 'off'].includes(mode)) throw request('bad_request', 'Use --video auto, --video all or --video off.');
}
const notFound = () => request('not_found', 'No such recording.', 'Use the session that started it, or set OFFVIEW_TASK_TOKEN.');

// ---------- what the commands and tools call ----------
// owner is the caller's digest (identity() in agent/tasks.mjs), worked out by the caller: a tool server answers for
// many tasks. Results carry no key, token or owner, and an address only from start.
export async function startTask({ dir, owner, name, profile, browser, show, foreground, idleMs = 30 * 60000, chat, video, capture, coding }, { ready = () => {}, notify = console.error } = {}) {
  if (typeof name !== 'string' || !name.trim()) throw request('bad_request', 'Give the recording a name.');
  if (!Number.isFinite(idleMs) || idleMs <= 0) throw request('bad_request', 'Use a positive idle timeout.');
  checkVideo(video);
  requirePermission(dir);
  const root = taskRoot(dir);
  roomToStart(root);
  sweep(root);
  await recover(root, notify, null);
  await rescueBeside(root);
  const options = { root, name, profile, browser: browser && path.resolve(browser), show, idleMs, owner, video, capture, coding, ...(chat !== undefined && { chat: chatUrl(chat) }) };
  if (foreground) return keep({ ...options, foreground: true }, ready, notify);
  const started = await launchDetached(options, notify);
  ready(started);
  return started;
}

export async function taskStatus({ dir, owner }, { notify = console.error } = {}) {
  const root = taskRoot(dir);
  const recovered = await recover(root, notify, null);
  await rescueBeside(root);
  return {
    // the name is not kept outside the recording: "show" gives it
    ...listed(root, task => ({ yours: task.owner === owner, ...(task.owner === owner && { name: undefined }) })),
    ...(recovered.length && { recovered: recovered.map(item => ({ ...item.status, yours: item.task.owner === owner })) }),
  };
}

export async function stopTask({ dir, owner, id, keepOpen }, { notify = console.error } = {}) {
  const root = taskRoot(dir);
  const recovered = await recover(root, notify, { owner, id });
  return stopSelected(root, owner, id, keepOpen, notify, recovered);
}

// One extension command (say, recording.get, status) on a live agent recording, with the key from its task file.
export async function callTask({ dir, owner, id }, cmd, args = {}, { signal, timeoutMs = 60000 } = {}) {
  const root = taskRoot(dir);
  // say also works while Stop waits for a chat page's closing reply
  const takes = task => task?.state === 'recording' || task?.state === 'closing' && isSay(cmd);
  const mine = activeTasks(root).filter(({ task }) => task.owner === owner && takes(task) && (!id || task.id === id));
  if (!mine.length) throw notFound();
  if (mine.length > 1) throw request('conflict', 'Name the recording: ' + mine.map(({ task }) => task.id).join(', ') + '.', 'Pass one of these IDs.');
  const { folder, task } = mine[0];
  const file = path.join(folder, `${task.instance}.call-${secret().slice(0, 32)}.json`);
  const reply = file.replace(/\.json$/, '.reply');
  const deadline = Date.now() + timeoutMs;
  try {
    writeRecord(file, { v: 1, cmd, args });
    for (;;) {
      const answer = readRecord(reply);
      if (answer?.ok) return answer.result;
      if (answer) throw request(answer.error.code, answer.error.message, answer.error.hint);
      if (signal?.aborted) throw request('unavailable', 'Request cancelled.');
      if (!takes(readRecord(activeFile(folder)))) throw request('conflict', 'The recording has stopped.', 'Run status, then read the saved recording.');
      if (Date.now() >= deadline) throw request('timeout', 'The recording did not answer.', 'Run status.');
      await delay(50);
    }
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmSync(reply, { force: true });
  }
}

export async function browserCommand(verb, args, flags, output, notify = console.error) {
  const optionsByVerb = {
    start: ['profile', 'browser', 'idleTimeout', 'show', 'foreground', 'chat', 'video'],
    stop: ['keepOpen'], status: [], signin: ['profile', 'browser'], export: ['as', 'out'], studio: [],
  };
  if (!Object.hasOwn(optionsByVerb, verb) || args.length > (verb === 'status' ? 0 : 1) ||
      Object.keys(flags).some(key => !['dir', 'agentBrowser', ...optionsByVerb[verb]].includes(key))) {
    throw new Error('Unsupported arguments for ' + verb + '.');
  }
  if (verb === 'start') requirePermission(flags.dir);
  const root = taskRoot(flags.dir);
  if (verb === 'start') roomToStart(root);
  const { owner, token } = identity();
  sweep(root);
  const recovered = await recover(root, notify, verb === 'stop' ? { owner, id: args[0] } : null);
  if (verb === 'start' || verb === 'status') await rescueBeside(root);
  const report = result => output({ ...result, ...(recovered.length && { recovered: recovered.map(item => item.status) }) });
  if (verb === 'status') return report(listed(root));
  if (verb === 'studio') {
    const target = args[0] === undefined ? {} : RECORDING_ID.test(args[0]) ? { id: args[0] } : { file: args[0] };
    return report(await openStudio({ dir: dirOf(root), ...target }));
  }
  if (verb === 'export') {
    if (flags.as !== 'file') throw new Error('Use offview export ID --as file --out FILE.');
    notify('This file is the complete, unblurred original of the recording. Hand it only to the person you are working for.');
    return report(await exportFile({ dir: dirOf(root), owner, id: args[0], out: flags.out }));
  }
  if (verb === 'stop') return report(await stopSelected(root, owner, args[0], flags.keepOpen, notify, recovered));
  const options = { root, profile: flags.profile, browser: flags.browser && path.resolve(flags.browser), owner };
  if (verb === 'signin') {
    if (!options.profile || args.length > 1) throw new Error('Use offview signin [URL] --profile NAME.');
    if (args.length && !/^https?:\/\//i.test(args[0])) throw new Error('Use an HTTP or HTTPS address.');
    options.signin = args.length ? new URL(args[0]).href : 'about:blank';
    notify('Agents using this profile can act as you on sites you sign in to. Recorded chat pages show everything the site shows, including other conversation titles. Sign in, then close the window.');
    return keep(options, report, notify);
  }
  if (args.length !== 1 || !args[0].trim()) throw new Error('Give the recording a name.');
  const idleMs = Number(flags.idleTimeout ?? 30) * 60000;
  if (!Number.isFinite(idleMs) || idleMs <= 0) throw new Error('Use a positive --idle-timeout in minutes.');
  checkVideo(flags.video);
  Object.assign(options, { name: args[0], show: flags.show, idleMs, video: flags.video, ...(flags.chat !== undefined && { chat: chatUrl(flags.chat) }) });
  const ready = result => report({ ...result, ...(token && { token, tokenEnv: 'OFFVIEW_TASK_TOKEN' }) });
  if (flags.foreground) return keep({ ...options, foreground: true }, ready, notify);
  ready(await launchDetached(options, notify));
}

if (isMain(import.meta.url) && process.argv[2] === '--launch' && process.argv[3] && process.argv[3] === process.env.OFFVIEW_LAUNCH) {
  const handoff = process.argv[3];
  for (const end = Date.now() + 30000; fs.existsSync(handoff + '.hold');) {
    if (Date.now() >= end) process.exit(1);
    await delay(20);
  }
  const options = readRecord(handoff);
  if (!options) process.exit(1);
  const notices = [];
  const send = message => writeRecord(handoff + '.reply', { pid: process.pid, notices, ...message });
  delete process.env.OFFVIEW_NODE;
  delete process.env.OFFVIEW_KEEPER;
  delete process.env.OFFVIEW_LAUNCH;
  send({});
  let started = false;
  keep(options, ready => { send({ ready }); started = true; }, notice => { notices.push(notice); send({}); })
    .catch(error => { if (!started) send({ error: error.message }); });
} else if (isMain(import.meta.url) && process.send) {
  const send = message => {
    if (process.connected) process.send(message, () => {});
  };
  process.once('message', options => keep(options, ready => send({ ready }), notice => send({ notice }))
    .catch(error => send({ error: error.message })));
}
