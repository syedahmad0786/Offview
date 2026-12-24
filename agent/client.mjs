// Offview agent SDK for Node: talks to the native messaging host over the local pipe/socket.
//   import { Offview } from './agent/client.mjs';
//   const offview = new Offview({ agent: 'my-agent' });
//   await offview.call('start', { scope: 'urls', urls: ['mail.google.com'] });
//   await offview.mark('agent: starting invoice task');
// Every method resolves with the command's result or rejects with an OffviewError { code, message, hint }.
// No dependencies: plain Node ESM (Node 24 or newer).
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { agentDir, endpoint, readToken } from './paths.mjs';
import { CLIENT_LABEL, HOST_LABEL, TELEMETRY_ENV } from './legacy.mjs';
import { lineDecoder, nonce, mac, macEqual, MAX_LINE, MAX_REPLY_CHARS, requestTimeoutMs } from './wire.mjs';
import { preparePrivateFile, writePrivateFile } from './files.mjs';
import '../extension/shared/video-omissions.js';
import { validJobId } from '../extension/agent/media-protocol.js';
import { BY_NAME, checkValue, sessionKey as keySchema, validVideoJobId } from '../extension/agent/protocol.js';
import { codingClient } from './coding-client.mjs';
import { parseTranscript, chatTime, CHAT_IMPORT_MAX } from '../extension/core/conversation.js';
import { recordingResult } from '../extension/agent/recording-alert.js';

const chatAt = (v) => String(v instanceof Date ? v.getTime() : chatTime(v) ?? v);

export class OffviewError extends Error {
  constructor(code, message, hint, omissions) {
    super(message);
    this.name = 'OffviewError';
    this.code = code;
    if (hint) this.hint = hint;
    if (code === 'needs_person' && omissions) this.omissions = globalThis.ABX.videoOmissions(omissions, true);
    if (code === 'needs_person' && validVideoJobId(omissions?.jobId)) this.jobId = omissions.jobId;
    if (this.jobId && typeof omissions.recordingId === 'string' && omissions.recordingId.length <= 64) this.recordingId = omissions.recordingId;
  }
  toJSON() { return { code: this.code, message: this.message, ...(this.hint ? { hint: this.hint } : {}), ...this.omissions, ...(this.jobId ? { jobId: this.jobId } : {}), ...(this.recordingId ? { recordingId: this.recordingId } : {}) }; }
}

const NOT_RUNNING_HINT = 'Open the browser that has Offview, turn on Settings > Agent control, and run "offview doctor" if it still fails.';
export const VIDEO_WAIT_MS = 60 * 60 * 1000;
const VIDEO_POLL_MS = 5000;
const VIDEO_POLL_TIMEOUT_MS = 10000;
const WAIT_HINT = 'The video was not cancelled. Check its status again using the same recording and job IDs.';
export const MEDIA_WAIT_MS = 40 * 60 * 1000;
const MEDIA_POLL_MS = 2000;
const MEDIA_WAIT_HINT = 'The render was not cancelled. Check it again with the same job ID.';

// DO_NOT_TRACK (any value but 0 or false) or OFFVIEW_TELEMETRY=0|false|off: usage data sharing is off for the
// offview command and the MCP server in this environment, whatever the switch in Settings says (docs/TELEMETRY.md).
export function telemetryForcedOff(env = process.env) {
  const dnt = String(env.DO_NOT_TRACK ?? '').trim().toLowerCase();
  const bt = String(env.OFFVIEW_TELEMETRY ?? '').trim().toLowerCase();
  if (dnt && dnt !== '0' && dnt !== 'false') return 'DO_NOT_TRACK';
  if (['0', 'false', 'off', 'no'].includes(bt)) return 'OFFVIEW_TELEMETRY';
  if (['0', 'false', 'off', 'no'].includes(String(env[TELEMETRY_ENV] ?? '').trim().toLowerCase())) return TELEMETRY_ENV;
  return null;
}

export class Offview {
  // client: 'cli' or 'mcp', sent with each request so the extension can say which kind of caller used a feature
  constructor({ dir = agentDir(), agent = null, sessionKey = undefined, timeoutMs, client = null, env = process.env, transport, coding } = {}) {
    this.dir = dir;
    this.agent = agent;
    this.client = client === 'cli' || client === 'mcp' ? client : null;
    this.codingEnv = { CLAUDE_CODE_SESSION_ID: env.CLAUDE_CODE_SESSION_ID, CLAUDECODE: env.CLAUDECODE, CODEX_THREAD_ID: env.CODEX_THREAD_ID };
    this.coding = coding;   // the calling agent's own chat log, where the caller already knows it
    this.noTrack = !!telemetryForcedOff(env);
    this.sessionKey = sessionKey;
    this.timeoutMs = timeoutMs;
    this.transport = transport;
    if (!transport) this.endpoint = endpoint(dir);
  }

