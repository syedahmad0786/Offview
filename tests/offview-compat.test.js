import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { normalizeEdit } from '../extension/core/edit-list.js';
import { checkDirection, currentDirection } from '../extension/core/story.js';
import { getEdit, listEdits } from '../extension/core/media-db.js';
import { agentDir } from '../agent/paths.mjs';
import { CLIENT_LABEL, HOST_LABEL, OLD_LAUNCHER, PIPE_PREFIX, PROFILE_FOLDER, SOCKET_PREFIX } from '../agent/legacy.mjs';
import { HOST_NAME, EXTENSION_ID } from '../extension/agent/protocol.js';
import { SPOOL_KEY_DB } from '../extension/core/legacy.js';
import { telemetryForcedOff } from '../agent/client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('compat: installed bridge, extension identity and encrypted checkpoint names stay stable', () => {
  assert.equal(EXTENSION_ID, 'olplfnonafpagchbloonfimafnjienhj');
  assert.equal(HOST_NAME, 'com.blackbox.agent');
  assert.equal(PROFILE_FOLDER, 'Blackbox');
  assert.equal(PIPE_PREFIX, 'blackbox-agent-');
  assert.equal(SOCKET_PREFIX, 'blackbox-');
  assert.equal(CLIENT_LABEL, 'blackbox-client');
  assert.equal(HOST_LABEL, 'blackbox-host');
  assert.equal(OLD_LAUNCHER, 'blackbox-host.cmd');
  assert.equal(SPOOL_KEY_DB, 'blackbox-video-spool');
});

test('compat: Studio reads the same cut from both media store paths before comparing versions', async (t) => {
  const original = { version: 1, edit: { blackboxEdit: 1, camera: 'auto' }, direction: { blackboxDirection: 1, waits: 'auto' } };
  const read = (result) => {
    const req = { result: structuredClone(result) };
    queueMicrotask(() => req.onsuccess());
    return req;
  };
  const db = { transaction: () => ({ objectStore: () => ({ get: () => read(original), getAll: () => read([original]) }) }) };
  const previous = globalThis.IDBKeyRange;
  t.after(() => { if (previous === undefined) delete globalThis.IDBKeyRange; else globalThis.IDBKeyRange = previous; });
  globalThis.IDBKeyRange = { bound: () => null };
  const saved = await getEdit(db, 'session', 1);
  assert.deepEqual(await listEdits(db, 'session'), [saved]);
  assert.equal(JSON.stringify(saved.edit), JSON.stringify({ offviewEdit: 1, camera: 'auto' }));
  assert.deepEqual(saved.direction, { offviewDirection: 1, waits: 'auto' });
});

test('compat: an edit list saved before the rename ({"blackboxEdit":1}) is read as {"offviewEdit":1}', () => {
  const old = normalizeEdit({ blackboxEdit: 1, title: 'Saved before' });
  assert.deepEqual(old.errors, []);
  assert.equal(old.edit.offviewEdit, 1);
  assert.equal('blackboxEdit' in old.edit, false);
  assert.deepEqual(normalizeEdit({ offviewEdit: 1 }).errors, []);
  assert.notDeepEqual(normalizeEdit({ blackboxEdit: 2 }).errors, []);
  assert.notDeepEqual(normalizeEdit({}).errors, []);
});

test('compat: a direction saved before the rename ({"blackboxDirection":1}) is read as {"offviewDirection":1}', () => {
  assert.deepEqual(checkDirection({ blackboxDirection: 1, waits: 'cut' }), []);
  assert.deepEqual(checkDirection({ offviewDirection: 1 }), []);
  assert.deepEqual(currentDirection({ blackboxDirection: 1, camera: 'off' }), { offviewDirection: 1, camera: 'off' });
  assert.notDeepEqual(checkDirection({}), []);
});

test('compat: a launcher installed before the rename still points the bridge at its folder (BLACKBOX_AGENT_DIR)', () => {
  assert.equal(agentDir({ BLACKBOX_AGENT_DIR: '/tmp/old-bridge' }), path.resolve('/tmp/old-bridge'));
  assert.equal(agentDir({ OFFVIEW_AGENT_DIR: '/tmp/new-bridge', BLACKBOX_AGENT_DIR: '/tmp/old-bridge' }), path.resolve('/tmp/new-bridge'));
});

test('compat: reinstall embeds the old custom directory even when the browser does not inherit it', { skip: process.platform === 'win32' }, (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-install-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const dir = path.join(temp, 'custom');
  const env = { ...process.env, BLACKBOX_AGENT_DIR: dir };
  delete env.OFFVIEW_AGENT_DIR;
  execFileSync(process.execPath, [path.join(root, 'agent', 'install.mjs'), '--profile-dir', path.join(temp, 'profile'), '--quiet'], { env });
  const launcher = fs.readFileSync(path.join(dir, 'offview-host'), 'utf8');
  assert.ok(launcher.includes("OFFVIEW_AGENT_DIR='" + dir.replace(/'/g, "'\\''") + "'; export OFFVIEW_AGENT_DIR"));
});

test('compat: an opt-out set under the old name (BLACKBOX_TELEMETRY=0) still forces usage data off', () => {
  for (const v of ['0', 'false', 'off', 'no']) assert.equal(telemetryForcedOff({ BLACKBOX_TELEMETRY: v }), 'BLACKBOX_TELEMETRY');
  assert.equal(telemetryForcedOff({ OFFVIEW_TELEMETRY: '0' }), 'OFFVIEW_TELEMETRY');
  assert.equal(telemetryForcedOff({ BLACKBOX_TELEMETRY: '1' }), null);
});

test('compat: the old command file (installed launchers and aliases run it) runs the offview command', () => {
  const old = path.join(root, 'agent', 'blackbox.mjs');
  const [command, args] = process.platform === 'win32' ? [process.execPath, [old, 'help']] : [old, ['help']];
  const out = execFileSync(command, args, { encoding: 'utf8', timeout: 20000 });
  assert.match(out, /Usage: offview /);
});
