// The Worker's request handlers run in Node over an in-memory R2 and a real SQLite D1 stand-in, so failures between
// completing an upload, the D1 transition and the Durable Object handoff can be injected deterministically.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return { url: 'data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }', shortCircuit: true };
    return next(specifier, context);
  },
});
const worker = (await import('../cloud/worker.js')).default;
const schema = fs.readFileSync(new URL('../cloud/schema.sql', import.meta.url), 'utf8');
const TOKEN = 'a'.repeat(64);
const PART = 8 * 1024 ** 2;

function d1() {
  const db = new DatabaseSync(':memory:');
  db.exec(schema);
  const statement = (sql, args = []) => ({
    bind: (...a) => statement(sql, a),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...args).changes) } }),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  return { prepare: sql => statement(sql), raw: db };
}

function r2() {
  const objects = new Map(), uploads = new Map();
  const faults = { deletes: 0, onComplete: null, size: null };
  return {
    objects, uploads, faults,
    async createMultipartUpload(key) {
      const uploadId = crypto.randomUUID();
      uploads.set(uploadId, { key, parts: new Map(), state: 'open' });
      return { uploadId };
    },
    resumeMultipartUpload(key, uploadId) {
      const u = uploads.get(uploadId);
      return {
        async uploadPart(n, body) {
          u.parts.set(n, (await new Response(body).arrayBuffer()).byteLength);
          return { partNumber: n, etag: 'e' + n };
        },
        async complete(parts) {
          if (u.state !== 'open') throw new Error('upload ' + u.state);
          u.state = 'completed';
          const size = faults.size ?? parts.reduce((n, p) => n + u.parts.get(p.partNumber), 0);
          objects.set(key, size);
          if (faults.onComplete) await faults.onComplete();
          return { size };
        },
        async abort() {
          if (u.state !== 'open') throw new Error('upload ' + u.state);
          u.state = 'aborted';
        },
      };
    },
    async delete(key) {
      if (faults.deletes > 0) { faults.deletes--; throw new Error('R2 unavailable'); }
      objects.delete(key);
    },
  };
}

async function setupEnv({ begin } = {}) {
  const DB = d1(), VIDEOS = r2();
  const jobs = new Map();
  const RENDERER = { getByName: id => ({
    async begin(rid, options) { if (begin) await begin(); jobs.set(rid, { options }); },
    async cancel() {
      if (!jobs.has(id)) return false;
      await DB.prepare("UPDATE renders SET state='cancelled', updated=? WHERE id=?").bind(Date.now(), id).run();
      await VIDEOS.delete('bundles/' + id);
      return true;
    },
    async has() { return jobs.has(id); },
  }) };
  const env = { DB, VIDEOS, RENDERER, SIGNING_KEY: 'k'.repeat(64) };
  await DB.prepare('INSERT INTO devices VALUES (?,?)').bind(await sha(TOKEN), 1).run();
  const call = async (method, path, body) => {
    const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const res = await worker.fetch(new Request('https://offview-cloud.example.workers.dev' + path, {
      method, body: data, headers: { authorization: 'Bearer ' + TOKEN, ...(data && { 'content-length': String(data.length) }) },
    }), env);
    return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text() };
  };
  return { env, DB, VIDEOS, jobs, call };
}

async function sha(text) {
  return Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
}

async function uploaded(call, bytes = 64) {
  const { body: { id } } = await call('POST', '/renders', { bytes, options: { mode: 'walkthrough', fps: 15 }, confirmOriginal: true });
  assert.equal((await call('PUT', `/renders/${id}/1`, Buffer.alloc(bytes))).status, 200);
  return id;
}
const finish = (call, id) => call('POST', `/renders/${id}/finish`, { parts: [{ partNumber: 1, etag: 'e1' }] });
const row = (DB, id) => ({ ...DB.raw.prepare('SELECT state, error FROM renders WHERE id=?').get(id) });

test('cancel that lands after the upload completed deletes the finished original, and finish refuses the render', async () => {
  const { DB, VIDEOS, call } = await setupEnv();
  const id = await uploaded(call);
  let cancel;
  VIDEOS.faults.onComplete = async () => { VIDEOS.faults.onComplete = null; cancel = await call('DELETE', `/renders/${id}`); };
  assert.equal((await finish(call, id)).status, 409);
  assert.equal(cancel.body.state, 'cancelled');
  assert.equal(row(DB, id).state, 'cancelled');
  assert.equal(VIDEOS.objects.has('bundles/' + id), false, 'the completed unblurred original stays in R2');
  assert.equal(DB.raw.prepare('SELECT COUNT(*) AS n FROM cleanup').get().n, 0);
});

