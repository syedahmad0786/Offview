// Windows only. Covers one browser window with an ordinary opaque window that never takes focus, to check what a
// “Record this” window lane stores while its window is covered:
//   node tests/fixtures/windows-cover.mjs "<part of the window title>" [seconds, 25 by default]
// Prints the times the cover went up and came down (epoch ms) and whether the helper's rule saw the window as
// covered. Exit 9: not exactly one visible browser window has that title. Exit 10: the cover was not counted.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compilerPath } from '../../agent/windows-launcher.mjs';

assert.equal(process.platform, 'win32');
const [part, seconds = '25'] = process.argv.slice(2);
assert.ok(part, 'Give a part of the browser window title.');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-cover-'));
try {
  const exe = path.join(dir, 'cover.exe');
  execFileSync(compilerPath(), ['/nologo', '/target:winexe', '/out:' + exe,
    fileURLToPath(new URL('../../agent/window-bounds.cs', import.meta.url)),
    fileURLToPath(new URL('./covered-window.cs', import.meta.url))], { windowsHide: true });
  const run = spawnSync(exe, ['--hold', part, String(Number.parseInt(seconds, 10) || 25)], { windowsHide: true, encoding: 'utf8' });
  process.stdout.write(run.stdout || '');
  process.exitCode = run.status ?? 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
}
