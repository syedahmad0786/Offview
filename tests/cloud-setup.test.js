import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { setup, pair, teardown, credentials, wranglerConfig } from '../agent/cloud-setup.mjs';
import { cloud } from '../agent/cloud.mjs';
import { cloudCli } from '../agent/cloud-commands.mjs';
import { toolList } from '../agent/mcp.mjs';
import { ensureToken } from '../agent/paths.mjs';

const ACCOUNT = randomBytes(16).toString('hex');
const TOKEN = 'synthetic_' + randomBytes(20).toString('hex');
const SUB = 'synthetic-sub';
const ENDPOINT = 'https://offview-cloud.' + SUB + '.workers.dev';
const API = 'https://api.cloudflare.com/client/v4/accounts/' + ACCOUNT;

// A stateful stand-in for the Cloudflare API and for the deployed Worker's /pair route.
function fakeCloudflare(t, { r2 = true } = {}) {
  const state = { public: null, buckets: new Map(), databases: new Map(), scripts: new Map(), apps: [], calls: [], sql: [], invites: new Set(), devices: 0, tokens: new Set(), down: false };
  const ok = result => Response.json({ success: true, errors: [], messages: [], result });
  const err = (status, code, message) => Response.json({ success: false, errors: [{ code, message }], messages: [], result: null }, { status });
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    assert.equal(init.redirect, 'error');
    if (url === ENDPOINT + '/pair') {
      const { code } = JSON.parse(init.body);
      const script = state.scripts.get('offview-cloud');
      if (!script?.secrets.has('SIGNING_KEY')) return new Response('', { status: 503 });
      const digest = (await import('node:crypto')).createHash('sha256').update(code).digest('hex');
      if (!state.invites.delete(digest)) return new Response('', { status: 403 });
      state.devices++;
      const token = randomBytes(32).toString('hex');
      state.tokens.add(token);
      return Response.json({ token, render: script.render });
    }
    if (url === ENDPOINT + '/device') {
      if (state.down) throw new TypeError('fetch failed');
      if (!state.tokens.has(init.headers.Authorization?.slice(7))) return new Response('', { status: 401 });
      return Response.json({ paired: true, render: state.scripts.get('offview-cloud').render });
    }
    assert.ok(url.startsWith(API + '/'), url);
    assert.equal(init.headers.authorization, 'Bearer ' + TOKEN);
    const route = url.slice(API.length);
    state.calls.push(method + ' ' + route.replace(/[0-9a-f-]{36}/g, ':id'));
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    let m;
    if (route === '/workers/subdomain') return ok({ subdomain: SUB });
    if ((m = /^\/workers\/scripts\/([\w-]+)\/settings$/.exec(route))) {
      const s = state.scripts.get(m[1]);
      return s ? ok({ bindings: s.bindings }) : err(404, 10007, 'workers.api.error.script_not_found');
    }
    if ((m = /^\/workers\/scripts\/([\w-]+)$/.exec(route)) && method === 'PUT') {
      const meta = JSON.parse(await body.get('metadata').text());
      assert.equal(meta.main_module, 'worker.js');
      assert.match(await body.get('worker.js').text(), /export class RenderJob/);
      const old = state.scripts.get(m[1]);
      state.scripts.set(m[1], { bindings: meta.bindings, secrets: old?.secrets || new Set(), render: false, crons: [], dev: false });
      return ok({});
    }
    if ((m = /^\/workers\/scripts\/([\w-]+)\?force=true$/.exec(route)) && method === 'DELETE') {
      return state.scripts.delete(m[1]) ? ok(null) : err(404, 10007, 'not found');
    }
    if ((m = /^\/workers\/scripts\/([\w-]+)\/schedules$/.exec(route))) { state.scripts.get(m[1]).crons = body; return ok({}); }
    if ((m = /^\/workers\/scripts\/([\w-]+)\/subdomain$/.exec(route))) { state.scripts.get(m[1]).dev = body; return ok(body); }
    if ((m = /^\/workers\/scripts\/([\w-]+)\/secrets$/.exec(route))) {
      const s = state.scripts.get(m[1]);
      if (method === 'GET') return ok([...s.secrets].map(name => ({ name, type: 'secret_text' })));
      assert.match(body.text, /^[0-9a-f]{64}$/);
      s.secrets.add(body.name);
      return ok({ name: body.name });
    }
    if (route.startsWith('/r2/buckets')) {
      if (!r2) return err(403, 10042, 'Please enable R2 through the Cloudflare Dashboard.');
      if (route === '/r2/buckets' && method === 'POST') { state.buckets.set(body.name, new Map()); return ok({ name: body.name }); }
      const [, name, rest] = /^\/r2\/buckets\/([\w-]+)(.*)$/.exec(route);
      const bucket = state.buckets.get(name);
      if (!bucket) return err(404, 10006, 'The specified bucket does not exist.');
      if (!rest && method === 'GET') return ok({ name });
      if (rest === '/domains/managed') return ok({ bucketId: 'b', domain: 'pub-x.r2.dev', enabled: state.public === 'r2.dev' });
      if (rest === '/domains/custom') return ok({ domains: state.public === 'custom' ? [{ domain: 'videos.synthetic.example', enabled: true }] : [] });
      if (!rest && method === 'DELETE') {
        if (bucket.size) return err(409, 10008, 'The bucket you tried to delete is not empty.');
        state.buckets.delete(name); return ok({});
      }
      if (rest.startsWith('/objects?')) {
        const prefix = new URLSearchParams(rest.slice(9)).get('prefix') || '';
        return ok([...bucket.keys()].sort().filter(k => k.startsWith(prefix)).slice(0, 2).map(key => ({ key })));
      }
      if (rest.startsWith('/objects/') && method === 'DELETE') { bucket.delete(decodeURIComponent(rest.slice(9))); return ok({}); }
      if (rest.startsWith('/objects/') && method === 'PUT') { bucket.set(decodeURIComponent(rest.slice(9)), body); return ok({}); }
    }
    if (route.startsWith('/d1/database')) {
      if (route === '/d1/database?name=offview-index') return ok([...state.databases.values()].filter(d => d.name === 'offview-index'));
      if (route === '/d1/database' && method === 'POST') {
        const db = { name: body.name, uuid: crypto.randomUUID(), tables: new Set(), install: [] };
        state.databases.set(db.uuid, db); return ok(db);
      }
      const [, id, rest] = /^\/d1\/database\/([0-9a-f-]{36})(.*)$/.exec(route);
      if (!state.databases.has(id)) return err(404, 7404, 'not found');
      if (rest === '/query') {
        const db = state.databases.get(id);
        state.sql.push(body.sql);
        let results = [];
        if (body.sql.startsWith('INSERT INTO invites')) state.invites.add(body.params[0]);
        for (const [, table] of body.sql.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/g)) db.tables.add(table);
        if (body.sql.includes('sqlite_master')) results = [...db.tables].map(name => ({ name }));
        if (body.sql.startsWith('SELECT id, account FROM install')) results = db.install;
        if (body.sql.startsWith('INSERT OR IGNORE INTO install') && !db.install.some(r => r.id === body.params[0])) db.install.push({ id: body.params[0], account: body.params[1] });
        return ok([{ results, success: true }]);
      }
      if (method === 'DELETE') { state.databases.delete(id); state.tokens.clear(); return ok(null); }
    }
    if (route.startsWith('/containers/applications?name=')) return ok(state.apps);
    if ((m = /^\/containers\/applications\/([\w-]+)$/.exec(route))) { state.apps = state.apps.filter(a => a.id !== m[1]); return ok({}); }
    throw new Error('unexpected Cloudflare call ' + method + ' ' + route);
  };
  // What a real wrangler deploy of the generated config does to the account.
  const wrangler = async (args, { env }) => {
    state.wrangler = { args, env: { token: env.CLOUDFLARE_API_TOKEN, account: env.CLOUDFLARE_ACCOUNT_ID } };
    const config = JSON.parse(fs.readFileSync(args[args.indexOf('--config') + 1], 'utf8'));
    state.config = config;
    const old = state.scripts.get(config.name);
    const bindings = [{ type: 'r2_bucket', name: 'VIDEOS', bucket_name: config.r2_buckets[0].bucket_name }, { type: 'd1', name: 'DB', id: config.d1_databases[0].database_id },
      ...Object.entries(config.vars || {}).map(([name, text]) => ({ type: 'plain_text', name, text })), { type: 'durable_object_namespace', name: 'RENDERER' }];
    state.scripts.set(config.name, { bindings, secrets: old?.secrets || new Set(), render: true, crons: config.triggers.crons, dev: config.workers_dev });
    state.apps = [{ id: 'app-1', name: config.name + '-' + config.containers[0].class_name }];
  };
  t.mock.method(globalThis, 'fetch', fetch);
  return { state, fetch, wrangler };
}