test('a failed handoff to the render job fails the render and deletes its original', async () => {
  const { DB, VIDEOS, jobs, call } = await setupEnv({ begin: () => { throw new Error('Durable Object unavailable'); } });
  const id = await uploaded(call);
  assert.equal((await finish(call, id)).status, 503);
  assert.deepEqual(row(DB, id), { state: 'failed', error: 'Render did not start' });
  assert.equal(VIDEOS.objects.has('bundles/' + id), false);
  assert.equal(jobs.size, 0);
});

test('a deletion R2 refuses is persisted, reported as pending and retried by the hourly job until it lands', async () => {
  const { DB, VIDEOS, env, call } = await setupEnv();
  const id = await uploaded(call);
  VIDEOS.faults.onComplete = async () => { VIDEOS.faults.onComplete = null; VIDEOS.faults.deletes = 2; await call('DELETE', `/renders/${id}`); };
  assert.equal((await finish(call, id)).status, 409);
  assert.equal(VIDEOS.objects.has('bundles/' + id), true);
  const view = (await call('GET', `/renders/${id}`)).body;
  assert.equal(view.state, 'cancelled');
  assert.equal(view.cleanup, 'pending');
  await worker.scheduled({}, env);
  assert.equal(VIDEOS.objects.has('bundles/' + id), false);
  assert.equal((await call('GET', `/renders/${id}`)).body.cleanup, undefined);
});

test('the hourly job ends a queued render whose job never started and deletes its original', async () => {
  const { DB, VIDEOS, env, jobs, call } = await setupEnv();
  const id = await uploaded(call);
  assert.equal((await finish(call, id)).status, 200);
  jobs.delete(id);
  await worker.scheduled({}, env);
  assert.equal(row(DB, id).state, 'queued', 'a fresh queued render is left alone');
  DB.raw.prepare('UPDATE renders SET updated=? WHERE id=?').run(Date.now() - 1000000, id);
  await worker.scheduled({}, env);
  assert.deepEqual(row(DB, id), { state: 'failed', error: 'Render did not start' });
  assert.equal(VIDEOS.objects.has('bundles/' + id), false);
});

test('cancelling a queued render with no job behind it ends it instead of leaving it queued', async () => {
  const { DB, VIDEOS, jobs, call } = await setupEnv();
  const id = await uploaded(call);
  await finish(call, id);
  jobs.delete(id);
  assert.equal((await call('DELETE', `/renders/${id}`)).body.state, 'failed');
  assert.equal(VIDEOS.objects.has('bundles/' + id), false);
  assert.equal(row(DB, id).state, 'failed');
});

test('a video upload whose completed size differs is deleted, not left behind', async () => {
  const { DB, VIDEOS, call } = await setupEnv();
  const timing = { format: 'offview-video', frames: 1, fps: 15, durationMs: 100 };
  const { body: { id } } = await call('POST', '/videos', { bytes: 64, timing });
  await call('PUT', `/videos/${id}/1`, Buffer.alloc(64));
  VIDEOS.faults.size = 63;
  assert.equal((await call('POST', `/videos/${id}/finish`, { parts: [{ partNumber: 1, etag: 'e1' }] })).status, 409);
  assert.equal(VIDEOS.objects.has(id), false);
  assert.equal(DB.raw.prepare('SELECT COUNT(*) AS n FROM videos').get().n, 0);
});

test('the Worker stores only the numeric timing schema, whatever an authenticated client sends', async () => {
  const { DB, call } = await setupEnv();
  const timing = { format: 'offview-video', frames: 150, fps: 15, durationMs: 10000, title: 'Quarterly numbers', url: 'https://bank.example',
    steps: [{ outMs: 234, text: 'typed secret' }], clips: [{ outFromMs: 0, outToMs: 10, srcFromMs: 5, srcToMs: 15, speed: 1, note: 'x' }], extra: { a: 1 } };
  const { status, body: { id } } = await call('POST', '/videos', { bytes: 64, timing });
  assert.equal(status, 200);
  assert.deepEqual(JSON.parse(DB.raw.prepare('SELECT timing FROM videos WHERE id=?').get(id).timing), {
    format: 'offview-video', version: 1, frames: 150, durationMs: 10000, fps: 15,
    clips: [{ outFromMs: 0, outToMs: 10, srcFromMs: 5, srcToMs: 15, speed: 1 }], steps: [{ outMs: 234 }],
  });
  for (const bad of [{ durationMs: 5 }, { ...timing, frames: 0 }, { ...timing, steps: 'x' }, { ...timing, steps: [null] }, { ...timing, captions: [[1]] }]) {
    assert.equal((await call('POST', '/videos', { bytes: 64, timing: bad })).status, 400, JSON.stringify(bad));
  }
  const many = { ...timing, steps: Array.from({ length: 19000 }, (_, i) => ({ outMs: i + 0.123456789, t: i + 0.987654321 })) };
  assert.equal((await call('POST', '/videos', { bytes: 64, timing: many })).status, 413);
  assert.equal(DB.raw.prepare('SELECT COUNT(*) AS n FROM videos').get().n, 1);
});

