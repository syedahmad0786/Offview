// Settled on-disk size of the extension's IndexedDB, read after the browser has closed.
// Chromium 159 keeps each origin's IndexedDB in one SQLite file (older builds used LevelDB);
// for SQLite we also break the file down per object store with node:sqlite.
import fs from 'node:fs';
import path from 'node:path';

function walk(dir) {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walk(p));
    else out.push({ path: p, size: fs.statSync(p).size });
  }
  return out;
}

const dec16 = new TextDecoder('utf-16le');
const decName = (b) => { const u = new Uint8Array(b); let s = dec16.decode(u); if (/[\u0100-\uffff]/.test(s)) s = new TextDecoder().decode(u); return s.replace(/\0/g, ''); };

export async function inspectIdb(profileDir, extId) {
  const root = path.join(profileDir, 'Default', 'IndexedDB');
  if (!fs.existsSync(root)) return null;
  const dirs = fs.readdirSync(root).filter((f) => f.includes(extId));
  const files = dirs.flatMap((d) => walk(path.join(root, d)));
  const res = { diskBytes: files.reduce((s, f) => s + f.size, 0), files: files.length, backend: 'leveldb' };
  const isSqlite = (f) => { try { const fd = fs.openSync(f.path, 'r'); const b = Buffer.alloc(16); fs.readSync(fd, b, 0, 16, 0); fs.closeSync(fd); return b.toString('latin1').startsWith('SQLite format 3'); } catch { return false; } };
  const sqliteFiles = files.filter((f) => f.size > 0 && isSqlite(f));
  if (!sqliteFiles.length) return res;
  res.backend = 'sqlite';
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return res; }
  // One SQLite file per IndexedDB database. The recorder's database is the one with a 'sessions'
  // store; others (e.g. a diagnostics log) are listed separately.
  res.databases = [];
  for (const file of sqliteFiles) {
    const db = new DatabaseSync(file.path, { readOnly: true });
    try {
      const pageSize = db.prepare('pragma page_size').get().page_size;
      const pages = db.prepare('pragma page_count').get().page_count;
      const free = db.prepare('pragma freelist_count').get().freelist_count;
      const one = { file: path.basename(file.path).slice(0, 12), fileBytes: pages * pageSize, freeBytes: free * pageSize, stores: {} };
      const names = new Map(db.prepare('select id, name from object_stores').all().map((r) => [r.id, decName(r.name)]));
      for (const r of db.prepare('select object_store_id id, compression_type c, count(*) n, sum(length(value)) v, sum(length(key)) k from records group by 1, 2').all()) {
        const name = names.get(r.id) || String(r.id);
        const st = one.stores[name] || (one.stores[name] = { records: 0, valueBytes: 0, keyBytes: 0, compressedRecords: 0 });
        st.records += r.n; st.valueBytes += r.v; st.keyBytes += r.k;
        if (r.c) st.compressedRecords += r.n;
      }
      for (const n of names.values()) if (!one.stores[n]) one.stores[n] = { records: 0, valueBytes: 0, keyBytes: 0, compressedRecords: 0 };
      one.indexEntries = db.prepare('select count(*) n from index_references').get().n;
      try {
        one.tableBytes = Object.fromEntries(db.prepare('select name, sum(pgsize) b from dbstat group by name order by b desc').all().map((r) => [r.name, r.b]));
      } catch { /* dbstat not compiled in */ }
      res.databases.push(one);
    } finally { db.close(); }
  }
  res.sqlite = res.databases.find((d) => 'sessions' in d.stores) || res.databases[0];
  return res;
}
