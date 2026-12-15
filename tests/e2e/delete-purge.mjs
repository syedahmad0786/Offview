// regression: deleting a recording cannot half-succeed. A real media-store failure is injected in the extension's own
// service worker: the delete reports the media store as pending, the edit, scan cache and share grant are still
// there and the delete is owed in chrome.storage.local, the id cannot be taken by an import meanwhile, and a new
// worker finishes the purge at its start. A recording that later takes the id never inherits a grant.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const work = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-delete-purge-'));
const extension = path.join(work, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), extension, { recursive: true });
const start = 1765000000000;
const url = 'https://example.test/';
const dump = (id) => ({
  format: 'afr-session', version: 2,
  session: { id, name: 'Purge fixture', startedAt: start, endedAt: start + 4000 },
  tabs: [{ tabId: 1, url }],
  chunks: [{ tabId: 1, pageId: 'p1', t0: start, t1: start + 4000, events: [
    { type: 4, timestamp: start, data: { href: url, width: 800, height: 600 } },
    { type: 2, timestamp: start + 1, data: { initialOffset: { top: 0, left: 0 }, node: { type: 0, id: 1, childNodes: [
      { type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [{ type: 2, id: 3, tagName: 'body', attributes: {}, childNodes: [] }] },
    ] } } },
  ] }],
  steps: [{ tabId: 1, ts: start + 400, kind: 'click', target: 'Fixture', url }],
});
let checks = 0;
const check = (name, ok, detail) => { assert.ok(ok, name + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); checks++; console.log('ok', checks, name); };

