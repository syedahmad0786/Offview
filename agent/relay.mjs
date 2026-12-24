import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import WebSocketServer from './vendor/ws.cjs';
import { pageTargets } from './page-targets.mjs';
import { clientGuard } from './relay-policy.mjs';

const LIMIT = 256 * 1024 * 1024;
const KEEPER_ROOM = 1024;

export class DebugPipe extends EventEmitter {
  #pending = new Map();
  #next = 0;
  #input;
  #closed = false;

  #limit;
  constructor(child, { limit = LIMIT } = {}) {
    super();
    this.#limit = limit;
    const [, , , input, output] = child.stdio;
    this.#input = input;
    const close = () => {
      if (this.#closed) return;
      this.#closed = true;
      for (const call of this.#pending.values()) call.reject(new Error('Browser disconnected.'));
      this.emit('close');
    };
    for (const handle of [input, output, child]) handle.once('error', close);
    child.once('exit', close);
    output.once('close', close);
    let parts = [], bytes = 0, dropping = null;
    const tooLarge = id => {
      if (!Number.isInteger(id)) return;
      const call = this.#pending.get(id);
      if (!call) return;
      clearTimeout(call.timer);
      this.#pending.delete(id);
      call.reject(new Error('The browser answer was too large.'));
    };
    output.on('data', data => {
      while (data.length && !this.#closed) {
        if (dropping) {
          const end = data.indexOf(0);
          if (end < 0) return;
          tooLarge(dropping);
          dropping = null;
          data = data.subarray(end + 1);
          continue;
        }
        const end = data.indexOf(0);
        const part = end < 0 ? data : data.subarray(0, end);
        parts.push(part);
        bytes += part.length;
        if (bytes > this.#limit) {
          const id = Number(Buffer.concat(parts).subarray(0, 80).toString().match(/"id"\s*:\s*(\d+)/)?.[1]);
          parts = [];
          bytes = 0;
          if (end < 0) { dropping = Number.isInteger(id) ? id : true; return; }
          tooLarge(id);
          data = data.subarray(end + 1);
          continue;
        }
        if (end < 0) return;
        let message;
        try { message = JSON.parse(Buffer.concat(parts, bytes).toString()); } catch { return close(); }
        parts = [];
        bytes = 0;
        if (message.id != null) {
          const call = this.#pending.get(message.id);
          call?.deliver?.(message);
          call?.resolve(message);
        } else this.emit('event', message);
        data = data.subarray(end + 1);
      }
    });
  }

  // deliver(message) runs at once when the answer arrives, before any event that came after it.
  request(method, params, sessionId, { timeout = 60000, owner, deliver } = {}) {
    if (this.#closed) return Promise.reject(new Error('Browser disconnected.'));
    if (owner && this.#pending.size >= 8192 - KEEPER_ROOM || this.#input.writableLength > this.#limit || this.#pending.size >= 8192) {
      return Promise.reject(new Error('Browser pipe is busy.'));
    }
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      const finish = fn => value => {
        clearTimeout(timer);
        this.#pending.delete(id);
        fn(value);
      };
      const timer = setTimeout(() => call.reject(new Error('Browser command timed out.')), timeout);
      const call = { owner, sessionId, deliver, timer, resolve: finish(resolve), reject: finish(reject) };
      this.#pending.set(id, call);
      this.#input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
    });
  }

  cancel(owner, sessionId) {
    for (const call of this.#pending.values()) {
      if (call.owner !== owner || sessionId && call.sessionId !== sessionId) continue;
      call.reject(new Error(sessionId ? 'Session closed.' : 'Client disconnected.'));
    }
  }

  async send(...args) {
    const message = await this.request(...args);
    if (message.error) throw new Error(message.error.message);
    return message.result;
  }
}

function allowed(req, path, port) {
  const h = req.headers;
  const mode = h['sec-fetch-mode'];
  return req.method === 'GET' && h.host === `127.0.0.1:${port}` && !('origin' in h) &&
    !('referer' in h) && !('sec-fetch-site' in h) && !('sec-fetch-dest' in h) &&
    (mode === undefined || mode === (req.upgrade ? 'websocket' : 'cors')) &&
    req.url.length === path.length && timingSafeEqual(Buffer.from(req.url, 'latin1'), Buffer.from(path));
}

function send(ws, message) {
  if (ws.readyState !== ws.OPEN) return;
  if (ws.bufferedAmount > LIMIT) return ws.terminate();
  ws.send(JSON.stringify(message));
}

// The commands an agent acts on a tab with. Tab video follows the tab that last got one.
const ACTS = /^(?:Input\.|DOM\.setFileInputFiles$|Page\.(?:navigate|reload|navigateToHistoryEntry)$)/;

// dir: the Offview folder, cwd: the folder the task was started in. They limit uploads and downloads (safe-files.mjs).
export async function relay(pipe, { show = false, activity = () => {}, gap, dir, cwd, downloads, frames, acted, heard = () => {} } = {}) {
  const guard = clientGuard(pipe, { dir, cwd, downloads, cut });
  let traceOwner = null;
  const pages = gap && await pageTargets(pipe, gap, { frames });
  const path = '/' + randomBytes(32).toString('hex');
  const sessions = new Map();
  const sockets = new Set();
  const hub = new WebSocketServer({ noServer: true, maxPayload: LIMIT, perMessageDeflate: false });
  const server = http.createServer((req, res) => {
    if (![path + '/json/version', path + '/json/version/'].some(p => allowed(req, p, port))) {
      return res.writeHead(404).end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ Browser: 'Chrome', webSocketDebuggerUrl: address }));
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
  });
  server.on('upgrade', (req, socket, head) => {
    if (!allowed(req, path, port)) return socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    hub.handleUpgrade(req, socket, head, ws => {
      ws.on('error', () => ws.terminate());
      attach(ws).catch(() => ws.terminate());
    });
  });

  // Ends a client's session on a tab that now shows something it may not see.
  function cut(sessionId, { target, parent }) {
    const client = sessions.get(sessionId);
    forget(sessionId);
    pipe.send('Target.detachFromTarget', { sessionId }, parent).catch(() => {});
    if (!client) return;
    pipe.cancel(client, sessionId);
    send(client.ws, { method: 'Target.detachedFromTarget', params: { sessionId, targetId: target }, sessionId: parent === client.root ? undefined : parent });
  }
  function forget(sessionId) {
    sessions.get(sessionId)?.targets.delete(sessionId);
    sessions.delete(sessionId);
    guard.close(sessionId);
  }

  let discovery;
  async function attach(ws) {
    ws.pause();
    if (!pages) await (discovery ??= pipe.send('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] }));
    const { sessionId: root } = await pipe.send('Target.attachToBrowserTarget');
    const client = { ws, root, targets: new Map() };
    function detach() {
      if (traceOwner === client) {
        traceOwner = null;
        pipe.send('Tracing.end').catch(() => {});
      }
      pipe.cancel(client);
      for (const [id, value] of sessions) if (value === client) forget(id);
      pipe.send('Target.detachFromTarget', { sessionId: root }).catch(() => {});
      activity();
    }
    if (ws.readyState !== ws.OPEN) return detach();
    sessions.set(root, client);
    ws.once('close', detach);
    ws.on('message', (data, binary) => {
      let message;
      try { message = JSON.parse(data); } catch { return ws.terminate(); }
      if (binary || !Number.isInteger(message?.id) || typeof message.method !== 'string') return ws.terminate();
      if (message.sessionId !== undefined && sessions.get(message.sessionId) !== client) {
        return send(ws, { id: message.id, sessionId: message.sessionId, error: { code: -32001, message: 'Session closed.' } });
      }
      receive(client, message);
    });
    ws.resume();
  }

  // A check may have to ask Chrome first. What the client sends meanwhile waits, so its commands keep their order.
  function receive(client, message) {
    const pass = params => { forward(client, { ...message, params }).catch(() => client.ws.terminate()); };
    const refuse = e => send(client.ws, { id: message.id, sessionId: message.sessionId, error: { code: e.code ?? -32000, message: e.message } });
    const step = () => {
      try {
        const params = guard.check(message.method, message.params, message.sessionId);
        if (params instanceof Promise) return params.then(pass, refuse);
        pass(params);
      } catch (e) { refuse(e); }
    };
    if (message.method === 'Browser.close') return send(client.ws, { id: message.id, sessionId: message.sessionId, result: {} });
    const turn = client.turn ? client.turn.then(step) : step();
    if (!turn) return;
    client.turn = turn;
    turn.then(() => { if (client.turn === turn) client.turn = null; });
  }

  async function forward(client, { id, method, params, sessionId }) {
    const reply = body => send(client.ws, { ...body, id, sessionId });
    if ((client.inflight ?? 0) >= 256) return reply({ error: { code: -32000, message: 'Too many commands are waiting. Wait for one to finish.' } });
    if (sessionId !== undefined && sessions.get(sessionId) !== client ||
        method === 'Target.detachFromTarget' && params.sessionId && sessions.get(params.sessionId) !== client) {
      return reply({ error: { code: -32001, message: 'Session closed.' } });
    }
    if (method === 'Tracing.end' && traceOwner && traceOwner !== client) {
      return reply({ error: { code: -32000, message: 'Another client is tracing. Offview will not end that trace.' } });
    }
    client.inflight = (client.inflight ?? 0) + 1;
    heard();
    if (method === 'Target.createTarget') params = { ...params, newWindow: !show };
    const run = () => {
      if (client.ws.readyState !== client.ws.OPEN) throw new Error('Client disconnected.');
      return pipe.request(method, params, sessionId ?? client.root, { owner: client, deliver: response => reply(answer(client, method, response)) });
    };
    try {
      if (acted && ACTS.test(method)) acted(client.targets.get(sessionId), method);
      await (pages ? pages.dispatch(client.targets.get(sessionId), method, sessionId, run) : run());
    } catch (e) {
      reply({ error: { code: -32000, message: e.message } });
    } finally {
      client.inflight--;
      heard();
    }
  }

  // What the client gets to see of Chrome's answer.
  function answer(client, method, response) {
    if (method === 'Tracing.start' && !response.error) traceOwner = client;
    if (method === 'Tracing.end' && !response.error && traceOwner === client) traceOwner = null;
    if (response.error?.message === 'uniqueContextId not found') response.error.message = 'Cannot find context with specified id';
    if (response.result) guard.result(method, response.result);
    if (method === 'Target.attachToBrowserTarget' && response.result) sessions.set(response.result.sessionId, client);
    if (method === 'Target.attachToTarget' && response.result && !sessions.has(response.result.sessionId)) {
      return { error: { code: -32602, message: 'No target with given id found' } };
    }
    return response;
  }

  function event(message) {
    if (!guard.event(message, sessions.has(message.sessionId))) return;
    const client = sessions.get(message.sessionId);
    if (!client) return;
    if (message.method === 'Target.attachedToTarget') {
      sessions.set(message.params.sessionId, client);
      client.targets.set(message.params.sessionId, message.params.targetInfo.targetId);
    }
    if (message.method === 'Target.detachedFromTarget') {
      if (!sessions.has(message.params.sessionId)) return;
      forget(message.params.sessionId);
    }
    send(client.ws, message.sessionId === client.root ? { ...message, sessionId: undefined } : message);
  }
  function close() {
    pages?.close();
    pipe.off('event', event);
    pipe.off('close', close);
    disconnect();
  }
  // The clients leave and no other can come. What Offview itself knows of the pages stays until close().
  function disconnect() {
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const address = `ws://127.0.0.1:${port}${path}`;
  pipe.on('event', event);
  pipe.once('close', close);
  return { address, close, disconnect, hide: guard.hide, identity: pages?.identity, release: pages?.close, pages, connected: () => hub.clients.size > 0 };
}
