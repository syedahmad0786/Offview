import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { traceFixture } from '../trace-fixture.mjs';

const root = fileURLToPath(new URL('../../extension/', import.meta.url));
const profile = await mkdtemp(path.join(os.tmpdir(), 'offview-library-meta-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`],
});
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const page = await ctx.newPage();
  await page.goto(origin + 'settings.html');
  const result = await page.evaluate(async dump => {
    localStorage.setItem('abx.welcome', 'dismissed');
    await chrome.storage.local.set({ abxSettings: { replayOffline: true } });
    const { openDB, put, get, importDump } = await import('/db.js');
    const { indexRecording, findRecording } = await import('/core/library-index.js');
    const db = await openDB();
    const ref = globalThis.ABX.rec.BLOB_PREFIX + 'person';
    const node = dump.chunks[0].events[1].data.node.childNodes[1].childNodes[1].childNodes[0];
    node.attributes['data-name'] = 'contact';
    node.childNodes[0].textContent = ref;
    dump.chunks = Array.from({ length: 24 }, (_, seq) => ({ ...dump.chunks[0], seq }));
    dump.session.name = 'Duplicateproof Fablecroft';
    const startedAt = dump.session.startedAt;
    for (const [id, ms] of [['short', 237022], ['long', 738 * 60000], ['missing', null]]) {
      Object.assign(dump.session, { id, endedAt: startedAt + ms });
      await importDump(db, dump);
      const s = await get(db, 'sessions', id);
      if (id === 'long') { delete s.indexedReplay; delete s.sourceRevision; }
      if (id === 'missing') s.endedAt = null;
      await put(db, 'sessions', s);
      await put(db, 'blobs', { sessionId: id, hash: 'person', text: 'Fablecroft' });
    }
    let reads = 0;
    const observed = { transaction(store) { if (store === 'blobs') reads++; return db.transaction(store); } };
    const s = await get(db, 'sessions', 'short');
    const entry = await indexRecording(db, s, {});
    await findRecording(observed, s, entry, ['absentproof']);
    const miss = reads;
    const hit = await findRecording(observed, s, entry, ['duplicateproof']);
    const hidden = await findRecording(observed, s, entry, ['fablecroft']);
    const cold = reads;
    await findRecording(observed, s, entry, ['duplicateproof']);
    const warm = reads - cold;
    const broken = await indexRecording(db, s, {});
    const tx = db.transaction('blobs', 'readwrite');
    tx.objectStore('blobs').delete(['short', 'person']);
    let refused = false;
    try { await findRecording(db, s, broken, ['duplicateproof']); }
    catch (e) { refused = /Missing recording data/.test(e.message); }
    await put(db, 'blobs', { sessionId: 'short', hash: 'person', text: 'Fablecroft' });
    db.close();
    return { miss, cold, warm, masked: !hit.name.includes('Fablecroft'), hidden, refused };
  }, traceFixture());
  console.log('Blob reads and masking:', result);
  assert.deepEqual(result, { miss: 0, cold: 1, warm: 0, masked: true, hidden: null, refused: true });
  await page.goto(origin + 'library.html');
  const card = id => page.locator(`[data-id="${id}"].sc`);
  for (const [id, text] of [['short', '3:57'], ['long', '12:18:00'], ['missing', 'Duration unknown']]) {
    assert.equal(await card(id).locator('.sc-dur').textContent(), text);
  }
  await page.fill('#q', 'duplicateproof');
  await page.waitForSelector('.lb-result');
  await page.waitForSelector('#content[aria-busy=false]');
  assert.equal(await page.locator('.lb-result').count(), 3);
  assert.match(await card('short').innerText(), /3:57 elapsed/);
  assert.match(await card('long').innerText(), /12:18:00 elapsed/);
  assert.match(await card('missing').innerText(), /Duration unknown/);
  assert.doesNotMatch(await page.locator('.lb-results').innerHTML(), /Fablecroft/);
  assert.equal(await page.evaluate(async () => {
    const { openDB, get } = await import('/db.js');
    const db = await openDB();
    try { return (await get(db, 'sessions', 'missing')).endedAt; } finally { db.close(); }
  }), null);
  console.log('Passed: indexed, legacy and missing-end cards and search, original untouched');
} finally {
  await ctx.close();
  await rm(profile, { recursive: true, force: true });
}
