import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { traceFixture } from '../trace-fixture.mjs';
import { writeLog, thread, key, startId } from '../coding-fixture.mjs';
import { poll } from './agent-video-browser.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';

if (process.platform === 'win32') process.exit(0);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'ov-skill-'));
const out = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (out) await mkdir(out, { recursive: true });
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'bridge'), OFFVIEW_EXPORT_DIR: path.join(tmp, 'Offview exports'),
  CODEX_HOME: path.join(tmp, '.codex'), OFFVIEW_AGENT: '' };
const profile = path.join(tmp, 'browser');
const node = (args, input) => execFileSync(process.execPath, args, { input, encoding: 'utf8', timeout: 60000, env, stdio: 'pipe' });
node(['agent/install.mjs', '--profile-dir', profile]);
const ext = path.resolve('extension');
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, env, viewport: { width: 1512, height: 960 },
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--host-resolver-rules=MAP * ~NOTFOUND'],
});
const errors = [];
ctx.on('page', p => p.on('pageerror', e => errors.push(e.message)));
const url = p => `chrome-extension://${EXTENSION_ID}/${p}`;
const shot = async (page, label) => {
  if (!out) return;
  await page.mouse.move(645, 814);
  await delay(400);
  await page.screenshot({ path: path.join(out, label + '.png') });
};
function mcp(cmd, args = {}) {
  const input = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex-mcp-client', version: '1' } } },
    { id: 2, method: 'tools/call', params: { name: 'offview_' + cmd, arguments: { sessionKey: key, ...args },
      _meta: { threadId: thread, callId: cmd === 'start' ? startId : cmd } } },
  ].map(x => JSON.stringify({ jsonrpc: '2.0', ...x })).join('\n') + '\n';
  const result = node(['agent/mcp.mjs'], input).trim().split('\n').map(x => JSON.parse(x)).find(r => r.id === 2)?.result;
  assert.ok(result && !result.isError, result?.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

function codingLog(start) {
  const rows = [];
  const row = (ms, type, payload) => rows.push({ timestamp: new Date(start.startedAt + ms).toISOString(), type, payload });
  const call = (ms, call_id, name, args, namespace) => row(ms, 'response_item', { type: 'function_call', name, arguments: JSON.stringify(args), call_id, namespace });
  const result = (ms, call_id, output) => row(ms, 'response_item', { type: 'function_call_output', call_id, output });
  row(-2000, 'session_meta', { id: thread });
  row(-500, 'event_msg', { type: 'user_message', message: 'Verify the invoice total calculation with the local tests.' });
  call(-10, startId, 'offview_start', { sessionKey: key }, 'mcp__offview');
  result(5, startId, JSON.stringify(start));
  call(20, 'read', 'exec_command', { cmd: 'cat src/total.mjs' });
  row(30, 'event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: 'read',
    parsed_cmd: [{ type: 'read', name: 'total.mjs', path: 'src/total.mjs' }] } });
  result(40, 'read', 'OMIT-FILE-CONTENTS');
  call(50, 'run', 'exec_command', { cmd: 'node --test test/old.mjs' });
  result(60, 'run', 'Error: no such test');
  call(70, 'retry', 'exec_command', { cmd: 'node --test --test-isolation=none' });
  result(80, 'retry', '1 test passed. No failures.');
  row(100, 'response_item', { type: 'message', role: 'assistant', phase: 'final_answer',
    content: [{ type: 'output_text', text: 'The invoice total matches the expected sum.' }] });
  return rows;
}