function bridge(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-setup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'bridge');
  ensureToken(dir);
  return dir;
}
const quiet = { log: () => {}, wait: async () => {}, input: { isTTY: false } };
const env = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT };

test('credentials come only from the environment, never from arguments', async () => {
  assert.throws(() => credentials({}), /CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID/);
  assert.throws(() => credentials({ ...env, CLOUDFLARE_ACCOUNT_ID: 'example.workers.dev' }), /32-character/);
  for (const argv of [['--token', TOKEN], [TOKEN], ['--account-id=' + ACCOUNT], ['--api-key']]) {
    await assert.rejects(setup(argv, { ...quiet, env, fetch: () => assert.fail('no request') }), /never pass them on the command line|Unexpected argument/);
  }
  await assert.rejects(cloudCli(['setup', TOKEN]), /never pass them/);
});

test('storage-only setup creates offview- resources once, pairs this computer and hides cloud rendering', async t => {
  const dir = bridge(t);
  const cf = fakeCloudflare(t);
  const logs = [];
  const opts = { ...quiet, log: l => logs.push(l), env, fetch: cf.fetch, wrangler: () => assert.fail('storage-only needs no Wrangler'), dir };
  const first = await setup(['--pair'], opts);
  const install = first.install;
  assert.match(install, /^[0-9a-f-]{36}$/);
  assert.deepEqual(first, { endpoint: ENDPOINT, mode: 'storage', install, paired: true, note: 'Paired this computer. Restart MCP clients to see the cloud tools.' });
  assert.deepEqual([...cf.state.buckets.keys()], ['offview-videos']);
  assert.deepEqual([...cf.state.databases.values()].map(d => d.name), ['offview-index']);
  const script = cf.state.scripts.get('offview-cloud');
  assert.deepEqual(script.bindings.map(b => b.type + ':' + b.name), ['r2_bucket:VIDEOS', 'd1:DB', 'plain_text:OFFVIEW_INSTALL']);
  assert.equal(script.bindings[2].text, install);
  assert.ok(cf.state.buckets.get('offview-videos').has('.offview-install/' + install));
  assert.deepEqual([...cf.state.databases.values()][0].install, [{ id: install, account: ACCOUNT }]);
  assert.deepEqual(script.crons, [{ cron: '45 * * * *' }]);
  assert.deepEqual(script.dev, { enabled: true, previews_enabled: false });
  assert.deepEqual([...script.secrets], ['SIGNING_KEY']);
  assert.match(cf.state.sql[0], /CREATE TABLE IF NOT EXISTS renders/);
  assert.deepEqual(await cloud('status', {}, { dir, browser: true }), { origin: ENDPOINT, render: false });
  const names = toolList(dir).map(t => t.name).filter(n => n.startsWith('offview_cloud_'));
  assert.deepEqual(names, ['offview_cloud_list', 'offview_cloud_upload', 'offview_cloud_link', 'offview_cloud_get', 'offview_cloud_delete']);
  await assert.rejects(cloud('render_status', { id: crypto.randomUUID() }, { dir }), /storage only/);
  const saved = fs.readFileSync(path.join(dir, 'cloud.json'), 'utf8');
  assert.ok(!saved.includes(TOKEN) && !saved.includes(ACCOUNT), 'the Cloudflare token and account never reach the bridge folder');
  assert.ok(!logs.join('\n').includes(TOKEN));

  const calls = cf.state.calls.length;
  const again = await setup([], opts);
  assert.deepEqual(again, { endpoint: ENDPOINT, mode: 'storage', install, paired: true, pairing: 'valid' });
  assert.equal(cf.state.buckets.size, 1);
  assert.equal(cf.state.databases.size, 1);
  assert.equal(cf.state.devices, 1);
  const rerun = cf.state.calls.slice(calls);
  assert.ok(!rerun.some(c => /^POST \/(r2\/buckets|d1\/database)$/.test(c)) && !rerun.includes('PUT /workers/scripts/offview-cloud/secrets'), rerun.join('\n'));
  assert.ok(logs.includes('Signing key: kept'));
});

