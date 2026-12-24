import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { agentDir, IS_WIN } from './paths.mjs';
import { checkOwnerOnly, uncheckedError } from './winacl.mjs';
import { createPrivate, preparePrivateFile } from './files.mjs';
import { insideMediaRoot } from './media-store.mjs';

const partSize = 8 * 1024 ** 2;
const validId = id => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id);
const fail = (message, extra) => { throw Object.assign(new Error(message), { code: 'bad_request' }, extra); };
const location = dir => path.join(dir, 'cloud.json');
const disabled = 'Pair this device in Offview Settings → Offview Cloud first.';

function endpoint(value) {
  let u;
  try { u = new URL(value); } catch {}
  if (!u || u.username || u.password || u.pathname !== '/' || u.search || u.hash ||
      !(u.protocol === 'https:' || u.protocol === 'http:' && u.hostname === '127.0.0.1')) {
    fail('Enter the HTTPS origin of your own Worker without a path.');
  }
  return u.origin;
}

function privateEntry(file, directory) {
  const st = fs.lstatSync(file);
  const access = IS_WIN && checkOwnerOnly(file);
  if (access?.unchecked) throw uncheckedError(file, access.detail);
  if (!(directory ? st.isDirectory() : st.isFile() && st.nlink === 1) ||
      (IS_WIN ? !access.ok : st.uid !== process.getuid() || st.mode & 0o077)) fail('Offview Cloud needs owner-only bridge files.');
}

function readDevice(dir) {
  const file = location(dir);
  if (!fs.existsSync(file)) return null;
  privateEntry(dir, true);
  privateEntry(file, false);
  const { origin, token, render } = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!/^[0-9a-f]{64}$/.test(token)) fail(disabled);
  return { origin: endpoint(origin), token, render: render !== false };
}

export function cloudEnabled(dir = agentDir()) {
  try { return !!readDevice(dir); } catch { return false; }
}

export function cloudRenderEnabled(dir = agentDir()) {
  try { return !!readDevice(dir)?.render; } catch { return false; }
}

const noRenderer = 'Your Offview Cloud is storage only. To render there, run offview cloud setup --render with your own Cloudflare account on Workers Paid.';

function writeDevice(dir, device, replace) {
  const tmp = path.join(dir, randomUUID());
  const fd = createPrivate(tmp);
  try {
    try { fs.writeFileSync(fd, JSON.stringify(device)); } finally { fs.closeSync(fd); }
    if (replace) fs.renameSync(tmp, location(dir));
    else fs.linkSync(tmp, location(dir));
  } finally { fs.rmSync(tmp, { force: true }); }
}

// After offview cloud setup changes what the paired Worker can do (storage only or rendering), keep the local flag in step.
export function setCloudRender(origin, render, dir = agentDir()) {
  try {
    const device = readDevice(dir);
    if (!device || device.origin !== origin || device.render === render) return false;
    writeDevice(dir, { origin: device.origin, token: device.token, render }, true);
    return true;
  } catch { return false; }
}

async function request(device, route, method = 'GET', data) {
  const body = Buffer.isBuffer(data) ? data : JSON.stringify(data);
  let response;
  try {
    response = await fetch(device.origin + route, {
      method, redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(route === '/device' ? 10000 : 180000),
      headers: device.token ? { Authorization: `Bearer ${device.token}` } : {}, body,
    });
  } catch { fail('Cannot reach the paired Worker. Check your connection and endpoint.', { status: 0 }); }
  if (!response.ok) {
    await response.body?.cancel();
    fail(response.status === 401 ? 'Device revoked. Disconnect and pair again.' :
      response.status === 403 ? 'Check the pairing code or request a fresh link.' :
        `Cloud request failed (${response.status}).`, { status: response.status });
  }
  return response.json();
}

// Asks the Worker whether this device is still paired and what it can do (setup --render on another computer adds
// rendering). state: valid; revoked (401: the device was removed or the Worker recreated); unverified (an older Worker
// without GET /device); offline (unreachable or failing). Only a valid answer changes the saved flag; the credential
// itself is never replaced here.
async function refresh(dir, device) {
  let data;
  try { data = await request(device, '/device'); } catch (e) {
    return { ...device, state: e.status === 401 ? 'revoked' : e.status === 404 ? 'unverified' : 'offline' };
  }
  if (data?.paired !== true) return { ...device, state: 'offline' };
  if (typeof data.render !== 'boolean' || data.render === device.render) return { ...device, state: 'valid' };
  writeDevice(dir, { origin: device.origin, token: device.token, render: data.render }, true);
  return { ...device, render: data.render, state: 'valid' };
}

