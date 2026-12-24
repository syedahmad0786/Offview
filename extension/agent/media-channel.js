// File channel to the native host: the worker streams a file to agent/media-store.mjs over the native port
// in pieces, each acknowledged before the next is sent, and gets back the final path, byte count and SHA-256. The
// host chooses where the file goes (its media folder); only a recording id and a name from a closed grammar are sent.
export function createFileChannel(send, { ackMs = 30000, closeMs = Math.max(ackMs, 120000), connected = () => true } = {}) {
  const waiting = new Map();
  function ask(message, ms = ackMs) {
    return new Promise((resolve, reject) => {
      if (waiting.has(message.xfer)) { reject(new Error('A file transfer step is already waiting.')); return; }
      const timer = setTimeout(() => { waiting.delete(message.xfer); reject(new Error('The bridge did not confirm the file in time.')); }, ms);
      waiting.set(message.xfer, { resolve, reject, timer, op: message.op, seq: message.seq });
      if (!send({ type: 'file', ...message })) {
        clearTimeout(timer);
        waiting.delete(message.xfer);
        reject(new Error('The native bridge is not connected.'));
      }
    });
  }
  return {
    connected,
    onAck(m) {
      const w = m && waiting.get(m.xfer);
      if (!w || w.op !== m.op || (m.op === 'chunk' && w.seq !== m.seq)) return;
      clearTimeout(w.timer);
      waiting.delete(m.xfer);
      if (m.ok) w.resolve(m); else w.reject(new Error(String(m.error || 'The bridge refused the file.').slice(0, 200)));
    },
    reset() {
      for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(new Error('The native bridge disconnected.')); }
      waiting.clear();
    },
    // target 'exports': a personal video export, into the bridge's export folder instead of its rotating media folder;
    // 'job': a file of the export job that is running (agent/job-files.mjs)
    async open(recording, name, size, target) {
      const xfer = crypto.randomUUID();
      const to = target === 'exports' || target === 'job' ? { target } : {};
      await ask({ xfer, op: 'open', recording, name, ...(Number.isSafeInteger(size) ? { size } : {}), ...to });
      let seq = 0, bytes = 0, closed = false;
      return {
        async chunk(data, n) { await ask({ xfer, op: 'chunk', seq: seq++, data, ...to }); bytes += n; },
        async close() { closed = true; const a = await ask({ xfer, op: 'close', bytes, ...to }, closeMs); return { path: a.path, bytes: a.bytes, sha256: a.sha256 }; },   // closeMs: the bridge syncs and renames, slow for a large file
        abort() { if (closed) return Promise.resolve(); closed = true; return ask({ xfer, op: 'abort', ...to }).catch(() => {}); },
      };
    },
  };
}

const PIECE = 349524;   // base64 characters for 262,143 bytes (a multiple of 4)
export function textBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { data: btoa(binary), bytes: bytes.length };
}
// Writes one whole file given as base64. Returns { path, bytes, sha256 }.
export async function putFile(channel, recording, name, data, bytes, target) {
  const file = await channel.open(recording, name, bytes, target);
  try {
    for (let i = 0; i < data.length; i += PIECE) {
      const piece = data.slice(i, i + PIECE);
      await file.chunk(piece, Math.floor(piece.length * 3 / 4) - (piece.endsWith('==') ? 2 : piece.endsWith('=') ? 1 : 0));
    }
    return await file.close();
  } catch (e) { await file.abort(); throw e; }
}
