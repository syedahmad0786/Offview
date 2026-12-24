import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { EXTENSION_ID, HOST_NAME } from '../../extension/agent/protocol.js';
import { BROWSERS, findBrowsers } from '../../agent/install-browsers.mjs';
import { registry } from '../../agent/winacl.mjs';
import { poll } from './agent-video-browser.mjs';
import { inSkill } from './aside-addresses.mjs';
import { holdTabs } from './held-tabs.mjs';

const win = process.platform === 'win32';
if (win) assert.ok(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
  'This test writes real HKCU host registrations; only run on disposable GitHub-hosted Windows runners.');
const root = fileURLToPath(new URL('../../', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov test-'));
const home = path.join(tmp, 'Test Home'), profile = path.join(tmp, 'Profile'), dir = path.join(home, 'Offview Bridge');
const cache = path.join(tmp, 'npm');
const env = {
  ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, CODEX_HOME: path.join(home, '.codex'),
  ...(win && { APPDATA: path.join(home, 'AppData', 'Roaming') }),
  OFFVIEW_EXPORT_DIR: path.join(fs.realpathSync.native(tmp), 'Offview exports'),
  OFFVIEW_AGENT_DIR: dir, npm_config_cache: cache, npm_config_update_notifier: 'false', npm_config_audit: 'false',
};
const npm = path.join(path.dirname(process.execPath), win ? '' : '../lib', 'node_modules/npm/bin');
const run = (exec, args, options) => execFileSync(exec, args, { env, cwd: tmp, encoding: 'utf8', windowsHide: true,
  timeout: 120000, stdio: ['pipe', 'pipe', 'pipe'], ...options });
const registryKeys = win ? new Set(findBrowsers({ names: BROWSERS }).flatMap(b => b.targets.map(t => t.key))) : [];
const noRegistrations = (keys = registryKeys) => {
  for (const key of keys) assert.throws(() => registry(['query', key]), { status: 1 }, 'Expected no key: ' + key);
};

function mcp(entry, name, args) {
  const initialize = { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'install-smoke', version: '1' } } };
  const call = { id: 2, method: 'tools/call', params: { name, arguments: args } };
  const input = [initialize, { method: 'notifications/initialized' }, call].map(m => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n').join('');
  const output = run(entry.command, entry.args, { env: { ...env, OFFVIEW_AGENT_DIR: path.join(tmp, 'wrong'), ...entry.env }, input });
  const result = output.trim().split('\n').map(s => JSON.parse(s)).find(r => r.id === 2);
  assert.ok(result?.result && !result.result.isError, JSON.stringify(result));
  return JSON.parse(result.result.content[0].text);
}

let context, info;
try {
  fs.mkdirSync(home);
  if (win) {
    fs.mkdirSync(env.APPDATA, { recursive: true });
    fs.writeFileSync(path.join(env.APPDATA, 'existing.txt'), 'Unrelated user data');
  }
  noRegistrations();
  const source = process.argv.includes('--git')
    ? 'git+' + pathToFileURL(root).href + '#' + run('git', ['rev-parse', 'HEAD'], { cwd: root }).trim()
    : './' + run(process.execPath, [path.join(npm, 'npm-cli.js'), 'pack', '--silent', '--ignore-scripts', '--pack-destination', tmp], { cwd: root }).trim();
  const before = fs.readdirSync(home, { recursive: true }).sort();
  const selection = win ? ['--browsers', BROWSERS.join(',')] : ['--profile-dir', profile];
  const install = () => run(process.execPath, [path.join(npm, 'npx-cli.js'), '--offline', '--yes', source, 'install', ...selection, '--agents', 'all']);
  const output = install();
  assert.match(output, /Undo: .*uninstall/);
  info = JSON.parse(fs.readFileSync(path.join(dir, 'install.json')));
  for (const record of info.setup.registry) assert.equal(record.missing[0], record.key.slice(5));
  assert.ok(output.includes(info.extension));
  assert.ok(info.host.startsWith(dir + path.sep));
  const portable = path.join(dir, 'runtime', 'agent', 'skills', 'offview', 'SKILL.md');
  const portableText = fs.readFileSync(portable, 'utf8');
  assert.ok(output.includes(portable));
  assert.match(portableText, /^offview start "Short task name" --private /m);
  assert.match(portableText, /^offview stop ID$/m);
  assert.match(portableText, /offview show ID --no-steps/);
  for (const file of [path.join(home, 'skills'), path.join(home, '.agents', 'skills')]) {
    assert.equal(fs.readFileSync(path.join(file, 'offview', 'SKILL.md'), 'utf8'), portableText);
  }
  const aside = fs.readFileSync(path.join(home, '.aside', 'u', '0', 'skills', 'user', 'offview-record-this', 'SKILL.md'), 'utf8');
  assert.equal(aside, fs.readFileSync(new URL('../../agent/skills/offview/aside.md', import.meta.url), 'utf8'));
  assert.match(aside, /export=none'[\s\S]*If the person asked for a video too, use `export=walkthrough&presentation=plain`[\s\S]*`saved` true/);
  assert.doesNotMatch(install(), /Backup: /);
  fs.rmSync(cache, { recursive: true, force: true, maxRetries: 5 });
  console.log('npx installed outside its cache; removed the cache before starting Chromium.');
  if (win) console.log(output.match(/Window helper:.*/)?.[0]);
  const launch = () => chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true,
    args: ['--disable-extensions-except=' + info.extension, '--load-extension=' + info.extension, '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  context = await launch();
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  assert.equal(new URL(worker.url()).host, EXTENSION_ID);
  const reference = await context.newPage();
  await reference.goto(`chrome-extension://${EXTENSION_ID}/agent.html`);
  const summary = await reference.locator('#ref td:first-child').filter({ hasText: /^stop$/ }).evaluate(td => td.nextElementSibling.textContent);
  const { toolList } = await import(pathToFileURL(info.mcp).href);
  assert.equal(toolList().find(t => t.name === 'offview_stop').description, summary);
  assert.match(summary, /save without export[\s\S]*recording\.get[\s\S]*export\.walkthrough only if explicitly requested/i);
  await reference.close();
  console.log('Installed browser and MCP Stop help agree with the save-first skill and explicit walkthrough option.');
  const page = await context.newPage();
  await page.route('https://installer.example/**', route => route.fulfill({ contentType: 'text/html', body: '<title>Local checklist</title><button>Done</button>' }));
  await page.goto('https://installer.example/checklist');
  let settings = await context.newPage();
  await settings.goto(`chrome-extension://${EXTENSION_ID}/settings.html#agent`);
  assert.equal(await settings.locator('#agent-on').isChecked(), false);
  const bridgeState = () => settings.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state);
  await settings.click('label[for="agent-on"]');
  await poll(async () => await bridgeState() === 'connected', 'native host hello', 90000);
  const doctor = JSON.parse(run(process.execPath, [info.cli, 'doctor', '--timeout', '60']));
  assert.equal(doctor.ok, true);
  const checked = doctor.checks.filter(c => c.ok).map(c => c.name);
  for (const name of win ? BROWSERS : ['chromium']) assert.ok(checked.includes('registered: ' + name));
  for (const name of ['claude', 'codex', 'cursor', 'aside']) assert.ok(checked.includes('agent: ' + name));
  for (const name of ['claude', 'codex']) assert.ok(checked.includes(`skill: ${name} / offview`));
  console.log('Doctor passed:', checked.join(', '));
  const cursor = JSON.parse(fs.readFileSync(path.join(home, '.cursor', 'mcp.json'))).mcpServers.offview;
  for (const agent of ['claude', 'codex']) {
    const { launch } = info.setup.files.find(f => f.agent === agent);
    assert.equal(mcp(launch, 'offview_status', {}).recording, false);
  }
  console.log('Both managed coding-client entries launch the private MCP server; no recording starts on connect.');
  const tabId = await settings.evaluate(async () => (await chrome.tabs.query({ url: 'https://installer.example/*' }))[0].id);
  const sessionKey = 'install-e2e';
  const start = mcp(cursor, 'offview_start', { sessionKey });
  await holdTabs(worker, sessionKey, tabId);
  assert.equal(start.recording, true);
  assert.equal(start.startedBy.agent, 'install-smoke');
  assert.equal(await settings.evaluate(() => chrome.action.getBadgeText({})), 'AI');
  mcp(cursor, 'offview_say', { role: 'person', kind: 'instruction', text: 'Complete the local checklist.', sessionKey });
  await page.click('button');
  const stop = mcp(cursor, 'offview_stop', { id: start.sessionId, sessionKey, export: { video: false, sop: false } });
  assert.equal(stop.recording, false);
  assert.equal(stop.walkthrough, undefined);
  assert.equal(stop.recordingSummary.capturedTabs, 1);
  console.log('Installed Cursor MCP entry started and stopped a real recording in Chromium, ID ' + EXTENSION_ID);
  const skill = mcp(cursor, 'offview_skill', { id: start.sessionId, sessionKey });
  assert.equal(skill.file, path.join(env.OFFVIEW_EXPORT_DIR, skill.name, 'SKILL.md'));
  assert.match(fs.readFileSync(skill.file, 'utf8'), /Complete the local checklist/);
  console.log('The installed MCP client exported a redacted skill folder.');
  const command = async cmd => {
    const address = inSkill(cmd);
    const p = await context.newPage();
    await p.goto(address.replace('KEY', 'local-task').replace('&asideTask=TASK', ''));
    await p.waitForFunction(() => window.offviewResult);
    const reply = await p.evaluate(() => window.offviewResult);
    await p.close();
    assert.ok(reply.ok, reply.error?.code);
    return reply.result;
  };
  let storedId = '';
  storedId = (await command('start')).sessionId;
  await holdTabs(worker, 'local-task', tabId);
  await page.click('button');
  const saved = await command('stop');
  assert.equal(saved.sessionId, storedId);
  assert.equal(saved.walkthrough, undefined);
  assert.deepEqual(saved.export, { video: false, sop: false });
  await context.close();
  context = null;
  await delay(1000);
  context = await launch();
  settings = await context.newPage();
  await settings.goto(`chrome-extension://${EXTENSION_ID}/settings.html#agent`);
  await poll(async () => await bridgeState() === 'connected', 'same profile reconnect', 90000);
  const again = await context.newPage();
  await again.goto(`chrome-extension://${EXTENSION_ID}/agent.html?cmd=recording.get&key=local-task&agent=aside&steps=false&id=${storedId}`);
  await again.waitForFunction(() => window.offviewResult);
  const reopened = (await again.evaluate(() => window.offviewResult)).result;
  assert.equal(reopened.recording.id, storedId);
  assert.equal(reopened.recording.recording, false);
  assert.ok(reopened.recording.endedAt > 0 && reopened.recording.interactions > 0);
  const readBack = mcp(cursor, 'offview_get', { id: start.sessionId, sessionKey });
  assert.ok(readBack.recording.endedAt > 0 && readBack.recording.interactions > 0);
  assert.equal(readBack.recording.id, start.sessionId);
  assert.equal(mcp(cursor, 'offview_status', { sessionKey }).recording, false);
  console.log('After browser restart, both the installed Aside skill URLs and the MCP client reopened their own saved recording.');
  await settings.click('label[for="agent-on"]');
  await poll(async () => await bridgeState() === 'off', 'native host disconnect');
  await context.close();
  context = null;
  await delay(1000);
  run(process.execPath, [info.cli, 'uninstall', '--dir', dir]);
  noRegistrations();
  noRegistrations(new Set(info.setup.registry.flatMap(r => r.missing.map(key => 'HKCU\\' + key))));
  assert.equal(fs.existsSync(path.join(profile, 'NativeMessagingHosts', HOST_NAME + '.json')), false);
  assert.deepEqual(fs.readdirSync(home, { recursive: true }).sort(), before);
  if (win) assert.equal(fs.readFileSync(path.join(env.APPDATA, 'existing.txt'), 'utf8'), 'Unrelated user data');
  console.log('Uninstall restored the original test home and left no browser registration.');
} finally {
  await context?.close();
  if (info && fs.existsSync(info.cli)) run(process.execPath, [info.cli, 'uninstall', '--dir', dir]);
  fs.rmSync(tmp, { force: true, recursive: true, maxRetries: 5 });
}
