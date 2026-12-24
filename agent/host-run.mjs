// Offview native messaging host (started through agent/host.mjs). The browser starts it (chrome.runtime.connectNative) while Agent control is on
// and stops it when the extension disconnects or the browser closes. It listens on a local named pipe (Windows)
// or Unix socket, never TCP, authenticates each client with the token in the user's profile, and relays
// requests to the extension's command router. On Windows it serves nobody until the pipe's access list is the
// user's alone and network logons are denied. stdout carries only native messages; logs go to host.log.
import net from 'node:net';
import { Worker } from 'node:worker_threads';
import fs from 'node:fs';
import { agentDir, endpoint, ensureToken, tokenIsCurrent, logFile, IS_WIN } from './paths.mjs';
import { CLIENT_LABEL, HOST_LABEL } from './legacy.mjs';
import { saveSkill } from './skill-file.mjs';
import { cloud } from './cloud.mjs';
import { installedVoices, synthesize } from './narration.mjs';
import { createBackupFolder, backupDir } from './backup.mjs';
import { encodeNative, nativeDecoder, lineDecoder, multipartReply, nonce, mac, macEqual, MAX_LINE, MAX_TO_BROWSER, MAX_REPLY_CHARS, requestTimeoutMs } from './wire.mjs';
import { createMediaStore, exportsRoot, EXPORT_NAME } from './media-store.mjs';
import { hardenPipe } from './winacl.mjs';
import { createAsideImporter } from './aside-import.mjs';
import { installedSetup } from './mcp-setup.mjs';
import { createAsideReader } from './aside-reader.mjs';
import { readCodingSession } from './coding-record.mjs';
import { asideDbPath } from './aside-chat.mjs';
import { saveChoices } from './privacy-choices.mjs';
import { bindPopup, windowCapture } from './windows-capture.mjs';

const VERSION = '1.1.0';

