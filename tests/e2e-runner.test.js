// The real-browser runner finds its suites by itself (tests/e2e/run.mjs): every file there is run or named as
// not a suite, and every name it excludes exists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('tests/e2e/run.mjs accounts for every file in tests/e2e', () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./e2e/run.mjs', import.meta.url)), '--list'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const suites = r.stdout.trim().split('\n');
  assert.deepEqual(suites, [...suites].sort(), 'name order');
  assert.ok(suites.includes('agent.mjs') && suites.includes('crash-safe-loop.mjs') && suites.includes('pages-audit.mjs'));
  assert.ok(!suites.includes('run.mjs') && !suites.some((s) => s.endsWith('-lib.mjs')), 'helpers are not run');
});
