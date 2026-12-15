import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const name = 'offview-sort-invoices';
const skill = (id = name) => `---\nname: ${id}\ndescription: "Sort \\"paid\\" invoices."\n---\n\n# Sort invoices\n\n1. Open the list.\n`;
const read = file => fs.readFileSync(file, 'utf8');

function fixture(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'offview skills-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = (...parts) => path.join(home, ...parts);
  const write = (target, text) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    return target;
  };
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: file('config'), XDG_RUNTIME_DIR: home,
    OFFVIEW_AGENT_DIR: file('agent'), CLAUDE_CONFIG_DIR: '', CODEX_HOME: file('codex config') };
  const cli = fileURLToPath(new URL('../agent/offview.mjs', import.meta.url));
  const guard = new URL('no-network.mjs', import.meta.url).href;
  const run = (...args) => spawnSync(process.execPath, ['--import', guard, cli, ...args], { cwd: home, env, encoding: 'utf8', timeout: 30000 });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const source = write(file('exports', name, 'SKILL.md'), skill());
  return { env, file, ok, run, source, write };
}

test('a skill needs named agents; dry run and incompatible options leave even a detected browser alone', t => {
  const { file, ok, run, source, write } = fixture(t);
  write(file('config', 'chromium', 'Local State'), '{}');
  const args = ['install', '--skill', path.dirname(source)];
  assert.match(ok(...args), /--agents/);
  assert.match(ok(...args, '--agents', 'none'), /Nothing changed/);
  for (const extra of [['--agents', 'all'], ['--agents', 'claude,cursor'], ['--open'], ['--browsers', 'aside'],
    ['--profile-dir', file('profile')], ['--skill', source]]) {
    assert.equal(run(...args, ...extra).status, 1);
  }
  const plan = ok(...args, '--agents', 'claude,codex,aside', '--dry-run');
  assert.match(plan, /Dry run/);
  for (const root of ['.claude', '.agents', '.aside']) assert.ok(plan.includes(file(root)));
  assert.deepEqual(fs.readdirSync(file()).sort(), ['config', 'exports']);
  assert.deepEqual(fs.readdirSync(file('config', 'chromium')), ['Local State']);
});

test('standalone install copies only SKILL.md, checks its bytes and undoes only that name', t => {
  const { env, file, ok, run, source, write } = fixture(t);
  env.CLAUDE_CONFIG_DIR = file('claude config');
  const dir = file('custom agent');
  const aside = file('account 2', 'skills', 'user');
  const recorder = write(path.join(aside, 'offview-record-this', 'SKILL.md'), 'prior recorder');
  const args = ['--dir', dir, '--account-root', file('account 2'), '--agents', 'claude,codex,aside'];
  const output = ok('install', '--skill', source, ...args);
  assert.match(output, /Undo:.*uninstall --skill offview-sort-invoices .*--dir/);
  assert.ok(output.includes(dir));
  const targets = [file('claude config', 'skills'), file('.agents', 'skills'), aside].map(root => path.join(root, name, 'SKILL.md'));
  ok('install', '--skill', path.dirname(source), ...args);
  const backups = () => fs.readdirSync(dir).filter(f => f.endsWith('.bak')).map(f => read(path.join(dir, f))).sort();
  assert.deepEqual(backups(), ['', '', '']);
  for (const target of targets) {
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ['SKILL.md']);
    assert.equal(read(target), skill());
  }
  assert.equal(read(recorder), 'prior recorder');
  assert.deepEqual(fs.readdirSync(file()).sort(), ['.agents', 'account 2', 'claude config', 'custom agent', 'exports']);
  assert.deepEqual(fs.readdirSync(file('claude config')), ['skills']);
  for (const entry of ['install.json', 'token', 'runtime']) assert.ok(!fs.existsSync(path.join(dir, entry)));
  const checks = result => JSON.parse(result).checks.filter(c => c.name.startsWith('skill:'));
  assert.deepEqual(checks(ok('doctor', '--dir', dir)).filter(c => c.ok).map(c => c.detail).sort(), [...targets].sort());
  const undo = ['uninstall', '--skill', name, '--dir', dir];
  assert.match(ok(...undo, '--dry-run'), /Dry run/);
  write(targets[1], 'my edits');
  assert.deepEqual(checks(run('doctor', '--dir', dir).stdout).filter(c => !c.ok).map(c => c.detail), [targets[1]]);
  assert.equal(run(...undo).status, 1);
  assert.equal(run('install', '--skill', source, ...args).status, 1);
  assert.deepEqual(targets.map(read), [skill(), 'my edits', skill()]);
  write(targets[1], skill());
  const updated = skill() + '2. Pick one invoice.\n';
  write(source, updated);
  ok('install', '--skill', source, '--dir', dir, '--agents', 'claude');
  assert.deepEqual(targets.map(read), [updated, skill(), skill()]);
  assert.deepEqual(backups(), ['', '', '', skill()]);
  ok(...undo);
  assert.equal(fs.existsSync(dir), false);
  assert.match(ok(...undo), /Nothing changed/);
  assert.equal(read(recorder), 'prior recorder');
  assert.equal(read(source), updated);
  for (const target of targets) assert.ok(!fs.existsSync(target));
});

