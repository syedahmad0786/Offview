import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceFiles } from './source-files.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bridge from '../agent/legacy.mjs';
import * as storage from '../extension/core/legacy.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const old = bridge.PROFILE_FOLDER.toLowerCase();
const shim = `agent/${old}.mjs`;
const fixtures = new Map([
  ['agent/legacy.mjs', Object.values(bridge)],
  ['extension/core/legacy.js', Object.values(storage)],
  ['tests/agent-bridge.test.js', [bridge.CLIENT_LABEL, bridge.SOCKET_PREFIX, storage.HOST_NAME]],
  ['tests/agent-winacl.test.js', [bridge.PIPE_PREFIX + '0123']],
  ['tests/conversation.test.js', [bridge.HOST_LABEL]],
  ['tests/telemetry.test.js', [bridge.HOST_LABEL]],
  ['tests/e2e/agent.mjs', [storage.HOST_NAME]],
  ['tests/e2e/import-sandbox.mjs', [`evil.${old}.json`]],
  ['tests/e2e/offline-preview.mjs', [`recorded.${old}.json`]],
  ['tests/offview-compat.test.js', [...Object.values(bridge), ...Object.values(storage), path.basename(shim)]],
]);

function unexpected(file, line) {
  if (!line.toLowerCase().includes(old)) return false;
  if (file === 'docs/COMPATIBILITY.md') return line.split('`').some((text, i) => i % 2 === 0 && text.toLowerCase().includes(old));
  if (file === 'README.md' && line === `npx --yes "git+https://github.com/syedahmad0786/agent-${old}.git#main" install`) return false;
  for (const value of fixtures.get(file) || []) line = line.replaceAll(value, '');
  return line.toLowerCase().includes(old);
}

test('product name: no undecided or unrenamed old name in any tracked path or file', () => {
  const files = sourceFiles(root);
  const hits = [];
  for (const file of files) {
    if (file !== shim && file.toLowerCase().includes(old)) hits.push(file);
    const name = path.join(root, file);
    if (!fs.existsSync(name)) continue;
    const src = fs.readFileSync(name, 'latin1');
    if (!src.toLowerCase().includes(old)) continue;
    src.split(/\r?\n/).forEach((line, i) => {
      if (unexpected(file, line)) hits.push(`${file}:${i + 1}`);
    });
  }
  assert.deepEqual(hits, []);
});
