import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { START, makeLongFixture } from '../../perf/long-fixture.mjs';
import { createRig, waitFor } from './crash-safe-lib.mjs';

const ext = await mkdtemp(join(tmpdir(), 'offview-overflow-'));
await cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
const path = join(ext, 'content.js');
const source = await readFile(path, 'utf8');
const instrumented = source
  .replace('queue = R.createQueue();', 'queue = R.createQueue({ maxBytes: 8192 });')
  .replace('function post(msg) {', `let skipped = false;
  function post(msg) {
    if (!skipped && location.pathname.startsWith('/lost') && msg.steps?.some(s => s.kind === 'click')) {
      skipped = true;
      return false;
    }`)
  .replace('queue.addStep(Object.assign({ ts: lastStepAt }, s, actingFrame > 0 && { frame: actingFrame }));', `$&
    if (s.kind === 'click' && location.pathname !== '/healthy') {
      for (let i = 0; i < 4; i++) {
        queue.push({ type: 5, timestamp: lastStepAt, data: { tag: 'test', payload: 'x'.repeat(9000) } });
        queue.push({ type: 5, timestamp: lastStepAt + 1, data: { tag: 'test', payload: i } });
        flush();
      }
    }`);
assert.ok(instrumented.includes('maxBytes: 8192') && instrumented.includes('skipped = true') && instrumented.includes('repeat(9000)'));
await writeFile(path, instrumented);
process.env.ABX_EXT = ext;
const rig = await createRig();
try {
  for (const route of ['/healthy', '/slow', '/lost', '/lost-stop']) {
    const { id, page } = await rig.record(route);
    await page.click('#go');
    if (route !== '/lost-stop') await waitFor(async () => (await rig.data(id)).rows.steps.some(s => s.kind === 'click'), 'click received', 15000);
    await rig.send({ cmd: 'stop' });
    await waitFor(async () => (await rig.data(id)).rows.steps.some(s => s.kind === 'click'), 'click saved', 15000);
    const { rows } = await rig.data(id);
    const gaps = rows.steps.filter(s => s.kind === 'gap' && s.fromSeq != null);
    const snapshots = rows.chunks2.reduce((n, c) => n + c.full, 0);
    assert.equal(rows.steps.filter(s => s.kind === 'click').length, 1);
    assert.equal(gaps.length, route.startsWith('/lost') ? 1 : 0);
    assert.ok(snapshots <= (route === '/healthy' ? 1 : 3), `${snapshots} snapshots`);
    if (gaps.length) {
      assert.equal(gaps[0].fromSeq, gaps[0].toSeq);
      assert.ok(gaps[0].to > gaps[0].from);
      assert.ok(rows.chunks2.some(c => c.pageId === gaps[0].pageId && c.seq === gaps[0].fromSeq && !c.n && !c.full));
    }
    await page.close();
    console.log(`PASS ${route}: one click, ${gaps.length} gap(s), ${snapshots} snapshot(s)`);
  }

  const dump = makeLongFixture({ tabs: 2, hours: 0 });
  dump.session.endedAt = START + 2308238;
  for (const c of dump.chunks) {
    c.seq = 608;
    c.t1 = dump.session.endedAt;
    c.events.push({ type: 3, timestamp: c.t1, data: { source: 4, width: 1200, height: 800 } });
  }
  const id = await rig.control.evaluate(async ({ dump, start }) => {
    const m = await import('/db.js');
    const db = await m.openDB();
    const sid = await m.importDump(db, dump);
    for (let i = 0; i < 607; i += 25) {
      const tx = db.transaction('steps', 'readwrite');
      const steps = tx.objectStore('steps');
      for (let batch = i; batch < Math.min(i + 25, 607); batch++) {
        for (let seq = 0; seq <= batch; seq++) {
          const ts = start + 10000 + seq * 40;
          steps.add({ kind: 'gap', sessionId: sid, tabId: 1, pageId: 'board-1', fromSeq: seq, toSeq: seq, ts,
            from: ts, to: ts + (seq < 562 ? 22 : 21), writtenAt: start + 40000 + batch, label: 'Recording gap (1 s)' });
        }
      }
      await m.txDone(tx);
    }
    for (const [i, reason] of ['not_attached', 'blank', 'stale'].entries()) {
      const ts = start + 100000 + i * 2000;
      await m.add(db, 'steps', { sessionId: sid, kind: 'gap', tabId: 2, ts, from: ts, to: ts + 1000, reason });
    }
    for (let i = 0; i < 2; i++) await m.add(db, 'steps', { sessionId: sid, kind: 'click', tabId: 1, ts: start + 45000, label: 'Clicked' });
    db.close();
    return sid;
  }, { dump, start: START });
  const viewer = await rig.browser.newPage();
  const errors = [];
  viewer.on('pageerror', e => errors.push(e.message));
  await viewer.goto(new URL(`/viewer.html?session=${id}&t=10010&tab=1`, rig.worker.url()).href);
  await viewer.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const result = await viewer.evaluate(async () => {
    const m = await import('/db.js');
    const { model, db, sessionId } = __abx;
    const life = model.tabs.find(t => t.tabId === 1).life;
    return { indexed: !!__abx.replay, gaps: model.steps.filter(s => s.kind === 'gap').length,
      clicks: model.steps.filter(s => s.kind === 'click').length, intervals: life.length,
      duration: life.reduce((total, span) => total + span.t1 - span.t0, 0),
      raw: await m.countBySession(db, 'steps', sessionId) };
  });
  assert.deepEqual(result, { indexed: true, gaps: 610, clicks: 2, intervals: 607, duration: 13309, raw: 184533 });
  const veil = viewer.locator('.tile[data-tab="1"] .tile-veil.show');
  await veil.waitFor({ timeout: 5000 });
  assert.equal(await veil.innerText(), 'Recording gap');
  await viewer.evaluate(T => { __abx.T = T; __abx.stage.seek(T, { exact: true }); }, START + 45000);
  await veil.waitFor({ state: 'hidden', timeout: 5000 });
  assert.deepEqual(errors, []);
  console.log('PASS reopened Studio: 184531 stored gap rows, 610 distinct gaps, 13309 ms of buffer gaps, both clicks, no rewrite');

  const saved = await rig.control.evaluate(async ({ id, events, start }) => {
    const m = await import('/db.js');
    const db = await m.openDB();
    const payload = 'fixture'.repeat(100000);
    const hash = ABX.rec.blobHash(payload);
    await m.put(db, 'blobs', { sessionId: id, hash, ...await m.gzip(payload) });
    events[1].data.fixture = ABX.rec.BLOB_PREFIX + hash;
    for (let seq = 0; seq < 606; seq++) {
      const t0 = start + 10000 + seq * 40, t1 = t0 + (seq < 562 ? 22 : 21);
      events[0].timestamp = t0;
      events[1].timestamp = t1;
      await m.put(db, 'chunks2', { sessionId: id, tabId: 1, pageId: 'board-1', seq, t0, t1, n: 2, full: 1,
        checkpoint: t1, ...await m.gzip(JSON.stringify(events)) });
    }
    const before = JSON.stringify;
    let expansions = 0;
    JSON.stringify = function (v, ...args) {
      if (typeof v === 'string' && v.length === payload.length) expansions++;
      return before(v, ...args);
    };
    try {
      const index = await m.loadReplayIndex(db, await m.get(db, 'sessions', id));
      const window = await m.loadReplayWindow(db, index, { from: start, to: start + 120000 });
      const full = await m.loadSession(db, id);
      const { buildSession } = await import('/core/session.js');
      const model = buildSession(full);
      const resolved = chunks => chunks.filter(c => c.events[1]?.data.fixture === payload).length;
      return { expansions, full: resolved(full.chunks), window: resolved(window.chunks), blobs: window.blobReads,
        gaps: model.steps.filter(s => s.kind === 'gap').length, raw: full.steps.length };
    } finally {
      JSON.stringify = before;
      db.close();
    }
  }, { id, events: dump.chunks[0].events.slice(0, 2), start: START });
  assert.deepEqual(saved, { expansions: 0, full: 606, window: 606, blobs: 1, gaps: 4, raw: 184533 });
  await viewer.reload();
  await viewer.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const retained = await viewer.evaluate(() => __abx.model.steps.filter(s => s.kind === 'gap').map(s => s.reason || s.fromSeq));
  assert.deepEqual(retained, [606, 'not_attached', 'blank', 'stale']);
  assert.deepEqual(errors, []);
  console.log('PASS 606 delayed acknowledgements: only the absent batch and three health gaps remain; one shared blob, no JSON re-expansion');
} finally {
  await rig.close();
  await rm(ext, { recursive: true, force: true });
}
