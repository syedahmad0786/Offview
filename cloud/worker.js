import { DurableObject } from 'cloudflare:workers';

const PART = 8 * 1024 ** 2;
const TTL = 300000;
const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
const digest = async text => hex(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
const reject = status => { throw new Response('Offview Cloud request refused', { status }); };
const BUNDLE_MAX = 256 * 1024 ** 2;
const TIMING_GROUPS = ['clips', 'steps', 'cards', 'captions'];
const TIMING_KEYS = ['outFromMs', 'outToMs', 'srcFromMs', 'srcToMs', 'speed', 'outMs', 't'];

// The same projection as the stock client (agent/cloud.mjs): only numeric timings are stored, whatever is sent.
function timingRecord(source) {
  const positive = n => Number.isFinite(n) && n > 0;
  if (!source || typeof source !== 'object' || source.format !== 'offview-video' || ![source.frames, source.durationMs, source.fps].every(positive)) reject(400);
  const result = { format: 'offview-video', version: 1, frames: source.frames, durationMs: source.durationMs, fps: source.fps };
  for (const group of TIMING_GROUPS) {
    if (source[group] === undefined) continue;
    if (!Array.isArray(source[group]) || source[group].length > 20000) reject(400);
    result[group] = source[group].map(row => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) reject(400);
      return Object.fromEntries(TIMING_KEYS.filter(k => Number.isFinite(row[k])).map(k => [k, row[k]]));
    });
  }
  const text = JSON.stringify(result);
  if (text.length > 512000) reject(413);
  return text;
}

// Deleting an object the Worker no longer wants is recorded first and retried by the hourly job until R2 confirms it.
async function discard(env, key) {
  await env.DB.prepare('INSERT OR IGNORE INTO cleanup (key, since) VALUES (?,?)').bind(key, Date.now()).run();
  try {
    await env.VIDEOS.delete(key);
    await env.DB.prepare('DELETE FROM cleanup WHERE key=?').bind(key).run();
    return true;
  } catch { return false; }
}

async function payload(request) {
  const size = Number(request.headers.get('content-length'));
  if (!size || size > 600000) reject(413);
  const value = await request.json().catch(() => null);
  if (!value || typeof value !== 'object') reject(400);
  return value;
}

async function signer(secret) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const message = (path, expiry) => encoder.encode(`${path}:${expiry}`);
  return {
    async link(path, expiry) {
      const sig = hex(await crypto.subtle.sign('HMAC', key, message(path, expiry)));
      return `${path}?until=${expiry}&sig=${sig}`;
    },
    async check(url) {
      const expiry = Number(url.searchParams.get('until'));
      const sig = url.searchParams.get('sig');
      if (!Number.isSafeInteger(expiry) || expiry <= Date.now() || !/^[a-f0-9]{64}$/.test(sig)) reject(403);
      const bytes = Uint8Array.from(sig.match(/../g), x => parseInt(x, 16));
      if (!await crypto.subtle.verify('HMAC', key, bytes, message(url.pathname, expiry))) reject(403);
      return expiry;
    },
  };
}

async function list(db, page) {
  if (!Number.isSafeInteger(page) || page < 0 || page > 100000) reject(400);
  const { results } = await db.prepare(`SELECT id, created, bytes, json_extract(timing,'$.durationMs') AS durationMs
    FROM videos WHERE state='ready' ORDER BY created DESC, id LIMIT 26 OFFSET ?`).bind(page * 25).all();
  return { videos: results.slice(0, 25), next: results.length > 25 ? page + 1 : null };
}