test('--render deploys with Wrangler using environment credentials, then shows cloud rendering; storage-only never downgrades it', async t => {
  const dir = bridge(t);
  const cf = fakeCloudflare(t);
  const opts = { ...quiet, env, fetch: cf.fetch, wrangler: cf.wrangler, dir };
  await setup(['--pair'], opts);
  assert.equal((await cloud('status', {}, { dir, browser: true })).render, false);
  const result = await setup(['--render', '--no-pair'], opts);
  assert.deepEqual({ ...result, install: undefined }, { endpoint: ENDPOINT, mode: 'render', install: undefined, paired: true, pairing: 'valid' });
  assert.equal(cf.state.config.vars.OFFVIEW_INSTALL, result.install);
  assert.equal(cf.state.config.vars.RENDER_INSTANCE, 'standard-4');
  assert.deepEqual(cf.state.wrangler.args.slice(0, 2), ['deploy', '--config']);
  assert.ok(!cf.state.wrangler.args.some(a => a.includes(TOKEN) || a.includes(ACCOUNT)), 'nothing secret on the command line');
  assert.deepEqual(cf.state.wrangler.env, { token: TOKEN, account: ACCOUNT });
  assert.equal(fs.existsSync(cf.state.wrangler.args[2]), false, 'generated config is removed');
  assert.equal(cf.state.config.d1_databases[0].database_id, [...cf.state.databases.keys()][0]);
  assert.ok(path.isAbsolute(cf.state.config.containers[0].images.base.dockerfile));
  assert.deepEqual(await cloud('status', {}, { dir, browser: true }), { origin: ENDPOINT, render: true });
  assert.equal(toolList(dir).filter(t => t.name.startsWith('offview_cloud_')).length, 8);
  await assert.rejects(setup(['--no-pair'], opts), /already runs Offview Cloud with rendering/);
});

