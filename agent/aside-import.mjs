// The person's import of an Aside task's chat into an Offview recording (docs/CONVERSATION.md). The person asks in
// Studio's Conversation pane or with "offview aside-import" at a terminal; the extension resolves the recording from
// its own store and sends { id, name, startedAt, endedAt, before } here: the kept part of the recording (a trim
// narrows it) and whether the request from just before it may be included (not when the start was trimmed away).
// The bridge then:
//   1. opens Aside's file read-only and lists the tasks that wrote during the recording, from metadata alone (times,
//      counts, the last seq); more than MAX_TASKS -> nothing is offered;
//   2. shows its own window (agent/aside-dialog.mjs) naming the recording and the tasks; the person picks one and
//      presses Import within 60 seconds, or nothing happens;
//   3. only then reads that task's rows, up to the seq frozen at step 1, inside the recording's window, plus, when
//      dest.before, the person's request just before the start (the window says so on its own line).
// One window at a time. No transcript row is read before the person's choice, none is read after a cancel, a timeout
// or an error. The rows go back to the extension operation that asked; the CLI only ever gets counts.
import { openAsideDb, listAsideTasks, readAsideTask, asideDbPath } from './aside-chat.mjs';
import { askPerson, cleanLabel, DIALOG_MS } from './aside-dialog.mjs';

const hhmm = (ms) => { const d = new Date(ms); return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':'); };
const day = (ms) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

export function taskLabel(t, n = 4) {
  return hhmm(t.first) + ' – ' + hhmm(t.last) + ' · ' + t.count + (t.count === 1 ? ' event' : ' events') + ' · task …' + t.session.slice(-n);
}
// The window's lines, one per task, each different: the session's end is a hint, lengthened until the lines differ;
// lines that still match (same times, count and id end) -> null, and nothing is offered.
export function taskLabels(tasks) {
  for (const n of [4, 8, 12]) {
    const labels = tasks.map((t) => taskLabel(t, n));
    if (new Set(labels).size === labels.length) return labels;
  }
  return null;
}
// The window's text: fixed sentences, each on its own short line; the only variable field (the recording's name) is
// cleaned and capped. dest.before: the task's request from just before the recording is included, and said so.
export function windowText(dest) {
  return [
    'Add the chat of one Aside task to the Offview recording',
    '“' + cleanLabel(dest.name || 'Untitled recording', 60) + '”, ' + day(dest.startedAt) + ' ' + hhmm(dest.startedAt) + ' – ' + hhmm(dest.endedAt) + '.',
    'Pick the task that did this work, then Import. Its messages from that time are added.',
    ...(dest.before ? ['Also added: that task\'s request from just before the recording started.'] : []),
    'Cancel, closing this window or waiting 60 seconds imports nothing.',
  ].join('\n');
}

// deps: { dbPath, sqlite (tests), ask (the window; tests pass their own), log, timeoutMs }
export function createAsideImporter({ dbPath = asideDbPath(), sqlite = null, ask = askPerson, log = () => {}, timeoutMs = DIALOG_MS } = {}) {
  let busy = false;
  const fail = (code, reason) => ({ ok: false, code, reason, messages: [] });
  async function run(dest) {
    if (!dest || typeof dest.id !== 'string' || !Number.isFinite(dest.startedAt) || !Number.isFinite(dest.endedAt) || dest.endedAt < dest.startedAt) return fail('bad_request', 'The recording to import into is not valid.');
    if (busy) return fail('busy', 'Another import window is already open. Answer it first.');
    busy = true;
    try {
      const from = dest.startedAt, to = dest.endedAt;
      let opened = await openAsideDb({ dbPath, sqlite });
      if (!opened.ok) return opened;
      let list;
      try { list = listAsideTasks(opened.db, { from, to }); } catch (e) { list = fail('error', 'Aside\'s task database could not be read. An Aside update may have changed it.'); } finally { try { opened.db.close(); } catch (e) { /* closed */ } }
      if (!list.ok) return list;
      if (!list.tasks.length) return fail('none', 'No Aside task wrote anything during this recording. Nothing was imported.');
      const choices = taskLabels(list.tasks);
      if (!choices) return fail('ambiguous', 'Two Aside tasks look the same in the list, so none is offered. Nothing was imported.');
      let answer;
      try { answer = await ask({ title: 'Offview: import an Aside task\'s chat', text: windowText(dest), choices, timeoutMs }); } catch (e) { answer = { code: 'no_confirm', reason: 'The confirmation window could not be shown. Nothing was imported.' }; }
      if (!answer || !Number.isInteger(answer.choice) || !list.tasks[answer.choice]) {
        const r = fail(answer?.code || 'denied', answer?.reason || 'The import was cancelled. Nothing was imported.');
        log('aside-import ' + r.code);
        return r;
      }
      const task = list.tasks[answer.choice];
      opened = await openAsideDb({ dbPath, sqlite });
      if (!opened.ok) return opened;
      let res;
      try { res = readAsideTask(opened.db, { session: task.session, from, to, maxSeq: task.maxSeq, before: dest.before === true }); } catch (e) { res = fail('error', 'Aside\'s task database could not be read. An Aside update may have changed it.'); } finally { try { opened.db.close(); } catch (e) { /* closed */ } }
      log('aside-import ' + (res.ok ? res.messages.length + ' messages' + (res.truncated ? ' (truncated)' : '') : 'failed: ' + res.code));
      return res.ok ? { ...res, source: { first: task.first, last: task.last, count: task.count } } : res;
    } finally {
      busy = false;
    }
  }
  return { run, get busy() { return busy; } };
}
