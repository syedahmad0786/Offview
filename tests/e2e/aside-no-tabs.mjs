// An Aside task that is recorded and opens no tab of its own: its recording goes on while the task works, with its chat,
// and says that no page is in it. One whose task cannot be found ends after the time for a first tab, and its Stop is
// told that and when, not that nothing was recorded. The time for a first tab is shortened in a copy of the extension.
// Synthetic Aside file, real extension and native host. node tests/e2e/aside-no-tabs.mjs [--ext FOLDER]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';

if (process.platform === 'win32') process.exit(0);
const NO_TABS_MS = 8000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-no-tabs-'));
const profile = path.join(tmp, 'profile'), ext = path.join(tmp, 'extension'), at = process.argv.indexOf('--ext');
fs.cpSync(at > 0 ? process.argv[at + 1] : 'extension', ext, { recursive: true });
const worker = path.join(ext, 'sw.js'), text = fs.readFileSync(worker, 'utf8'), clocks = 'const STOP_CLOCKS = { noTabsMs: 120000,';
assert.ok(text.includes(clocks), 'the clocks of the worker');
fs.writeFileSync(worker, text.replace(clocks, `const STOP_CLOCKS = { noTabsMs: ${NO_TABS_MS},`));
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'agent'), OFFVIEW_MEDIA_DIR: path.join(tmp, 'media'), OFFVIEW_ASIDE_DB: path.join(tmp, 'bayside.sqlite') };
const db = new DatabaseSync(env.OFFVIEW_ASIDE_DB);
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, epoch INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
const insert = db.prepare('INSERT INTO bayside_events VALUES (?,?,0,?,?,?)');
let seq = 0;
const row = (task, kind, body = {}, when = Date.now()) => insert.run(task, ++seq, when, kind, JSON.stringify({ kind, ...body }));
const says = (role, content) => ({ message: { role, content: [{ type: 'text', text: content }] } });
fs.mkdirSync(profile);
execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', profile], { env });
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const url = p => new URL('/' + p, sw.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(url('settings.html#agent'));
  await settings.waitForSelector('#aside-chat');
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false } }));
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } }));
  await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected', null, { timeout: 30000 });
  const command = async (key, q) => {
    const p = await ctx.newPage();
    await p.goto(url(`agent.html?agent=aside&key=${key}&${q}`));
    await p.waitForFunction(() => window.offviewResult, null, { timeout: 60000 });
    const r = await p.evaluate(() => window.offviewResult);
    await p.close();
    assert.ok(r.ok, JSON.stringify(r.error));
    return r.result;
  };
  const start = (key, task) => command(key, `cmd=start&asideTask=${task}&screen=off&workspace=true`);
  row('taskFILES001', 'input', says('user', 'Tidy the order files'), Date.now() - 3000);
  row('taskFILES001', 'turnStart', { turnId: 't1' }, Date.now() - 2900);
  const files = await start('files-only', 'taskFILES001');
  assert.match(files.hint, /open its page again in a new background tab/, 'told at the start what to do');
  assert.doesNotMatch(files.hint, /2 minutes/);
  const lost = await start('unknown-task', 'taskNOWHERE9');
  await sleep(NO_TABS_MS + 2000);
  row('taskFILES001', 'message', says('assistant', 'Sorted the orders by date'));
  await sleep(NO_TABS_MS + 2000);
  assert.equal((await command('files-only', 'cmd=status')).recording, true, 'a task that works without a tab is still recorded');

  const late = await command('unknown-task', 'cmd=stop&export=none');
  assert.deepEqual([late.recording, late.sessionId, late.stopped?.reason], [false, lost.sessionId, 'no_tabs'], 'a late Stop gets the recording that ended');
  assert.match(late.recordingAlert, /already ended when you stopped it/);

  row('taskFILES001', 'message', says('assistant', 'Result: the order files are tidy'));
  await sleep(1100);
  const end = await command('files-only', 'cmd=stop&export=none');
  assert.deepEqual([end.recording, end.saved, end.sessionId, end.stopped], [false, true, files.sessionId, undefined]);
  assert.match(end.recordingAlert, /No page is in this recording/);
  const said = await settings.evaluate(id => import('./db.js').then(async d => (await d.loadSession(await d.openDB(), id)).steps.filter(s => s.kind === 'chat').map(s => s.text)), files.sessionId);
  for (const words of ['Sorted the orders by date', 'Result: the order files are tidy']) assert.ok(said.some(t => t.includes(words)), words + ' in ' + JSON.stringify(said));
  console.log('ok: a task without a tab stays recorded while it works; a Stop after the end is told why');
} finally {
  await ctx.close();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