test('setup stops with a clear step when R2 is not enabled, and when nothing is paired it explains how to pair later', async t => {
  const dir = bridge(t);
  await assert.rejects(setup(['--no-pair'], { ...quiet, env, fetch: fakeCloudflare(t, { r2: false }).fetch, dir }), /Enable R2 once/);
  const cf = fakeCloudflare(t);
  const later = await setup([], { ...quiet, env, fetch: cf.fetch, dir });
  assert.equal(later.paired, false);
  assert.match(later.next, /offview cloud pair/);
  assert.deepEqual(await pair([], { ...quiet, env, fetch: cf.fetch, dir }), { endpoint: ENDPOINT, paired: true, note: 'Paired this computer. Restart MCP clients to see the cloud tools.' });
});

test('teardown lists first, then with --confirm removes the Worker, renderer, videos, bucket and database and unpairs', async t => {
  const dir = bridge(t);
  const cf = fakeCloudflare(t);
  await setup(['--render', '--pair'], { ...quiet, env, fetch: cf.fetch, wrangler: cf.wrangler, dir });
  for (const key of ['a', 'b', 'bundles/c']) cf.state.buckets.get('offview-videos').set(key, 1);
  const opts = { ...quiet, env, fetch: cf.fetch, dir };
  const plan = await teardown([], opts);
  const databaseId = [...cf.state.databases.keys()][0];
  assert.deepEqual({ ...plan, next: undefined, confirm: undefined, installation: undefined }, { account: ACCOUNT, installation: undefined, worker: 'offview-cloud', container: 'offview-cloud-RenderJob',
    bucket: 'offview-videos', database: 'offview-index (' + databaseId + ')', deleted: false, confirm: undefined, next: undefined });
  assert.match(plan.next, new RegExp('teardown --confirm ' + plan.confirm + '$'));
  assert.equal(cf.state.scripts.size + cf.state.buckets.size + cf.state.databases.size, 3, 'listing deletes nothing');
  await assert.rejects(teardown(['--confirm'], opts), /confirmation code/);
  await assert.rejects(teardown(['--confirm', 'abcdef123456'], opts), /does not match the current plan/);
  const done = await teardown(['--confirm', plan.confirm], opts);
  assert.equal(done.deleted, true);
  assert.equal(done.objects, 3);
  assert.equal(done.unpaired, true);
  assert.equal(cf.state.scripts.size + cf.state.buckets.size + cf.state.databases.size + cf.state.apps.length, 0);
  assert.deepEqual(await cloud('status', {}, { dir, browser: true }), { origin: null });
  const twice = await teardown(['--confirm', plan.confirm], opts);
  assert.deepEqual([twice.worker, twice.bucket, twice.database, twice.deleted], [null, null, null, false]);
});