async function pair(dir, args) {
  privateEntry(dir, true);
  const origin = endpoint(args.endpoint);
  if (typeof args.code !== 'string' || !/^[a-f0-9]{32}$/.test(args.code)) fail('Enter the 32-character pairing code.');
  const { token, render } = await request({ origin }, '/pair', 'POST', { code: args.code });
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) fail('Pairing failed.');
  writeDevice(dir, { origin, token, render: render !== false }, false);
  return { origin, render: render !== false };
}

function timings(source) {
  if (source?.format !== 'offview-video' || ![source.frames, source.durationMs, source.fps].every(n => Number.isFinite(n) && n > 0)) {
    fail('Choose the timing JSON from the same Offview export.');
  }
  const { frames, durationMs, fps } = source;
  const result = { format: 'offview-video', version: 1, frames, durationMs, fps };
  for (const group of ['clips', 'steps', 'cards', 'captions']) {
    if (Array.isArray(source[group])) result[group] = source[group].map(row =>
      Object.fromEntries(['outFromMs', 'outToMs', 'srcFromMs', 'srcToMs', 'speed', 'outMs', 't'].filter(k => Number.isFinite(row[k])).map(k => [k, row[k]])));
  }
  if (JSON.stringify(result).length > 512000) fail('Timing data exceeds 512 KB. Export a shorter selection.');
  return result;
}

async function transfer(device, op, args, base = '/videos') {
  if (args.origin !== device.origin) fail('The destination changed. Review your upload again.');
  if (op === 'begin') {
    const body = base === '/videos' ? { bytes: args.bytes, timing: timings(args.timing) } :
      args.confirmOriginal === true && Number.isSafeInteger(args.bytes) && args.bytes > 0 && ['walkthrough', 'full'].includes(args.options?.mode) &&
      [15, 30].includes(args.options?.fps) && { bytes: args.bytes, options: { mode: args.options.mode, fps: args.options.fps }, confirmOriginal: true };
    if (!body) fail('Confirm the original upload first.');
    const { id, partSize: size } = await request(device, base, 'POST', body);
    if (!validId(id) || size !== partSize) fail('Unexpected upload response.');
    return { id, partSize };
  }
  if (!validId(args.id)) fail('Invalid cloud ID.');
  const route = `${base}/${args.id}`;
  if (op === 'part') {
    const data = Buffer.from(args.data, 'base64');
    if (!Number.isSafeInteger(args.number) || args.number < 1 || data.length > partSize) fail('Invalid part.');
    const { partNumber, etag } = await request(device, `${route}/${args.number}`, 'PUT', data);
    if (partNumber !== args.number || typeof etag !== 'string' || etag.length > 200) fail('Invalid part receipt.');
    return { partNumber, etag };
  }
  const { id, bytes } = await request(device, `${route}/finish`, 'POST', { parts: args.parts });
  if (id !== args.id || bytes !== args.bytes) fail('Could not verify the cloud copy.');
  return { id, bytes };
}

const states = ['uploading', 'queued', 'running', 'done', 'failed', 'cancelled'];

function renderState(data, id) {
  const { state, progress, videos, error, metrics } = data || {};
  if (data?.id !== id || !states.includes(state) || !Number.isFinite(progress) || progress < 0 || progress > 100 ||
      !Array.isArray(videos) || videos.length > 100 || !videos.every(validId)) fail('Unexpected render status.');
  const result = { id, state, progress, videos };
  if (typeof error === 'string') result.error = error.slice(0, 300);
  if (data.cleanup === 'pending') result.cleanup = 'pending';
  if (metrics && typeof metrics === 'object' && !Array.isArray(metrics)) {
    result.metrics = Object.fromEntries(Object.entries(metrics).filter(([k, v]) => /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(k) && Number.isFinite(v)).slice(0, 30));
  }
  return result;
}