async function exportFromStudio(id, label) {
  const page = await ctx.newPage();
  await page.goto(url('viewer.html?session=' + id));
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  if (label === 'Sky-Atlas') await page.getByRole('option', { name: /Show moons.+0:12/ }).click();
  await page.click('#export');
  const button = page.getByRole('button', { name: 'Export skill' });
  await button.waitFor();
  const header = page.locator('#insExport .ipx-head');
  assert.ok(await header.evaluate(el => el.scrollWidth <= el.clientWidth && el.querySelector('[data-close]').getBoundingClientRect().right <= innerWidth));
  await shot(page, label + '-export');
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Skill saved' });
  await dialog.waitFor({ timeout: 18000 });
  assert.equal(await dialog.locator('[data-prompt]').isVisible(), false);
  const folder = await dialog.locator('.mono').innerText();
  assert.equal(path.dirname(folder), env.OFFVIEW_EXPORT_DIR);
  const markdown = await readFile(path.join(folder, 'SKILL.md'), 'utf8');
  assert.ok(markdown.startsWith(`---\nname: ${path.basename(folder)}\ndescription: "`));
  assert.equal(await dialog.locator('pre').textContent(), markdown);
  if (out) {
    const copy = path.join(out, label, path.basename(folder));
    await mkdir(copy, { recursive: true });
    await writeFile(path.join(copy, 'SKILL.md'), markdown);
  }
  await shot(page, label + '-saved');
  await dialog.getByText('Edit with AI').click();
  assert.equal(await dialog.locator('[data-done]').isVisible(), false);
  const copy = dialog.getByRole('button', { name: 'Copy prompt' });
  assert.equal(await copy.isDisabled(), true);
  await dialog.getByRole('checkbox').check();
  assert.equal(await copy.isEnabled(), true);
  await shot(page, label + '-edit');
  await page.evaluate(() => Object.defineProperty(navigator.clipboard, 'writeText', { value: async text => { window.skillPrompt = text; } }));
  await copy.click();
  await dialog.waitFor({ state: 'detached' });
  assert.ok((await page.evaluate(() => window.skillPrompt)).endsWith(markdown));
  await page.close();
  return { folder, markdown };
}

try {
  const settings = await ctx.newPage();
  await settings.goto(url('settings.html#agent'));
  await settings.waitForSelector('#agent-on');
  await settings.evaluate(async dump => {
    const { importDump, openDB } = await import('/db.js');
    await importDump(await openDB(), dump);
  }, traceFixture());
  const sky = await exportFromStudio('sky-trace', 'Sky-Atlas');
  assert.match(sky.markdown, /sky-atlas\/SKILL.md[\s\S]*Click Show moons[\s\S]*moons of Mars and Venus[\s\S]*echo 2/);
  assert.doesNotMatch(sky.markdown, /source conventions|abcdef123|not-a-source/);
  assert.equal(await settings.locator('#agent-on').isChecked(), false);
  await settings.click('label[for="agent-on"]');
  await poll(() => settings.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'native connection');
  const cli = JSON.parse(node(['agent/offview.mjs', 'skill', 'sky-trace']));
  assert.equal(cli.folder, sky.folder);
  console.log('Sky Atlas: one Studio click with Agent control off, CLI exported identical folder.', cli.name, cli.steps, 'steps');
  const allow = ctx.waitForEvent('page', { predicate: p => p.url() === url('aside-permission.html?agent=codex') });
  const start = mcp('start');
  await (await allow).click('#allow');
  await poll(() => settings.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' })).codexChat === true), 'Codex permission');
  await writeLog(env, 'codex', codingLog(start));
  await delay(550);
  mcp('stop');
  const agent = mcp('skill', { id: start.sessionId });
  const coding = await exportFromStudio(start.sessionId, 'Codex');
  assert.equal(coding.folder, agent.folder);
  assert.match(coding.markdown, /Verify the invoice total[\s\S]*src\/total\.mjs[\s\S]*cat \[local file\][\s\S]*Command: `node --test --test-isolation=none`[\s\S]*1 test passed[\s\S]*Pitfalls/);
  assert.doesNotMatch(coding.markdown, /OMIT|old\.mjs|my-synthetic-task/);
  console.log('Codex: no-tab fixture recording, matching MCP and Studio skills, failure omitted from route.', agent.name, agent.steps, 'steps');
  assert.deepEqual(errors, []);
} finally {
  await ctx.close();
  await rm(tmp, { recursive: true, force: true });
}