test('the generated Wrangler configs differ only by the renderer', () => {
  const storage = wranglerConfig({ render: false, databaseId: 'db' });
  const render = wranglerConfig({ render: true, databaseId: 'db' });
  assert.equal(storage.name, 'offview-cloud');
  assert.deepEqual([storage.durable_objects, storage.containers, storage.migrations], [undefined, undefined, undefined]);
  assert.equal(render.durable_objects.bindings[0].class_name, 'RenderJob');
  assert.deepEqual(storage.r2_buckets, render.r2_buckets);
});

test('setup refuses to reuse a bucket with r2.dev or a custom domain enabled', async t => {
  const dir = bridge(t);
  const cf = fakeCloudflare(t);
  await setup(['--no-pair'], { ...quiet, env, fetch: cf.fetch, dir });
  for (const [kind, text] of [['r2.dev', /public \(r2\.dev access\)/], ['custom', /public \(custom domain videos\.synthetic\.example\)/]]) {
    cf.state.public = kind;
    await assert.rejects(setup(['--no-pair'], { ...quiet, env, fetch: cf.fetch, dir }), text);
  }
  cf.state.public = null;
  assert.equal((await setup(['--no-pair'], { ...quiet, env, fetch: cf.fetch, dir })).mode, 'storage');
});