async function render(device, op, args) {
  if (op === 'renderBegin' || op === 'renderPart' || op === 'renderFinish') return transfer(device, op.slice(6).toLowerCase(), args, '/renders');
  if (!validId(args.id)) fail('Use an exact cloud render ID.');
  if (op === 'renderCancel' && args.confirm !== true) fail('Cancelling a cloud render needs explicit permission.');
  return renderState(await request(device, `/renders/${args.id}`, op === 'renderCancel' ? 'DELETE' : 'GET'), args.id);
}

export const RENDER_REVIEW = 'Uploads the original recording, unblurred, to your Offview Cloud Worker at this origin for rendering there: ' +
  'each included page with its text, everything typed (password and card fields stay masked), names, emails and amounts. ' +
  'Blur is applied only in the cloud render, by the recording’s blur choices from Studio; the uploaded original stays unblurred until cleanup after the render. Window and screen video lanes are not uploaded. ' +
  'Repeating with the same recording ID, mode, fps and this confirmation opens an approval in Offview; nothing is uploaded unless the person approves it there. A changed recording, option or destination needs a new review.';

async function renderOriginal(device, args, client, signal) {
  const { id, mode = 'walkthrough', fps = 15, confirm } = args;
  if (typeof id !== 'string' || !/^s\d{1,16}$/.test(id)) fail('Use an exact local recording ID such as s1734567890123.');
  if (!['walkthrough', 'full'].includes(mode) || ![15, 30].includes(fps)) fail('Choose mode walkthrough or full, and fps 15 or 30.');
  if (confirm !== undefined && (typeof confirm !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(confirm))) fail('Use the confirmation from the review.');
  if (!client) fail('Offview is not reachable.');
  let res;
  try {
    res = await client.call('cloud.render', { id, mode, fps, ...(confirm ? { confirm } : {}), ...(client.sessionKey !== undefined && { sessionKey: client.sessionKey }) },
      { signal, timeoutMs: confirm ? 3610000 : 610000 });
  } catch (e) { fail(String(e?.message || 'Offview could not prepare the cloud render.').slice(0, 300)); }
  if (!confirm) {
    if (res?.origin !== device.origin) fail('The destination changed. Review your upload again.');
    if (!Number.isSafeInteger(res.bytes) || res.bytes <= 0 || typeof res.confirm !== 'string') fail('Unexpected review from Offview.');
    return { ...res, recording: id, mode, fps, review: RENDER_REVIEW + (typeof res.review === 'string' ? ' ' + res.review : '') };
  }
  if (!validId(res?.id) || !Number.isSafeInteger(res.bytes)) fail('Could not verify the cloud upload.');
  return { render: res.id, bytes: res.bytes, origin: device.origin, next: 'Check progress with render-status and this render ID.' };
}

async function upload(device, args, mcp, dir) {
  const file = path.resolve(args.video);
  if (!/\.mp4$/i.test(file)) fail('Choose an Offview MP4 export.');
  const json = file.slice(0, -4) + '.json';
  for (const f of [file, json]) {
    if (mcp && !insideMediaRoot(f)) fail('Choose an export from the Offview media folder.');
    preparePrivateFile(f, { dir });
    const stat = fs.lstatSync(f, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > (f === json ? 32 * 1024 ** 2 : 8 * 1024 ** 3)) {
      fail('Choose an MP4 and matching .json sidecar, both regular files.');
    }
  }
  const timing = timings(JSON.parse(fs.readFileSync(json, 'utf8')));
  const video = await fs.openAsBlob(file);
  if (await video.slice(4, 8).text() !== 'ftyp') fail('Not an MP4 export.');
  const hash = createHash('sha256').update(JSON.stringify([device.origin, file, timing]));
  for await (const chunk of video.stream()) hash.update(chunk);
  const confirm = hash.digest('hex');
  const { origin } = device, bytes = video.size;
  if (!args.confirm) return { origin, video: file, bytes, timing: json, durationMs: timing.durationMs, confirm,
    review: 'Uploads the rendered MP4 exactly as viewed, including any visible private or window pixels, plus numeric timings only. No source recording. Ask the person before repeating with this confirmation.' };
  if (args.confirm !== confirm) fail('Review this export again before uploading.');
  const { id } = await transfer(device, 'begin', { origin, bytes, timing });
  const parts = [];
  for (let offset = 0; offset < bytes; offset += partSize) {
    const data = Buffer.from(await video.slice(offset, offset + partSize).arrayBuffer());
    parts.push(await transfer(device, 'part', { origin, id, data, number: parts.length + 1 }));
  }
  return transfer(device, 'finish', { origin, id, parts, bytes });
}

