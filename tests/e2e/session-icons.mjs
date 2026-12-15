import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { summarize } from './leveldb-log.mjs';

const icons = await Promise.all(['icon-32', 'rec-32', 'icon-128'].map(name => fs.readFile(new URL(`../../extension/icons/${name}.png`, import.meta.url))));
const server = http.createServer((req, res) => {
  const n = Number(req.headers.host[0]);
  if (req.url === '/favicon.ico') return res.writeHead(200, { 'Content-Type': 'image/png' }).end(icons[n]);
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>Site ${n}</title><link rel="icon" href="/favicon.ico"><button>Visit ${n}</button>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const rig = await createRig({ backend: 'leveldb' });
const log = async () => {
  const dir = path.join(rig.profile, 'Default', 'IndexedDB');
  const file = (await fs.readdir(dir, { recursive: true })).find(f => /\.indexeddb\.leveldb[/\\]\d+\.log$/.test(f));
  return file && summarize(await fs.readFile(path.join(dir, file)));
};
const stored = id => rig.control.evaluate(async sid => {
  const { openDB, getAllBySession } = await import('/db.js');
  const db = await openDB();
  try {
    const tx = db.transaction(['sessions', 'tabs']);
    const read = req => new Promise(resolve => { req.onsuccess = () => resolve(req.result); });
    const session = await read(tx.objectStore('sessions').get(sid));
    const tabs = await read(tx.objectStore('tabs').index('session').getAll(sid));
    return {
      inline: [...(session?.hosts || []), ...tabs].filter(h => h.favicon).length,
      count: db.objectStoreNames.contains('siteIcons') ? (await getAllBySession(db, 'siteIcons', sid)).length : 0,
    };
  } finally { db.close(); }
}, id);
const sources = rows => rows.map(r => r.favicon).sort();
async function shown(page, selector, expected) {
  const images = page.locator(selector);
  await images.nth(expected.length - 1).waitFor({ state: 'visible', timeout: 10000 });
  const urls = await images.evaluateAll(nodes => Promise.all(nodes.map(async img => {
    await img.decode();
    return img.naturalWidth && img.src;
  })));
  assert.deepEqual(urls.sort(), expected);
}
try {
  const pages = [];
  for (let i = 0; i < icons.length; i++) {
    const page = await rig.browser.newPage();
    await page.goto(`http://${i}.localhost:${server.address().port}/`);
    pages.push(page);
  }
  const tabIds = await waitFor(() => rig.control.evaluate(async urls => {
    const tabs = (await chrome.tabs.query({})).filter(t => urls.includes(t.url) && t.favIconUrl);
    return tabs.length === urls.length && tabs.map(t => t.id);
  }, pages.map(p => p.url())), 'three local site icons');
  const before = await log();
  const { sessionId: id } = await rig.send({ cmd: 'start', scope: { mode: 'tabs', tabIds } });
  assert.ok(id);
  await waitFor(async () => (await rig.data(id)).rows.tabs.filter(t => t.favicon).length === 3, 'three captured icons');
  for (const page of pages) {
    await page.bringToFront();
    await page.click('button');
    await sleep(1000);
  }
  await rig.send({ cmd: 'stop' });
  await waitFor(async () => (await rig.catalog(id))?.file, 'sealed file', 60000);
  await sleep(2000);
  const after = await log();
  if (before && after) {
    const { puts, valueBytes, largest } = after.rows.find(r => r.db === 'afr' && r.store === 'sessions' && r.kind === 'row');
    const iconWrites = after.rows.find(r => r.db === 'afr' && r.store === 'siteIcons' && r.kind === 'row')?.puts || 0;
    console.log({ puts, valueBytes, mean: valueBytes / puts, largest, growth: after.fileBytes - before.fileBytes, iconWrites });
    assert.equal(before.rows.some(r => r.db === 'afr' && r.store === 'sessions' && r.kind === 'row'), false);
    assert.equal(iconWrites, 3, 'one write per distinct icon through sealing');
  }
  const { session, rows } = await rig.data(id);
  const expected = sources(session.hosts);
  assert.equal(new Set(expected).size, 3);
  assert.deepEqual(sources(rows.tabs), expected);
  console.log('Icon lengths:', expected.map(f => f.length));
  assert.deepEqual(await stored(id), { inline: 0, count: 3 }, 'icons stored once outside the session and tab rows');
  const { old, dump, roundTrip } = await rig.control.evaluate(async sid => {
    const m = await import('/db.js');
    const db = await m.openDB();
    try {
      const dump = await m.dumpSession(db, sid);
      const old = await m.importDump(db, JSON.parse(JSON.stringify(dump)));
      const roundTrip = await m.dumpSession(db, old);
      return { old, dump, roundTrip };
    } finally { db.close(); }
  }, id);
  for (const copy of [dump, roundTrip]) {
    assert.deepEqual(sources(copy.session.hosts), expected);
    assert.deepEqual(sources(copy.tabs), expected);
    assert.ok([...copy.session.hosts, ...copy.tabs].every(item => !('iconId' in item)));
  }
  assert.deepEqual(await stored(old), { inline: 0, count: 3 });
  await rig.control.evaluate(async sid => {
    const m = await import('/db.js');
    const db = await m.openDB();
    try {
      const { session, tabs } = await m.loadSession(db, sid);
      const tx = db.transaction(['sessions', 'tabs', 'siteIcons'], 'readwrite');
      tx.objectStore('sessions').put(session);
      for (const tab of tabs) tx.objectStore('tabs').put(tab);
      tx.objectStore('siteIcons').delete(IDBKeyRange.bound([sid], [sid, []]));
      await m.txDone(tx);
    } finally { db.close(); }
  }, old);
  assert.deepEqual(await stored(old), { inline: 6, count: 0 });
  const library = await rig.browser.newPage();
  await library.goto(new URL('/library.html', rig.worker.url()).href);
  for (const sid of [id, old]) {
    await shown(library, `.sc[data-id="${sid}"] .sc-favs img.fav`, expected);
    const studio = await rig.browser.newPage();
    await studio.goto(new URL('/viewer.html?session=' + sid, rig.worker.url()).href);
    await studio.waitForFunction(n => window.__abx?.model?.tabs?.length === n, expected.length);
    await studio.waitForSelector('.tl-lab');
    if (await studio.locator('.tl-lab.all-row').count()) await studio.click('.tl-lab.all-row');
    if (await studio.locator('.tl-lab.grp-row[aria-expanded="false"]').count()) await studio.click('.tl-lab.grp-row');
    await shown(studio, '.tl-lab[data-tab] img.fav', expected);
    const head = studio.locator('.st-head img.fav');
    await head.waitFor({ state: 'visible', timeout: 10000 });
    assert.ok(expected.includes(await head.evaluate(async img => { await img.decode(); return img.src; })));
    await studio.click('#export');
    await studio.click('#insExport [data-kind="video"]');
    if (!(await studio.locator('.xd-tabs').evaluate(el => el.open))) await studio.click('.xd-tabs > summary');
    await shown(studio, '.xd-tablist img.fav', expected);
    await studio.close();
    console.log('PASS Library card, Studio lanes, site bar and Export:', sid === id ? 'new' : 'old');
  }
  const kept = await rig.send({ cmd: 'session.keep', id: old, keep: true });
  assert.deepEqual(sources(kept.hosts), expected);
  assert.deepEqual(await stored(old), { inline: 3, count: 3 }, 'editing an inline session does not rewrite its tabs');
  await rig.send({ cmd: 'session.delete', id: old });
  assert.deepEqual(await stored(old), { inline: 0, count: 0 });
  assert.deepEqual(await stored(id), { inline: 0, count: 3 });
  const trimmed = await rig.control.evaluate(async input => {
    const m = await import('/db.js');
    const db = await m.openDB();
    input.steps = input.tabs.slice(1).map(t => ({ kind: 'click', tabId: t.tabId, ts: input.session.startedAt }));
    try { return await m.importDump(db, input); } finally { db.close(); }
  }, dump);
  const trim = await rig.send({ cmd: 'session.trim', id: trimmed, dropIdleTabs: true });
  assert.deepEqual(trim.droppedTabs, [dump.tabs[0].tabId]);
  assert.deepEqual(await stored(trimmed), { inline: 0, count: 2 });
  await rig.send({ cmd: 'session.keep', id, keep: true });
  await waitFor(async () => (await rig.catalog(id))?.keep, 'Keep in the sealed metadata');
  await rig.restart();
  await waitFor(async () => (await rig.rawText(id)).includes('"keep":true'), 'metadata after reconcile');
  assert.equal((await rig.rawText(id)).includes('"iconId":'), false, 'no local references in sealed files or metadata');
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  const restored = await rig.data(id);
  assert.equal(restored.session.keep, true);
  assert.deepEqual(sources(restored.session.hosts), expected);
  assert.deepEqual(sources(restored.rows.tabs), expected);
  assert.deepEqual(await stored(id), { inline: 0, count: 3 });
  await rig.send({ cmd: 'session.delete', id });
  assert.deepEqual(await stored(id), { inline: 0, count: 0 });
  assert.equal((await rig.data(id)).session, undefined);
  console.log('PASS portable round-trip, inline legacy read, sealed recovery and purge');
} finally {
  await rig.close();
  server.close();
}
