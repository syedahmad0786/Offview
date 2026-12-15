// What an IndexedDB write-ahead log holds, by database, store and kind of entry (a diagnostic, used by
// crash-safe-idb-cost.mjs). Chromium keeps every IndexedDB database of an origin in one LevelDB folder; each write
// is first appended to that folder's NNNNNN.log, uncompressed, and stays there until LevelDB turns the log into a table.
//   node tests/e2e/leveldb-log.mjs <copy of NNNNNN.log> [recording id]
// With a recording id, the entries whose key names that recording are also counted on their own.
// Names of databases, stores and indexes are in the log only if they were created while this log was in use;
// otherwise they are shown by number.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const BLOCK = 32768;
function varint(b, at) {
  let n = 0, shift = 0;
  for (;;) { const x = b[at++]; n += (x & 0x7f) * 2 ** shift; shift += 7; if (!(x & 0x80)) return [n, at]; }
}
const utf16be = (b) => { let s = ''; for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(b[i] << 8 | b[i + 1]); return s; };
const int = (b, at, len) => { let n = 0; for (let i = len - 1; i >= 0; i--) n = n * 256 + b[at + i]; return n; };

// every put and delete of the log, in order: { del, key, value }
export function* entries(log) {
  let pending = [];
  for (let block = 0; block < log.length; block += BLOCK) {
    const end = Math.min(log.length, block + BLOCK);
    for (let at = block; at + 7 <= end;) {
      const len = log[at + 4] | log[at + 5] << 8, type = log[at + 6];
      if (!type && !len) break;
      const data = log.subarray(at + 7, Math.min(end, at + 7 + len));
      at += 7 + len;
      if (type === 1) pending = [data]; else if (type === 2) pending = [data]; else pending.push(data);
      if (type !== 1 && type !== 4) continue;
      const batch = pending.length === 1 ? pending[0] : Buffer.concat(pending);
      pending = [];
      if (batch.length < 12) continue;
      const count = batch.readUInt32LE(8);
      let p = 12;
      for (let i = 0; i < count && p < batch.length; i++) {
        const del = batch[p++] === 0;
        let n;
        [n, p] = varint(batch, p);
        const key = batch.subarray(p, p + n);
        p += n;
        let value = null;
        if (!del) { [n, p] = varint(batch, p); value = batch.subarray(p, p + n); p += n; }
        yield { del, key, value };
      }
    }
  }
}

// { rows: [{ db, store, kind, puts, deletes, keyBytes, valueBytes, largest }], total }
export function summarize(log, recordingId = null) {
  const dbNames = new Map(), storeNames = new Map(), indexNames = new Map(), groups = new Map();
  const needle = recordingId ? Buffer.from(Array.from(recordingId, (c) => [c.charCodeAt(0) >> 8, c.charCodeAt(0) & 255]).flat()) : null;
  let total = 0, ofRecording = 0, undo = 0;
  const list = [];
  for (const e of entries(log)) {
    const k = e.key, first = k[0];
    const a = ((first >> 5) & 7) + 1, b = ((first >> 2) & 7) + 1, c = (first & 3) + 1;
    const db = int(k, 1, a), store = int(k, 1 + a, b), index = int(k, 1 + a + b, c), rest = 1 + a + b + c;
    let kind;
    if (!db) {
      const t = k[rest];
      kind = t === 50 ? 'transaction log' : 'bookkeeping';
      if (t === 201 && e.value) { let n, p; [n, p] = varint(k, rest + 1); p += n * 2; [n, p] = varint(k, p); dbNames.set(int(e.value, 0, e.value.length), utf16be(k.subarray(p, p + n * 2))); }
    } else if (!store) {
      kind = 'bookkeeping';
      const t = k[rest];
      if (t === 50 && e.value) { const [id, p] = varint(k, rest + 1); if (k[p] === 0) storeNames.set(db + '/' + id, utf16be(e.value)); }
      if (t === 100 && e.value) { const [id, p] = varint(k, rest + 1); const [ix, q] = varint(k, p); if (k[q] === 0) indexNames.set(db + '/' + id + '/' + ix, utf16be(e.value)); }
    } else kind = index === 1 ? 'row' : index === 2 ? 'row marker' : index === 3 ? 'blob entry' : index >= 30 ? 'index ' + index : 'bookkeeping';
    const bytes = k.length + (e.value ? e.value.length : 0);
    total += bytes;
    const mine = needle && (k.includes(needle) || (kind === 'transaction log' && e.value?.includes(needle)));
    if (mine) ofRecording += bytes;
    if (kind === 'transaction log') undo += bytes;
    list.push({ db, store: db && store ? store : 0, kind, del: e.del, bytes, key: k.length, value: e.value ? e.value.length : 0 });
  }
  for (const e of list) {
    const dbName = e.db ? dbNames.get(e.db) || 'database ' + e.db : '(all)';
    const storeName = e.store ? storeNames.get(e.db + '/' + e.store) || 'store ' + e.store : '';
    const kind = e.kind.startsWith('index ') ? 'index ' + (indexNames.get(e.db + '/' + e.store + '/' + e.kind.slice(6)) || e.kind.slice(6)) : e.kind;
    const id = dbName + '\t' + storeName + '\t' + kind;
    const g = groups.get(id) || { db: dbName, store: storeName, kind, puts: 0, deletes: 0, keyBytes: 0, valueBytes: 0, largest: 0 };
    groups.set(id, g);
    if (e.del) g.deletes++; else g.puts++;
    g.keyBytes += e.key; g.valueBytes += e.value; g.largest = Math.max(g.largest, e.value);
  }
  return { rows: [...groups.values()].sort((x, y) => y.keyBytes + y.valueBytes - x.keyBytes - x.valueBytes), total, ofRecording, transactionLog: undo, fileBytes: log.length };
}

export function print(s, out = console.log) {
  out('  ' + 'database / store'.padEnd(26) + 'entry'.padEnd(20) + 'puts'.padStart(6) + 'deletes'.padStart(8) + 'key B'.padStart(9) + 'value B'.padStart(9) + 'largest value'.padStart(15));
  for (const r of s.rows) out('  ' + (r.db + (r.store ? ' / ' + r.store : '')).padEnd(26) + r.kind.padEnd(20) + String(r.puts).padStart(6) + String(r.deletes).padStart(8) + String(r.keyBytes).padStart(9) + String(r.valueBytes).padStart(9) + String(r.largest).padStart(15));
  out('  keys and values together ' + s.total + ' B in a log file of ' + s.fileBytes + ' B; of that the transaction log (what each transaction notes so that it can be undone) ' + s.transactionLog + ' B');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const s = summarize(fs.readFileSync(process.argv[2]), process.argv[3] || null);
  print(s);
  if (process.argv[3]) console.log('  entries that name recording ' + process.argv[3] + ': ' + s.ofRecording + ' B');
}