test('render uploads above the published ceiling are refused before any storage is reserved', async () => {
  const { VIDEOS, call } = await setupEnv();
  const ask = bytes => call('POST', '/renders', { bytes, options: { mode: 'walkthrough', fps: 15 }, confirmOriginal: true });
  assert.equal((await ask(256 * 1024 ** 2 + 1)).status, 413);
  assert.equal(VIDEOS.uploads.size, 0);
  assert.equal((await ask(256 * 1024 ** 2)).status, 200);
});

test('the renderer decodes a bundle only within the published ceilings, and every end publishes the same ones', async () => {
  const { gzipSync } = await import('node:zlib');
  const { Readable } = await import('node:stream');
  const { pipeline } = await import('node:stream/promises');
  const server = await import('../cloud/render/server.mjs');
  const extension = await import('../extension/core/cloud-render.js');
  const bundle = { format: 'offview-render-bundle', version: 1, dump: { format: 'afr-session' } };
  const text = Buffer.from(JSON.stringify(bundle));
  assert.deepEqual(server.decodeBundle(gzipSync(text)), bundle);
  const limits = { bundleMax: 64 * 1024, jsonMax: 1024 ** 2 };
  const bomb = gzipSync(Buffer.alloc(16 * 1024 ** 2, 32));
  assert.ok(bomb.length < limits.bundleMax);
  assert.throws(() => server.decodeBundle(bomb, limits), /larger than the cloud render limit/);
  assert.throws(() => server.decodeBundle(Buffer.alloc(70000, 32), limits), /larger than the cloud render limit/);
  await assert.rejects(pipeline(Readable.from([Buffer.alloc(3000), Buffer.alloc(3000)]), server.limited(4096), async function* (s) { for await (const _ of s); }), /larger/);
  assert.equal(server.BUNDLE_MAX, extension.BUNDLE_MAX);
  assert.equal(server.JSON_MAX, extension.JSON_MAX);
  assert.match(fs.readFileSync(new URL('../cloud/worker.js', import.meta.url), 'utf8'), new RegExp('const BUNDLE_MAX = 256 \\* 1024 \\*\\* 2;'));
  assert.equal(extension.BUNDLE_MAX, 256 * 1024 ** 2);
  assert.ok(server.JSON_MAX < 2 ** 29 - 24, 'decoded JSON stays within the longest string V8 can parse');
  assert.doesNotMatch(fs.readFileSync(new URL('../cloud/render/server.mjs', import.meta.url), 'utf8'), /gunzipSync\(raw\)/);
});

test('deleting a ready video while R2 fails removes it from the library at once and the hourly job removes the object', async () => {
  const { DB, VIDEOS, env, call } = await setupEnv();
  const timing = { format: 'offview-video', frames: 1, fps: 15, durationMs: 100 };
  const { body: { id } } = await call('POST', '/videos', { bytes: 64, timing });
  await call('PUT', `/videos/${id}/1`, Buffer.alloc(64));
  assert.equal((await call('POST', `/videos/${id}/finish`, { parts: [{ partNumber: 1, etag: 'e1' }] })).status, 200);
  VIDEOS.faults.deletes = 1;
  assert.equal((await call('DELETE', `/videos/${id}`)).status, 200);
  assert.deepEqual((await call('GET', '/videos?page=0')).body.videos, []);
  assert.equal(VIDEOS.objects.has(id), true);
  await worker.scheduled({}, env);
  assert.equal(VIDEOS.objects.has(id), false);
  assert.equal(DB.raw.prepare('SELECT COUNT(*) AS n FROM cleanup').get().n, 0);
});