const ctx = await chromium.launchPersistentContext(path.join(work, 'profile'), {
  channel: 'chromium', headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
  let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const control = await ctx.newPage();
  await control.goto(origin + 'settings.html');
  const page = (fn, arg) => control.evaluate(fn, arg);
  const send = (msg) => page((m) => chrome.runtime.sendMessage(m), msg);

  const [id, otherId] = await page(async (dumps) => {
    const { importDump, openDB } = await import('/db.js');
    const db = await openDB();
    try { return [await importDump(db, dumps[0]), await importDump(db, dumps[1])]; } finally { db.close(); }
  }, [dump('purge-target'), dump('purge-other')]);
  check('two recordings imported under their own ids', id === 'purge-target' && otherId === 'purge-other', { id, otherId });

  // what the media store keeps for a recording: an edit, the scan cache, the share grant and the version counter
  const media = (rid) => page(async (rid) => {
    const { openMediaDB, listEdits, getScan } = await import('/core/media-db.js');
    const db = await openMediaDB();
    try {
      const get = (store) => new Promise((resolve, reject) => { const r = db.transaction(store).objectStore(store).get(rid); r.onsuccess = () => resolve(r.result || null); r.onerror = () => reject(r.error); });
      return { edits: (await listEdits(db, rid)).length, scan: !!(await getScan(db, rid)), share: await get('shares'), counter: !!(await get('counters')) };
    } finally { db.close(); }
  }, rid);
  await page(async (ids) => {
    const { openMediaDB, saveEdit, putScan, setShared } = await import('/core/media-db.js');
    const db = await openMediaDB();
    try {
      for (const rid of ids) {
        await saveEdit(db, rid, { edit: { v: 1, clips: [] }, label: 'cut', by: { agent: 'test' }, at: Date.now() });
        await putScan(db, { sessionId: rid, revision: 'r', empty: [], activity: [] });
        await setShared(db, rid, true);
      }
    } finally { db.close(); }
  }, [id, otherId]);
  const before = await media(id);
  check('the media store holds an edit, a scan, a grant and a counter', before.edits === 1 && before.scan && !!before.share && before.counter, before);

  // an ordinary store failure, injected in the worker that does the delete: no write transaction on abxMedia opens
  await sw.evaluate(() => {
    const open = IDBDatabase.prototype.transaction;
    globalThis.__abxInjected = 0;
    IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
      if (this.name === 'abxMedia' && mode === 'readwrite') { globalThis.__abxInjected++; throw new DOMException('Injected media store failure', 'UnknownError'); }
      return open.call(this, stores, mode, ...rest);
    };
  });
  const deleted = await send({ cmd: 'session.delete', id });
  check('the delete reports the media store as pending', deleted && !deleted.error && Array.isArray(deleted.pending) && deleted.pending.join() === 'media', deleted);
  check('the injected failure was hit', (await sw.evaluate(() => globalThis.__abxInjected)) >= 1);
  const row = await page(async (rid) => { const { openDB, get } = await import('/db.js'); const db = await openDB(); try { return await get(db, 'sessions', rid); } finally { db.close(); } }, id);
  check('the recording itself is gone', !row);
  const ledger = async () => (await page(() => chrome.storage.local.get('abxPurges'))).abxPurges || {};
  check('the delete is still owed, for the media store only', JSON.stringify((await ledger())[id]?.left) === '["media"]', await ledger());
  const left = await media(id);
  check('the media rows are still there (nothing claims they are gone)', left.edits === 1 && left.scan && !!left.share, left);
  const info = await send({ cmd: 'storage' });
  check('storage reports one pending delete', info.pendingDeletes === 1, info);

  const reused = await page(async (d) => {
    const { importDump, openDB } = await import('/db.js');
    const db = await openDB();
    try { return await importDump(db, d); } finally { db.close(); }
  }, dump(id));
  check('an import cannot take the id while its delete is owed', reused !== id && reused.startsWith(id + '-'), reused);

  // a new worker: the injected failure dies with the old one, and the owed delete is finished at start
  const cdp = await ctx.newCDPSession(control);
  await cdp.send('ServiceWorker.enable');
  await sw.evaluate(() => { globalThis.__abxOldWorker = true; });
  await cdp.send('ServiceWorker.stopAllWorkers');
  await new Promise((r) => setTimeout(r, 1000));
  await send({ cmd: 'storage' }).catch(() => null);
  sw = ctx.serviceWorkers().find((w) => w.url().startsWith(origin)) || await ctx.waitForEvent('serviceworker');
  check('a new worker runs', await sw.evaluate(() => globalThis.__abxOldWorker !== true));
  let owed = await ledger();
  for (let i = 0; i < 50 && owed[id]; i++) { await new Promise((r) => setTimeout(r, 200)); owed = await ledger(); }
  check('the new worker finished the owed delete', !owed[id], owed);
  const after = await media(id);
  check('edit, scan, grant and counter are gone', after.edits === 0 && !after.scan && !after.share && !after.counter, after);
  const other = await media(otherId);
  check('the other recording keeps its media', other.edits === 1 && other.scan && !!other.share, other);
  check('storage reports no pending delete', (await send({ cmd: 'storage' })).pendingDeletes === 0);

  // the id is free again: a recording imported under it, and a grant left over from an earlier holder, is not shared
  const again = await page(async ({ d, stale }) => {
    const { importDump, openDB, get } = await import('/db.js');
    const { openMediaDB, isShared } = await import('/core/media-db.js');
    const db = await openDB();
    let rid, session;
    try { rid = await importDump(db, d); session = await get(db, 'sessions', rid); } finally { db.close(); }
    const mdb = await openMediaDB();
    try {
      // a grant row written before this import (as a pre-regression failed delete could have left behind)
      await new Promise((resolve, reject) => { const tx = mdb.transaction('shares', 'readwrite'); tx.objectStore('shares').put({ sessionId: rid, at: stale }); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
      return { rid, shared: await isShared(mdb, rid, session), importedAt: session.importedAt };
    } finally { mdb.close(); }
  }, { d: dump(id), stale: Date.now() - 60_000 });
  check('once purged, the id can be imported again', again.rid === id, again);
  check('a grant older than the recording now under the id does not apply', again.shared === false, again);
  console.log(`delete-purge: ${checks} checks passed`);
} finally {
  await ctx.close();
  await fs.rm(work, { recursive: true, force: true });
}
