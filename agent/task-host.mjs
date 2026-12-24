// The computer's side of a browser that Offview opened for an agent. It answers two things: replies to the keeper's own
// commands, and the chat log of the task that started the recording. Backups, the Cloud account, Aside, narration and
// exports belong to the person's own browser (agent/host-run.mjs). They are not imported here, so no message reaches them.
import { readCodingSession } from './coding-record.mjs';

const CHAT = 'coding-record';

// ownChat(request) -> whether the request names the chat this keeper started a recording for.
export function taskHost({ toBrowser, onReply, ownChat = () => false }) {
  async function onChat(m) {
    const read = ownChat(m) ? readCodingSession(m).catch(() => null) : null;
    const reply = await read || { ok: false, code: 'unavailable', messages: [] };
    if (!toBrowser({ type: CHAT, id: m.id, ...reply })) toBrowser({ type: CHAT, id: m.id, ok: false, code: 'truncated', messages: [] });
  }
  return {
    onBrowser(m) {
      if (m?.type === 'part' || m?.type === 'res') onReply(m);
      else if (m?.type === CHAT) void onChat(m);
    },
    hello: () => ({ type: 'hello', v: 1, listening: true, pid: process.pid, services: [CHAT] }),
    close() {},
  };
}