async function links(device, id) {
  if (id !== undefined && !validId(id)) fail('Use an exact cloud ID.');
  const data = await request(device, id ? `/videos/${id}/link` : '/library', 'POST');
  const output = { expires: data.expires };
  for (const key of id ? ['video', 'timing'] : ['library']) {
    const path = key === 'library' ? '/library/0' : `/${id}.${key === 'video' ? 'mp4' : 'json'}`;
    if (typeof data[key] !== 'string' || !data[key].startsWith(path + '?') || !/^\?until=\d+&sig=[a-f0-9]{64}$/.test(data[key].slice(path.length))) fail('Invalid link.');
    output[key] = device.origin + data[key];
  }
  return output;
}

async function download(device, args, options) {
  const kind = args.timing ? 'timing' : 'video';
  if (typeof args.out !== 'string' || !args.out.toLowerCase().endsWith(args.timing ? '.json' : '.mp4')) fail('Choose a new file with the matching extension.');
  const { file, folder } = preparePrivateFile(args.out, options);
  if (folder) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const url = (await links(device, args.id))[kind];
  const fd = createPrivate(file);
  const output = fs.createWriteStream(file, { fd });
  try {
    const response = await fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(3600000) });
    if (!response.ok || !response.body) fail('Download failed.');
    await pipeline(response.body, output);
    return { file, bytes: output.bytesWritten };
  } catch {
    output.destroy();
    fs.rmSync(file, { force: true });
    fail('Download failed. Request a new link.');
  }
}

export async function cloud(op, args = {}, { dir = agentDir(), mcp = false, browser = false, client, signal } = {}) {
  try {
    const device = readDevice(dir);
    if (browser && op === 'refresh' && device) {
      const now = await refresh(dir, device);
      return { origin: now.origin, render: now.render, state: now.state };
    }
    if (browser && (op === 'status' || op === 'refresh')) return device ? { origin: device.origin, render: device.render } : { origin: null };
    if (browser && op === 'pair' && !device) return await pair(dir, args);
    if (!device) fail(disabled);
    if (browser) {
      if (op === 'disconnect') {
        fs.unlinkSync(location(dir));
        const revoked = await request(device, '/device', 'DELETE').then(() => true, () => false);
        return { origin: null, revoked };
      }
      if (op === 'library') return await links(device);
      if (['begin', 'part', 'finish'].includes(op)) return await transfer(device, op, args);
      if (['renderBegin', 'renderPart', 'renderFinish', 'renderStatus', 'renderCancel'].includes(op)) {
        if (args.origin !== device.origin) fail('The destination changed. Review your upload again.');
        if (!device.render) fail(noRenderer);
        return await render(device, op, op === 'renderCancel' ? { ...args, confirm: true } : args);
      }
    } else {
      if (op === 'list' && Number.isSafeInteger(args.page ?? 0)) return await request(device, '/videos?page=' + (args.page ?? 0));
      if (op === 'upload') return await upload(device, args, mcp, dir);
      if (op.startsWith('render') && !device.render) fail(noRenderer);
      if (op === 'render') return await renderOriginal(device, args, client, signal);
      if (op === 'render_status') return await render(device, 'renderStatus', args);
      if (op === 'render_cancel') return await render(device, 'renderCancel', args);
      if (!validId(args.id)) fail('Use an exact cloud ID.');
      if (op === 'link') return await links(device, args.id);
      if (op === 'get') return await download(device, args, { dir, mcp });
      if (op === 'delete' && args.confirm === true) return await request(device, `/videos/${args.id}`, 'DELETE');
    }
    fail('Check the cloud command and confirmation.');
  } catch (e) {
    if (e.code === 'bad_request') throw e;
    fail('Cloud action failed. Check the files, private folder and connection.');
  }
}
