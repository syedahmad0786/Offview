import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { fixtureLog, writeLog, thread, key } from '../coding-fixture.mjs';
import { makeLongFixture, START } from '../../perf/long-fixture.mjs';
import { holdTabs } from './held-tabs.mjs';
import { blurOn } from './blur-on.mjs';

if (process.platform === 'win32') process.exit(0);
const run = promisify(execFile);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'offview-code-'));
const profile = path.join(tmp, 'profile'), extension = path.resolve('extension');
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'agent'), OFFVIEW_MEDIA_DIR: path.join(tmp, 'media'),
  CODEX_HOME: path.join(tmp, '.codex'), CODEX_THREAD_ID: thread, CLAUDE_CODE_SESSION_ID: '', CLAUDECODE: '', OFFVIEW_AGENT: '' };
const cli = async (...args) => JSON.parse((await run(process.execPath, ['agent/offview.mjs', '--session-key', key, ...args], { env, timeout: 120000 })).stdout);
const typed = 'Zebra-Quartz-7719';
const email = 'fixture@example.org';
function patch(start, extra = []) {
  const rows = fixtureLog('codex', start, { cli: true });
  const timestamp = new Date(start.startedAt + 95).toISOString();
  const id = 'call_synthetic_change';
  const test = [`check("<em>example</em>", "${email}", "${typed}")`, ...extra];
  const input = `*** Begin Patch
*** Update File: orbit.js
@@
-before()
+after()
*** Add File: test.js
${test.map(t => '+' + t).join('\n')}
*** Add File: .env
+OMIT-SENSITIVE
*** End Patch`;
  const changes = {
    'orbit.js': { type: 'update', unified_diff: '@@ -1 +1 @@\n-before()\n+after()\n', move_path: null },
    'test.js': { type: 'add', content: test.join('\n') + '\n' },
    '.env': { type: 'add', content: 'OMIT-SENSITIVE\n' },
  };
  rows.push({ timestamp, type: 'response_item', payload: { type: 'custom_tool_call', status: 'completed', name: 'apply_patch', input, call_id: id } },
    { timestamp, type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange', id, status: 'completed', changes } } });
  return rows.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

await mkdir(profile);
await run(process.execPath, ['agent/install.mjs', '--profile-dir', profile], { env });
const ctx = await chromium.launchPersistentContext(profile, { headless: true, executablePath: chromium.executablePath(), env,
  viewport: { width: 1280, height: 800 }, args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension] });
const server = http.createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<input><button>Done</button>'));
const errors = [];
ctx.on('page', p => p.on('pageerror', e => errors.push(e.message)));
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = p => new URL('/' + p, worker.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(url('settings.html#agent'));
  await settings.waitForSelector('#agent-on');
  await blurOn(settings);
  await settings.evaluate(async () => {
    const { writeRecords } = await import('/safe/files.js');
    const { encodeRecord } = await import('/core/safe-format.js');
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('settings-v1', { create: true });
    const v = { enabled: false, claudeChat: false, codexChat: true };
    await writeRecords(dir, 'consent.abx', [encodeRecord({ t: 'consent', v, w: Date.now() }), encodeRecord({ t: 'end', n: 1 })]);
  });
  await settings.click('label[for="agent-on"]');
  await settings.locator('#agent-bridge', { hasText: 'Connected.' }).waitFor();
  const old = await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent' }));
  assert.equal(old.enabled, true);
  assert.equal(old.codexChat, null);
  assert.equal(old.claudeChat, false);
  const task = await ctx.newPage();
  await task.goto(`http://127.0.0.1:${server.address().port}/`);
  const tabId = await settings.evaluate(async u => (await chrome.tabs.query({ url: u }))[0].id, task.url());
  const askUrl = url('aside-permission.html?agent=codex');
  const ask = await ctx.newPage();
  await ask.goto(askUrl);
  await ask.waitForSelector('#allow');
  assert.match(await ask.innerText('main'), /code changes with nearby lines/);
  await ask.click('#allow');
  await settings.waitForFunction(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' })).codexChat === true);
  const start = await cli('start');
  await holdTabs(worker, key, tabId);
  await task.bringToFront();
  await task.fill('input', typed);
  await task.click('button');
  await settings.waitForFunction(async id => {
    const { get, openDB } = await import('/db.js');
    return (await get(await openDB(), 'sessions', id)).typed?.h?.length;
  }, start.sessionId, { timeout: 12000 });
  const read = id => settings.evaluate(async id => {
    const { openDB, getAllBySession } = await import('/db.js');
    return (await getAllBySession(await openDB(), 'steps', id)).filter(m => m.change);
  }, id);
  await writeLog(env, 'codex', patch(start));
  const { walkthrough } = await cli('stop', '--export', 'walkthrough');
  assert.equal(walkthrough.status, 'done');
  const guide = await readFile(walkthrough.sop.path, 'utf8');
  assert.match(guide, /## Code changes[\s\S]*after\(\)[\s\S]*test.js[\s\S]*Contents withheld/);
  assert.doesNotMatch(guide, /fixture@example|OMIT|Zebra|\.env/);
  const stored = await read(start.sessionId);
  assert.equal(stored.length, 3);
  assert.ok(stored.every(m => m.ts === start.startedAt + 95));
  assert.doesNotMatch(JSON.stringify(stored), /Zebra|OMIT|\.env|call_synthetic|Begin Patch/);
  assert.match(JSON.stringify(stored), /\[typed\]/);
  assert.equal(stored[2].change.hidden, 'sensitive');
  const page = await ctx.newPage();
  await page.goto(url('viewer.html?session=' + start.sessionId));
  await page.waitForSelector('#insTabTrace');
  await page.click('#insTabTrace');
  await page.click('#insTrace [data-view="changes"]');
  const edits = page.locator('#insTrace [data-change]'), stage = page.locator('.code-view');
  assert.equal(await edits.count(), 3);
  for (const width of [1280, 1024]) {
    await page.setViewportSize({ width, height: 800 });
    for (const [i, name] of ['orbit.js', 'test.js', 'Sensitive file'].entries()) {
      await edits.nth(i).click();
      await page.waitForFunction(s => document.querySelector('.code-top strong')?.textContent === s, name);
      assert.ok(await stage.isVisible());
      assert.equal(await page.evaluate(() => window.__abx.T), start.startedAt + 95);
      assert.equal(await edits.nth(i).getAttribute('aria-current'), 'time');
      assert.equal(await page.locator('#conv .cur .cv-file').textContent().then(t => t.trim()), name);
      assert.doesNotMatch(await stage.innerHTML(), /Zebra|OMIT|fixture@example|<em>/);
      if (i === 0) assert.match(await stage.innerText(), /Before[\s\S]*before\(\)[\s\S]*After[\s\S]*after\(\)/);
      if (i === 1) assert.match(await stage.innerText(), /<em>example<\/em>/);
      if (i === 2) assert.match(await stage.innerText(), /Contents withheld/);
    }
  }
  await page.locator('.cv-file').first().click();
  await page.waitForFunction(() => document.querySelector('.code-top strong')?.textContent === 'orbit.js', null, { timeout: 3000 });
  assert.match(await stage.innerText(), /orbit.js/);
  await page.click('#insTrace [data-view="activity"]');
  await page.locator('#insTrace [data-step]', { hasText: 'test.js' }).click();
  await page.waitForFunction(() => document.querySelector('.code-top strong')?.textContent === 'test.js', null, { timeout: 3000 });
  assert.match(await stage.innerText(), /test.js/);
  assert.match(await page.locator('#insTrace [aria-current="time"]').innerText(), /test.js/);
  for (const button of ['#codeMask', '#convMask']) {
    const toggle = async () => {
      await Promise.all([page.waitForEvent('load'), page.click(button)]);
      await page.waitForSelector('#insTabTrace');
    };
    await toggle();
    assert.equal(await page.locator('.change-row,.cv-file,.code-view').count(), 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /after\(\)|test.js|orbit.js/);
    assert.equal(await page.isVisible('#codeMask'), button === '#codeMask');
    if (button === '#codeMask') assert.match(await page.innerText('#convList'), /Compare the recorded planet counts/);
    await toggle();
    assert.equal(await page.locator('.cv-file').count(), 3);
  }
  await page.close();
  await task.close();
  const long = makeLongFixture({ tabs: 1, hours: 0.5, batchMs: 60000 });
  const at = START + 6 * 60000 + 95;
  long.steps = stored.map(({ role, text, src, task, intent, change, trace }) => ({
    kind: 'chat', tabId: 0, role, text, src, task, intent, change, trace, ts: at,
  }));
  const id = await settings.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js');
    return importDump(await openDB(), dump);
  }, long);
  const indexed = await ctx.newPage();
  await indexed.goto(url('viewer.html?session=' + id));
  await indexed.waitForSelector('.cv-file');
  assert.ok(await indexed.evaluate(t => window.__abx.replay.range.to < t, at));
  await indexed.locator('.cv-file').first().click();
  await indexed.waitForFunction(t => {
    const { T, replay } = window.__abx;
    return T === t && replay.range.from <= t && replay.range.to > t && !replay.pending;
  }, at);
  await indexed.waitForSelector('.code-view');
  assert.equal(await indexed.innerText('.code-top strong'), 'orbit.js');
  assert.match(await indexed.innerText('#insTrace [aria-current="time"]'), /orbit.js/);
  await indexed.close();
  await settings.click('label[for="opt-hideCode"]');
  await settings.waitForSelector('#opt-hideCode:checked');
  await settings.reload();
  await settings.waitForSelector('#opt-hideCode:checked');
  const strict = await cli('start', '--strict');
  await writeLog(env, 'codex', patch(strict, Array.from({ length: 40 }, (_, i) => `check(${i});`)));
  await settings.waitForTimeout(300);
  assert.ok(!ctx.pages().some(p => p.url() === askUrl));
  const stop = await cli('stop', '--export', 'walkthrough');
  assert.equal(stop.walkthrough.status, 'done');
  const masked = await readFile(stop.walkthrough.sop.path, 'utf8');
  assert.match(masked, /Compare the recorded planet counts/);
  assert.doesNotMatch(masked, /Code changes|after\(\)|test.js|orbit.js/);
  const scrubbed = await read(strict.sessionId);
  assert.equal(scrubbed.length, 3);
  assert.doesNotMatch(JSON.stringify(scrubbed), /fixture@example|OMIT/);
  const hidden = await ctx.newPage();
  await hidden.goto(url('viewer.html?session=' + strict.sessionId));
  await hidden.waitForSelector('#codeMask[aria-pressed="true"]');
  assert.equal(await hidden.locator('.cv-file,.change-row').count(), 0);
  await Promise.all([hidden.waitForEvent('load'), hidden.click('#codeMask')]);
  await hidden.waitForSelector('.cv-file');
  assert.equal(await hidden.locator('.cv-file').count(), 3);
  await hidden.locator('.cv-file').nth(1).click();
  await hidden.waitForSelector('.code-view');
  const feed = hidden.locator('.aside-page .cr-feed');
  await hidden.waitForTimeout(150);
  assert.equal(await feed.evaluate(el => el.scrollTop), 0);
  await feed.evaluate(el => { el.scrollTop = 120; });
  await hidden.waitForTimeout(150);
  assert.equal(await feed.evaluate(el => el.scrollTop), 120);
  assert.deepEqual(errors, []);
  console.log('Refresh once, same-clock jumps, typed scrub, Strict, blur, two visibility choices and undo passed.');
} finally {
  await ctx.close();
  server.close();
  await rm(tmp, { recursive: true, force: true });
}
