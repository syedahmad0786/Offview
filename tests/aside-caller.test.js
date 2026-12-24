// An Aside task never gets a hidden browser: who counts as Aside, and today's start refusing it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { asideCaller, parentPrograms } from '../agent/aside-caller.mjs';
import { configureAgent } from '../agent/install-agents.mjs';
import { removeDir } from './agent-fakes.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-caller-'));
test.after(() => removeDir(tmp));
const home = path.join(tmp, 'with'), without = path.join(tmp, 'without');
fs.mkdirSync(path.join(home, '.aside'), { recursive: true });
fs.mkdirSync(without);
const caller = (programs, agent, h = home) => asideCaller({ agent, env: {}, home: h, programs: () => programs });

test('Aside is known by its name or by a program of its own above the command', () => {
  for (const agent of ['aside', 'Aside', 'aside-mcp']) assert.equal(caller([], agent, without), true, agent);
  for (const program of ['C:\\Users\\a\\AppData\\Local\\Aside\\Application\\Aside.exe', 'C:\\Users\\a\\AppData\\Local\\Aside\\runtime\\node.exe',
    '/Applications/Aside.app/Contents/MacOS/Aside', '/Users/a/.aside/runtime/bin/node', 'Aside.exe', 'aside-daemon.exe', 'AsideWindowsSandboxHelper.exe']) {
    assert.equal(caller(['/bin/zsh', program, 'launchd'], 'claude'), true, program);
  }
});

test('the shell Aside gives its agents is known by its environment, where its parents are hidden', () => {
  for (const name of ['ASIDE_SKILL_RUNTIME', 'ASIDE_SKILL_RUNTIME_TMP']) {
    assert.equal(asideCaller({ agent: 'claude', env: { [name]: '' }, home: without, programs: () => ['pwsh.exe'] }), true, name);
  }
  assert.equal(asideCaller({ env: { ASIDE_CLI_AUTH_PATH: '/x' }, home: without }), false, 'Aside’s command line used by another agent is not Aside');
});

test('other agents are not Aside, wherever they work; unreadable parents matter only where Aside is installed', () => {
  assert.equal(caller(['/bin/bash', '/home/a/aside-tools/node', '/usr/bin/claude', 'C:\\work\\aside\\codex.exe', 'asideways'], 'claude'), false);
  const unreadable = () => { throw new Error('denied'); };
  assert.equal(asideCaller({ env: {}, home, programs: unreadable }), null);
  assert.equal(caller(['C:\\Windows\\System32\\cmd.exe']), null, 'a parent that has exited could have been Aside');
  assert.equal(caller(['cmd.exe', 'C:\\Windows\\explorer.exe']), false);
  assert.equal(asideCaller({ agent: 'claude', env: {}, home, programs: unreadable }), false, 'a given name settles it');
  assert.equal(asideCaller({ env: {}, home: without, programs: () => assert.fail('not looked at') }), false);
});

test('a coding agent’s own session settles a broken chain of parents, and never hides Aside', () => {
  const gap = ['C:\\Program Files\\Git\\usr\\bin\\bash.exe'];   // Git Bash: its parent has already ended
  for (const name of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'GROK_SESSION_ID']) {
    const env = { [name]: 'made-up' };
    assert.equal(asideCaller({ env, home, programs: () => gap }), false, name);
    assert.equal(asideCaller({ env, home, programs: () => [...gap, 'C:\\Users\\a\\AppData\\Local\\Aside\\Application\\Aside.exe'] }), true, name);
    assert.equal(asideCaller({ env: { ...env, ASIDE_SKILL_RUNTIME: '' }, home, programs: () => gap }), true, name);
    assert.equal(asideCaller({ env: { [name]: '' }, home, programs: () => gap }), null, 'an empty value says nothing');
  }
});

test('the programs above a process are read on each system', () => {
  const ps = ' 10 1 /sbin/launchd\n 20 10 /Applications/Aside.app/Contents/MacOS/Aside\n 30 20 /bin/zsh\n 40 1 other\n';
  assert.deepEqual(parentPrograms({ platform: 'darwin', pid: 30, run: () => ps }), ['/bin/zsh', '/Applications/Aside.app/Contents/MacOS/Aside', '/sbin/launchd']);
  const rows = [{ ProcessId: 5, ParentProcessId: 4, Name: 'cmd.exe', ExecutablePath: null }, { ProcessId: 4, ParentProcessId: 5, Name: 'Aside.exe', ExecutablePath: 'C:\\x\\Aside.exe' }];
  assert.deepEqual(parentPrograms({ platform: 'win32', pid: 5, run: () => JSON.stringify(rows) }), ['cmd.exe', 'C:\\x\\Aside.exe'], 'a reused id does not loop');
  assert.throws(() => parentPrograms({ platform: 'linux', pid: 7, run: () => '' }), /could be read/);
  if (process.platform !== 'win32') assert.ok(parentPrograms().length);
});

test('no command for the agent’s own browser runs for an Aside caller, recovery and sign-in included', () => {
  const dir = path.join(tmp, 'agent');
  const start = ['start', 'Task', '--agent-browser'];
  for (const args of [start, [...start, '--profile', 'work'], [...start, '--show'], [...start, '--browser', '/no/such/chrome'],
    ['status', '--agent-browser'], ['stop', '--agent-browser'], ['signin', '--profile', 'work'],
    ['studio'], ['studio', 'some-id'], ['export', 'some-id', '--agent-browser', '--as', 'file', '--out', path.join(tmp, 'out.json')],
    ['job', 'a'.repeat(32)], ['job', 'a'.repeat(32), '--cancel']]) {
    const r = spawnSync(process.execPath, ['agent/offview.mjs', ...args, '--dir', dir], { encoding: 'utf8', env: { ...process.env, OFFVIEW_AGENT: 'aside' } });
    assert.equal(r.status, 1);
    assert.match(JSON.parse(r.stdout).error.message, /Offview does not open another browser for an Aside task/);
  }
  assert.equal(fs.existsSync(dir), false);
});

test('status and stop open no browser when nothing needs recovering', () => {
  const dir = path.join(tmp, 'idle');
  const run = verb => JSON.parse(spawnSync(process.execPath, ['agent/offview.mjs', verb, '--agent-browser', '--dir', dir], { encoding: 'utf8', env: { ...process.env, OFFVIEW_AGENT: 'claude' } }).stdout);
  assert.deepEqual(run('status'), { tasks: [] });
  assert.equal(run('stop').ok, false);
  assert.deepEqual(fs.readdirSync(dir), ['browsers']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'browsers')), [], 'no browser profile and no library was started');
});

test('the text Aside gets never points at another browser', () => {
  const text = configureAgent('aside', '', { command: 'x', args: [] });
  assert.match(text, /agent\.html\?agent=aside&key=/);
  assert.doesNotMatch(text, /--agent-browser|connectOverCDP|offview start|offview signin|OFFVIEW_ADDRESS/);
});
