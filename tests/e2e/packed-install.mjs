// The whole path from the packed file, on a clean account with no display and no repository: npx install --yes, a new
// shell, then start, work, chat, stop, read, export. Ends with the one line that hands Offview to any other agent.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

if (process.platform === 'win32') { console.log('Not run on Windows: it changes the real account.'); process.exit(0); }
const root = fileURLToPath(new URL('../../', import.meta.url));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovp-')));
const home = path.join(tmp, 'home'), cache = path.join(tmp, 'npm'), work = path.join(tmp, 'work');
for (const d of [home, work, path.join(home, '.claude'), path.join(home, '.codex'), path.join(home, '.aside', 'u', '0')]) fs.mkdirSync(d, { recursive: true });
const keep = ['TERM', 'LANG', 'USER', 'LOGNAME', 'OFFVIEW_CHROME_FOR_TESTING'];
const env = { ...Object.fromEntries(keep.filter(k => process.env[k]).map(k => [k, process.env[k]])), HOME: home, SHELL: '/bin/bash',
  PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'), npm_config_cache: cache, npm_config_update_notifier: 'false', npm_config_audit: 'false' };
const npm = path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin');
const file = path.join(tmp, execFileSync(process.execPath, [path.join(npm, 'npm-cli.js'), 'pack', '--silent', '--ignore-scripts', '--pack-destination', tmp],
  { cwd: root, encoding: 'utf8', env }).trim());
const shell = (command, extra = {}, input) => spawnSync('/bin/bash', ['-lc', command], { cwd: work, env: { ...env, ...extra }, encoding: 'utf8', timeout: 240000, input });
const browser = process.env.OFFVIEW_TEST_BROWSER;
let server, tabs;
try {
  const installed = spawnSync(process.execPath, [path.join(npm, 'npx-cli.js'), '--offline', '--yes', './' + path.basename(file), 'install', '--yes'], { cwd: tmp, env, encoding: 'utf8', timeout: 180000 });
  assert.equal(installed.status, 0, installed.stderr);
  fs.rmSync(cache, { recursive: true, force: true });
  fs.rmSync(file);
  assert.ok(!installed.stdout.includes(root), 'nothing points at the repository');
  assert.doesNotMatch(installed.stdout, /comes first on PATH/, 'npx’s own temporary folder is not another offview');
  const line = installed.stdout.split('\n').find(l => l.includes('Record this task with Offview'));
  const skill = /First read "([^"]+)"/.exec(line)[1];
  for (const copy of [path.join(home, '.claude/skills/offview/SKILL.md'), path.join(home, '.agents/skills/offview/SKILL.md')]) {
    assert.equal(fs.readFileSync(copy, 'utf8'), fs.readFileSync(skill, 'utf8'));
  }
  assert.ok(fs.existsSync(path.join(home, '.aside/u/0/skills/user/offview-record-this/SKILL.md')));
  assert.match(shell('offview help').stdout, /^Usage: offview/);
  console.log('Installed from the packed file; the package and its cache are gone; a new shell finds offview; three agents have the skill.');

  server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<title>Parts</title><h1>Parts</h1><button onclick="this.textContent=\'Ordered\'">Order</button>'); }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  let token = {};
  const offview = (command, ok = true) => {
    const r = shell('offview ' + command, token);
    const out = JSON.parse(r.stdout);
    if (ok) assert.equal(r.status, 0, command + ': ' + r.stdout);
    return out;
  };
  const start = offview('start "Order parts"' + (browser ? ` --browser '${browser}'` : ''));
  assert.equal(start.browser, 'agent');
  token = { OFFVIEW_TASK_TOKEN: start.token };
  offview('say "Please order the parts" --role person --kind instruction');
  tabs = await chromium.connectOverCDP(start.address);
  const page = tabs.contexts()[0].pages()[0];
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForTimeout(2000);
  await page.click('button');
  await page.waitForTimeout(2000);
  offview('say "The parts are ordered" --kind result');
  assert.ok(!JSON.stringify(offview('status')).includes(start.address));
  await tabs.close();
  const stop = offview('stop ' + start.id);
  assert.equal(stop.state, 'saved');
  const shown = offview('show ' + start.id);
  assert.equal(shown.recording.name, 'Order parts');
  assert.ok(shown.steps.some(s => s.kind === 'click'));
  assert.deepEqual(shown.steps.filter(s => s.kind === 'chat').map(s => s.text), ['Please order the parts', 'The parts are ordered']);
  token = { OFFVIEW_TASK_TOKEN: 'another task' };
  assert.equal(offview('show --list').hidden, 1);
  assert.equal(offview('show ' + start.id, false).error.code, 'not_found');
  token = { OFFVIEW_TASK_TOKEN: start.token };
  for (const as of ['guide', 'skill', 'html', 'walkthrough', 'tabs', 'file']) {
    const { jobId } = offview(`export ${start.id} --as ${as}`);
    const job = offview(`job ${jobId} --wait`);
    assert.equal(job.state, 'done', JSON.stringify(job));
    for (const f of job.result.files) assert.equal(fs.statSync(f.path).size, f.bytes);
  }
  console.log('Started, recorded a click and both sides of the chat, saved, read back and exported from separate shells.');
  assert.equal(shell('offview uninstall').status, 0);
  assert.notEqual(shell('offview help').status, 0);
  assert.equal(fs.existsSync(path.join(home, '.claude/skills/offview')), false);
  console.log('Uninstall removed the command and the skills.');
} finally {
  await tabs?.close().catch(() => {});
  server?.close();
  server?.closeAllConnections();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
