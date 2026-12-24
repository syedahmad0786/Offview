import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { agentDir } from './paths.mjs';
import { cloud, setCloudRender } from './cloud.mjs';

// offview cloud setup / pair / invite / teardown: provisions Offview Cloud on the person's own Cloudflare account.
// The token and account ID come only from the environment; nothing here writes them anywhere.
export const NAMES = { worker: 'offview-cloud', bucket: 'offview-videos', database: 'offview-index' };
const CONTAINER = NAMES.worker + '-RenderJob';
const API = 'https://api.cloudflare.com/client/v4';
const CLOUD = path.join(import.meta.dirname, '..', 'cloud');
// Everything setup reads from the cloud folder, checked before any account is touched. The managed runtime copies them.
export const CLOUD_FILES = {
  storage: ['cloud/worker.js', 'cloud/schema.sql', 'cloud/wrangler.jsonc'],
  render: ['cloud/render/Dockerfile', 'cloud/render/Dockerfile.dockerignore', 'cloud/render/server.mjs', 'cloud/render/package.json', 'cloud/render/package-lock.json', 'extension/manifest.json'],
};
const MARKER = '.offview-install/';
const OURS = ['invites', 'devices', 'videos', 'renders', 'cleanup', 'install'];
const HINTS = {
  10042: 'Enable R2 once in the Cloudflare dashboard (R2 Object Storage), then run this again.',
};

export class SetupError extends Error {
  constructor(message) { super(message); this.code = 'setup'; }
}
const stop = message => { throw new SetupError(message); };

export function credentials(env = process.env) {
  const token = env.CLOUDFLARE_API_TOKEN?.trim(), account = env.CLOUDFLARE_ACCOUNT_ID?.trim();
  if (!token || !account) stop('Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in this shell first (docs/CLOUD.md). Offview never takes them as arguments and never stores them.');
  if (!/^[0-9a-f]{32}$/i.test(account)) stop('CLOUDFLARE_ACCOUNT_ID must be the 32-character account ID from your Cloudflare dashboard.');
  if (!/^[\w-]{20,200}$/.test(token)) stop('CLOUDFLARE_API_TOKEN does not look like a Cloudflare API token.');
  return { token, account };
}

function client({ token, account }, fetchImpl) {
  return async (method, route, body, { allow = [], form } = {}) => {
    let res;
    try {
      res = await fetchImpl(API + '/accounts/' + account + route, {
        method, redirect: 'error', signal: AbortSignal.timeout(120000),
        headers: { authorization: 'Bearer ' + token, ...(body !== undefined && !form && { 'content-type': 'application/json' }) },
        body: form || (body === undefined ? undefined : JSON.stringify(body)),
      });
    } catch { stop('Cannot reach the Cloudflare API. Check your connection.'); }
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success !== false) return data;
    const errors = Array.isArray(data.errors) ? data.errors : [];
    if (allow.includes(res.status) || errors.some(e => allow.includes(e.code))) return null;
    const where = method + ' ' + route.split('?')[0];
    const hint = errors.map(e => HINTS[e.code]).find(Boolean);
    if (hint) stop(hint);
    if (res.status === 401 || res.status === 403) stop('Cloudflare refused ' + where + ' (' + res.status + '). Check the token permissions listed in docs/CLOUD.md and the account ID.');
    const detail = errors.map(e => e.code + ': ' + String(e.message).slice(0, 160)).join('; ');
    stop('Cloudflare ' + where + ' failed (' + res.status + ')' + (detail ? ': ' + detail : '') + '.');
  };
}

function parse(argv, allowed, { code = false } = {}) {
  const flags = new Set();
  for (const arg of argv) {
    if (code && flags.has('--confirm') && flags.code === undefined) {
      if (!/^[0-9a-f]{12}$/.test(arg)) stop('Use the confirmation code teardown printed with its plan.');
      flags.code = arg;
      continue;
    }
    if (/token|account|secret|key/i.test(arg) || !arg.startsWith('--')) {
      stop('Unexpected argument. Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment; never pass them on the command line.');
    }
    if (!allowed.includes(arg)) stop('Unknown option ' + arg + '. Run offview help for cloud commands.');
    flags.add(arg);
  }
  return flags;
}