test('a second computer picks up rendering after another computer runs setup --render, on opening Settings or offview cloud pair', async t => {
  const a = bridge(t), b = bridge(t);
  const cf = fakeCloudflare(t);
  await setup(['--pair'], { ...quiet, env, fetch: cf.fetch, dir: a });
  await pair([], { ...quiet, env, fetch: cf.fetch, dir: b });
  await setup(['--render', '--no-pair'], { ...quiet, env, fetch: cf.fetch, wrangler: cf.wrangler, dir: a });
  assert.equal((await cloud('status', {}, { dir: a, browser: true })).render, true);
  assert.equal((await cloud('status', {}, { dir: b, browser: true })).render, false);
  assert.deepEqual(await cloud('refresh', {}, { dir: b, browser: true }), { origin: ENDPOINT, render: true, state: 'valid' });
  assert.equal(toolList(b).filter(t => t.name.startsWith('offview_cloud_render')).length, 3);
  const { confirm } = await teardown([], { ...quiet, env, fetch: cf.fetch, dir: a });
  await teardown(['--confirm', confirm], { ...quiet, env, fetch: cf.fetch, dir: a });
  await setup(['--no-pair'], { ...quiet, env, fetch: cf.fetch, dir: a });
  const c = bridge(t);
  await pair([], { ...quiet, env, fetch: cf.fetch, dir: c });
  cf.state.scripts.get('offview-cloud').render = true;
  assert.deepEqual(await pair([], { ...quiet, env, fetch: cf.fetch, dir: c }), { endpoint: ENDPOINT, paired: true, pairing: 'valid', render: true, note: 'Already paired.' });
  assert.equal((await cloud('status', {}, { dir: c, browser: true })).render, true);
});

const total = cf => ({ scripts: cf.state.scripts.size, buckets: [...cf.state.buckets.values()].map(b => [...b.keys()].sort().join()), databases: cf.state.databases.size });

test('setup refuses offview- names it did not create: a foreign Worker, a bucket with objects or a database with other tables', async t => {
  const dir = bridge(t);
  const opts = cf => ({ ...quiet, env, fetch: cf.fetch, wrangler: cf.wrangler, dir });
  const worker = fakeCloudflare(t);
  worker.state.scripts.set('offview-cloud', { bindings: [{ type: 'kv_namespace', name: 'STORE' }], secrets: new Set(['SIGNING_KEY']), render: false });
  await assert.rejects(setup(['--no-pair'], opts(worker)), /Refusing to set up Offview Cloud here: Worker offview-cloud was not deployed by Offview Cloud setup/);
  assert.deepEqual(total(worker), { scripts: 1, buckets: [], databases: 0 });
  assert.deepEqual(worker.state.scripts.get('offview-cloud').bindings, [{ type: 'kv_namespace', name: 'STORE' }]);

  const bucket = fakeCloudflare(t);
  bucket.state.buckets.set('offview-videos', new Map([['family/photo.jpg', 1]]));
  await assert.rejects(setup(['--no-pair'], opts(bucket)), /R2 bucket offview-videos holds objects from outside this installation/);
  assert.deepEqual(total(bucket), { scripts: 0, buckets: ['family/photo.jpg'], databases: 0 });

  const database = fakeCloudflare(t);
  const uuid = crypto.randomUUID();
  database.state.databases.set(uuid, { name: 'offview-index', uuid, tables: new Set(['customers']), install: [] });
  await assert.rejects(setup(['--no-pair'], opts(database)), /D1 database offview-index holds tables Offview does not use/);
  assert.equal(database.state.sql.some(q => /CREATE|INSERT/.test(q)), false, 'no schema written into a foreign database');

  const empty = fakeCloudflare(t);
  empty.state.buckets.set('offview-videos', new Map());
  const adopted = await setup(['--no-pair'], opts(empty));
  assert.ok(empty.state.buckets.get('offview-videos').has('.offview-install/' + adopted.install), 'an empty bucket is claimed with a marker');
});

