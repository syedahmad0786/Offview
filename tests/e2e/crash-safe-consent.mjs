// The person's Agent control switches survive the loss of the IndexedDB store, and fail closed: they live in one
// checksummed file in the extension's Origin Private File System (agent/consent.js). A record an earlier build kept
// in IndexedDB moves there once; a file that is missing or does not read back whole means everything off; a content
// script can reach neither the file nor the switches.
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
const consent = (set) => rig.control.evaluate((s) => chrome.runtime.sendMessage({ cmd: 'agent.consent', ...(s ? { set: s } : {}) }), set || null);
const OFF = { enabled: false, allowRaw: false, allowLoosen: false, allowExport: false, autoExportVideo: false, autoExportSop: false, autoStopMinutes: 0, allowFrames: false, allowEdit: false };
// with Agent control on, viewing frames and editing are on unless the person said no
const ON = { ...OFF, enabled: true, allowFrames: true, allowEdit: true };
const readBack = switches => ({
  ...switches, asideChat: null, windowVideo: false, tabVideo: null, // not asked yet: no tab is filmed
  claudeChat: switches.enabled ? null : false, codexChat: switches.enabled ? null : false,
});
const file = (change) => rig.control.evaluate(async (how) => {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle('settings-v1').catch(() => null);
  const handle = dir && await dir.getFileHandle('consent.abx').catch(() => null);
  if (!handle) return null;
  const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
  if (how === 'flip') { bytes[bytes.length - 20] ^= 0x01; const w = await handle.createWritable(); await w.write(bytes); await w.close(); }
  if (how === 'cut') { const w = await handle.createWritable({ keepExistingData: true }); await w.truncate(bytes.length - 9); await w.close(); }
  if (how === 'remove') await dir.removeEntry('consent.abx');
  return { size: bytes.length, text: new TextDecoder('latin1').decode(bytes) };
}, change || null);
const old = (value) => rig.control.evaluate(async (v) => {
  const db = await new Promise((res, rej) => { const r = indexedDB.open('abxAgent', 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  try {
    if (v !== undefined) await new Promise((res, rej) => { const tx = db.transaction('kv', 'readwrite'); tx.objectStore('kv').put(v, 'consent'); tx.oncomplete = res; tx.onerror = () => rej(tx.error); });
    return await new Promise((res, rej) => { const q = db.transaction('kv').objectStore('kv').get('consent'); q.onsuccess = () => res(q.result ?? null); q.onerror = () => rej(q.error); });
  } finally { db.close(); }
}, value);

try {
  // 1. nothing chosen yet: everything off, and no file is made by reading
  assert.deepEqual(await consent(), readBack(OFF));
  assert.equal(await file(), null);

  // 2. an earlier build's record in IndexedDB moves to the file once, and leaves IndexedDB
  await old({ enabled: true, allowRaw: true, allowLoosen: false, exportChoice: false, autoStopMinutes: 15 });
  const moved = await consent();
  assert.deepEqual(moved, readBack({ ...ON, allowRaw: true, autoStopMinutes: 15 }));
  assert.ok((await file())?.size > 0, 'the file holds the record');
  assert.equal(await old(), null, 'the record left IndexedDB');

  // 3. Settings changes it (the worker accepts the change from the Settings page only)
  const set = await consent({ allowExport: true, autoExportSop: true, allowFrames: false });
  const chosen = { ...ON, allowRaw: true, allowExport: true, autoExportSop: true, autoStopMinutes: 15, allowFrames: false };
  assert.deepEqual(set, chosen);
  const library = await rig.browser.newPage();
  await library.goto(new URL('/library.html', rig.worker.url()).href);
  const refused = await library.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { allowLoosen: true } }));
  assert.match(String(refused?.error), /Only Offview Settings/);
  await library.close();

  // 4. a content script reaches neither the file nor the switches
  const rec = await rig.record('/page');
  const cdp = await rig.browser.newCDPSession(rec.page);
  const worlds = [];
  cdp.on('Runtime.executionContextCreated', (e) => worlds.push(e.context));
  await cdp.send('Runtime.enable');
  await sleep(300);
  const extId = new URL(rig.worker.url()).host;
  const world = worlds.find((c) => c.auxData?.type === 'isolated' && String(c.origin || '').startsWith('chrome-extension://' + extId));
  assert.ok(world, 'the recorder runs in this page');
  const attack = JSON.parse((await cdp.send('Runtime.evaluate', { contextId: world.id, awaitPromise: true, returnByValue: true, expression: `(async () => { const r = {};
    try { const root = await navigator.storage.getDirectory(); r.dir = await root.getDirectoryHandle('settings-v1').then(() => 'found', (e) => e.name); } catch (e) { r.dir = String(e && e.name); }
    try { await chrome.storage.local.set({ abxAgent: { enabled: true, allowLoosen: true }, consent: { enabled: true, allowLoosen: true } }); r.local = 'written'; } catch (e) { r.local = String(e && e.message); }
    try { r.msg = await chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { allowLoosen: true } }); } catch (e) { r.msg = { error: String(e && e.message) }; }
    return JSON.stringify(r); })()` })).result.value);
  await cdp.detach().catch(() => {});
  assert.equal(attack.dir, 'NotFoundError', 'the page\'s own file system is not the extension\'s: ' + JSON.stringify(attack));
  assert.ok(!attack.msg || attack.msg.error || attack.msg.allowLoosen !== true, 'a change sent by a content script is not taken: ' + JSON.stringify(attack));
  assert.deepEqual(await consent(), readBack(chosen));
  await rig.send({ cmd: 'stop' });
  await rec.page.close();

  // 5. the IndexedDB store is lost after a hard kill: the switches are as the person left them
  await sleep(300);
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  assert.deepEqual(await consent(), readBack(chosen), 'the switches survive the lost store');
  await rig.control.goto(new URL('/settings.html#agent', rig.worker.url()).href);
  await rig.control.waitForSelector('#agent-on');
  await waitFor(() => rig.control.evaluate(() => document.getElementById('agent-on').checked), 'Settings to show Agent control on');
  assert.equal(await rig.control.evaluate(() => document.getElementById('agent-export').checked), true);
  const text = (await file()).text;
  assert.ok(!/callerKey|sessionId|http/.test(text), 'the file holds the switches and nothing else');
  console.log('lost store: switches kept; file ' + (await file()).size + ' B');

  // 6. a file that does not read back whole means everything off, also after a restart; choosing again repairs it
  await file('flip');
  assert.deepEqual(await consent(), readBack(OFF), 'one changed bit: everything off');
  await rig.restart();
  assert.deepEqual(await consent(), readBack(OFF));
  assert.deepEqual(await consent({ enabled: true }), { ...ON, allowExport: true }, 'turning it on again starts from nothing, not from the damaged record');
  await file('cut');
  assert.deepEqual(await consent(), readBack(OFF), 'a file cut short: everything off');
  assert.deepEqual(await consent({ enabled: true }), { ...ON, allowExport: true });

  // 7. the file gone, and nothing in IndexedDB to fall back on: off
  await file('remove');
  assert.deepEqual(await consent(), readBack(OFF));
  assert.equal(await file(), null);

  // 8. the first reads after an update and a switch turned off at the same moment: the older record is never
  // written over the person's choice
  for (let i = 0; i < 5; i++) {
    await file('remove');
    await old({ enabled: true, allowRaw: true });
    const [, , off] = await rig.control.evaluate(() => Promise.all([
      chrome.runtime.sendMessage({ cmd: 'agent.consent' }), chrome.runtime.sendMessage({ cmd: 'agent.consent' }),
      chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: false } }), chrome.runtime.sendMessage({ cmd: 'agent.consent' }),
    ]));
    assert.equal(off.enabled, false);
    await sleep(200);
    assert.deepEqual(await consent(), readBack(OFF), 'round ' + i + ': the switch stays off');
    assert.equal(await old(), null);
  }
  console.log('crash-safe-consent: ok');
} finally {
  await rig.close();
}