export function browserHost({ dir, toBrowser, onReply, screen, ask, onPrivacy, log = () => {} }) {
  const media = createMediaStore({ agentDir: dir, log });
  const exportsStore = createMediaStore({ root: exportsRoot(), names: EXPORT_NAME, maxTotalBytes: Infinity, agentDir: dir, log });
  if (screen?.available) log('window video: started by ' + screen.origin + ' browser');
  const asideImporter = createAsideImporter({ log, ...(ask ? { ask } : {}) });
  const asideReader = createAsideReader({ log });
  // whether Aside's file exists, so the extension knows whether to offer the chat; nothing in it is read
  const asideAvailable = () => { try { return fs.existsSync(asideDbPath()); } catch (e) { return false; } };

  let binding;

  function onBrowser(m) {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'window-parent') {
      const reply = proof => { toBrowser({ type: m.type, proof }); };
      if (binding || screen?.origin !== 'aside') return reply(null);
      binding = bindPopup(dir, process.argv.slice(2), reply);
      return;
    }
    if (m.type === 'hello') { log('extension hello v' + m.v + ' ' + (m.version || '') + ' ' + (m.id || '')); return; }
    if (m.type === 'privacy') return onPrivacy?.(m);
    if (m.type === 'backup') return onBackup(m);
    if (m.type === 'cloud') {
      const reply = result => toBrowser({ type: 'cloud', id: m.id, ...result });
      return void cloud(m.op, m.args, { dir, browser: true }).then(result => reply({ result }), e => reply({ error: e.message }));
    }
    if (m.type === 'narration') return void onNarration(m);
    if (m.type === 'skill-export') {
      try { toBrowser({ type: m.type, ok: true, ...saveSkill(m.skill, dir) }); }
      catch (e) { toBrowser({ type: m.type, ok: false, message: e.message }); }
      return;
    }
    if (m.type === 'aside-import') return void onAsideImport(m);
    if (m.type === 'aside-record') return void onAsideRecord(m);
    if (m.type === 'coding-record') return void onCodingRecord(m);
    if (m.type === 'file') { (m.target === 'exports' ? exportsStore : media).onBrowser(m, toBrowser); return; }
    if (m.type === 'screen') return screen?.onBrowser(m);
    if (m.type === 'part' || m.type === 'res') onReply(m);
  }

  async function onNarration({ op, voice, text }) {
    const type = 'narration';
    try {
      if (op === 'voices') return toBrowser({ type, voices: await installedVoices() });
      if (op !== 'speak') throw new Error('Unknown narration request.');
      const { pcm, sampleRate } = await synthesize(voice, text);
      const size = 512 * 1024;
      for (let i = 0; i < pcm.length; i += size) {
        toBrowser({ type, sampleRate, data: pcm.subarray(i, i + size).toString('base64'), more: i + size < pcm.length });
      }
    } catch (e) { toBrowser({ type, error: e.message }); }
  }

  // The backup folder (agent/backup.mjs): the extension's own requests, answered on the same port.
  let backup = null;
  function onBackup(m) {
    let res;
    try { res = (backup ||= createBackupFolder({ root: backupDir(dir) })).handle(m); } catch (e) { res = { ok: false, error: String(e.message).slice(0, 200) }; }
    if (m.op === 'commit' || m.op === 'remove' || !res.ok) log('backup ' + String(m.op).slice(0, 12) + (res.ok ? '' : ' failed: ' + res.error));
    if (!toBrowser({ type: 'backup', id: m.id, ...res })) toBrowser({ type: 'backup', id: m.id, ok: false, error: 'Reply larger than 1 MB' });
  }

  // The person's import of an Aside task's chat (agent/aside-import.mjs): the extension's own request, for a recording it
  // resolved from its own store; the bridge shows its window and reads the chosen task's rows only after the person's
  // Import. Agents never send this: their requests arrive as { type: 'req' } from the socket and go to the router.
  async function onAsideImport(m) {
    let res;
    try { res = await asideImporter.run(m.dest); } catch (e) { res = { ok: false, code: 'error', reason: 'The Aside chat could not be read.', messages: [] }; }
    if (!toBrowser({ type: 'aside-import', id: m.id, ...res })) toBrowser({ type: 'aside-import', id: m.id, ok: false, code: 'error', reason: 'The Aside chat was larger than the bridge carries.', messages: [] });
  }

  // The Aside chat of a live recording the person opted in for (agent/aside-record.mjs): the extension's own request,
  // sent during recording, at Stop and for the linked task's closing turn. No socket command reaches it.
  async function onAsideRecord(m) {
    let res;
    try { const { type, id, ...request } = m; res = await asideReader.run(request); } catch (e) { res = { ok: false, code: 'error', reason: 'The Aside chat could not be read.', messages: [] }; }
    if (!toBrowser({ type: 'aside-record', id: m.id, ...res })) toBrowser({ type: 'aside-record', id: m.id, ok: false, code: 'error', reason: 'The Aside chat was larger than the bridge carries.', messages: [] });
  }

  let preview, idle;
  function sendCoding(reply) {
    if (!toBrowser(reply)) toBrowser({ type: 'coding-record', id: reply.id, ok: false, code: 'truncated', messages: [] });
  }
  function previewCoding(m) {
    if (!preview) {
      const worker = new Worker(new URL('./coding-preview.mjs', import.meta.url));
      worker.on('message', sendCoding);
      worker.on('error', () => log('Live task preview unavailable'));
      worker.on('exit', () => { if (preview === worker) preview = null; });
      preview = worker;
      worker.unref();
    }
    clearTimeout(idle);
    idle = setTimeout(() => { preview?.terminate(); preview = null; }, 15000).unref();
    preview.postMessage(m);
  }
  async function onCodingRecord(m) {
    try {
      if (m.preview === true) return previewCoding(m);
      sendCoding({ type: 'coding-record', id: m.id, ...await readCodingSession(m) });
    } catch {
      sendCoding({ type: 'coding-record', id: m.id, ok: false, code: 'error', messages: [] });
    }
  }

  function close() {
    binding?.stdin.end();
    screen?.close();
    media.abortAll();
    exportsStore.abortAll();
    clearTimeout(idle);
    preview?.terminate();
    asideReader.close();
  }
  const hello = () => ({ type: 'hello', v: 1, version: VERSION, listening: true, pid: process.pid, setup: installedSetup(dir), asideAvailable: asideAvailable(), screenAvailable: !!screen?.available && screen.origin === 'aside', screenOrigin: screen?.origin || null });
  return { onBrowser, hello, asideAvailable, close };
}

