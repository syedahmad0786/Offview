// The analytics sender for the service worker. Off until the person turns it on; then the allow-listed events
// (core/telemetry.js) are kept in memory for a few seconds and sent together in one POST to PostHog's /batch/
// endpoint, with a short timeout, no cookies, no referrer and no retry. Turning it off drops what is waiting, aborts
// a request in flight and deletes the install id. Every request body is kept verbatim (the last LOG_MAX) for
// Settings > Usage data > What was sent and `offview telemetry show`. Nothing here can fail a recording, an export
// or a command: every entry point catches its own errors.
// deps: storage (chrome.storage.local-like get/set), fetch, version (string or function), nav (navigator), now?, setTimer?/clearTimer?, uuid?
import { TOKEN, HOST, PATH, STATE_KEY, LOG_KEY, TEST_HOST_KEY, LOG_MAX, fromDiag, buildEvent, eventProblem, payloadProblem, browserFamily, osFamily } from './telemetry.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FROM = ['panel', 'cli'];
// tests point the sender at a local stub server; only a loopback http address is ever accepted
export const loopbackHost = (v) => (typeof v === 'string' && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(v) ? v : null);

export function createTelemetry({
  storage, fetch, version = '0', nav = {}, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout,
  uuid = () => crypto.randomUUID(), token = TOKEN, host = HOST, flushMs = 5000, batchMax = 20, timeoutMs = 5000, throttleMs = 600000, autoRunMs = 3600000, autoGraceMs = 15000,
} = {}) {
  let state = null; // null until read from storage: treated as off
  let testHost = null;
  let queue = [];
  let timer = null;
  const inflight = new Set(); // every request still running: off aborts them all
  let holds = 0;
  let writes = Promise.resolve();
  const throttled = new Map();
  let autoVideoUntil = 0; // an automatic video is running (or just ended) until then
  let ctx = null; // read on first use: the manifest and navigator are not there when some tests load the worker
  const context = () => {
    if (ctx) return ctx;
    let v = '0';
    try { v = String(typeof version === 'function' ? version() : version); } catch (e) { /* unknown */ }
    ctx = { version: /^\d{1,4}(\.\d{1,4}){0,3}$/.test(v) ? v : '0', browser: browserFamily(nav), os: osFamily(nav) };
    return ctx;
  };

  function valid(s) { return !!s && s.enabled === true && typeof s.installId === 'string' && UUID_RE.test(s.installId); }
  function halt() {
    queue = [];
    if (timer) { clearTimer(timer); timer = null; }
    for (const c of inflight) { try { c.abort(); } catch (e) { /* already done */ } }
    inflight.clear();
    throttled.clear();
    autoVideoUntil = 0;
  }
  function apply(s) {
    state = valid(s) ? { enabled: true, installId: s.installId, changedAt: s.changedAt || null, changedFrom: s.changedFrom || null }
      : { enabled: false, changedAt: (s && s.changedAt) || null, changedFrom: (s && s.changedFrom) || null };
    if (!state.enabled) halt();
  }
  const ready = (async () => {
    try {
      const r = await storage.get([STATE_KEY, TEST_HOST_KEY]);
      if (state === null) apply(r[STATE_KEY]);
      testHost = loopbackHost(r[TEST_HOST_KEY]);
    } catch (e) { if (state === null) apply(null); }
  })();

  // chrome.storage.onChanged: another context (or this one) changed the switch
  function onChanged(changes, area) {
    if (area !== 'local' || !changes) return;
    if (STATE_KEY in changes) apply(changes[STATE_KEY].newValue);
    if (TEST_HOST_KEY in changes) testHost = loopbackHost(changes[TEST_HOST_KEY].newValue);
  }

  function enqueue(mapped) {
    if (!state || !state.enabled || holds > 0 || !token) return false;
    // An automatic video ends both in Studio's agent video result and in its own auto-export record. Studio runs one
    // export at a time, so an agent video result that arrives while an automatic video runs (or within a few seconds
    // of its record, as page diagnostics arrive late) is that video's, and only its record is counted.
    if (mapped.autoVideo === 'running') { autoVideoUntil = now() + autoRunMs; return false; }
    if (mapped.autoVideo === 'ended') autoVideoUntil = now() + autoGraceMs;
    if (mapped.agentVideo && now() < autoVideoUntil) return false;
    if (!mapped.event) return false;
    if (mapped.throttle) {
      const last = throttled.get(mapped.throttle);
      if (last != null && now() - last < throttleMs) return false;
      throttled.set(mapped.throttle, now());
    }
    const e = buildEvent(mapped, { installId: state.installId, ...context() });
    if (eventProblem(e)) return false;
    queue.push(e);
    if (queue.length > 50) queue.shift();
    if (queue.length >= batchMax) void flush();
    else if (!timer) timer = setTimer(() => { timer = null; void flush(); }, flushMs);
    return true;
  }

  // One sanitized diagnostics entry. Returns whether it became an event waiting to be sent.
  function observe(entry) {
    try {
      if (!state || !state.enabled || holds > 0 || !token) return false;
      const m = fromDiag(entry);
      return m ? enqueue(m) : false;
    } catch (e) { return false; }
  }

  function log(entry) {
    writes = writes.then(async () => {
      const cur = (await storage.get(LOG_KEY))[LOG_KEY];
      const list = Array.isArray(cur) ? cur : [];
      list.push(entry);
      await storage.set({ [LOG_KEY]: list.slice(-LOG_MAX) });
    }).catch(() => {});
    return writes;
  }

  async function flush() {
    try {
      if (timer) { clearTimer(timer); timer = null; }
      if (!queue.length || !state || !state.enabled || !token) { queue = []; return; }
      const id = state.installId;
      const batch = queue.splice(0, 50);
      const body = { api_key: token, batch };
      if (payloadProblem(body)) return;
      // the switch is read again just before sending: Settings, the CLI or another worker may have turned it off
      const cur = (await storage.get(STATE_KEY))[STATE_KEY];
      if (!valid(cur) || cur.installId !== id || !state.enabled) { apply(cur); return; }
      const text = JSON.stringify(body);
      const url = (testHost || host) + PATH;
      const ctl = new AbortController();
      inflight.add(ctl);
      const t = setTimer(() => ctl.abort(), timeoutMs);
      let status;
      try {
        const r = await fetch(url, { method: 'POST', body: text, headers: { 'Content-Type': 'application/json' }, credentials: 'omit',
          referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error', signal: ctl.signal });
        status = r.status;
      } catch (e) {
        status = ctl.signal.aborted ? (state.enabled ? 'timeout' : 'cancelled (switched off)') : 'network error';
      } finally {
        clearTimer(t);
        inflight.delete(ctl);
      }
      await log({ at: now(), url, status, body: text });
      if (queue.length && state.enabled && !timer) timer = setTimer(() => { timer = null; void flush(); }, flushMs);
    } catch (e) { /* analytics never fails anything */ }
  }

  // The person's switch. from: 'panel' (Settings) or 'cli' (offview telemetry on|off).
  async function set(enabled, from) {
    await ready;
    const changedFrom = FROM.includes(from) ? from : 'panel';
    const cur = (await storage.get(STATE_KEY))[STATE_KEY];
    if (enabled === true) {
      if (valid(cur)) { apply(cur); return status(); }
      const next = { enabled: true, installId: uuid(), changedAt: now(), changedFrom };
      await storage.set({ [STATE_KEY]: next });
      apply(next);
      enqueue({ event: 'analytics_enabled', props: { surface: changedFrom } });
    } else {
      const next = { enabled: false, changedAt: now(), changedFrom };
      halt();
      await storage.set({ [STATE_KEY]: next });
      apply(next);
    }
    return status();
  }

  async function status() {
    await ready;
    let sent = [];
    try { const r = (await storage.get(LOG_KEY))[LOG_KEY]; if (Array.isArray(r)) sent = r; } catch (e) { /* none */ }
    return {
      enabled: !!(state && state.enabled), inert: !token, installId: state && state.enabled ? state.installId : null,
      changedAt: (state && state.changedAt) || null, changedFrom: (state && state.changedFrom) || null,
      host: testHost || host, waiting: queue.length, sent,
    };
  }

  // While an agent command that asked not to be tracked (DO_NOT_TRACK in the caller's environment) runs, nothing
  // it causes becomes an event. Returns the release function.
  function hold() {
    holds++;
    let done = false;
    return () => { if (!done) { done = true; holds--; } };
  }

  return { ready, observe, onChanged, set, status, hold, flush, get enabled() { return !!(state && state.enabled); } };
}
