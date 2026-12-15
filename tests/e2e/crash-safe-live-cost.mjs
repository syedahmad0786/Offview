// Crash-safe recordings, what a live recording costs (a measurement, not a pass/fail suite).
//   node tests/e2e/crash-safe-live-cost.mjs      ABX_IDB=leveldb for the LevelDB backend, ABX_EXT=<dir>/extension
//   for another tree, ABX_MB=<n> for the size of the large recording (default 20)
// 1. An ordinary page recorded for 30 s: how long the worker takes from getting a batch to acknowledging it.
// 2. A page that keeps adding text until the recording holds ABX_MB MiB: the same times, and the disk used by the
//    profile's IndexedDB and File System folders while live, once sealed, and after one and two browser starts.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const TARGET = (Number(process.env.ABX_MB) || 20) * 1048576;
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-live-cost-'));
const ext = path.join(tmp, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
// the worker's own clock: from a batch arriving on a port to its acknowledgement leaving on it
const swPath = path.join(ext, 'sw.js');
await fs.writeFile(swPath, `
globalThis.__abxAck = [];
{
  const add = chrome.runtime.onConnect.addListener.bind(chrome.runtime.onConnect);
  chrome.runtime.onConnect.addListener = (fn) => add((port) => {
    const seen = new Map();
    const on = port.onMessage.addListener.bind(port.onMessage);
    port.onMessage.addListener = (h) => on((msg, ...rest) => {
      if (msg && msg.type === 'batch') { const k = msg.pageId + ':' + msg.seq; if (!seen.has(k)) seen.set(k, { t: performance.now(), full: !!msg.full, first: msg.seq === 0, chars: (msg.json || '').length }); }
      return h(msg, ...rest);
    });
    const post = port.postMessage.bind(port);
    port.postMessage = (m) => {
      if (m && m.type === 'ack') { const k = m.pageId + ':' + m.seq, s = seen.get(k); if (s) { seen.delete(k); globalThis.__abxAck.push({ ms: performance.now() - s.t, full: s.full, first: s.first, chars: s.chars }); } }
      return post(m);
    };
    return fn(port);
  });
}
` + await fs.readFile(swPath, 'utf8'));
process.env.ABX_EXT = ext;
const { createRig, sleep, waitFor } = await import('./crash-safe-lib.mjs');

const rig = await createRig();
const du = (dir, flag = '-sb') => { try { return Number(execFileSync('du', [flag, path.join(rig.profile, 'Default', dir)]).toString().split('\t')[0]); } catch (e) { return 0; } };
const MB = (n) => (n / 1048576).toFixed(2) + ' MB';
let stored = 0;
const disk = (label) => {
  const idb = du('IndexedDB'), fsys = du('File System');
  console.log(label.padEnd(30) + ' IndexedDB ' + MB(idb).padStart(10) + '   File System ' + MB(fsys).padStart(10) + '   together ' + MB(idb + fsys).padStart(10) + (stored ? '   = ' + ((idb + fsys) / stored).toFixed(2) + ' bytes on disk per stored byte' : '') +
    '   (blocks the file system has set aside: ' + MB((du('IndexedDB', '-sk') + du('File System', '-sk')) * 1024) + ')');
};
const acks = async (label) => {
  const all = await rig.worker.evaluate(() => globalThis.__abxAck.splice(0));
  const line = (name, list) => {
    const ms = list.map((x) => x.ms).sort((a, b) => a - b);
    if (!ms.length) return;
    const at = (q) => ms[Math.min(ms.length - 1, Math.floor(ms.length * q))];
    console.log((label + ', ' + name).padEnd(44) + ' ' + String(ms.length).padStart(5) + ' batches   median ' + at(0.5).toFixed(0).padStart(4) + ' ms   95th ' + at(0.95).toFixed(0).padStart(4) + ' ms   slowest ' + ms.at(-1).toFixed(0).padStart(5) + ' ms   over 250 ms: ' + ms.filter((x) => x > 250).length + '   over 1 s: ' + ms.filter((x) => x > 1000).length);
  };
  line('all batches', all);
  line('with a full snapshot or first', all.filter((x) => x.full || x.first));
  line('ordinary', all.filter((x) => !x.full && !x.first));
};
const counted = (id) => rig.control.evaluate(async (sid) => { const m = await import('/db.js'); const db = await m.openDB(); try { return (await m.recount(db, sid)).bytesStored; } finally { db.close(); } }, id);
try {
  console.log('backend ' + (process.env.ABX_IDB || 'default') + ', tree ' + (process.env.ABX_TREE || 'this one'));
  disk('empty profile');
  // 1
  const a = await rig.record('/a');
  await a.page.click('#go');
  await sleep(30000);
  await acks('ordinary page, 30 s');
  await rig.send({ cmd: 'stop' });
  await a.page.close();
  await waitFor(async () => (await rig.catalog(a.id))?.file, 'the first recording to be sealed', 90000);
  disk('after a small recording');

  // 2
  const b = await rig.record('/heavy');
  await b.page.evaluate(() => {
    const box = document.createElement('div');
    document.body.append(box);
    setInterval(() => {
      const bytes = crypto.getRandomValues(new Uint8Array(36 * 1024));
      let s = '';
      for (let i = 0; i < bytes.length; i += 3) s += btoa(String.fromCharCode(bytes[i], bytes[i + 1], bytes[i + 2]));
      const p = document.createElement('p');
      p.textContent = s;
      box.append(p);
      if (box.children.length > 20) box.firstChild.remove();
    }, 40);
  });
  const t0 = Date.now();
  await waitFor(async () => (stored = await counted(b.id)) > TARGET, 'the recording to hold ' + MB(TARGET), 600000);
  console.log('stored ' + MB(stored) + ' in ' + ((Date.now() - t0) / 1000).toFixed(0) + ' s');
  disk('live');
  await acks('heavy page');
  await rig.send({ cmd: 'stop' });
  await b.page.close();
  stored = await counted(b.id);
  await waitFor(async () => (await rig.catalog(b.id))?.file, 'the large recording to be sealed', 180000);
  await sleep(1500);
  stored = await counted(b.id);
  console.log('stored at rest ' + MB(stored) + ', catalog ' + JSON.stringify((({ file, moved, bytes }) => ({ file, moved, bytes }))(await rig.catalog(b.id))));
  disk('sealed');
  await rig.restart();
  await waitFor(async () => (await rig.catalog(b.id))?.moved, 'the bytes to rest in the sealed file only', 120000);
  await sleep(3000);
  disk('after one browser start');
  await rig.restart();
  await sleep(8000);
  disk('after two browser starts');
  const again = await rig.data(b.id);
  console.log('plays: ' + (again.error === null) + ', ' + again.events + ' events, IndexedDB holds ' + again.inDb + ' B of its bytes');
  const stats = await rig.send({ cmd: 'safe.stats' });
  console.log('store: ' + JSON.stringify(stats));
} finally {
  await rig.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