// The bridge process: agent/host.mjs runs it with the person's real window (agent/aside-dialog.mjs). ask: a stand-in
// for that window, passed only by the unshipped test entry tests/aside-host.mjs; nothing in production sets it.
export function runHost({ ask = null } = {}) {
  const AUTH_TIMEOUT_MS = 5000;
  const MAX_CLIENTS = 16;
  const MAX_REQUESTS_PER_CLIENT = 8;
  const MAX_REQUESTS = 32;
  const MAX_HELD = 32;
  const HARDEN_ATTEMPTS = 3;
  const HARDEN_RETRY_MS = 30000;
  const ASIDE_START_TIMEOUT_MS = 150000;
  const dir = agentDir();
  const token = ensureToken(dir);
  const where = endpoint(dir);
  const origin = process.argv.slice(2).find((a) => a.startsWith('chrome-extension://')) || '';
  const screen = IS_WIN ? windowCapture(dir, toBrowser) : null;
  // The person's site and privacy choices, for the browsers Offview opens for agents. Only this bridge takes them.
  const onPrivacy = ({ browser, choices }) => {
    try { if (saveChoices(dir, browser, choices)) toBrowser({ type: 'privacy', browser, saved: choices }); } catch (e) { log('privacy choices not saved: ' + e.code); }
  };
  const host = browserHost({ dir, toBrowser, onReply, screen, ask, onPrivacy, log });
  const { asideAvailable } = host;

  function log(msg) {
    try {
      const f = logFile(dir);
      try { if (fs.statSync(f).size > 512 * 1024) fs.renameSync(f, f + '.1'); } catch (e) { /* new file */ }
      fs.appendFileSync(f, new Date().toISOString() + ' [' + process.pid + '] ' + msg + '\n', { mode: 0o600 });
    } catch (e) { /* logging is best effort */ }
  }

  function toBrowser(obj) {
    const buf = encodeNative(obj);
    if (buf.length - 4 > MAX_TO_BROWSER) return false;
    process.stdout.write(buf);
    return true;
  }

  let seq = 0;
  const pending = new Map();   // browser request id -> { client, clientId, timer, parts }
  let partChars = 0;
  const dec = nativeDecoder();
  process.stdin.on('data', (chunk) => {
    let msgs;
    try { msgs = dec.push(chunk); } catch (e) { log('bad native message: ' + e.message); return shutdown(1); }
    for (const m of msgs) host.onBrowser(m);
  });
  process.stdin.on('end', () => { log('browser closed the connection'); shutdown(0); });
  process.stdin.on('error', () => shutdown(0));

  function onReply(m) {
    const p = pending.get(m.id);
    if (!p) return;
    if (m.type === 'part') {
      p.parts ||= multipartReply();
      const before = p.parts.chars;
      let json;
      try {
        json = p.parts.push(m, MAX_REPLY_CHARS - partChars);
      } catch (e) {
        partChars += p.parts.chars - before;
        return fail(m.id, 'internal', e.message);
      }
      partChars += p.parts.chars - before;
      if (json !== undefined) finish(m.id, json);
    } else if (m.type === 'res') {
      if (typeof m.json !== 'string') return fail(m.id, 'internal', 'Invalid response from the browser');
      finish(m.id, m.json);
    }
  }

  function takePending(id) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    p.requests.delete(id);
    clearTimeout(p.timer);
    partChars -= p.parts?.chars || 0;
    return p;
  }

  function finish(id, json) {
    if (!currentCredential()) return;
    const p = takePending(id);
    if (p) writeClient(p.client, '{"type":"res","id":' + JSON.stringify(p.clientId) + ',"res":' + json + '}');
  }

  function currentCredential() {
    if (closing) return false;
    if (tokenIsCurrent(dir, token)) return true;
    log('token changed or missing; stopping for a fresh handshake');
    shutdown(0);
    return false;
  }

  function fail(id, code, message) {
    const p = takePending(id);
    if (p) {
      if (p.cancellable && code === 'timeout') toBrowser({ type: 'cancel', id });
      writeClient(p.client, errRes(p.clientId, code, message));
    }
  }

  // ---------- client side (pipe / socket) ----------
  function writeClient(sock, line) { if (!sock.destroyed) sock.write(line + '\n'); }
  // forwarded: false marks a refusal the bridge gave itself, before the request reached Offview (nothing was done)
  const errRes = (id, code, message, hint, forwarded) => JSON.stringify({ type: 'res', id, res: { v: 1, id: null, ok: false, error: Object.assign({ code, message }, hint ? { hint } : {}, forwarded === false ? { forwarded } : {}) } });

  // Windows: a connection made before the pipe is private was opened under Node's default access list. It is held,
  // sent nothing and never read, and destroyed once the access list is settled either way. The script that sets the
  // access list is two of these, which is why they are held and not destroyed on arrival.
  let serving = !IS_WIN;
  const held = new Set();
  function hold(sock) {
    sock.on('error', () => {});
    if (held.size >= MAX_HELD) { sock.destroy(); return; }
    held.add(sock);
    sock.on('close', () => held.delete(sock));
  }
  function dropHeld() {
    for (const sock of held) sock.destroy();
    held.clear();
  }

  let clients = 0;
  function onClient(sock) {
    if (!serving) { hold(sock); return; }
    if (clients >= MAX_CLIENTS) { sock.destroy(); return; }
    clients++;
    sock.on('error', () => {});
    const requests = new Set();
    const staying = new Set();   // "I am here" of an agent in the person's own Chrome: holds until this connection ends
    const n = nonce();
    let authed = false;
    const authTimer = setTimeout(() => { if (!authed) sock.destroy(); }, AUTH_TIMEOUT_MS);
    sock.on('close', () => {
      clients--;
      clearTimeout(authTimer);
      for (const id of requests) {
        if (takePending(id)?.cancellable) toBrowser({ type: 'cancel', id });
      }
      for (const id of staying) toBrowser({ type: 'gone', id });
    });
    writeClient(sock, JSON.stringify({ type: 'challenge', v: 1, nonce: n, version: VERSION }));
    const feed = lineDecoder((line) => {
      let m;
      try { m = JSON.parse(line); } catch (e) { writeClient(sock, errRes(null, 'bad_request', 'Not JSON')); return; }
      if (!m || typeof m !== 'object') { writeClient(sock, errRes(null, 'bad_request', 'Expected a JSON object')); return; }
      if (!currentCredential()) { sock.destroy(); return; }
      if (!authed) {
        if (m.type !== 'auth' || !macEqual(m.mac, mac(token, CLIENT_LABEL, n)) || typeof m.cnonce !== 'string' || m.cnonce.length < 16) {
          log('client denied');
          writeClient(sock, JSON.stringify({ type: 'denied' }));
          sock.end();
          return;
        }
        authed = true;
        clearTimeout(authTimer);
        writeClient(sock, JSON.stringify({ type: 'ready', mac: mac(token, HOST_LABEL, m.cnonce) }));
        return;
      }
      if (m.type !== 'req' || !m.req || typeof m.req !== 'object') { writeClient(sock, errRes(m.id ?? null, 'bad_request', 'Expected {"type":"req","id":..,"req":{"cmd":..}}')); return; }
      if (requests.size >= MAX_REQUESTS_PER_CLIENT || pending.size >= MAX_REQUESTS) {
        writeClient(sock, errRes(m.id ?? null, 'unavailable', 'The Offview bridge is busy; try again after outstanding requests finish', undefined, false));
        return;
      }
      const id = ++seq;
      // "offview aside-import": a person at a terminal asks the extension to start the import; the extension resolves
      // the recording and the bridge's own window decides. The reply carries counts and a status, never messages.
      const aside = m.req.cmd === 'aside.import';
      if (aside && Object.hasOwn(m.req.args || {}, 'editHandle')) { writeClient(sock, errRes(m.id ?? null, 'forbidden', 'An edit prompt cannot import a chat.')); return; }
      // marked as the CLI's: a convention the stock clients keep, not the caller's identity; the window is what authorizes
      if (aside && m.req.client !== 'cli') { writeClient(sock, errRes(m.id ?? null, 'forbidden', 'The Aside import is for a person at a terminal: offview aside-import')); return; }
      const msg = aside ? { type: 'aside-start', id, ref: typeof m.req.args?.id === 'string' ? m.req.args.id.slice(0, 80) : 'latest' } : { type: 'req', id, req: m.req };
      if (!toBrowser(msg)) { writeClient(sock, errRes(m.id ?? null, 'bad_request', 'Request larger than 1 MB')); return; }
      const wait = aside ? ASIDE_START_TIMEOUT_MS : requestTimeoutMs(m.req.cmd, m.req.args);
      const timer = setTimeout(() => {
        fail(id, 'timeout', 'Offview did not answer within ' + wait / 1000 + ' s');
      }, wait);
      requests.add(id);
      if (m.req.cmd === 'agent.here') staying.add(id);
      pending.set(id, { client: sock, clientId: m.id ?? null, timer, requests, cancellable: ['video.export', 'owner.render', 'owner.clean', 'cloud.render'].includes(m.req.cmd) });
      log('req ' + String(m.req.cmd).slice(0, 40));
    }, MAX_LINE);
    sock.on('data', (c) => { try { feed(c); } catch (e) { sock.destroy(); } });
  }

  // ---------- listen ----------
  let server = null;
  let listening = false;
  let ownIno = null;   // the socket file we created; a newer host may have replaced it by the time we exit
  function listen() {
    const s = net.createServer(onClient);
    s.on('error', (e) => {
      if (e.code !== 'EADDRINUSE') {
        log('listen error ' + e.code);
        toBrowser({ type: 'status', listening: false, asideAvailable: asideAvailable(), reason: 'The bridge could not open its local connection (' + e.code + '). Offview tries again.' });
        setTimeout(() => { if (!closing) listen(); }, 5000);
        return;
      }
      // A live host (another browser with Agent control on) keeps it; a stale Unix socket is removed.
      const probe = net.connect(where);
      probe.on('connect', () => {
        probe.destroy();
        if (listening === false) { log('endpoint busy'); toBrowser({ type: 'status', listening: false, asideAvailable: asideAvailable(), reason: 'Another browser profile has Agent control on and holds the bridge. Turn it off there, or close that browser.' }); }
        setTimeout(listen, 5000);
      });
      probe.on('error', (x) => {
        if (!IS_WIN) { try { fs.unlinkSync(where); } catch (y) { /* gone */ } }
        // Windows: the name exists and its holder refuses this account. It is not ours, so nothing is served on it.
        const refused = IS_WIN && (x.code === 'EPERM' || x.code === 'EACCES');
        if (refused && listening === false) { log('endpoint held by another account'); toBrowser({ type: 'status', listening: false, asideAvailable: asideAvailable(), reason: 'Another program or Windows account holds the Offview pipe name, so the bridge is not listening. Close it, or restart Windows.' }); }
        setTimeout(listen, refused ? 5000 : IS_WIN ? 1000 : 50);
      });
    });
    const announce = () => {
      log('listening on ' + where + ' for ' + origin);
      toBrowser(host.hello());
    };
    // Node asks for the first instance of the pipe name (FILE_FLAG_FIRST_PIPE_INSTANCE), so a name someone else
    // already serves ends in EADDRINUSE above and this callback means the name is this process's.
    s.listen(where, () => {
      server = s;
      listening = true;
      if (!IS_WIN) {
        try { fs.chmodSync(where, 0o600); ownIno = fs.statSync(where).ino; } catch (e) { /* best effort */ }
        announce();
        return;
      }
      hardenPipe(where).then((r) => {
        if (closing || server !== s) return;
        if (!r.ok) { notPrivate(s, r.detail); return; }
        // one more turn of the loop, so a connection that completed before the access list changed is held, not served
        setImmediate(() => {
          if (closing || server !== s) return;
          dropHeld();
          serving = true;
          hardenFailures = 0;
          log('pipe limited to the current user: ' + r.detail);
          announce();
        });
      });
    });
  }

  // Fail closed: a pipe whose access list is not verified as the user's alone is closed, not served.
  let hardenFailures = 0;
  function notPrivate(s, detail) {
    serving = false;
    listening = false;
    server = null;
    dropHeld();
    try { s.close(); } catch (e) { /* closed */ }
    const again = ++hardenFailures < HARDEN_ATTEMPTS;
    log('pipe not private, not listening: ' + detail + (again ? '' : '; giving up'));
    toBrowser({ type: 'status', listening: false, asideAvailable: asideAvailable(), reason: 'The bridge is not listening: its pipe could not be limited to your Windows account (' + String(detail).slice(0, 300) + '). Turn Agent control off and on to try again.' });
    if (again) setTimeout(() => { if (!closing) listen(); }, HARDEN_RETRY_MS);
  }

  let closing = false;
  function shutdown(code) {
    if (closing) return;
    closing = true;
    host.close();
    for (const id of pending.keys()) fail(id, 'unavailable', 'The browser closed the connection');
    try { if (server) server.close(); } catch (e) { /* closed */ }
    if (!IS_WIN && listening) { try { if (fs.statSync(where).ino === ownIno) fs.unlinkSync(where); } catch (e) { /* gone */ } }
    setTimeout(() => process.exit(code), 50);
  }
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));

  log('start ' + VERSION + ' node ' + process.version + ' origin ' + origin);
  listen();
}