test('teardown deletes only this installation, keeps resources it cannot verify, and binds --confirm to the displayed plan', async t => {
  const dir = bridge(t);
  const cf = fakeCloudflare(t);
  const opts = { ...quiet, env, fetch: cf.fetch, dir };
  const { install } = await setup(['--pair'], opts);
  const videos = cf.state.buckets.get('offview-videos');
  videos.set('v1', 1);
  const foreign = crypto.randomUUID();
  cf.state.scripts.get('offview-cloud').bindings = [{ type: 'plain_text', name: 'OFFVIEW_INSTALL', text: foreign }];
  const mixed = await teardown([], opts);
  assert.deepEqual([mixed.worker, mixed.bucket, mixed.database], [null, null, null]);
  assert.match(mixed.kept.join(), /markers disagree/);
  assert.equal(mixed.confirm, undefined);
  assert.equal((await teardown(['--confirm', 'abcdef123456'], opts)).deleted, false);
  assert.deepEqual(total(cf), { scripts: 1, buckets: ['.offview-install/' + install + ',v1'], databases: 1 });

  cf.state.scripts.get('offview-cloud').bindings[0].text = install;
  const plan = await teardown([], opts);
  assert.equal(plan.installation, install);
  const uuid = crypto.randomUUID();
  cf.state.databases.clear();
  cf.state.databases.set(uuid, { name: 'offview-index', uuid, tables: new Set(['devices', 'videos']), install: [{ id: install, account: ACCOUNT }] });
  await assert.rejects(teardown(['--confirm', plan.confirm], opts), /does not match the current plan/, 'a plan shown for one database cannot delete another');
  assert.deepEqual(total(cf), { scripts: 1, buckets: ['.offview-install/' + install + ',v1'], databases: 1 });
});

test('an install from before markers is adopted by setup and torn down; a database from another account is refused', async t => {
  const dir = bridge(t);
  const cf = fakeCloudflare(t);
  const uuid = crypto.randomUUID();
  cf.state.databases.set(uuid, { name: 'offview-index', uuid, tables: new Set(['invites', 'devices', 'videos', 'renders']), install: [] });
  cf.state.buckets.set('offview-videos', new Map([['3f0c', 1]]));
  cf.state.scripts.set('offview-cloud', { bindings: [{ type: 'r2_bucket', name: 'VIDEOS', bucket_name: 'offview-videos' }, { type: 'd1', name: 'DB', id: uuid }], secrets: new Set(['SIGNING_KEY']), render: false });
  const opts = { ...quiet, env, fetch: cf.fetch, dir };
  const legacy = await teardown([], opts);
  assert.equal(legacy.installation, 'from before installation markers');
  assert.deepEqual([legacy.worker, legacy.bucket, legacy.database], ['offview-cloud', 'offview-videos', 'offview-index (' + uuid + ')']);
  const { install } = await setup(['--no-pair'], opts);
  assert.deepEqual(cf.state.databases.get(uuid).install, [{ id: install, account: ACCOUNT }]);
  assert.ok(cf.state.buckets.get('offview-videos').has('3f0c'), 'existing videos are kept');
  const plan = await teardown([], opts);
  assert.equal((await teardown(['--confirm', plan.confirm], opts)).objects, 1);
  assert.deepEqual(total(cf), { scripts: 0, buckets: [], databases: 0 });

  const other = fakeCloudflare(t);
  const id = crypto.randomUUID(), db = crypto.randomUUID();
  other.state.databases.set(db, { name: 'offview-index', uuid: db, tables: new Set(['devices', 'install']), install: [{ id, account: 'f'.repeat(32) }] });
  await assert.rejects(setup(['--no-pair'], { ...opts, fetch: other.fetch }), /records another Cloudflare account/);
});

