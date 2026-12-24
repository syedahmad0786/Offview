// docs/PROVENANCE.md records the SHA-256 of every vendored third-party file that ships. A vendored file cannot change
// without that page (and its upstream comparison) changing too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const doc = fs.readFileSync(path.join(root, 'docs/PROVENANCE.md'), 'utf8');

test('provenance: every vendored file is listed with its current hash', () => {
  const rows = [...doc.matchAll(/^\| \x60([^\x60]+)\x60 \| \x60([0-9a-f]{64})\x60 \|/gm)].map((m) => [m[1], m[2]]);
  const vendored = [...fs.readdirSync(path.join(root, 'extension/lib')).map((f) => 'extension/lib/' + f),
    ...fs.readdirSync(path.join(root, 'agent/vendor')).map((f) => 'agent/vendor/' + f)].sort();
  assert.deepEqual(rows.map(([f]) => f).sort(), vendored);
  for (const [file, sha] of rows) {
    assert.equal(createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex'), sha, file);
  }
});
