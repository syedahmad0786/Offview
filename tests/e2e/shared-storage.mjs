// Shared capture storage: a batch from a tab that several recordings hold at once is stored once and
// referenced by each recording; every read, trim, compaction, export and delete stays per recording.
// Usage: node tests/e2e/shared-storage.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-shared-storage-'));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + detail : '')); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const page = await browser.newPage();
  await page.goto(new URL('/settings.html', worker.url()).href);

  // 1. A version 4 database (before shared payloads) upgrades in place and its recording still opens.
  const upgrade = await page.evaluate(async () => {
    const m = await import('/db.js');
    const { z, raw } = await m.gzip(JSON.stringify([{ type: 4, timestamp: 10, data: {} }, { type: 2, timestamp: 11, data: { node: { id: 1, v: 'old recording' } } }]));
    // The worker may open (and so create, at version 6) the database between the delete and the version 4 open:
    // the settings page asks it for storage figures as it loads. Then the old database is laid down again.
    const wipe = () => new Promise((res, rej) => { const r = indexedDB.deleteDatabase('afr'); r.onsuccess = res; r.onerror = () => rej(r.error); r.onblocked = () => {}; });
    const old = () => new Promise((res, rej) => {
      const r = indexedDB.open('afr', 4);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore('sessions', { keyPath: 'id' });
        d.createObjectStore('chunks', { autoIncrement: true }).createIndex('session', 'sessionId');
        d.createObjectStore('steps', { autoIncrement: true }).createIndex('session', 'sessionId');
        d.createObjectStore('tabs', { keyPath: ['sessionId', 'tabId'] }).createIndex('session', 'sessionId');
        const c = d.createObjectStore('chunks2', { keyPath: ['sessionId', 'pageId', 'seq'] });
        c.createIndex('session', 'sessionId'); c.createIndex('tab', ['sessionId', 'tabId']);
        c.createIndex('pageTime', ['sessionId', 'pageId', 't0', 'seq']);
        c.createIndex('checkpoint', ['sessionId', 'pageId', 'checkpoint', 'seq', 't0']);
        d.createObjectStore('replayPages', { keyPath: ['sessionId', 'pageId'] }).createIndex('session', 'sessionId');
        d.createObjectStore('blobs', { keyPath: ['sessionId', 'hash'] }).createIndex('session', 'sessionId');
        d.createObjectStore('abxEchoKeys');
        d.transaction; r.transaction.objectStore('sessions').put({ id: 'old', startedAt: 10, endedAt: 20, version: 2 });
        r.transaction.objectStore('chunks2').put({ sessionId: 'old', tabId: 1, pageId: 'p', seq: 0, t0: 10, t1: 11, n: 2, full: 1, raw, z });
      };
      r.onsuccess = () => { r.result.close(); res(); };
      r.onerror = () => rej(r.error);
    });
    for (let attempt = 0; ; attempt++) {
      await wipe();
      try { await old(); break; }
      catch (e) { if (e?.name !== 'VersionError' || attempt >= 9) throw e; await new Promise((r) => setTimeout(r, 200)); }
    }
    const db = await m.openDB();
    try {
      const dump = await m.loadSession(db, 'old');
      return { version: db.version, payloads: db.objectStoreNames.contains('payloads'), icons: db.objectStoreNames.contains('siteIcons'), text: JSON.stringify(dump.chunks) };
    } finally { db.close(); }
  });
  check('a version 4 database upgrades to 6 and its recording still opens', upgrade.version === 6 && upgrade.payloads && upgrade.icons && upgrade.text.includes('old recording'), JSON.stringify({ v: upgrade.version, payloads: upgrade.payloads, icons: upgrade.icons }));

  const r = await page.evaluate(async () => {
    const m = await import('/db.js');
    const rec = globalThis.ABX.rec;
    const db = await m.openDB();
    const out = {};
    const GRACE = 15000;
    const big = (word) => (word + ' ').repeat(400);
    const mk = async (id) => m.createSession(db, { id, version: 2, startedAt: 1000, typed: { v: 1, h: [] } }, 'key-' + id);
    const rowsOf = async (id) => ({ chunks: await m.getAllBySession(db, 'chunks2', id), blobs: await m.getAllBySession(db, 'blobs', id), steps: await m.getAllBySession(db, 'steps', id) });
    const payloads = () => m.getAll(db, 'payloads');
    // Everything a recording can reach: its own rows plus the payloads they name, decoded.
    const reach = async (id) => {
      const { chunks, blobs, steps } = await rowsOf(id);
      const all = await payloads();
      let text = JSON.stringify(steps);
      for (const row of chunks.concat(blobs)) {
        const z = row.z || all.find((p) => p.id === row.p)?.z;
        text += z ? await m.gunzip(z) : '';
      }
      return text;
    };
    const sent = new Map();
    const batch = async (pageId, tabId, seq, events) => {
      if (!sent.has(pageId)) sent.set(pageId, new Set());
      const enc = rec.encodeEvents(events, new Set());
      const { z, raw } = await m.gzip(enc.json);
      const blobs = [];
      for (const b of enc.blobs) { const g = await m.gzip(b.text); blobs.push({ hash: b.hash, z: g.z, raw: g.raw }); }
      const snap = events.find((e) => e.type === 2);
      return { chunk: { tabId, pageId, seq, t0: events[0].timestamp, t1: events.at(-1).timestamp, n: events.length, full: enc.full, raw, z, ...(snap ? { checkpoint: snap.timestamp } : {}) }, blobs };
    };
    const snap = (t, text, css) => [{ type: 4, timestamp: t, data: { href: 'http://x.test/', width: 800, height: 600 } },
      { type: 2, timestamp: t + 1, data: { node: { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'style', attributes: { _cssText: css }, childNodes: [] }, { type: 3, id: 3, textContent: text }] }, initialOffset: { left: 0, top: 0 } } }];
    const mut = (t, text) => [{ type: 3, timestamp: t, data: { source: 0, texts: [{ id: 3, value: text }], attributes: [], removes: [], adds: [] } }];
    const write = (b, members) => m.writeSharedChunk(db, b.chunk, members.map((x) => (typeof x === 'string' ? { sessionId: x, steps: [{ tabId: b.chunk.tabId, pageId: b.chunk.pageId, ts: b.chunk.t0, kind: 'click', label: 'step ' + b.chunk.seq + ' for ' + x }] } : x)), b.blobs, GRACE);
    const obj = (map) => Object.fromEntries(map);

    for (const id of ['A', 'B', 'C']) await mk(id);
    const CSS = big('sharedcss'), CSS2 = big('latercss');
    // seq 0: only A records the tab. seq 1: B joins (fresh snapshot). seq 2: C joins. seq 3: only B stays.
    const b0 = await batch('pg', 7, 0, [...snap(1000, 'A-ONLY-BEFORE-JOIN', CSS), ...mut(1100, 'A-ONLY-EDIT')]);
    const b1 = await batch('pg', 7, 1, [...snap(2000, 'AB-SHARED', CSS), ...mut(2100, 'AB-EDIT')]);
    const b2 = await batch('pg', 7, 2, [...snap(3000, 'ABC-SHARED', CSS2), ...mut(3100, 'ABC-EDIT')]);
    const b3 = await batch('pg', 7, 3, [...snap(4000, 'B-ONLY-AFTER', CSS2), ...mut(4100, 'B-ONLY-EDIT')]);
    out.w0 = obj(await write(b0, ['A']));
    out.afterSolo = { payloads: (await payloads()).length, inline: (await rowsOf('A')).chunks.every((c) => c.z && !c.p) && (await rowsOf('A')).blobs.every((c) => c.z && !c.p) };
    out.w1 = obj(await write(b1, ['A', 'B']));
    out.w2 = obj(await write(b2, ['A', 'B', 'C']));
    out.w3 = obj(await write(b3, ['B']));
    out.audit1 = await m.auditPayloads(db);
    out.payloadRefs = (await payloads()).map((p) => p.refs).sort();
    const shape = async (id) => { const x = await rowsOf(id); return { seqs: x.chunks.map((c) => c.seq), shared: x.chunks.filter((c) => c.p && !c.z).map((c) => c.seq), blobs: x.blobs.length, sharedBlobs: x.blobs.filter((b) => b.p && !b.z).length, steps: x.steps.map((s) => s.label) }; };
    out.shape = { A: await shape('A'), B: await shape('B'), C: await shape('C') };
    out.oneCopy = (await payloads()).reduce((n, p) => n + p.z.byteLength, 0);
    const reachA = await reach('A'), reachB = await reach('B'), reachC = await reach('C');
    out.isolation = {
      A: ['A-ONLY-BEFORE-JOIN', 'A-ONLY-EDIT', 'AB-SHARED', 'ABC-SHARED'].every((s) => reachA.includes(s)) && !reachA.includes('B-ONLY') && !reachA.includes(' for B') && !reachA.includes(' for C'),
      B: ['AB-SHARED', 'AB-EDIT', 'ABC-SHARED', 'B-ONLY-AFTER'].every((s) => reachB.includes(s)) && !reachB.includes('A-ONLY') && !reachB.includes(' for A') && !reachB.includes(' for C'),
      C: ['ABC-SHARED', 'ABC-EDIT'].every((s) => reachC.includes(s)) && !['A-ONLY', 'AB-SHARED', 'AB-EDIT', 'B-ONLY', ' for A', ' for B'].some((s) => reachC.includes(s)),
    };
    const eventsOf = async (id) => (await m.loadSession(db, id)).chunks.map((c) => [c.seq, c.events.length, JSON.stringify(c.events)]);
    const beforeA = await eventsOf('A');
    out.loadB = (await eventsOf('B')).map(([seq, n, text]) => [seq, n, text.includes('sharedcss') || text.includes('latercss'), text.includes('abx:')]);
    out.loadTabsB = (await m.loadSession(db, 'B', { tabIds: [7] })).chunks.length;

    // A member may know the tab under its own id (a replaced tab): its row and replay page carry that id.
    await mk('T1'); await mk('T2');
    const bt = await batch('alias', 31, 0, snap(8000, 'ALIASED', 'x'));
    await m.writeSharedChunk(db, bt.chunk, [{ sessionId: 'T1', steps: [] }, { sessionId: 'T2', tabId: 30, steps: [] }], bt.blobs, GRACE);
    out.alias = { t1: (await rowsOf('T1')).chunks[0].tabId, t2: (await rowsOf('T2')).chunks[0].tabId, page: (await m.getAllBySession(db, 'replayPages', 'T2'))[0]?.tabId, shared: (await rowsOf('T2')).chunks[0].p === (await rowsOf('T1')).chunks[0].p, load: (await m.loadSession(db, 'T2', { tabIds: [30] })).chunks.length };
    await m.deleteSession(db, 'T1'); await m.deleteSession(db, 'T2');

    // A resent batch changes nothing; a member that is blocked gets nothing.
    const again = obj(await write(b1, ['A', 'B']));
    out.resend = { again, payloads: (await payloads()).length, audit: await m.auditPayloads(db) };
    await mk('D');
    const b4 = await batch('pg', 7, 4, [...snap(5000, 'B-ONLY-NOT-D', CSS2)]);
    out.blocked = obj(await write(b4, ['B', { sessionId: 'D', steps: [], blocked: () => true }]));
    out.blockedRows = (await rowsOf('D')).chunks.length + (await rowsOf('D')).blobs.length;

    // A blob hash is not proof of equal content: another recording's stored bytes are lent only when identical.
    await mk('E'); await mk('F');
    const priv = await m.gzip('E-PRIVATE-BLOB-TEXT');
    const pub = await m.gzip('incoming shared blob text');
    const be = await batch('pe', 9, 0, snap(6000, 'E-AND-F', 'x'));
    await m.writeSharedChunk(db, { ...be.chunk, pageId: 'solo', seq: 0 }, [{ sessionId: 'E', steps: [] }], [{ hash: 'collide', z: priv.z, raw: priv.raw }], GRACE);
    await m.writeSharedChunk(db, be.chunk, [{ sessionId: 'E', steps: [] }, { sessionId: 'F', steps: [] }], [{ hash: 'collide', z: pub.z, raw: pub.raw }], GRACE);
    const fBlob = (await rowsOf('F')).blobs.find((b) => b.hash === 'collide');
    const eBlob = (await rowsOf('E')).blobs.find((b) => b.hash === 'collide');
    out.collision = { f: await m.gunzip(fBlob.z || (await m.get(db, 'payloads', fBlob.p)).z), e: await m.gunzip(eBlob.z || (await m.get(db, 'payloads', eBlob.p)).z), reachF: (await reach('F')).includes('E-PRIVATE') };

    // Finalized recordings: indexed replay window, SOP stream, replay stream and a portable export, per recording.
    for (const id of ['A', 'B', 'C']) {
      await m.editSessionRecord(db, id, 'sessions', id, (s) => ({ ...s, endedAt: Date.now() - 60000 }));
      await m.finalizeReplaySource(db, id);
    }
    const sB = await m.get(db, 'sessions', 'B');
    const index = await m.loadReplayIndex(db, sB);
    const win = await m.loadReplayWindow(db, index, { from: 2000, to: 3200 });
    const winText = JSON.stringify(win.chunks);
    out.window = { chunks: win.chunks.length, has: winText.includes('AB-SHARED') && winText.includes('sharedcss'), foreign: winText.includes('A-ONLY') };
    let sop = '', stream = '';
    for await (const c of m.sopChunks(db, sB)) sop += JSON.stringify(c.events);
    for await (const c of m.replayEventChunks(db, 'B', new Set([7]), 0, 1e9)) stream += JSON.stringify(c.events);
    out.streams = { sop: sop.includes('ABC-SHARED') && sop.includes('latercss') && !sop.includes('A-ONLY'), replay: stream.includes('AB-EDIT') && !stream.includes('A-ONLY') };
    const dumpB = await m.dumpSession(db, 'B');
    const dumpText = JSON.stringify(dumpB);
    out.dump = { has: dumpText.includes('AB-SHARED') && dumpText.includes('sharedcss'), foreign: ['A-ONLY', ' for A', ' for C', 'key-B', 'key-A', '"p":'].filter((s) => dumpText.includes(s)), refs: dumpText.includes('abx:') };
    const imported = await m.importDump(db, JSON.parse(dumpText));
    out.importedInline = (await rowsOf(imported)).chunks.every((c) => c.z && !c.p);

    // Compaction keeps shared rows as they are and never packs across one.
    for (const [seq, t] of [[3, 7000], [4, 7100], [5, 7200]]) await m.editSessionRecord(db, 'A', 'chunks2', ['A', 'pg', seq], () => null);
    await mk('G');
    const g = [await batch('gp', 3, 0, snap(100, 'G0', 'x')), await batch('gp', 3, 1, mut(200, 'G1')), await batch('gp', 3, 2, mut(300, 'G2')), await batch('gp', 3, 3, mut(400, 'G3-SHARED')), await batch('gp', 3, 4, mut(500, 'G4')), await batch('gp', 3, 5, mut(600, 'G5'))];
    await mk('H');
    for (const [i, b] of g.entries()) await write(b, i === 3 ? ['G', 'H'] : ['G']);
    const gBefore = (await m.loadSession(db, 'G')).chunks.flatMap((c) => c.events.map((e) => e.timestamp));
    await m.editSessionRecord(db, 'G', 'sessions', 'G', (s) => ({ ...s, endedAt: Date.now() - 60000 }));
    const compacted = await m.compactSession(db, 'G');
    const gRows = (await rowsOf('G')).chunks.map((c) => ({ seq: c.seq, packed: c.packed || null, shared: !!c.p }));
    const gAfter = (await m.loadSession(db, 'G')).chunks.flatMap((c) => c.events.map((e) => e.timestamp));
    out.compact = { before: compacted.recordsBefore, after: compacted.recordsAfter, rows: gRows, order: JSON.stringify(gBefore) === JSON.stringify(gAfter), audit: await m.auditPayloads(db) };

    // Range trim in one recording releases only its own references.
    const trim = await m.trimSession(db, 'C', { range: { from: 100, to: 200 } });
    out.trim = { dropped: trim.droppedChunks, freed: trim.freedBytes, cRows: (await rowsOf('C')).chunks.length, audit: await m.auditPayloads(db), refs: (await payloads()).map((p) => p.refs).sort() };
    out.aSame = JSON.stringify(await eventsOf('A')) === JSON.stringify(beforeA);

    // Deleting one recording leaves the others whole; the last delete removes the stored bytes.
    const delA = await m.deleteSession(db, 'A');
    const bAfterA = JSON.stringify((await m.loadSession(db, 'B')).chunks);
    out.deleteA = { freed: delA.freedBytes, bWhole: bAfterA.includes('AB-SHARED') && bAfterA.includes('sharedcss') && bAfterA.includes('ABC-SHARED'), audit: await m.auditPayloads(db), keyGone: (await m.get(db, 'abxEchoKeys', 'A')) === undefined, bKey: await m.get(db, 'abxEchoKeys', 'B') };
    const delB = await m.deleteSession(db, 'B');
    for (const id of ['C', 'D', 'E', 'F', 'G', 'H']) await m.deleteSession(db, id);
    out.deleteAll = { freedB: delB.freedBytes, payloads: (await payloads()).length, audit: await m.auditPayloads(db), importedWhole: JSON.stringify((await m.loadSession(db, imported)).chunks).includes('AB-SHARED') };

    // Ten agent recordings and one manual recording writing at once: one page each, plus one tab all eleven hold.
    const ids = Array.from({ length: 10 }, (_, i) => 'agent-' + i).concat('manual');
    for (const id of ids) await mk(id);
    const jobs = [];
    for (let seq = 0; seq < 6; seq++) {
      for (const [i, id] of ids.entries()) jobs.push(batch('own-' + id, 100 + i, seq, seq ? mut(10000 + seq * 100 + i, 'own ' + id + ' ' + seq) : snap(10000 + i, 'own ' + id, big('css' + i))).then((b) => write(b, [id])));
      jobs.push(batch('common', 99, seq, seq ? mut(20000 + seq * 100, 'common ' + seq) : snap(20000, 'common start', big('commoncss'))).then((b) => write(b, ids)));
    }
    await Promise.all(jobs);
    const all = await payloads();
    const leaks = [];
    for (const id of ids) {
      const text = JSON.stringify((await m.loadSession(db, id)).chunks);
      for (const other of ids) if (other !== id && text.includes('own ' + other + '"')) leaks.push(id + '<-' + other);
      if (!text.includes('own ' + id) || !text.includes('common 5') || !text.includes('commoncss')) leaks.push(id + ' incomplete');
    }
    out.eleven = { payloads: all.length, refs: [...new Set(all.map((p) => p.refs))], audit: await m.auditPayloads(db), leaks, commonRows: (await Promise.all(ids.map(async (id) => (await rowsOf(id)).chunks.filter((c) => c.pageId === 'common' && c.p && !c.z).length))) };
    await m.deleteSession(db, 'manual');
    for (let i = 0; i < 9; i++) await m.deleteSession(db, 'agent-' + i);
    const last = JSON.stringify((await m.loadSession(db, 'agent-9')).chunks);
    out.lastHolder = { whole: last.includes('common 5') && last.includes('commoncss'), refs: [...new Set((await payloads()).map((p) => p.refs))], audit: await m.auditPayloads(db) };
    await m.deleteSession(db, 'agent-9');
    out.empty = (await payloads()).length;
    db.close();
    return out;
  });

  const ok = (a) => a.orphans === 0 && a.missing === 0 && a.mismatched === 0;
  const res = (x) => x.accepted && x.inserted;
  check('one recording alone writes the same inline row as before (no payload)', res(r.w0.A) && r.afterSolo.payloads === 0 && r.afterSolo.inline);
  check('a shared batch is accepted for every member', res(r.w1.A) && res(r.w1.B) && res(r.w2.A) && res(r.w2.B) && res(r.w2.C) && res(r.w3.B));
  check('shared bytes are stored once and referenced', ok(r.audit1) && JSON.stringify(r.shape.A.shared) === '[1,2]' && JSON.stringify(r.shape.B.shared) === '[1,2]' && JSON.stringify(r.shape.C.shared) === '[2]', JSON.stringify({ refs: r.payloadRefs, audit: r.audit1 }));
  check('a joiner starts at its own first batch, with only its own steps', JSON.stringify(r.shape.B.seqs) === '[1,2,3]' && JSON.stringify(r.shape.C.seqs) === '[2]' && r.shape.C.steps.join() === 'step 2 for C' && r.shape.B.steps.every((s) => s.endsWith('for B')), JSON.stringify(r.shape));
  check('a blob one member already holds is lent, not stored again', r.shape.A.sharedBlobs === 2 && r.shape.B.sharedBlobs === 2 && r.shape.C.sharedBlobs === 1, JSON.stringify({ A: r.shape.A.blobs, B: r.shape.B.blobs, C: r.shape.C.blobs }));
  check('no recording can reach bytes from outside its own batches', r.isolation.A && r.isolation.B && r.isolation.C, JSON.stringify(r.isolation));
  check('opening a recording resolves shared chunks and blobs', r.loadB.length === 3 && r.loadB.every(([, n, css, ref]) => n > 0 && css && !ref) && r.loadTabsB === 3, JSON.stringify(r.loadB));
  check('a member can hold the shared batch under its own tab id', r.alias.t1 === 31 && r.alias.t2 === 30 && r.alias.page === 30 && r.alias.shared && r.alias.load === 1, JSON.stringify(r.alias));
  check('a resent shared batch is a duplicate for every member', !r.resend.again.A.inserted && !r.resend.again.B.inserted && r.resend.again.A.accepted && ok(r.resend.audit));
  check('a blocked member receives nothing', res(r.blocked.B) && !r.blocked.D.accepted && r.blockedRows === 0);
  check('same blob hash with different bytes is never lent across recordings', r.collision.f === 'incoming shared blob text' && r.collision.e === 'E-PRIVATE-BLOB-TEXT' && !r.collision.reachF, JSON.stringify(r.collision));
  check('indexed replay window reads only this recording', r.window.chunks > 0 && r.window.has && !r.window.foreign, JSON.stringify(r.window));
  check('SOP and replay streams resolve shared rows per recording', r.streams.sop && r.streams.replay);
  check('portable export is self-contained and holds nothing foreign', r.dump.has && !r.dump.foreign.length && !r.dump.refs && r.importedInline, JSON.stringify(r.dump));
  check('compaction keeps shared rows and event order', r.compact.order && ok(r.compact.audit) && r.compact.after < r.compact.before && r.compact.rows.some((x) => x.shared && x.seq === 3) && r.compact.rows.every((x) => !x.packed || x.packed[1] < 3 || x.packed[0] > 3), JSON.stringify(r.compact.rows));
  check('trim releases only the trimmed recording\u2019s references', r.trim.dropped === 1 && r.trim.cRows === 0 && ok(r.trim.audit) && r.aSame, JSON.stringify(r.trim));
  check('deleting one recording leaves the others whole', r.deleteA.bWhole && ok(r.deleteA.audit) && r.deleteA.keyGone && r.deleteA.bKey === 'key-B', JSON.stringify(r.deleteA));
  check('the last delete removes the stored bytes; an imported copy stands alone', r.deleteAll.payloads === 0 && ok(r.deleteAll.audit) && r.deleteAll.importedWhole && r.deleteAll.freedB > 0, JSON.stringify(r.deleteAll));
  check('ten agents and a manual recording write concurrently without crossing', !r.eleven.leaks.length && ok(r.eleven.audit) && r.eleven.refs.join() === '11' && r.eleven.commonRows.every((n) => n === 6), JSON.stringify({ payloads: r.eleven.payloads, refs: r.eleven.refs, leaks: r.eleven.leaks, audit: r.eleven.audit }));
  check('the last holder keeps the shared bytes until it is deleted', r.lastHolder.whole && r.lastHolder.refs.join() === '1' && ok(r.lastHolder.audit) && r.empty === 0, JSON.stringify(r.lastHolder));
} finally {
  await browser.close();
  await fs.rm(profile, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'shared storage: all checks passed');
process.exit(failed ? 1 : 0);