async function library(db, auth, expiry, page) {
  const { videos, next } = await list(db, page);
  const rows = await Promise.all(videos.map(async ({ id, bytes, created, durationMs }) =>
    `<li><div><b>${new Date(created).toISOString().slice(0, 16).replace('T', ' ')} UTC</b>
    <small>${id.slice(0, 8)} · ${Math.round(Number(durationMs) / 1000)} s · ${(bytes / 1e6).toFixed(1)} MB</small></div>
    <a href="${await auth.link(`/${id}.mp4`, expiry)}">MP4</a><a href="${await auth.link(`/${id}.json`, expiry)}">Timing JSON</a></li>`));
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <title>Offview Cloud</title><style>body{font:16px/1.55 system-ui;color:#28241f;background:#faf9f6;margin:8vh auto;padding:0 5%;max-width:42rem}
    h1{letter-spacing:-.04em;margin:0}small,p{color:#605b54;display:block}ul{padding:0}li{display:flex;align-items:center;flex-wrap:wrap;gap:1rem;border-top:1px solid #dedbd4;padding:1rem 0}
    div{margin-right:auto}a{color:#a03b05;font-weight:600;text-underline-offset:4px;padding:.5rem 0}
    @media(max-width:480px){li{row-gap:.25rem}div{flex-basis:100%}}</style>
    <h1>Offview Cloud</h1><p>Private exports · Access ends at ${new Date(expiry).toISOString().slice(11, 19)} UTC.
    Reopen from Settings for more time.</p><ul>${rows.join('')}</ul>${rows.length ? '' : '<p>No uploads yet.</p>'}
    ${next ? `<a href="${await auth.link(`/library/${next}`, expiry)}">Older exports</a>` : ''}</html>`,
  { headers: { 'content-type': 'text/html; charset=utf-8' } });
}

async function remove(env, row) {
  if (row.upload) await env.VIDEOS.resumeMultipartUpload(row.id, row.upload).abort().catch(() => {});
  await discard(env, row.id);
  await env.DB.prepare('DELETE FROM videos WHERE id=?').bind(row.id).run();
}

const RENDER_STATES = ['uploading', 'queued', 'running', 'done', 'failed', 'cancelled'];
const ACTIVE = ['queued', 'running'];
const bundleKey = id => 'bundles/' + id;
const ENDED = new Error('render already ended');

async function renderView(env, id) {
  const row = await env.DB.prepare('SELECT *, EXISTS(SELECT 1 FROM cleanup WHERE key=?) AS pending FROM renders WHERE id=?').bind(bundleKey(id), id).first();
  return { id: row.id, state: row.state, progress: row.progress, options: JSON.parse(row.options),
    videos: row.video ? [row.video] : [], ...(row.error && { error: row.error }), ...(row.metrics && { metrics: JSON.parse(row.metrics) }),
    ...(row.pending && { cleanup: 'pending' }) };
}

// A queued render whose job never reached its Durable Object (a failed handoff) ends failed and loses its upload.
async function orphaned(env, id) {
  if (await env.RENDERER.getByName(id).cancel()) return false;
  await env.DB.prepare("UPDATE renders SET state='failed', error='Render did not start', updated=? WHERE id=? AND state IN ('queued','running')").bind(Date.now(), id).run();
  await discard(env, bundleKey(id));
  return true;
}

async function renders(request, env, method, path) {
  const sql = (query, ...args) => env.DB.prepare(query).bind(...args);
  if (method === 'POST' && path === '/renders') {
    const { bytes, options, confirmOriginal } = await payload(request);
    if (confirmOriginal !== true) reject(400);
    if (!Number.isSafeInteger(bytes) || bytes < 20) reject(400);
    if (bytes > BUNDLE_MAX) reject(413);
    if (!['walkthrough', 'full'].includes(options?.mode) || ![15, 30].includes(options?.fps)) reject(400);
    const id = crypto.randomUUID();
    const upload = await env.VIDEOS.createMultipartUpload(bundleKey(id));
    const now = Date.now();
    await sql("INSERT INTO renders (id, created, updated, bytes, options, upload, state, progress) VALUES (?,?,?,?,?,?,'uploading',0)",
      id, now, now, bytes, JSON.stringify({ mode: options.mode, fps: options.fps }), upload.uploadId).run();
    return Response.json({ id, partSize: PART });
  }
  const [, id, op] = /^\/renders\/([a-f0-9-]{36})(?:\/(finish|\d+))?$/.exec(path) || [];
  const row = id && await sql('SELECT * FROM renders WHERE id=?', id).first();
  if (!row) reject(404);
  if (method === 'GET' && !op) return Response.json(await renderView(env, id));
  if (method === 'DELETE' && !op) {
    let state = row.state;
    if (state === 'uploading') {
      await env.VIDEOS.resumeMultipartUpload(bundleKey(id), row.upload).abort().catch(() => {});
      const cancelled = await sql("UPDATE renders SET state='cancelled', upload=NULL, updated=? WHERE id=? AND state='uploading'", Date.now(), id).run();
      // A finish that completed the upload first leaves an object behind the aborted upload: delete it either way.
      if (cancelled.meta.changes) await discard(env, bundleKey(id));
      else state = (await sql('SELECT state FROM renders WHERE id=?', id).first()).state;
    }
    if (ACTIVE.includes(state)) await orphaned(env, id);
    return Response.json(await renderView(env, id));
  }
  if (row.state !== 'uploading') reject(409);
  const upload = env.VIDEOS.resumeMultipartUpload(bundleKey(id), row.upload);
  const count = Math.ceil(row.bytes / PART);
  if (method === 'PUT' && Number(op) > 0 && Number(op) <= count) {
    const n = Number(op);
    if (Number(request.headers.get('content-length')) !== Math.min(PART, row.bytes - (n - 1) * PART)) reject(400);
    return Response.json(await upload.uploadPart(n, request.body));
  }
  if (method === 'POST' && op === 'finish') {
    const { parts } = await payload(request);
    if (!Array.isArray(parts) || parts.length !== count || parts.some((p, i) => p?.partNumber !== i + 1 || typeof p.etag !== 'string')) reject(400);
    const object = await upload.complete(parts);
    if (object.size !== row.bytes) {
      await sql("UPDATE renders SET state='failed', error='Upload size mismatch', upload=NULL, updated=? WHERE id=?", Date.now(), id).run();
      await discard(env, bundleKey(id));
      reject(409);
    }
    const result = await sql("UPDATE renders SET state='queued', upload=NULL, updated=? WHERE id=? AND state='uploading'", Date.now(), id).run();
    if (!result.meta.changes) {
      await discard(env, bundleKey(id));
      reject(409);
    }
    try { await env.RENDERER.getByName(id).begin(id, JSON.parse(row.options)); } catch {
      await orphaned(env, id).catch(() => {});
      reject(503);
    }
    return Response.json({ ...await renderView(env, id), bytes: object.size });
  }
  reject(400);
}

export class RenderJob extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const job = await ctx.storage.get('job');
      if (job && !job.done && ctx.container?.running) await ctx.container.setInactivityTimeout(this.limit()).catch(() => {});
    });
  }

  async has() { return !!await this.ctx.storage.get('job'); }

  limit() { return Math.min(Number(this.env.RENDER_TIMEOUT_MS) || 5400000, 6 * 3600000); }

  async update(job, fields, terminal = false) {
    const keys = Object.keys(fields);
    await this.env.DB.prepare(`UPDATE renders SET ${keys.map(k => k + '=?').join(', ')}, updated=? WHERE id=?${terminal ? '' : " AND state IN ('queued','running')"}`)
      .bind(...keys.map(k => fields[k]), Date.now(), job.id).run();
  }

  // The alarm's own writes: refused once cancel or another end has persisted a terminal intent, so a stale
  // snapshot never overwrites it (a storage read and write with no I/O between them run as one step).
  async persist(job) {
    const current = await this.ctx.storage.get('job');
    if (current?.ending || current?.done) throw ENDED;
    await this.ctx.storage.put('job', job);
  }

  async begin(id, options) {
    if (await this.ctx.storage.get('job')) return;
    const now = Date.now();
    await this.ctx.storage.put('job', { id, options, phase: 'start', queuedAt: now, deadline: now + this.limit(), errors: 0 });
    await this.ctx.storage.setAlarm(now);
  }

  // A render that is already storing its finished video is past cancelling: it ends done.
  // Returns whether this object holds the render's job at all.
  async cancel() {
    const job = await this.ctx.storage.get('job');
    if (job && !job.done && !job.ending && !job.publishing) await this.end(job, 'cancelled');
    return !!job;
  }

  // The first terminal state wins and is persisted before any cleanup; a failed cleanup or status write is retried
  // by the alarm until it lands, and only then is the job done.
  async end(job, state, error = null, extra = {}) {
    const current = await this.ctx.storage.get('job');
    if (current?.done) return;
    if (current?.ending) job = current;
    if (!job.ending) {
      const containerMs = job.containerAt ? Date.now() - job.containerAt : 0;
      job.ending = { state, error, video: extra.video || null,
        metrics: { ...(extra.metrics || {}), instance: this.env.RENDER_INSTANCE || 'standard-4', containerMs, totalMs: Date.now() - job.queuedAt } };
      await this.ctx.storage.put('job', job);
      await this.ctx.storage.setAlarm(Date.now() + 10000);
    }
    if (this.ctx.container?.running) await this.ctx.container.destroy().catch(() => {});
    await this.env.VIDEOS.delete(bundleKey(job.id));
    const e = job.ending;
    await this.update(job, { state: e.state, error: e.error, progress: e.state === 'done' ? 100 : job.progress || 0, video: e.video, metrics: JSON.stringify(e.metrics) }, true);
    job.done = true;
    await this.ctx.storage.put('job', job);
    await this.ctx.storage.deleteAlarm();
  }

  async alarm() {
    const job = await this.ctx.storage.get('job');
    if (!job || job.done) return;
    const container = this.ctx.container;
    const next = ms => this.ctx.storage.setAlarm(Date.now() + ms);
    if (job.ending) return await this.end(job).catch(() => next(10000));
    try {
      if (Date.now() > job.deadline) return await this.end(job, 'failed', 'Render timed out');
      if (job.phase === 'start') {
        if (!container.running) {
          container.start({ image: container.images.base, instance: this.env.RENDER_INSTANCE || 'standard-4', enableInternet: false });
          this.ctx.waitUntil(container.monitor().catch(e => this.ctx.storage.put('exit', String(e?.message || e).slice(0, 200))));
        }
        await container.setInactivityTimeout(this.limit());
        Object.assign(job, { phase: 'boot', containerAt: Date.now() });
        await this.persist(job);
        return await next(1000);
      }
      if (!container.running) return await this.end(job, 'failed', 'Renderer stopped' + ((await this.ctx.storage.get('exit')) ? ': ' + await this.ctx.storage.get('exit') : ''));
      const port = container.getTcpPort(8080);
      const call = (route, init) => port.fetch('http://renderer' + route, init);
      if (job.phase === 'boot') {
        if (!await call('/status').then(r => r.ok, () => false)) {
          if (Date.now() - job.containerAt > 180000) return await this.end(job, 'failed', 'Renderer did not start');
          return await next(1000);
        }
        const bundle = await this.env.VIDEOS.get(bundleKey(job.id));
        if (!bundle) return await this.end(job, 'failed', 'Bundle missing');
        const sent = await call('/bundle', { method: 'PUT', body: bundle.body, headers: { 'content-length': String(bundle.size) } });
        if (!sent.ok) return await this.end(job, 'failed', 'Renderer refused the bundle');
        await this.env.VIDEOS.delete(bundleKey(job.id));
        const started = await call('/start', { method: 'POST', body: JSON.stringify(job.options) });
        if (!started.ok) return await this.end(job, 'failed', 'Renderer refused the options');
        job.phase = 'run';
        await this.persist(job);
        await this.update(job, { state: 'running', progress: 1 });
        return await next(2000);
      }
      const status = await (await call('/status')).json();
      if (status.state === 'failed') return await this.end(job, 'failed', status.error || 'Render failed');
      if (status.state !== 'done') {
        if (status.progress !== job.progress) {
          job.progress = status.progress;
          await this.persist(job);
          await this.update(job, { progress: status.progress });
        }
        return await next(3000);
      }
      if (!job.publishing) {
        job.publishing = crypto.randomUUID();
        await this.persist(job);
      }
      const video = job.publishing;
      const res = await call('/video');
      if (!res.ok || Number(res.headers.get('content-length')) !== status.bytes) return await this.end(job, 'failed', 'Rendered video unavailable');
      const { readable, writable } = new FixedLengthStream(status.bytes);
      const [stored] = await Promise.all([this.env.VIDEOS.put(video, readable), res.body.pipeTo(writable)]);
      if (stored.size !== status.bytes) {
        await this.env.VIDEOS.delete(video);
        return await this.end(job, 'failed', 'Stored video size mismatch');
      }
      await this.env.DB.prepare("INSERT OR REPLACE INTO videos VALUES (?,?,?,?,NULL,'ready')").bind(video, Date.now(), status.bytes, JSON.stringify(status.timing)).run();
      await this.end(job, 'done', null, { video, metrics: status.metrics });
    } catch (e) {
      if (e === ENDED) return;
      if (job.ending) return await next(10000);
      job.errors = (job.errors || 0) + 1;
      if (!await this.persist(job).then(() => true, () => false)) return await next(10000);
      if (job.errors > 5) return await this.end(job, 'failed', 'Renderer unreachable').catch(() => next(10000));
      await next(3000);
    }
  }
}

async function route(request, env) {
  if (!env.SIGNING_KEY || env.SIGNING_KEY.length < 32) reject(503);
  const url = new URL(request.url);
  const path = url.pathname, method = request.method;
  const { DB: db, VIDEOS: bucket } = env;
  const sql = (query, ...args) => db.prepare(query).bind(...args);
  const file = /^\/([a-f0-9-]{36})\.(mp4|json)$/.exec(path);
  const page = /^\/library\/(\d+)$/.exec(path);
  if (method === 'GET' && (file || page)) {
    const auth = await signer(env.SIGNING_KEY);
    const expiry = await auth.check(url);
    if (page) return library(db, auth, expiry, Number(page[1]));
    const [, id, ext] = file;
    const row = await sql("SELECT timing FROM videos WHERE id=? AND state='ready'", id).first();
    if (!row) reject(404);
    const headers = { 'content-disposition': `attachment; filename="offview-${id}.${ext}"` };
    if (ext === 'json') return new Response(row.timing, { headers: { ...headers, 'content-type': 'application/json' } });
    const obj = await bucket.get(id);
    if (!obj) reject(404);
    return new Response(obj.body, { headers: { ...headers, 'content-type': 'video/mp4', 'content-length': String(obj.size) } });
  }
  if (method === 'POST' && path === '/pair') {
    const { code } = await payload(request);
    if (typeof code !== 'string' || !/^[a-f0-9]{32}$/.test(code)) reject(403);
    const invite = await sql('DELETE FROM invites WHERE digest=? AND expires>? RETURNING digest', await digest(code), Date.now()).first();
    if (!invite) reject(403);
    const token = hex(crypto.getRandomValues(new Uint8Array(32)));
    await sql('INSERT INTO devices VALUES (?,?)', await digest(token), Date.now()).run();
    return Response.json({ token, render: !!env.RENDERER });
  }
  const bearer = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization'));
  if (!bearer) reject(401);
  const device = await digest(bearer[1]);
  if (!await sql('SELECT 1 FROM devices WHERE digest=?', device).first()) reject(401);
  if (method === 'GET' && path === '/device') return Response.json({ paired: true, render: !!env.RENDERER });
  if (method === 'DELETE' && path === '/device') {
    await sql('DELETE FROM devices WHERE digest=?', device).run();
    return Response.json({ paired: false });
  }
  if (/^\/renders(\/|$)/.test(path)) {
    if (!env.RENDERER) reject(501);
    return renders(request, env, method, path);
  }
  if (method === 'GET' && path === '/videos') return Response.json(await list(db, Number(url.searchParams.get('page'))));
  if (method === 'POST' && path === '/videos') {
    const { bytes, timing } = await payload(request);
    if (!Number.isSafeInteger(bytes) || bytes < 12 || bytes > 8 * 1024 ** 3) reject(400);
    const record = timingRecord(timing);
    const id = crypto.randomUUID();
    const upload = await bucket.createMultipartUpload(id);
    await sql("INSERT INTO videos VALUES (?,?,?,?,?,'pending')", id, Date.now(), bytes, record, upload.uploadId).run();
    return Response.json({ id, partSize: PART });
  }
  const match = /^\/videos\/([a-f0-9-]{36})(?:\/(link|finish|\d+))?$/.exec(path);
  const id = match?.[1], op = match?.[2];
  const row = id && await sql('SELECT id, bytes, upload, state FROM videos WHERE id=?', id).first();
  if (method === 'POST' && (path === '/library' || op === 'link' && row?.state === 'ready')) {
    const auth = await signer(env.SIGNING_KEY);
    const expires = Date.now() + TTL;
    if (!id) return Response.json({ library: await auth.link('/library/0', expires), expires });
    return Response.json({ video: await auth.link(`/${id}.mp4`, expires), timing: await auth.link(`/${id}.json`, expires), expires });
  }
  if (!row) reject(404);
  if (method === 'DELETE' && !op && row.state === 'ready') {
    await remove(env, row);
    return Response.json({ deleted: id });
  }
  if (row.state !== 'pending') reject(409);
  const upload = bucket.resumeMultipartUpload(id, row.upload);
  const count = Math.ceil(row.bytes / PART);
  if (method === 'PUT' && Number(op) > 0 && Number(op) <= count) {
    const n = Number(op);
    if (Number(request.headers.get('content-length')) !== Math.min(PART, row.bytes - (n - 1) * PART)) reject(400);
    return Response.json(await upload.uploadPart(n, request.body));
  }
  if (method === 'POST' && op === 'finish') {
    const { parts } = await payload(request);
    if (!Array.isArray(parts) || parts.length !== count || parts.some((p, i) => p?.partNumber !== i + 1 || typeof p.etag !== 'string')) reject(400);
    const object = await upload.complete(parts);
    if (object.size !== row.bytes) {
      await remove(env, { id });
      reject(409);
    }
    const result = await sql("UPDATE videos SET state='ready', upload=NULL WHERE id=? AND state='pending'", id).run();
    if (!result.meta.changes) reject(409);
    return Response.json({ id, bytes: object.size });
  }
  reject(400);
}

export default {
  async fetch(request, env) {
    let res;
    try { res = await route(request, env); }
    catch (e) { res = e instanceof Response ? e : new Response('Cloud unavailable', { status: 503 }); }
    res.headers.set('cache-control', 'private, no-store');
    res.headers.set('referrer-policy', 'no-referrer');
    res.headers.set('x-content-type-options', 'nosniff');
    res.headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
    return res;
  },
  async scheduled(_, env) {
    await env.DB.prepare('DELETE FROM invites WHERE expires<=?').bind(Date.now()).run();
    const stale = await env.DB.prepare("UPDATE videos SET state='expired' WHERE id IN (SELECT id FROM videos WHERE state IN ('pending','expired') AND created<? LIMIT 10) RETURNING id, upload")
      .bind(Date.now() - 86400000).all();
    for (const row of stale.results) await remove(env, row).catch(() => {});
    const { results: pending } = await env.DB.prepare('SELECT key FROM cleanup ORDER BY since LIMIT 50').all();
    for (const { key } of pending) await discard(env, key);
    if (!env.RENDERER) return;
    const day = Date.now() - 86400000;
    const { results: queued } = await env.DB.prepare("SELECT id FROM renders WHERE state='queued' AND updated<? LIMIT 10").bind(Date.now() - 900000).all();
    for (const { id } of queued) await env.RENDERER.getByName(id).has().then(has => has || orphaned(env, id)).catch(() => {});
    const old = await env.DB.prepare("SELECT id, state, upload FROM renders WHERE updated<? AND (state='uploading' OR (state IN ('queued','running') AND updated<?)) LIMIT 10")
      .bind(day, day).all();
    for (const row of old.results) {
      if (row.state === 'uploading') {
        await env.VIDEOS.resumeMultipartUpload(bundleKey(row.id), row.upload).abort().catch(() => {});
        await env.DB.prepare("UPDATE renders SET state='failed', error='Upload expired', upload=NULL, updated=? WHERE id=?").bind(Date.now(), row.id).run();
      } else await orphaned(env, row.id);
      await discard(env, bundleKey(row.id));
    }
  },
};
