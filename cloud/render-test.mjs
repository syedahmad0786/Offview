// Cloud rendering end to end against a Worker: local (wrangler dev with the container in Docker) by default,
// or a deployed Worker with OFFVIEW_CLOUD_ENDPOINT and OFFVIEW_CLOUD_TOKEN (a paired device token) in the environment.
//   node cloud/render-test.mjs [short|long|cancel|timeout ...]   (default: short cancel)
// Prints wall times, the renderer's CPU and memory and the stored size; never a token or a link.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { localWorker } from './local.mjs';
import { longFixture, renderBundle, shortFixture, typedFixture } from './render-fixtures.mjs';

const cases = process.argv.slice(2).length ? process.argv.slice(2) : ['short', 'cancel'];
const remote = process.env.OFFVIEW_CLOUD_ENDPOINT;
const w = remote ? null : await localWorker({ containers: true, timeoutMs: cases.includes('timeout') ? 20000 : 5400000 });
const endpoint = remote || w.endpoint;
const out = mkdtempSync(path.join(tmpdir(), 'cloud-render-'));
try {
  let token = process.env.OFFVIEW_CLOUD_TOKEN;
  if (!remote) ({ token } = await (await fetch(endpoint + '/pair', { method: 'POST', body: JSON.stringify({ code: w.code }) })).json());
  const api = async (route, method = 'GET', body) => {
    const res = await fetch(endpoint + route, { method, body, headers: { authorization: 'Bearer ' + token } });
    if (!res.ok) throw new Error(`${method} ${route.replace(/[a-f0-9-]{36}/, ':id')} ${res.status}`);
    return res.json();
  };
  async function submit(dump, options, extra) {
    const data = renderBundle(dump, extra);
    assert.equal((await fetch(endpoint + '/renders', { method: 'POST', body: JSON.stringify({ bytes: data.length, options }), headers: { authorization: 'Bearer ' + token } })).status, 400);
    const { id, partSize } = await api('/renders', 'POST', JSON.stringify({ bytes: data.length, options, confirmOriginal: true }));
    const parts = [];
    for (let at = 0; at < data.length; at += partSize) parts.push(await api(`/renders/${id}/${parts.length + 1}`, 'PUT', data.subarray(at, at + partSize)));
    const queued = await api(`/renders/${id}/finish`, 'POST', JSON.stringify({ parts }));
    assert.equal(queued.state, 'queued');
    return { id, bytes: data.length, t0: Date.now() };
  }
  async function wait(id, until = s => ['done', 'failed', 'cancelled'].includes(s.state)) {
    let seen = new Set();
    for (;;) {
      const s = await api('/renders/' + id);
      if (!seen.has(s.state)) { seen.add(s.state); console.log(`  ${s.state} at ${s.progress}%`); }
      if (until(s)) return s;
      await delay(2000);
    }
  }
  for (const name of cases) {
    const typed = name === 'typed' ? await typedFixture() : null;
    const dump = typed ? typed.dump : name === 'long' ? longFixture() : shortFixture();
    const options = { mode: name === 'long' || process.env.RENDER_MODE === 'full' ? 'full' : 'walkthrough', fps: 15 };
    console.log(name, options);
    const job = await submit(dump, options, typed ? { typed: typed.typed } : {});
    if (name === 'cancel') {
      await wait(job.id, s => s.state === 'running' || s.state === 'done');
      const s = await api('/renders/' + job.id, 'DELETE');
      assert.equal(s.state, 'cancelled');
      assert.deepEqual(s.videos, []);
      console.log('  cancelled while running');
      continue;
    }
    const s = await wait(job.id);
    if (name === 'timeout') { assert.equal(s.state, 'failed'); assert.match(s.error, /timed out/); console.log('  timed out as configured'); continue; }
    assert.equal(s.state, 'done', s.error);
    const [video] = s.videos;
    const { videos } = await api('/videos?page=0');
    const row = videos.find(v => v.id === video);
    assert.ok(row, 'rendered video listed as a normal cloud video');
    const link = await api(`/videos/${video}/link`, 'POST');
    const file = path.join(out, name + '.mp4');
    writeFileSync(file, Buffer.from(await (await fetch(endpoint + link.video)).arrayBuffer()));
    const timing = await (await fetch(endpoint + link.timing)).json();
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,avg_frame_rate,nb_read_frames', '-of', 'json', file], { encoding: 'utf8' })).streams[0];
    assert.equal(Number(probe.nb_read_frames), timing.frames);
    console.log('  ', JSON.stringify({ bundleBytes: job.bytes, videoBytes: row.bytes, frames: timing.frames, durationMs: timing.durationMs,
      size: probe.width + 'x' + probe.height, fps: probe.avg_frame_rate, endToEndMs: Date.now() - job.t0, metrics: s.metrics }));
    if (process.env.KEEP_RENDER) writeFileSync(path.join(process.env.KEEP_RENDER, name + '.mp4'), Buffer.from(await (await fetch(endpoint + link.video)).arrayBuffer()));
    if (!process.env.KEEP_CLOUD_VIDEO) await api('/videos/' + video, 'DELETE');
  }
  console.log('PASS cloud render', cases.join(' '));
} finally {
  rmSync(out, { recursive: true, force: true });
  await w?.close();
}
