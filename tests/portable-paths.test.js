// Windows: the pathname of new URL(import.meta.url) gives "/C:/..." (and "C:\C:\..." once resolved), so scripts must
// use fileURLToPath(import.meta.url) to find files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BAD = new RegExp(['import', 'meta', 'url\\)', 'pathname'].join('\\.'));
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
  if (d.name === 'node_modules' || d.name.startsWith('.')) return [];
  const p = path.join(dir, d.name);
  return d.isDirectory() ? walk(p) : /\.(m?js)$/.test(d.name) ? [p] : [];
});

test('scripts find files with fileURLToPath, never URL.pathname (Windows paths)', () => {
  const bad = ['tests', 'perf', 'scripts'].filter((d) => fs.existsSync(path.join(root, d)))
    .flatMap((d) => walk(path.join(root, d)))
    .filter((f) => BAD.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(root, f));
  assert.deepEqual(bad, []);
});
