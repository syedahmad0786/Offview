// The inside view of a hidden browser, for tests only. The private address no longer shows Offview's own pages and worker,
// so a suite that delays the worker or watches it needs the keeper's side of the browser. Preloaded into the keeper
// (NODE_OPTIONS), it opens an address of its own that leaves nothing out and writes it to OFFVIEW_TEST_DOOR/<keeper pid>.
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import WebSocketServer from '../../agent/vendor/ws.cjs';
import { DebugPipe } from '../../agent/relay.mjs';

export async function openDoor(pipe) {
  const sessions = new Map();
  const hub = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false });
  hub.on('connection', async ws => {
    ws.pause();
    const { sessionId: root } = await pipe.send('Target.attachToBrowserTarget');
    sessions.set(root, { ws, root });
    ws.on('error', () => {});
    ws.on('close', () => {
      for (const [id, client] of sessions) if (client.ws === ws) sessions.delete(id);
      pipe.send('Target.detachFromTarget', { sessionId: root }).catch(() => {});
    });
    ws.on('message', async data => {
      const { id, method, params, sessionId } = JSON.parse(data);
      if (method === 'Browser.close') return ws.send(JSON.stringify({ id, sessionId, result: {} }));
      const response = await pipe.request(method, method === 'Target.createTarget' ? { ...params, newWindow: true } : params, sessionId ?? root)
        .catch(error => ({ error: { code: -32000, message: error.message } }));
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ...response, id, sessionId }));
    });
    ws.resume();
  });
  pipe.on('event', message => {
    const client = sessions.get(message.sessionId);
    if (!client) return;
    if (message.method === 'Target.attachedToTarget') sessions.set(message.params.sessionId, client);
    if (message.method === 'Target.detachedFromTarget') sessions.delete(message.params.sessionId);
    client.ws.send(JSON.stringify(message.sessionId === client.root ? { ...message, sessionId: undefined } : message));
  });
  pipe.once('close', () => {
    for (const ws of hub.clients) ws.terminate();
    hub.close();
  });
  await once(hub, 'listening');
  return `ws://127.0.0.1:${hub.address().port}`;
}

// For a keeper in another process: call before it starts, then read(pid) gives the address.
export function useDoor(dir) {
  const folder = path.join(dir, 'door');
  fs.mkdirSync(folder, { recursive: true });
  process.env.OFFVIEW_TEST_DOOR = folder;
  process.env.NODE_OPTIONS = `--import ${import.meta.url}`;
  return async pid => {
    for (let i = 0; i < 100; i++) {
      try { return fs.readFileSync(path.join(folder, String(pid)), 'utf8'); } catch { await new Promise(resolve => setTimeout(resolve, 50)); }
    }
    throw new Error('The keeper opened no door.');
  };
}

const main = process.argv[1] && path.basename(process.argv[1]);
if (process.env.OFFVIEW_TEST_DOOR && (main === 'keeper.mjs' || process.argv.includes('--foreground')) && process.argv[1] !== fileURLToPath(import.meta.url)) {
  const send = DebugPipe.prototype.send;
  const opened = new WeakSet();
  DebugPipe.prototype.send = function (...args) {
    if (!opened.has(this)) {
      opened.add(this);
      openDoor(this).then(address => {
        const file = path.join(process.env.OFFVIEW_TEST_DOOR, String(process.pid));
        fs.writeFileSync(file + '.part', address);
        fs.renameSync(file + '.part', file);
      });
    }
    return send.apply(this, args);
  };
}
