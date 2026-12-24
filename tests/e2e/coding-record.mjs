import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { fixtureLog, writeLog, thread, key, startId, prompt, lateText, terminalOut } from '../coding-fixture.mjs';

if (process.platform === 'win32') process.exit(0);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'offview-tasks-'));
const out = process.argv[2] ? path.resolve(process.argv[2]) : tmp;
const profile = path.join(tmp, 'profile'), ext = path.resolve('extension');
await mkdir(out, { recursive: true });
await mkdir(profile);
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'agent'), OFFVIEW_MEDIA_DIR: path.join(tmp, 'media'),
  CLAUDE_CONFIG_DIR: path.join(tmp, '.claude'), CODEX_HOME: path.join(tmp, '.codex') };
execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', profile], { env });
const ctx = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, env,
  viewport: { width: 1512, height: 960 }, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
const errors = [];
ctx.on('page', p => p.on('pageerror', e => errors.push(e.message)));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function run(kind, cmd, walkthrough = false) {
  const cli = kind === 'claude';
  const args = cli ? ['agent/offview.mjs', '--session-key', key, cmd, ...(walkthrough ? ['--export', 'walkthrough'] : [])] : ['agent/mcp.mjs'];
  const childEnv = { ...env, OFFVIEW_AGENT: '', ...(cli ? { CLAUDE_CODE_SESSION_ID: thread } : {}) };
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, args, { env: childEnv, timeout: 120000 }, (err, data) => err ? reject(err) : resolve(data));
    if (!cli) child.stdin.end([
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex-mcp-client' } } },
      { id: 2, method: 'tools/call', params: { name: 'offview_' + cmd, arguments: { sessionKey: key, ...(walkthrough && { export: { walkthrough: true } }) },
        _meta: { threadId: thread, callId: cmd === 'start' ? startId : 'stop' } } },
    ].map(x => JSON.stringify({ jsonrpc: '2.0', ...x })).join('\n') + '\n');
  });
  if (cli) return JSON.parse(stdout);
  const tool = stdout.trim().split('\n').map(s => JSON.parse(s)).find(r => r.id === 2)?.result;
  assert.ok(tool && !tool.isError, stdout.slice(-500));
  return JSON.parse(tool.content[0].text);
}

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = p => new URL('/' + p, sw.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(url('settings.html#agent'));
  await settings.click('label[for="agent-on"]');
  await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected');
  const consent = () => settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent' }));
  const rows = id => settings.evaluate(async sid => {
    const { openDB, getAllBySession } = await import('/db.js');
    return (await getAllBySession(await openDB(), 'steps', sid)).filter(r => r.kind === 'chat').sort((a, b) => a.ts - b.ts);
  }, id);
  for (const kind of ['claude', 'codex']) {
    const name = kind === 'claude' ? 'Claude Code' : 'Codex';
    assert.equal((await consent())[kind + 'Chat'], null);
    const first = await run(kind, 'start');
    assert.equal(first.screen, 'off');
    await run(kind, 'stop');
    assert.ok(!ctx.pages().some(p => p.url().includes('aside-permission.html')));
    assert.equal((await consent())[kind + 'Chat'], null);
    assert.deepEqual(await rows(first.sessionId), []);
    const ask = await ctx.newPage();
    await ask.goto(url('aside-permission.html?agent=' + kind));
    await ask.setViewportSize({ width: 490, height: 310 });
    await ask.waitForSelector('#allow');
    assert.match(await ask.innerText('h1'), new RegExp(name));
    await ask.screenshot({ path: path.join(out, kind + '-allow.png') });
    await ask.click('#allow');
    await settings.waitForFunction(async k => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' }))[k + 'Chat'] === true, kind);
    const start = await run(kind, 'start');
    assert.equal(start.reused, false);
    await writeLog(env, kind, fixtureLog(kind, start));
    await sleep(280);
    const stop = await run(kind, 'stop', true);
    assert.equal(stop.sessionId, start.sessionId);
    const chat = await rows(start.sessionId);
    assert.equal(chat[0]?.text, prompt, JSON.stringify({ kind, n: chat.length, start, stop }).slice(0, 700));
    assert.ok(chat.every(c => c.src === kind));
    assert.doesNotMatch(JSON.stringify(chat), /OMIT|call_test_start|my-synthetic-task/);
    const page = await ctx.newPage();
    await page.goto(url('viewer.html?session=' + start.sessionId));
    await page.waitForSelector('#insTabTrace');
    assert.equal(await page.innerText('.tl-lab.chat-row'), name);
    await page.click('#insTabTrace');
    const panel = page.locator('#insTrace');
    assert.match(await panel.innerText(), /table\.txt/);
    await panel.locator('[data-view="sources"]').click();
    await panel.getByRole('button', { name: /atlas\.example\/mars/ }).click();
    assert.equal(await page.evaluate(() => window.__abx.T - window.__abx.model.start), 120);
    assert.equal(await panel.locator('.tr-source').count(), 3);
    await page.screenshot({ path: path.join(out, kind + '-sources.png') });
    await panel.locator('[data-view="tools"]').click();
    assert.match(await panel.innerText(), /orbit/);
    assert.equal(await panel.locator('[data-filter="tools"]').count(), kind === 'claude' ? 5 : 2);
    await panel.locator('[data-view="map"]').click();
    await panel.getByRole('button', { name: /Reply/ }).click();
    await page.locator('.aside-page').getByText(/comparison passed/).waitFor();
    await page.screenshot({ path: path.join(out, kind + '-map.png') });
    console.log(name, chat.length, 'messages, matching sources, tools, skills and map, 120ms seek');
    const w = stop.walkthrough;
    assert.equal(w?.status, 'done', JSON.stringify(w)?.slice(0, 600));
    const guide = await readFile(w.sop.path, 'utf8');
    for (const text of [prompt, terminalOut, 'comparison passed', '## Sources', '## Tools and skills', 'orbit']) assert.ok(guide.includes(text), text);
    assert.doesNotMatch(guide, /OMIT|exact count/);
    const video = path.join(out, kind + '.mp4');
    await copyFile(w.video.path, video);
    await copyFile(w.sop.path, path.join(out, kind + '.md'));
    const samples = execFileSync('ffmpeg', ['-v', 'error', '-i', video, '-vf', 'fps=2,scale=160:90,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 5e6 });
    const ink = [];
    for (let i = 0; i < samples.length; i += 14400) ink.push(samples.subarray(i, i + 14400).filter(v => v > 65).length);
    assert.ok(ink.length >= 10 && Math.max(...ink) > 50 && ink.at(-1) > ink[0], JSON.stringify(ink));
    console.log(name, w.video.frames, 'frames; guide verified and sampled at 2fps', ink.length, 'samples');
    await writeLog(env, kind, fixtureLog(kind, start, { late: Date.now() - start.startedAt }));
    await page.waitForFunction(text => window.__abx.model.chat.at(-1)?.text === text, lateText, { timeout: 25000 });
    assert.equal((await rows(start.sessionId)).length, chat.length + 1);
    if (kind === 'codex') {
      await page.evaluate(() => { window.__abxExportInStudio = true; });
      await page.click('#export');
      await page.waitForFunction(() => document.querySelector('.xd-length')?.textContent.includes('cards'));
      const download = page.waitForEvent('download', { timeout: 90000 });
      await page.click('#insExport [data-go]');
      const later = path.join(out, 'studio.mp4');
      await (await download).saveAs(later);
      const duration = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', later], { encoding: 'utf8' });
      assert.ok(Number(duration) > w.video.frames / 15);
      await page.waitForFunction(() => !window.__abx.exporting);
      console.log('Studio exported the extended task', duration.trim(), 'seconds');
    }
    await page.click('#convMask');
    await page.waitForFunction(() => window.__abx?.model?.session?.chatHidden === true);
    await page.click('#insTabTrace');
    assert.match(await panel.innerText(), /Conversation text is hidden/);
    assert.doesNotMatch(await page.locator('body').innerText(), /moons of Mars|orbit|comparison passed|checks passed|table\.txt/);
    await page.close();
    const denied = await run(kind, 'start');
    await writeLog(env, kind, fixtureLog(kind, denied));
    await settings.evaluate(k => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { [k + 'Chat']: false } }), kind);
    await run(kind, 'stop');
    assert.equal((await rows(denied.sessionId)).length, 0);
    console.log(name, 'late answer and permission revocation passed');
  }
  assert.deepEqual(errors, []);
} finally {
  await ctx.close();
  await rm(tmp, { recursive: true, force: true });
}
