// One read of Aside's files at a time, in a worker, each with a limit after which it is stopped. A request nobody
// waits for any more is not read at all, so requests cannot pile up; the worker leaves when there is nothing to do.
import { Worker } from 'node:worker_threads';

export const READ_LIMIT_MS = 8000;
const IDLE_MS = 30000, YIELD_MS = 300;
const failed = (code, reason) => ({ ok: false, code, reason, messages: [] });
const late = () => failed('late', 'The answer was no longer waited for.');
const kindOf = r => r.report === true || r.tailTo !== undefined || r.stop === true ? 'end' : r.tabs === true ? 'tabs' : r.turn === true ? 'turn' : r.activeParents !== undefined ? 'parent' : 'chat';

export function createAsideReader({ log = () => {}, limitMs = READ_LIMIT_MS, idleMs = IDLE_MS, now = Date.now,
  start = () => new Worker(new URL('./aside-worker.mjs', import.meta.url)) } = {}) {
  let worker = null, active = null, seq = 0, idle = null;
  const waiting = [];

  function drop(w) {
    if (worker === w) worker = null;
    w.removeAllListeners();
    w.on('error', () => {});
    w.terminate();
  }
  function settle(reply) {
    const job = active;
    active = null;
    clearTimeout(job.timer);
    job.resolve(reply);
    next();
  }
  function open() {
    const w = start();
    w.on('message', m => {
      if (m.log) log(m.log);
      else if (active && m.id === active.id) settle(m.reply);
    });
    const lost = () => {
      if (worker !== w) return;
      drop(w);
      if (active) settle(failed('error', 'Aside\'s files could not be read.'));
    };
    w.on('error', lost);
    w.on('exit', lost);
    w.unref?.();
    return w;
  }
  function next() {
    if (active) return;
    clearTimeout(idle);
    const job = waiting.shift();
    if (!job) {
      idle = setTimeout(() => { if (worker && !active) drop(worker); }, idleMs);
      idle.unref?.();
      return;
    }
    const left = Math.min(limitMs, job.request.expires - now() || limitMs);
    if (left <= 0) { job.resolve(late()); return next(); }
    active = job;
    worker ||= open();
    limit(left);
    worker.postMessage({ id: job.id, request: job.request });
  }

  // Stops the running read once this much more time has passed.
  function limit(ms) {
    const job = active;
    clearTimeout(job.timer);
    job.timer = setTimeout(() => {
      log('aside-read stopped after its limit: ' + job.kind);
      drop(worker);
      settle(failed('slow', 'Aside\'s files took too long to read.'));
    }, ms);
  }

  return {
    // request.expires: when the asker stops waiting. A newer request of the same kind for the same task replaces one
    // that still waits. The end of a recording (request.stop, report or tailTo) goes first, and a read it finds running
    // has only a moment left.
    run(request = {}) {
      return new Promise(resolve => {
        const job = { id: ++seq, request, kind: kindOf(request), resolve };
        const same = waiting.findIndex(w => w.kind === job.kind && job.kind !== 'end' && w.request.session === request.session && w.request.key === request.key);
        if (same >= 0) waiting.splice(same, 1)[0].resolve(late());
        if (job.kind === 'end') {
          waiting.splice(waiting.findLastIndex(w => w.kind === 'end') + 1, 0, job);
          if (active && active.kind !== 'end') limit(YIELD_MS);
        } else waiting.push(job);
        next();
      });
    },
    get running() { return !!worker; },
    close() {
      clearTimeout(idle);
      for (const job of waiting.splice(0)) job.resolve(late());
      if (worker) drop(worker);
      if (active) settle(late());
    },
  };
}