test('undoing the first skill before the second still removes only Offview-created ancestors', t => {
  const { file, ok, source, write } = fixture(t);
  fs.mkdirSync(file('.claude'));
  const other = 'offview-another';
  const second = write(file('exports', other, 'SKILL.md'), skill(other));
  for (const input of [source, second]) ok('install', '--skill', input, '--agents', 'claude,codex,aside');
  ok('uninstall', '--skill', name);
  assert.deepEqual(JSON.parse(ok('doctor')).checks.filter(c => c.name.startsWith('skill:')).map(c => c.ok), [true, true, true]);
  ok('uninstall', '--skill', other);
  assert.deepEqual(fs.readdirSync(file()).sort(), ['.claude', 'exports']);
  assert.deepEqual(fs.readdirSync(file('.claude')), []);
});

test('a changed backup aborts undo even if an earlier target has already been restored', t => {
  const { file, ok, run, source, write } = fixture(t);
  ok('install', '--skill', source, '--agents', 'claude,codex');
  const receipt = file('agent', `skill-${name}.json`);
  const state = JSON.parse(read(receipt));
  const backup = state.files[1].backups[0].file;
  write(backup, 'my edit');
  assert.equal(run('uninstall', '--skill', name).status, 1);
  assert.deepEqual(state.files.map(record => read(record.file)), [skill(), skill()]);
  assert.deepEqual(state.files.map(record => read(record.backups[0].file)), ['', 'my edit']);
  assert.deepEqual(JSON.parse(read(receipt)), state);
});

test('a redirected skill folder is neither updated nor removed', { skip: process.platform === 'win32' }, t => {
  const { file, ok, run, source } = fixture(t);
  const args = ['install', '--skill', source, '--agents', 'codex'];
  ok(...args);
  const target = file('.agents', 'skills', name);
  fs.renameSync(target, file('other'));
  fs.symlinkSync(file('other'), target, 'dir');
  assert.equal(run(...args).status, 1);
  assert.equal(run('uninstall', '--skill', name).status, 1);
  assert.equal(read(file('other', 'SKILL.md')), skill());
});

test('only a single, non-executable Offview export with matching folder and metadata can be installed', t => {
  const { file, run, source, write } = fixture(t);
  const reject = input => assert.equal(run('install', '--skill', input, '--agents', 'codex').status, 1);
  for (const id of ['offview-record-this', 'offview--bad', 'offview-Bad', 'offview-bad-', 'offview-' + 'x'.repeat(57), 'custom']) {
    reject(write(file('exports', id, 'SKILL.md'), skill(id)));
    assert.equal(run('uninstall', '--skill', id).status, 1);
  }
  assert.equal(run('uninstall', '--skill', '../' + name).status, 1);
  for (const text of [skill('offview-other'), skill('../other'), skill().replace('description:', 'tools: all\ndescription:'),
    skill().replace(/description: .*/, 'description: ""'), skill().replace(/description: .*/, 'description: not quoted'), '# Plain']) {
    reject(write(source, text));
  }
  write(source, skill());
  const extra = write(file('exports', name, 'script.js'), 'not an export');
  reject(path.dirname(source));
  reject(source);
  reject(extra);
  if (process.platform !== 'win32') {
    fs.unlinkSync(extra);
    fs.chmodSync(source, 0o700);
    reject(source);
    fs.renameSync(source, file('copy'));
    fs.symlinkSync(file('copy'), source);
    reject(source);
  }
  assert.ok(!fs.existsSync(file('agent')));
  assert.ok(!fs.existsSync(file('.agents')));
});

test('a conflicting second target does not replace an unrelated skill or leave the first copy behind', t => {
  const { file, run, source, write } = fixture(t);
  const current = write(file('.agents', 'skills', name, 'SKILL.md'), 'my own skill');
  const result = run('install', '--skill', source, '--agents', 'claude,codex');
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes(current));
  assert.equal(read(current), 'my own skill');
  assert.deepEqual(fs.readdirSync(file()).sort(), ['.agents', 'exports']);
});

test('named undo leaves the other skill and bridge intact; regular uninstall removes all managed copies', { skip: process.platform === 'win32' }, t => {
  const { file, ok, source, write } = fixture(t);
  ok('install', '--profile-dir', file('profile'), '--agents', 'claude,aside');
  const bridge = [file('agent', 'install.json'), file('agent', 'token'), file('.claude.json'),
    file('.aside', 'u', '0', 'skills', 'user', 'offview-record-this', 'SKILL.md')];
  const originals = bridge.map(read);
  const other = 'offview-second';
  const second = write(file('exports', other, 'SKILL.md'), skill(other));
  ok('install', '--skill', source, '--agents', 'aside');
  ok('install', '--skill', second, '--agents', 'claude');
  ok('uninstall', '--skill', name);
  assert.deepEqual(bridge.map(read), originals);
  assert.equal(read(file('.claude', 'skills', other, 'SKILL.md')), skill(other));
  ok('uninstall');
  assert.deepEqual(fs.readdirSync(file()), ['exports']);
});
