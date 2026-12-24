// A cloud render follows the recording's export choices and leaves out what it cannot show: the bundle the service
// worker would upload (decompressed here) has no hidden tab, Studio-only row or hidden word, and the renderer
// (cloud/render/server.mjs, run here outside its container) finishes through the background export queue with the
// chosen shape and without the hidden tab's pixels; an imported recording keeps its provenance.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const rig = await createRig();
const out = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-lanes-'));
const shown = 'https://orders.example.test/inbox', hidden = 'https://ledger.example.test/private';
const page = (title, color) => `<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{margin:0;background:#fff}div{width:70vw;height:70vh;margin:10vh auto;background:${color}}</style><h1>${title}</h1><div></div>`;

async function render(bundle) {
  const server = spawn(process.execPath, [path.join(root, 'cloud/render/server.mjs')], { stdio: 'inherit',
    env: { ...process.env, OFFVIEW_EXTENSION: path.join(root, 'extension'), OFFVIEW_CHROME: chromium.executablePath() } });
  try {
    const api = (p, init) => fetch('http://127.0.0.1:8080' + p, init);
    await waitFor(() => api('/status').then(r => r.ok, () => false), 'renderer');
    assert.equal((await api('/bundle', { method: 'PUT', body: bundle })).status, 200);
    assert.equal((await api('/start', { method: 'POST', body: JSON.stringify({ mode: 'full', fps: 15 }) })).status, 202);
    const job = await waitFor(async () => { const s = await (await api('/status')).json(); return ['done', 'failed'].includes(s.state) && s; }, 'render', 240000);
    assert.equal(job.state, 'done', job.error);
    const mp4 = path.join(out, 'out.mp4');
    await fs.writeFile(mp4, Buffer.from(await (await api('/video')).arrayBuffer()));
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,nb_read_frames', '-of', 'json', mp4], { encoding: 'utf8' })).streams[0];
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', mp4, '-vf', 'scale=270:480', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 256 << 20 });
    let red = 0, blue = 0;
    for (let i = 0; i < raw.length; i += 3) {
      if (raw[i] > 185 && raw[i + 1] < 60 && raw[i + 2] < 60) red++;
      if (raw[i] < 40 && raw[i + 1] < 40 && raw[i + 2] > 200) blue++;
    }
    assert.equal(Number(probe.nb_read_frames), job.timing.frames);
    assert.ok(job.timing.durationMs > 0 && job.timing.fps === 15, JSON.stringify(job.timing));
    return { red, blue, size: probe.width + 'x' + probe.height, frames: job.timing.frames, durationMs: job.timing.durationMs };
  } finally { server.kill(); await new Promise(r => server.once('exit', r)); }
}

const bundleOf = (id, options) => rig.control.evaluate(async ({ id, options }) => {
  const { createCloudRender } = await import('/core/cloud-render.js');
  const { openDB } = await import('/db.js');
  const parts = [];
  const call = async (op, args) => op === 'status' ? { origin: 'https://synthetic.example.test' } : op === 'renderBegin' ? { id: 'r', partSize: 1 << 24 }
    : op === 'renderPart' ? (parts.push(args.data), { etag: 'x' }) : {};
  const r = createCloudRender({ db: openDB, settings: async () => ({ blur: { enabled: true, names: true, terms: [] }, privateSites: ['nowhere.example.test'] }),
    viewer: async () => (await chrome.storage.local.get('abxViewer')).abxViewer, call });
  const review = await r.prepare(id, options);
  await r.submit(id, options, review.confirm);
  return { data: parts.join(''), review: review.review };
}, { id, options }).then(({ data, review }) => ({ bytes: Buffer.from(data, 'base64'), review }));

try {
  const tabs = [];
  for (const [url, color] of [[shown, 'blue'], [hidden, 'red']]) {
    const p = await rig.browser.newPage();
    await p.route(url, route => route.fulfill({ contentType: 'text/html', body: page(url.includes('ledger') ? 'Ledger' : 'Orders', color) }));
    await p.goto(url);
    tabs.push(p);
  }
  const { id, tabIds } = await rig.control.evaluate(async urls => {
    const all = await chrome.tabs.query({});
    const tabIds = urls.map(u => all.find(t => t.url === u).id);
    return { id: (await chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds } })).sessionId, tabIds };
  }, [shown, hidden]);
  await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'first snapshot');
  await sleep(1000);
  for (const p of tabs) { await p.bringToFront(); await sleep(800); await p.click('h1'); await sleep(1200); }
  await rig.send({ cmd: 'stop', openViewer: false });
  await waitFor(async () => (await rig.data(id)).session?.sourceRevision, 'sealed recording', 60000);
  await rig.control.evaluate(async ({ id, hiddenTab }) => {
    const { openDB, editReplaySource } = await import('/db.js');
    const db = await openDB();
    const tx = db.transaction('steps', 'readwrite');
    const s = tx.objectStore('steps');
    const t = Date.now();
    s.add({ sessionId: id, ts: t, kind: 'chat', role: 'agent', intent: 'thinking', text: 'REASONING-SECRET', src: 'post' });
    s.add({ sessionId: id, ts: t + 1, kind: 'chat', role: 'person', intent: 'instruction', text: 'CHAT-WORDS-SECRET', src: 'post' });
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
    await editReplaySource(db, id, { chatHidden: true });
    db.close();
    const viewer = (await chrome.storage.local.get('abxViewer')).abxViewer || {};
    await chrome.storage.local.set({ abxViewer: { ...viewer, ['exportHidden:' + id]: [hiddenTab] } });
  }, { id, hiddenTab: tabIds[1] });

  const vertical = await bundleOf(id, { mode: 'full', fps: 15, format: '9x16', speed: 1 });
  const sent = JSON.stringify(JSON.parse(gunzipSync(vertical.bytes)));
  for (const secret of ['ledger.example.test', 'REASONING-SECRET', 'CHAT-WORDS-SECRET', 'nowhere.example.test']) assert.ok(!sent.includes(secret), secret + ' was in the bundle');
  assert.ok(sent.includes('orders.example.test'));
  assert.match(vertical.review, /1 page tab \(1 hidden or unticked tab left out\)/);
  console.log('review', vertical.review);
  const hiddenLane = await render(vertical.bytes);
  console.log('hidden lane, vertical', hiddenLane);
  assert.equal(hiddenLane.size, '1080x1920');
  assert.ok(hiddenLane.red === 0 && hiddenLane.blue > 100, JSON.stringify(hiddenLane));

  await rig.control.evaluate(async id => {
    const viewer = (await chrome.storage.local.get('abxViewer')).abxViewer || {};
    delete viewer['exportHidden:' + id];
    await chrome.storage.local.set({ abxViewer: viewer });
    const { openDB, editSessionRecord } = await import('/db.js');
    const db = await openDB();
    await editSessionRecord(db, id, 'sessions', id, s => ({ ...s, imported: true, importedAt: Date.now() }));
    db.close();
  }, id);
  const control = await bundleOf(id, { mode: 'full', fps: 15 });
  const parsed = JSON.parse(gunzipSync(control.bytes));
  assert.equal(parsed.render.imported, true);
  assert.ok(JSON.stringify(parsed).includes('ledger.example.test'));
  const both = await render(control.bytes);
  console.log('both lanes, landscape, imported', both);
  assert.equal(both.size, '1920x1080');
  assert.ok(both.red > 100, JSON.stringify(both));
  console.log('PASS: cloud render honors hidden lanes, format, projection and provenance; completion comes from the background queue');
} finally {
  await rig.close();
  await fs.rm(out, { recursive: true, force: true });
}