test('cloud setup and pair report valid, revoked, offline and older-Worker pairings distinctly, and re-pair only on request', async t => {
  const dir = bridge(t);
  const cf = fakeCloudflare(t);
  const opts = { ...quiet, env, fetch: cf.fetch, dir };
  await setup(['--pair'], opts);
  const saved = fs.readFileSync(path.join(dir, 'cloud.json'), 'utf8');
  assert.equal((await cloud('refresh', {}, { dir, browser: true })).state, 'valid');
  await assert.rejects(pair(['--replace'], opts), /Only a pairing this Worker has revoked can be replaced \(this one is valid\)/);

  cf.state.down = true;
  assert.equal((await cloud('refresh', {}, { dir, browser: true })).state, 'offline');
  const offline = await setup(['--no-pair'], opts);
  assert.deepEqual([offline.paired, offline.pairing], [false, 'offline']);
  cf.state.down = false;

  cf.state.tokens.clear();
  assert.deepEqual(await cloud('refresh', {}, { dir, browser: true }), { origin: ENDPOINT, render: false, state: 'revoked' });
  const revoked = await setup(['--no-pair'], opts);
  assert.deepEqual([revoked.paired, revoked.pairing], [false, 'revoked']);
  assert.match(revoked.note, /pair --replace/);
  const plain = await pair([], opts);
  assert.deepEqual([plain.paired, plain.pairing], [false, 'revoked']);
  assert.equal(fs.readFileSync(path.join(dir, 'cloud.json'), 'utf8'), saved, 'a revoked credential is never replaced silently');
  const replaced = await pair(['--replace'], opts);
  assert.equal(replaced.paired, true);
  assert.notEqual(fs.readFileSync(path.join(dir, 'cloud.json'), 'utf8'), saved);
  assert.equal((await cloud('refresh', {}, { dir, browser: true })).state, 'valid');

  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => url === ENDPOINT + '/device' ? new Response('', { status: 404 }) : fetch(url, init));
  assert.equal((await cloud('refresh', {}, { dir, browser: true })).state, 'unverified');
});

test('every cloud command takes --dir, and setup checks its files before it touches an account', async t => {
  const dir = bridge(t);
  const cf = fakeCloudflare(t);
  for (const [k, v] of Object.entries(env)) { const old = process.env[k]; process.env[k] = v; t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; }); }
  await setup(['--no-pair'], { ...quiet, env, fetch: cf.fetch, dir });
  const result = await cloudCli(['pair', '--dir', dir]);
  assert.equal(result.paired, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'cloud.json'))).origin, ENDPOINT);
  await assert.rejects(Promise.resolve().then(() => cloudCli(['list', '--dir'])), /--dir needs one folder/);
  const other = bridge(t);
  await assert.rejects(cloudCli(['list', '--dir', other]), /Pair this device/);

  const { preflight, CLOUD_FILES } = await import('../agent/cloud-setup.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => preflight(false, root), /missing cloud\/worker\.js, cloud\/schema\.sql, cloud\/wrangler\.jsonc.*Nothing was changed/);
  for (const f of CLOUD_FILES.storage) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), ''); }
  preflight(false, root);
  assert.throws(() => preflight(true, root), /missing cloud\/render\/Dockerfile/);
  preflight(true);
});

test('Wrangler runs without a shell on Windows, so temp paths with &, %VAR%, ^ and parentheses reach it verbatim', async t => {
  const { wranglerCommand, runWrangler } = await import('../agent/cloud-setup.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'npm & (x86) %TEMP% ^!-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  const out = path.join(root, 'argv.json');
  fs.writeFileSync(entry, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)))`);
  const args = ['deploy', '--config', path.join(root, 'a & b', '%USERPROFILE%', 'wrangler.json'), '"quoted" ^caret'];
  const command = wranglerCommand(args, { env: { PATH: 'C:\\missing;' + root }, platform: 'win32' });
  assert.equal(command.file, process.execPath);
  assert.deepEqual(command.args, [entry, ...args]);
  assert.equal(wranglerCommand(args, { env: { PATH: 'C:\\missing' }, platform: 'win32' }), null);
  let seen;
  await runWrangler(args, { env: { PATH: root }, platform: 'win32', spawnImpl: (file, argv, options) => {
    seen = options;
    return spawn(file, [entry, ...argv.slice(1)], options);
  } });
  assert.equal(seen.shell, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), args);
  await assert.rejects(runWrangler(args, { env: { PATH: '' }, platform: 'win32' }), /Wrangler 4 is needed/);
  assert.doesNotMatch(fs.readFileSync(new URL('../agent/cloud-setup.mjs', import.meta.url), 'utf8'), /shell: IS_WIN|'wrangler\.cmd'/);
});