export function preflight(render, root = path.join(CLOUD, '..')) {
  const missing = [...CLOUD_FILES.storage, ...render ? CLOUD_FILES.render : []].filter(f => !fs.statSync(path.join(root, f), { throwIfNoEntry: false })?.isFile());
  if (missing.length) stop('This Offview copy is missing ' + missing.join(', ') + '. Run offview cloud setup from a source checkout (node agent/offview.mjs cloud setup), or reinstall the bridge from one. Nothing was changed.');
}

export function wranglerConfig({ render, databaseId, install }) {
  preflight(render);
  const base = JSON.parse(fs.readFileSync(path.join(CLOUD, 'wrangler.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  const { $schema, ...config } = base;
  config.main = path.join(CLOUD, 'worker.js');
  config.d1_databases = base.d1_databases.map(d => ({ ...d, database_id: databaseId }));
  if (install) config.vars = { ...render ? config.vars : {}, OFFVIEW_INSTALL: install };
  if (render) {
    config.containers = base.containers.map(c => ({ ...c, images: { base: {
      dockerfile: path.join(CLOUD, 'render', 'Dockerfile'), build_context: path.join(CLOUD, '..') } } }));
  } else {
    for (const key of ['durable_objects', 'migrations', 'containers', ...install ? [] : ['vars']]) delete config[key];
  }
  return config;
}

// On Windows, npm's wrangler.cmd shim would need cmd.exe, which expands %VAR%, & and ^ even inside quotes. Run Wrangler's
// own JavaScript entry with this Node instead, so every argument (temp paths included) reaches it verbatim.
export function wranglerCommand(args, { env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return { file: 'wrangler', args };
  const dirs = String(env.PATH ?? env.Path ?? '').split(';').filter(Boolean);
  for (const dir of [...dirs, env.APPDATA && path.join(env.APPDATA, 'npm')].filter(Boolean)) {
    const entry = path.join(dir, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
    if (fs.existsSync(entry)) return { file: process.execPath, args: [entry, ...args] };
  }
  return null;
}

export function runWrangler(args, { env = process.env, platform = process.platform, spawnImpl = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const command = wranglerCommand(args, { env, platform });
    if (!command) return reject(new SetupError('Wrangler 4 is needed for cloud rendering (npm install -g wrangler), with Docker running.'));
    const child = spawnImpl(command.file, command.args,
      { env: { ...env, WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', process.stderr, process.stderr], shell: false, windowsHide: true });
    child.on('error', () => reject(new SetupError('Wrangler 4 is needed for cloud rendering (npm install -g wrangler), with Docker running.')));
    child.on('exit', code => code === 0 ? resolve() : reject(new SetupError('wrangler ' + args[0] + ' failed (exit ' + code + ').')));
  });
}

async function withConfig(config, use) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-setup-'));
  const file = path.join(folder, 'wrangler.json');
  try {
    fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
    return await use(file);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
}

async function subdomain(call) {
  const data = await call('GET', '/workers/subdomain', undefined, { allow: [404, 10007] });
  const name = data?.result?.subdomain;
  if (typeof name !== 'string' || !/^[a-z0-9-]{1,63}$/.test(name)) {
    stop('Your account has no workers.dev subdomain yet. Open Workers & Pages in the Cloudflare dashboard once to choose one, then run this again.');
  }
  return 'https://' + NAMES.worker + '.' + name + '.workers.dev';
}

// Videos and unblurred render bundles must be reachable only through the Worker's device checks and signed links.
async function requirePrivate(call) {
  const base = '/r2/buckets/' + NAMES.bucket + '/domains/';
  const managed = await call('GET', base + 'managed');
  const custom = await call('GET', base + 'custom');
  const open = [managed.result?.enabled !== false && 'r2.dev access', ...(custom.result?.domains || []).filter(d => d.enabled !== false).map(d => 'custom domain ' + d.domain)].filter(Boolean);
  if (open.length) stop('The existing ' + NAMES.bucket + ' bucket is public (' + open.join(', ') + '). Turn that off in the Cloudflare dashboard (R2 → ' + NAMES.bucket + ' → Settings), then run this again.');
}

async function database(call, create) {
  const list = await call('GET', '/d1/database?name=' + NAMES.database);
  const found = (list.result || []).find(d => d.name === NAMES.database);
  if (found || !create) return found?.uuid || null;
  return (await call('POST', '/d1/database', { name: NAMES.database })).result.uuid;
}

async function workerBindings(call) {
  const data = await call('GET', '/workers/scripts/' + NAMES.worker + '/settings', undefined, { allow: [404, 10007] });
  return data ? data.result?.bindings || [] : null;
}

async function query(call, databaseId, sql, params) {
  const data = await call('POST', '/d1/database/' + databaseId + '/query', { sql, ...params && { params } });
  return data?.result?.[0]?.results || [];
}

// What exists under the offview- names on this account, and which installation (if any) each part says it belongs to.
async function inspect(call, account) {
  const bindings = await workerBindings(call);
  const bucket = !!await call('GET', '/r2/buckets/' + NAMES.bucket, undefined, { allow: [404, 10006] });
  const databaseId = await database(call, false);
  const found = { account, bindings, bucket, databaseId, tables: [], markers: [], bucketMarkers: [], bucketEmpty: true };
  if (databaseId) {
    found.tables = (await query(call, databaseId, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")).map(r => r.name);
    if (found.tables.includes('install')) found.markers = await query(call, databaseId, 'SELECT id, account FROM install');
  }
  if (bucket) {
    const list = prefix => call('GET', '/r2/buckets/' + NAMES.bucket + '/objects?per_page=20' + (prefix ? '&prefix=' + encodeURIComponent(prefix) : ''));
    found.bucketMarkers = ((await list(MARKER)).result || []).map(o => String(o.key).slice(MARKER.length)).filter(Boolean);
    found.bucketEmpty = ((await list()).result || []).every(o => String(o.key).startsWith(MARKER));
  }
  found.workerMarker = bindings?.find(b => b.type === 'plain_text' && b.name === 'OFFVIEW_INSTALL')?.text || null;
  found.workerBindsOurs = !!bindings?.some(b => b.type === 'r2_bucket' && b.name === 'VIDEOS' && b.bucket_name === NAMES.bucket) &&
    !!databaseId && bindings.some(b => b.type === 'd1' && b.name === 'DB' && (b.id ?? b.database_id) === databaseId);
  return found;
}

// Each offview- resource that exists must carry this installation's marker, or (adopt) be safe to claim: an install from
// before markers (Worker bound to exactly this bucket and database), an Offview-only database, an empty bucket.
// Anything else is someone else's and is never reused or deleted.
export function ownership(found, { adopt }) {
  const ids = new Set([...found.markers.map(m => m.id), ...found.bucketMarkers, found.workerMarker].filter(Boolean));
  const id = ids.size === 1 ? [...ids][0] : null;
  const foreign = [];
  if (ids.size > 1) foreign.push('installation markers disagree (' + [...ids].join(', ') + ')');
  if (found.markers.some(m => m.account !== found.account)) foreign.push('database ' + NAMES.database + ' records another Cloudflare account');
  const legacy = !id && !found.workerMarker && found.workerBindsOurs;
  const offviewTables = found.tables.every(t => OURS.includes(t));
  const owned = {
    worker: !found.bindings || (found.workerMarker ? found.workerMarker === id : found.workerBindsOurs),
    database: !found.databaseId || (found.markers.length ? found.markers.every(m => m.id === id) : offviewTables && (adopt || found.tables.includes('devices'))),
    bucket: !found.bucket || (found.bucketMarkers.length ? found.bucketMarkers.every(m => m === id) : legacy || (adopt || !!id) && found.bucketEmpty),
  };
  if (!owned.worker) foreign.push('Worker ' + NAMES.worker + ' was not deployed by Offview Cloud setup' + (found.workerMarker ? ' for this installation' : ''));
  if (!owned.database) foreign.push('D1 database ' + NAMES.database + (offviewTables ? ' belongs to another installation' : ' holds tables Offview does not use'));
  if (!owned.bucket) foreign.push('R2 bucket ' + NAMES.bucket + ' holds objects from outside this installation');
  return { id, legacy, owned, foreign };
}

function refuse(foreign, what) {
  stop('Refusing to ' + what + ': ' + foreign.join('; ') + '. Nothing was changed. Remove or rename those resources in the Cloudflare dashboard, or use another account.');
}

async function uploadStorageWorker(call, databaseId, install) {
  const { compatibility_date } = wranglerConfig({ render: false, databaseId, install });
  const metadata = {
    main_module: 'worker.js', compatibility_date, keep_bindings: ['secret_text'], observability: { enabled: false },
    bindings: [{ type: 'r2_bucket', name: 'VIDEOS', bucket_name: NAMES.bucket }, { type: 'd1', name: 'DB', id: databaseId },
      { type: 'plain_text', name: 'OFFVIEW_INSTALL', text: install }],
  };
  const form = new FormData();
  form.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  form.set('worker.js', new Blob([fs.readFileSync(path.join(CLOUD, 'worker.js'))], { type: 'application/javascript+module' }), 'worker.js');
  await call('PUT', '/workers/scripts/' + NAMES.worker, undefined, { form });
  await call('PUT', '/workers/scripts/' + NAMES.worker + '/schedules', wranglerConfig({ render: false, databaseId }).triggers.crons.map(cron => ({ cron })));
  await call('POST', '/workers/scripts/' + NAMES.worker + '/subdomain', { enabled: true, previews_enabled: false });
}

async function invite(call, databaseId) {
  const code = randomBytes(16).toString('hex');
  await call('POST', '/d1/database/' + databaseId + '/query', {
    sql: 'INSERT INTO invites (digest, expires) VALUES (?, ?)',
    params: [createHash('sha256').update(code).digest('hex'), String(Date.now() + 600000)],
  });
  return code;
}

const PAIRING = {
  valid: 'Already paired.',
  revoked: 'This computer\'s pairing was revoked or the Worker was recreated. Run offview cloud pair --replace to pair it again.',
  offline: 'Paired, but the Worker could not confirm it yet. Check your connection, then run offview cloud pair again.',
  unverified: 'Paired with an older Worker that cannot confirm it. Run offview cloud setup to update the Worker.',
};

async function current(endpoint, dir) {
  const status = await cloud('status', {}, { dir, browser: true }).catch(() => null);
  if (status?.origin !== endpoint) return status && { ...status, state: null };
  return cloud('refresh', {}, { dir, browser: true }).catch(() => ({ ...status, state: 'offline' }));
}

async function pairHere({ call, databaseId, endpoint, dir, wait, log, replace = false }) {
  let status = await current(endpoint, dir);
  if (!status) return { paired: false, note: 'Install the Offview bridge first (node agent/offview.mjs install), then run offview cloud pair.' };
  if (replace) {
    if (status.state !== 'revoked') stop('Only a pairing this Worker has revoked can be replaced' + (status.origin ? ' (this one is ' + (status.state || 'for another Worker') + ')' : '') + '. Nothing was changed.');
    fs.rmSync(path.join(dir, 'cloud.json'), { force: true });
    log('Removed the revoked pairing for ' + endpoint + '.');
    status = { origin: null };
  }
  if (status.origin === endpoint) return { paired: status.state === 'valid', pairing: status.state, render: status.render, note: PAIRING[status.state] };
  if (status.origin) return { paired: false, note: 'This computer is paired with another Worker (' + status.origin + '). Disconnect it in Settings first.' };
  const code = await invite(call, databaseId);
  for (let attempt = 1; ; attempt++) {
    try {
      await cloud('pair', { endpoint, code }, { dir, browser: true });
      return { paired: true, note: 'Paired this computer. Restart MCP clients to see the cloud tools.' };
    } catch (e) {
      if (/pairing code/i.test(e.message) || attempt >= 12) return { paired: false, note: 'Pairing did not finish: ' + e.message + ' Run offview cloud pair in a minute.' };
      if (attempt === 1) log('Waiting for the new Worker to come online…');
      await wait(5000);
    }
  }
}

async function confirmPair(input, output) {
  if (!input.isTTY) return false;
  const terminal = createInterface({ input, output });
  try { return !/^n/i.test((await terminal.question('Pair this computer with it now? [Y/n] ')).trim()); } finally { terminal.close(); }
}

const defaults = () => ({
  env: process.env, fetch: globalThis.fetch, wrangler: runWrangler, dir: agentDir(), input: process.stdin, output: process.stderr,
  wait: ms => new Promise(r => setTimeout(r, ms)), log: line => process.stderr.write(line + '\n'),
});

export async function setup(argv, options = {}) {
  const o = { ...defaults(), ...options };
  const flags = parse(argv, ['--render', '--pair', '--no-pair', '--dry-run']);
  const render = flags.has('--render');
  if (flags.has('--pair') && flags.has('--no-pair')) stop('Choose --pair or --no-pair.');
  preflight(render);
  if (flags.has('--dry-run')) {
    await withConfig(wranglerConfig({ render, databaseId: '00000000-0000-0000-0000-000000000000', install: '00000000-0000-0000-0000-000000000000' }),
      file => o.wrangler(['deploy', '--dry-run', '--config', file], { env: o.env }));
    return { dryRun: true, mode: render ? 'render' : 'storage', note: 'Wrangler built the Worker' + (render ? ' and renderer image' : '') + ' without touching any account.' };
  }
  const creds = credentials(o.env);
  const call = client(creds, o.fetch);
  const endpoint = await subdomain(call);
  const found = await inspect(call, creds.account);
  const own = ownership(found, { adopt: true });
  if (own.foreign.length) refuse(own.foreign, 'set up Offview Cloud here');
  const install = own.id || randomUUID();
  if (!own.id && (found.bindings || found.databaseId || found.bucket)) o.log('Installation ' + install + ': recorded on the existing Offview resources');
  if (!render && found.bindings?.some(b => b.type === 'durable_object_namespace')) {
    stop('This account already runs Offview Cloud with rendering. Run offview cloud setup --render to update it.');
  }
  if (found.bucket) {
    await requirePrivate(call);
    o.log('Bucket ' + NAMES.bucket + ': exists, private');
  }
  else {
    await call('POST', '/r2/buckets', { name: NAMES.bucket });
    o.log('Bucket ' + NAMES.bucket + ': created (private, no public access)');
  }
  if (!found.bucketMarkers.includes(install)) await call('PUT', '/r2/buckets/' + NAMES.bucket + '/objects/' + encodeURIComponent(MARKER + install), { install, account: creds.account });
  const databaseId = found.databaseId || await database(call, true);
  o.log('Database ' + NAMES.database + ': ' + (found.databaseId ? 'exists' : 'created'));
  await call('POST', '/d1/database/' + databaseId + '/query', { sql: fs.readFileSync(path.join(CLOUD, 'schema.sql'), 'utf8') });
  await query(call, databaseId, 'INSERT OR IGNORE INTO install (id, account, created) VALUES (?, ?, ?)', [install, creds.account, String(Date.now())]);
  o.log('Schema: up to date');
  if (render) {
    o.log('Deploying Worker ' + NAMES.worker + ' and renderer container with Wrangler (needs Docker)…');
    await withConfig(wranglerConfig({ render: true, databaseId, install }), file => o.wrangler(['deploy', '--config', file], { env: o.env }));
  } else await uploadStorageWorker(call, databaseId, install);
  o.log('Worker ' + NAMES.worker + ': deployed (' + (render ? 'storage and cloud rendering' : 'storage only') + ')');
  const secrets = await call('GET', '/workers/scripts/' + NAMES.worker + '/secrets');
  if ((secrets.result || []).some(s => s.name === 'SIGNING_KEY')) o.log('Signing key: kept');
  else {
    await call('PUT', '/workers/scripts/' + NAMES.worker + '/secrets', { name: 'SIGNING_KEY', text: randomBytes(32).toString('hex'), type: 'secret_text' });
    o.log('Signing key: created');
  }
  if (setCloudRender(endpoint, render, o.dir)) o.log('Updated this computer\'s pairing to ' + (render ? 'show' : 'hide') + ' Render in cloud.');
  const result = { endpoint, mode: render ? 'render' : 'storage', install };
  const status = await current(endpoint, o.dir);
  if (status?.origin === endpoint) return { ...result, paired: status.state === 'valid', pairing: status.state, ...status.state !== 'valid' && { note: PAIRING[status.state] } };
  const pair = flags.has('--pair') || !flags.has('--no-pair') && await confirmPair(o.input, o.output);
  if (!pair) return { ...result, paired: false, next: 'Pair later with offview cloud pair, or enter the endpoint and a code from offview cloud invite in Settings → Offview Cloud.' };
  const { paired, note } = await pairHere({ call, databaseId, endpoint, dir: o.dir, wait: o.wait, log: o.log });
  return { ...result, paired, note };
}

// The installed Worker and database, verified as this installation's, for commands that use them.
async function installed(call, account) {
  const found = await inspect(call, account);
  if (!found.databaseId || !found.bindings) stop('Offview Cloud is not set up on this account. Run offview cloud setup first.');
  const own = ownership(found, { adopt: false });
  if (own.foreign.length) refuse(own.foreign, 'use these resources');
  return found;
}

export async function pair(argv, options = {}) {
  const o = { ...defaults(), ...options };
  const replace = parse(argv, ['--replace']).has('--replace');
  const creds = credentials(o.env);
  const call = client(creds, o.fetch);
  const endpoint = await subdomain(call);
  const { databaseId } = await installed(call, creds.account);
  return { endpoint, ...await pairHere({ call, databaseId, endpoint, dir: o.dir, wait: o.wait, log: o.log, replace }) };
}

// A single-use code for pairing another computer in Settings → Offview Cloud. Shown once, in a private terminal only.
export async function inviteCode(argv, options = {}) {
  const o = { ...defaults(), ...options };
  parse(argv, []);
  if (!o.input.isTTY || !o.output.isTTY) stop('Create pairing codes from a private interactive terminal.');
  const creds = credentials(o.env);
  const call = client(creds, o.fetch);
  const endpoint = await subdomain(call);
  const { databaseId } = await installed(call, creds.account);
  const code = await invite(call, databaseId);
  const terminal = createInterface({ input: o.input, output: o.output });
  try {
    await terminal.question('Endpoint: ' + endpoint + '\nSingle-use pairing code (10 minutes): ' + code + '   Press Enter to clear.');
    o.output.write('\x1b[1A\r\x1b[2K');
  } finally { terminal.close(); }
  return { endpoint, invite: 'shown once' };
}

export async function teardown(argv, options = {}) {
  const o = { ...defaults(), ...options };
  const flags = parse(argv, ['--confirm'], { code: true });
  if (flags.has('--confirm') && flags.code === undefined) stop('Use the confirmation code teardown printed with its plan: offview cloud teardown --confirm CODE.');
  const creds = credentials(o.env);
  const call = client(creds, o.fetch);
  const endpoint = await subdomain(call).catch(() => null);
  const found = await inspect(call, creds.account);
  const own = ownership(found, { adopt: false });
  const bindings = own.owned.worker ? found.bindings : null;
  const apps = bindings ? await call('GET', '/containers/applications?name=' + CONTAINER, undefined, { allow: bindings.some(b => b.type === 'durable_object_namespace') ? [] : [403, 404] }) : null;
  const containers = (apps?.result || []).filter(a => a.name === CONTAINER);
  const bucket = found.bucket && own.owned.bucket;
  const databaseId = own.owned.database ? found.databaseId : null;
  const plan = {
    account: creds.account, installation: own.id || (own.legacy ? 'from before installation markers' : null),
    worker: bindings ? NAMES.worker : null, container: containers.length ? CONTAINER : null,
    bucket: bucket ? NAMES.bucket : null, database: databaseId ? NAMES.database + ' (' + databaseId + ')' : null,
    ...own.foreign.length && { kept: own.foreign },
  };
  const code = createHash('sha256').update(JSON.stringify([plan, containers.map(a => a.id)])).digest('hex').slice(0, 12);
  const nothing = !plan.worker && !plan.container && !plan.bucket && !plan.database;
  if (!flags.has('--confirm') || nothing) {
    return { ...plan, deleted: false, ...nothing ? { next: 'Nothing here was created by Offview Cloud setup' + (own.foreign.length ? '; the resources listed under kept are not touched.' : '.') } : {
      confirm: code, next: 'This deletes exactly the resources above on account ' + creds.account + ': the Worker, renderer, every object in the bucket and the database. Local recordings and exports stay.' +
        (own.foreign.length ? ' The resources listed under kept are not Offview\'s and stay.' : '') + ' To proceed run: offview cloud teardown --confirm ' + code } };
  }
  if (flags.code !== code) stop('That confirmation does not match the current plan (it was for another plan, account or state). Run offview cloud teardown again to review it. Nothing was changed.');
  for (const app of containers) await call('DELETE', '/containers/applications/' + app.id, undefined, { allow: [404] });
  if (bindings) await call('DELETE', '/workers/scripts/' + NAMES.worker + '?force=true', undefined, { allow: [404, 10007] });
  let objects = 0;
  if (bucket) {
    const seen = new Set(), base = '/r2/buckets/' + NAMES.bucket + '/objects';
    const remove = key => call('DELETE', base + '/' + encodeURIComponent(key), undefined, { allow: [404, 10007] });
    let markers = [];
    for (;;) {
      const page = await call('GET', base + '?per_page=1000', undefined, { allow: [404, 10006] });
      const all = (page?.result || []).map(r => r.key).filter(k => typeof k === 'string');
      markers = all.filter(k => k.startsWith(MARKER));
      const keys = all.filter(k => !k.startsWith(MARKER));
      if (!keys.length) break;
      if (keys.some(k => seen.has(k))) stop('Could not empty ' + NAMES.bucket + '. Delete its objects in the Cloudflare dashboard, then run this again.');
      for (const key of keys) seen.add(key);
      for (const key of keys) await remove(key);
      objects += keys.length;
    }
    for (const key of markers) await remove(key);
    await call('DELETE', '/r2/buckets/' + NAMES.bucket, undefined, { allow: [404, 10006] });
  }
  if (databaseId) await call('DELETE', '/d1/database/' + databaseId, undefined, { allow: [404] });
  let unpaired = false;
  const status = await cloud('status', {}, { dir: o.dir, browser: true }).catch(() => null);
  if (bindings && endpoint && status?.origin === endpoint) {
    fs.rmSync(path.join(o.dir, 'cloud.json'), { force: true });
    unpaired = true;
  }
  return { ...plan, deleted: true, objects, unpaired,
    next: 'Revoke the API token in the Cloudflare dashboard if you no longer need it.' + (plan.container ? ' Renderer images stay in your account registry: wrangler containers images list, then delete.' : '') };
}