  // One connection per call: the browser may restart between calls, and a stale connection is worse than a new one.
  // stay(socket): keep the connection open after the answer.
  async call(cmd, args = {}, { signal, timeoutMs = this.timeoutMs ?? requestTimeoutMs(cmd, args) + 10000, meta, stay } = {}) {
    const cancelled = () => new OffviewError('cancelled', 'The request was cancelled.');
    if (signal?.aborted) throw cancelled();
    if (args && typeof args === 'object' && !Array.isArray(args) && !Object.hasOwn(args, 'editHandle') && BY_NAME.get(cmd)?.args.properties.sessionKey) {
      const key = args.sessionKey === undefined ? this.sessionKey : args.sessionKey;
      if (key !== undefined) {
        const error = checkValue(keySchema, key, 'sessionKey');
        if (error) throw new OffviewError('bad_request', error);
        args = { ...args, sessionKey: key };
      }
    }
    const req = { v: 1, id: String(Date.now()), cmd, args };
    if (this.agent) req.agent = String(this.agent).slice(0, 60);
    if (this.client) req.client = this.client;
    if (cmd === 'start' && this.client) req.coding = this.coding || codingClient(this.agent, this.codingEnv, meta);
    if (this.noTrack) req.noTrack = true;
    const result = (r = {}) => {
      if (r.ok) return recordingResult(cmd, args, r.result);
      throw Object.assign(new OffviewError(r.error?.code || 'internal', r.error?.message || 'Command failed', r.error?.hint,
        cmd === 'video.export' || cmd === 'video.status' ? r.error : null), { sent: r.error?.forwarded !== false });
    };
    if (this.transport) return result(await this.transport(req, { timeoutMs, signal }));
    let token;
    try { token = readToken(this.dir); } catch (e) {
      const message = e.code === 'ENOENT' ? 'The Offview bridge is not installed for this user (no token)' : e.message;
      throw new OffviewError('unavailable', message, 'Run: offview install (node agent/offview.mjs install from the Offview folder), then turn on Settings > Agent control.');
    }
    return new Promise((resolve, reject) => {
      const sock = net.connect(this.endpoint);
      let state = 'challenge';
      let cnonce = null;
      let done = false;
      const end = (err, val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (!err && stay) stay(sock); else sock.destroy();
        // the command was sent: Offview may have acted on it even though no answer came back
        if (err && state === 'req' && err.sent === undefined) err.sent = true;
        if (err) reject(err); else resolve(val);
      };
      const abort = () => end(cancelled());
      const timer = setTimeout(() => end(new OffviewError('timeout', 'Offview did not answer within ' + Math.round(timeoutMs / 1000) + ' s')), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      sock.on('error', (e) => {
        if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') end(new OffviewError('unavailable', 'Offview is not reachable: the browser is closed, Agent control is off, or the bridge is not installed', NOT_RUNNING_HINT));
        else end(new OffviewError('unavailable', 'Could not reach Offview: ' + e.message, NOT_RUNNING_HINT));
      });
      sock.on('close', () => end(new OffviewError('unavailable', 'The connection to Offview closed before an answer', NOT_RUNNING_HINT)));
      const feed = lineDecoder((line) => {
        let m;
        try { m = JSON.parse(line); } catch (e) { return end(new OffviewError('internal', 'Bad reply from the bridge')); }
        if (done) return;
        if (!m || typeof m !== 'object') return end(new OffviewError('internal', 'Bad reply from the bridge'));
        if (state === 'challenge') {
          if (m.type !== 'challenge' || typeof m.nonce !== 'string') return end(new OffviewError('internal', 'Unexpected greeting from the bridge'));
          cnonce = nonce();
          state = 'auth';
          sock.write(JSON.stringify({ type: 'auth', mac: mac(token, CLIENT_LABEL, m.nonce), cnonce }) + '\n');
        } else if (state === 'auth') {
          if (m.type === 'denied') return end(new OffviewError('forbidden', 'The bridge refused the token', 'The token file changed after the browser started the bridge. Turn Agent control off and on again, or restart the browser.'));
          if (m.type !== 'ready' || !macEqual(m.mac, mac(token, HOST_LABEL, cnonce))) return end(new OffviewError('forbidden', 'The process on the Offview pipe could not prove it holds the token; nothing was sent', 'Another program may be using the pipe name. Restart the browser.'));
          state = 'req';
          sock.write(JSON.stringify({ type: 'req', id: 1, req }) + '\n');
        } else if (m.type === 'res') {
          try { end(null, result(m.res || {})); } catch (e) { end(e); }
        }
      }, () => state === 'req' ? 3 * MAX_REPLY_CHARS + MAX_LINE : MAX_LINE);
      sock.on('data', (chunk) => {
        try { feed(chunk); } catch (e) { end(new OffviewError('internal', 'Bad reply from the bridge: ' + e.message)); }
      });
    });
  }

  status(args) { return this.call('status', args); }
  health(args) { return this.call('health', args); }
  tabs(args) { return this.call('tabs.list', args); }
  addTabs(tabIds, args) { return this.call('tabs.add', { ...args, tabIds }); }
  start(args = {}) { return this.call('start', args); }
  // With export.walkthrough the stop waits for the finished video (wait: false returns the job instead).
  async stop(args = {}, { signal, wait = true, timeoutMs } = {}) {
    let res;
    try {
      res = await this.call('stop', args, signal ? { signal } : undefined);
      const job = res?.walkthrough;
      if (!wait || !job?.jobId) return res;
      const end = await this.waitForMedia(job.jobId, { signal, sessionKey: args.sessionKey, timeoutMs: Math.min(timeoutMs ?? MEDIA_WAIT_MS, MEDIA_WAIT_MS), first: job });
      return recordingResult('stop', args, { ...res, walkthrough: { ...job, ...end } });
    } catch (e) {
      if (e instanceof OffviewError && validJobId(res?.walkthrough?.jobId)) {
        e.jobId = res.walkthrough.jobId;
        e.recordingId = res.sessionId;
        e.hint = 'Check this job with the same task key. Do not repeat Stop or start another render.';
      } else if (args.export?.walkthrough && e.sent && ['timeout', 'unavailable', 'cancelled'].includes(e.code)) {
        e.hint = 'Stop may have completed. Check status with the same task key for the stopped recording and walkthrough job. Do not repeat Stop or start another render.';
      }
      throw e;
    }
  }
  mark(label, args = {}) { return this.call('mark', Object.assign({ label }, args)); }
  note(text, args = {}) { return this.call('note', Object.assign({ text }, args)); }
  // One turn of the conversation: say('Opening Gmail', { role: 'agent', kind: 'action' }); at may be a Date or ms.
  say(text, { at, ...args } = {}) { return this.call('say', Object.assign({ text }, args, at != null ? { at: chatAt(at) } : {})); }
  // A whole transcript after the fact (text in any supported format, or an array/object of messages). Parsed here
  // and sent in parts of CHAT_IMPORT_MAX messages; replace applies to the first part only, and a part sent again
  // adds nothing, so a failed import can simply be run again.
  async importChat(transcript, { replace, ...args } = {}) {
    const { messages, skipped } = parseTranscript(transcript);
    if (!messages.length) throw new OffviewError('bad_request', 'No messages from the person or the agent were found.', 'Each message needs a role (person/user or agent/assistant) and text.');
    const total = { sessionId: null, added: 0, duplicates: 0, removed: 0, skipped, placedAtStart: 0, placedAtEnd: 0, untimed: 0, parts: 0 };
    // an untimed message is said just after the one before it: its time is settled here, across the whole
    // transcript, so a part boundary never sends it back to the start
    let last = null, untimed = 0;
    const rows = messages.map((m) => {
      let when = m.at != null ? { at: String(m.at) } : m.t != null ? { t: m.t } : null;
      if (when) last = when; else if (last) { when = last; untimed++; }
      return { role: m.role, text: m.text, ...(when || {}), ...(m.kind ? { kind: m.kind } : {}) };
    });
    // a part stays well under the bridge's 1 MB request line
    const parts = [[]];
    let size = 0;
    for (const m of rows) {
      const n = Buffer.byteLength(JSON.stringify(m)) + 1;
      if (parts.at(-1).length >= CHAT_IMPORT_MAX || (parts.at(-1).length && size + n > 600 * 1024)) { parts.push([]); size = 0; }
      parts.at(-1).push(m);
      size += n;
    }
    for (const [i, part] of parts.entries()) {
      let r;
      try {
        r = await this.call('chat.import', { ...args, ...(total.sessionId ? { id: total.sessionId } : {}), messages: part, ...(replace && i === 0 ? { replace: true } : {}) });
      } catch (e) {
        if (!(e instanceof OffviewError)) throw e;
        // these are refused before anything is written; after any other failure the part may or may not be stored
        // (and so is a request that never reached Offview: e.sent is set only once it did)
        const before = !e.sent || ['disabled', 'forbidden', 'conflict', 'bad_request', 'not_found', 'unknown_command'].includes(e.code);
        const what = before ? 'was not stored' : 'may or may not be stored; running the import again adds nothing twice';
        // the first part: a refusal or a bridge that was never reached is passed on as it is
        if (!i && before) throw e;
        // each part is stored on its own: say what the parts before this one left in place
        const head = parts.length > 1 ? 'Part ' + (i + 1) + ' of ' + parts.length : 'The import';
        const tail = !i ? '' : ' ' + (i === 1 ? 'The part before it is' : 'The ' + i + ' parts before it are') + ' stored: ' + total.added + ' added.';
        const err = new OffviewError(e.code, head + ' ' + what + ' (' + e.code + ': ' + e.message + ')' + tail, e.hint);
        err.partial = { ...total };
        throw err;
      }
      total.sessionId = r.sessionId; total.parts++;
      for (const k of ['added', 'duplicates', 'removed', 'skipped', 'placedAtStart', 'placedAtEnd', 'untimed']) total[k] += r[k] || 0;
    }
    total.untimed += untimed;
    return total;
  }
  list(args = {}) { return this.call('recordings.list', args); }
  get(id = 'latest', args = {}) { return this.call('recording.get', Object.assign({ id }, args)); }
  async sop(id = 'latest', args = {}) { return (await this.call('recording.sop', Object.assign({ id }, args))).markdown; }
  async exportTo(file, id = 'latest', { overwrite, ...args } = {}) {
    preparePrivateFile(file, { dir: this.dir });
    const r = await this.call('recording.export', { id, ...args });
    const text = JSON.stringify(r.dump);
    writePrivateFile(file, text, { dir: this.dir, overwrite });
    return { id: r.id, file, bytes: Buffer.byteLength(text), redacted: r.redacted };
  }
  delete(id, args = {}) { return this.call('recording.delete', Object.assign({ id }, args)); }
  keep(id, keep = true) { return this.call('recording.keep', { id, keep }); }
  openStudio(id, args = {}) { return this.call('studio.open', Object.assign(id ? { id } : {}, args)); }
  video(id, { sessionKey, cut, zoom, presentation, ...opts } = {}) {
    return this.call('video.export', { id, ...(sessionKey === undefined ? {} : { sessionKey }), ...(cut === undefined ? {} : { cut }), ...(zoom === undefined ? {} : { zoom }), ...(presentation === undefined ? {} : { presentation }) }, opts);
  }
  videoStatus(id, jobId, args) { return this.call('video.status', { ...args, id, jobId }); }
  async waitForVideo(id, jobId, { signal, sessionKey, timeoutMs = VIDEO_WAIT_MS } = {}) {
    if (typeof id !== 'string' || !id || id.length > 64 || id === 'latest' || !validVideoJobId(jobId)) {
      throw new OffviewError('bad_request', 'Waiting requires the original explicit recording ID and job ID.');
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > VIDEO_WAIT_MS) {
      throw new OffviewError('bad_request', 'The video wait deadline must be greater than zero and at most 3600 seconds.');
    }
    const cancelled = () => new OffviewError('cancelled', 'Stopped waiting for video status.', WAIT_HINT);
    if (signal?.aborted) throw cancelled();
    const observer = new AbortController();
    const abort = () => observer.abort();
    const timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      for (;;) {
        const result = await this.call('video.status', { id, jobId, ...(sessionKey === undefined ? {} : { sessionKey }) }, { signal: observer.signal, timeoutMs: VIDEO_POLL_TIMEOUT_MS });
        if (observer.signal.aborted) break;
        if (result?.id !== id || result.jobId !== jobId || !['waiting_for_visibility', 'rendering', 'done'].includes(result.status)) {
          throw new OffviewError('internal', 'Offview returned an unexpected video job status.');
        }
        if (result.status === 'done') return result;
        await delay(VIDEO_POLL_MS, null, { signal: observer.signal });
      }
    } catch (e) {
      if (!observer.signal.aborted) throw e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
    if (signal?.aborted) throw cancelled();
    throw new OffviewError('timeout', 'Stopped waiting for video status at the client deadline.', WAIT_HINT);
  }
  // ---- media (docs/AGENT-MEDIA.md): what the recording holds, pictures of it, edit lists, and a render to a local file
  timeline(id = 'latest', args = {}) { return this.call('media.timeline', { id, ...args }); }
  frame(id, t, args = {}) { return this.call('media.frame', { id, t: Array.isArray(t) ? t : [t], ...args }); }
  sheet(id = 'latest', args = {}) { return this.call('media.sheet', { id, ...args }); }
  editSchema() { return this.call('edit.schema'); }
  saveEdit(id, edit, args = {}) { return this.call('edit.save', { id, edit, ...args }); }
  edits(id = 'latest', args = {}) { return this.call('edit.list', { id, ...args }); }
  edit(id, version, args = {}) { return this.call('edit.get', { id, version, ...args }); }
  deleteEdit(id, version, args = {}) { return this.call('edit.delete', { id, version, ...args }); }
  // Starts a render job. With wait: true, polls until the job ends and returns the finished job (file paths, sizes,
  // duration, SHA-256); a failed or cancelled job is returned as it is, with its error.
  async render(id = 'latest', { wait = false, signal, timeoutMs, ...args } = {}) {
    const job = await this.call('media.render', { id, ...args }, { signal });
    return wait ? this.waitForMedia(job.jobId, { signal, timeoutMs, sessionKey: args.sessionKey, first: job }) : job;
  }
  // The director (docs/DIRECTOR.md): the recording as a story, and one call that cuts it (with or without a
  // direction), saves the cut as an edit version and renders it. With wait: true the result has the finished files.
  storyboard(id = 'latest', args = {}) { return this.call('media.storyboard', { id, ...args }); }
  directionSchema() { return this.call('direction.schema'); }
  async direct(id = 'latest', { wait = false, signal, timeoutMs, ...args } = {}) {
    const res = await this.call('media.direct', { id, ...args }, { signal });
    if (!wait || !res.jobId) return res;
    return { ...res, ...await this.waitForMedia(res.jobId, { signal, timeoutMs, sessionKey: args.sessionKey, first: res }) };
  }
  mediaJob(jobId, args = {}) { return this.call('media.job', { ...args, jobId }); }
  cancelMedia(jobId, args = {}) { return this.call('media.cancel', { ...args, jobId }); }
  async waitForMedia(jobId, { signal, sessionKey, timeoutMs = MEDIA_WAIT_MS, first = null } = {}) {
    if (!validJobId(jobId)) throw new OffviewError('bad_request', 'Waiting requires the job ID that render returned.');
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MEDIA_WAIT_MS) throw new OffviewError('bad_request', 'The render wait deadline must be greater than zero and at most 2400 seconds.');
    const ended = (r) => ['done', 'failed', 'cancelled'].includes(r?.status);
    if (ended(first)) return first;
    const cancelled = () => new OffviewError('cancelled', 'Stopped waiting for the render.', MEDIA_WAIT_HINT);
    if (signal?.aborted) throw cancelled();
    const observer = new AbortController();
    const abort = () => observer.abort();
    const timer = setTimeout(abort, timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      for (;;) {
        const result = await this.call('media.job', { jobId, ...(sessionKey === undefined ? {} : { sessionKey }) }, { signal: observer.signal, timeoutMs: VIDEO_POLL_TIMEOUT_MS });
        if (observer.signal.aborted) break;
        if (ended(result)) return result;
        await delay(MEDIA_POLL_MS, null, { signal: observer.signal });
      }
    } catch (e) {
      if (!observer.signal.aborted) throw e;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
    if (signal?.aborted) throw cancelled();
    throw new OffviewError('timeout', 'Stopped waiting for the render at the client deadline.', MEDIA_WAIT_HINT);
  }
  settings() { return this.call('settings.get'); }
  setSettings(patch) { return this.call('settings.set', patch); }
  diagnostics() { return this.call('diagnostics.export'); }
}

export async function call(cmd, args, opts) { return new Offview(opts).call(cmd, args); }
