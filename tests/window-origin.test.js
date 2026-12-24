// Native window targeting (agent/window-origin.cs) under mono: the helper serves only the Aside that started its
// bridge, and films only that process's one window at the requested bounds. Chrome, Edge and Aside at equal
// bounds, separate Aside processes, two equal windows, minimize/restore and move/close races. Skipped without mcs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const has = cmd => spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0;
const tools = has('mcs') && has('mono');

test('the helper serves only the calling Aside and only its one window at the bounds', { skip: !tools && 'mcs/mono not installed' }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'window-origin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const exe = path.join(dir, 'origin.exe');
  execFileSync('mcs', ['-langversion:5', '-out:' + exe, fileURLToPath(new URL('../agent/window-origin.cs', import.meta.url)),
    fileURLToPath(new URL('./fixtures/window-origin-test.cs', import.meta.url))], { stdio: 'pipe' });
  const out = Object.fromEntries(execFileSync('mono', [exe], { encoding: 'utf8' }).trim().split('\n').map(l => {
    const [name, code, id] = l.split(' ');
    return [name, [code, Number(id)]];
  }));
  assert.deepEqual(out, {
    aside_via_cmd: ['ok', 14],
    aside_direct: ['ok', 14],
    chrome: ['origin_not_aside', 15],
    edge: ['origin_not_aside', 16],
    reused_pid: ['origin_unknown', 0],
    parent_gone: ['origin_unknown', 0],
    terminal: ['origin_unknown', 0],
    two_cmd: ['origin_not_aside', 17],
    browsers_equal_bounds: ['ok', 300],
    separate_aside_processes: ['ok', 300],
    other_aside_process_only: ['no_match', 0],
    two_equal_windows: ['ambiguous', 0],
    two_equal_windows_pinned: ['ok', 301],
    three_widgets: ['ambiguous', 0],
    three_unknown_pin: ['pin_mismatch', 0],
    three_verified: ['ok', 301],
    pinned_window_moved: ['pin_mismatch', 0],
    minimized: ['no_match', 0],
    restored: ['ok', 300],
    moved_before_lookup: ['no_match', 0],
    closed: ['no_match', 0],
    excluded_kinds: ['ok', 300],
  });
});
