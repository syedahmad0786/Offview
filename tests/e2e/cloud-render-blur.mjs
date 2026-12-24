// A cloud render follows the recording's own blur choices: the bundle the service worker would upload carries
// them, and the renderer (cloud/render/server.mjs, run here outside its container) applies them to the MP4.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const rig = await createRig();
const out = await fs.mkdtemp(path.join(os.tmpdir(), 'cloud-blur-'));
const url = 'https://orders.example.test/inbox';
const img = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='60' height='40'%3E%3Crect width='60' height='40' fill='blue'/%3E%3C/svg%3E";
const html = `<!doctype html><meta charset="utf-8"><title>Orders</title><style>body{margin:5%;font:bold 40px system-ui}#email{color:#f00}</style>
<h1>Delivery details</h1><div id="email">maria@orders.example</div><img alt="Sample product" width="60" height="40" src="${img}">`;

async function render(bundle) {
  const file = path.join(out, 'bundle');
  await fs.writeFile(file, bundle);
  const server = spawn(process.execPath, [path.join(root, 'cloud/render/server.mjs')], { stdio: 'inherit',
    env: { ...process.env, OFFVIEW_EXTENSION: path.join(root, 'extension'), OFFVIEW_CHROME: chromium.executablePath() } });
  try {
    const api = (p, init) => fetch('http://127.0.0.1:8080' + p, init);
    await waitFor(() => api('/status').then(r => r.ok, () => false), 'renderer');
    assert.equal((await api('/bundle', { method: 'PUT', body: bundle })).status, 200);
    assert.equal((await api('/start', { method: 'POST', body: JSON.stringify({ mode: 'full', fps: 15 }) })).status, 202);
    const job = await waitFor(async () => { const s = await (await api('/status')).json(); return ['done', 'failed'].includes(s.state) && s; }, 'render', 180000);
    assert.equal(job.state, 'done', job.error);
    const mp4 = path.join(out, 'out.mp4');
    await fs.writeFile(mp4, Buffer.from(await (await api('/video')).arrayBuffer()));
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', mp4, '-vf', 'scale=640:360', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 256 << 20 });
    let red = 0, blue = 0;
    for (let i = 0; i < raw.length; i += 3) {
      if (raw[i] > 185 && raw[i + 1] < 60 && raw[i + 2] < 60) red++;
      if (raw[i] < 40 && raw[i + 1] < 40 && raw[i + 2] > 200) blue++;
    }
    return { red, blue, frames: job.timing.frames };
  } finally { server.kill(); await sleep(300); }
}

// The bytes createCloudRender would upload, captured from its native calls.
const bundleOf = id => rig.control.evaluate(async id => {
  const { createCloudRender } = await import('/core/cloud-render.js');
  const { openDB } = await import('/db.js');
  const parts = [];
  const call = async (op, args) => op === 'status' ? { origin: 'https://synthetic.example.test' } : op === 'renderBegin' ? { id: 'r', partSize: 1 << 24 }
    : op === 'renderPart' ? (parts.push(args.data), { etag: 'x' }) : {};
  const r = createCloudRender({ db: openDB, settings: async () => ({ blur: { enabled: true, names: true, terms: [] } }), viewer: async () => ({}), call });
  const o = { mode: 'full', fps: 15 };
  await r.submit(id, o, (await r.prepare(id, o)).confirm);
  return parts.join('');
}, id).then(b64 => Buffer.from(b64, 'base64'));

try {
  const page = await rig.browser.newPage();
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(url);
  const id = await rig.control.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    return (await chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tab', tabIds: [tab.id] } })).sessionId;
  }, url);
  await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'first snapshot');
  await sleep(1000);
  await page.click('h1');
  await sleep(2500);
  await rig.send({ cmd: 'stop', openViewer: false });
  await waitFor(async () => (await rig.data(id)).session?.sourceRevision, 'sealed recording', 60000);

  const defaults = await render(await bundleOf(id));
  console.log('recording defaults', defaults);
  assert.ok(defaults.red === 0 && defaults.blue > 100, JSON.stringify(defaults));

  await rig.control.evaluate(async id => {
    const { openDB, editReplaySource } = await import('/db.js');
    const db = await openDB();
    await editReplaySource(db, id, { pageBlur: { enabled: true, overrides: [['emails:maria@orders.example', false]],
      categories: { names: true, emails: true, companies: true, amounts: true, phones: true, addresses: true, ids: true, images: true, logos: false } } });
    db.close();
  }, id);
  const edited = await bundleOf(id);
  const { gunzipSync } = await import('node:zlib');
  assert.equal(JSON.parse(gunzipSync(edited)).pageBlur.categories.images, true);
  const choices = await render(edited);
  console.log('item reveal + images', choices);
  assert.ok(choices.red > 100 && choices.blue === 0, JSON.stringify(choices));
  console.log('PASS: cloud render applies the recording\'s categories and item reveals');
} finally {
  await rig.close();
  await fs.rm(out, { recursive: true, force: true });
}
