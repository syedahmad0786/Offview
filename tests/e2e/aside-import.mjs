// The person's import of an Aside task's chat, end to end in real Chromium: the native bridge installed into a test
// profile, Agent control on, a synthetic Aside file (tests/aside-fixture.mjs) named by OFFVIEW_ASIDE_DB, and the
// bridge's window replaced by a stand-in (tests/aside-host.mjs, never shipped: this suite points the test profile's
// launcher at it) that answers what this suite writes in its folder. A task posts one turn with say and stops; then
// the person imports from Studio's Conversation pane and from "offview aside-import": nothing on cancel or timeout,
// task A's chat once on a pick (the say turn not repeated, nothing of task B, thinking, tool results or code, system
// messages or after the end), counts only at the terminal, no import from any other page or agent command.
// Run: node tests/e2e/aside-import.mjs   (needs: npm i && npx playwright install chromium)
import { chromium } from 'playwright';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { A, B, SAID, SECRETS, makeAsideDb } from '../aside-fixture.mjs';

if (process.platform === 'win32') { console.log('aside-import: skipped on Windows (the test launcher is a shell script; tests/aside-chat.test.js covers the window there)'); process.exit(0); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + String(detail).slice(0, 400) : '')); };

const WORK = '<!doctype html><html><head><title>Invoices</title></head><body><h1>Invoices</h1><button id="go">File</button></body></html>';
const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(WORK); });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + server.address().port;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovaside-e2e-'));
const profile = path.join(tmp, 'profile');
const agentDir = path.join(tmp, 'agent');
const steer = path.join(tmp, 'window');
const dbPath = path.join(tmp, 'aside', 'bayside.sqlite');
for (const d of [profile, steer, path.dirname(dbPath)]) fs.mkdirSync(d);
const answer = (a) => fs.writeFileSync(path.join(steer, 'answer'), a);
const asked = () => { try { return fs.readFileSync(path.join(steer, 'asked.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (e) { return []; } };
const env = Object.assign({}, process.env, { OFFVIEW_AGENT_DIR: agentDir, OFFVIEW_AGENT: 'e2e-cli' });
const ins = spawnSync(process.execPath, [path.join(root, 'agent/install.mjs'), '--profile-dir', profile], { env, encoding: 'utf8' });
check('install: host registered in the test profile', ins.status === 0, ins.stderr || ins.stdout);
const launcher = path.join(agentDir, 'offview-host');
const shipped = fs.readFileSync(launcher, 'utf8');
fs.writeFileSync(launcher, shipped.replace(path.join(root, 'agent', 'host.mjs'), path.join(root, 'tests', 'aside-host.mjs')));
check('the test profile\'s launcher runs the test entry', fs.readFileSync(launcher, 'utf8').includes('tests/aside-host.mjs'), fs.readFileSync(launcher, 'utf8'));
const cli = (...args) => {
  const r = spawnSync(process.execPath, [path.join(root, 'agent/offview.mjs'), ...args], { env, encoding: 'utf8', timeout: 60000 });
  let json = null; try { json = JSON.parse(r.stdout); } catch (e) { /* not JSON */ }
  return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout, json };
};

const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: { width: 1280, height: 900 },
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext],
  env: { ...env, OFFVIEW_ASIDE_DB: dbPath, OFFVIEW_TEST_ASIDE: steer },   // the native host inherits these
});
const requests = [];
ctx.on('request', (r) => requests.push(r.url()));
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;
  const E = (p) => 'chrome-extension://' + extId + '/' + p;
  await sleep(800);
  for (const p of ctx.pages()) if (p.url().includes('library.html')) await p.close();
  const agent = async (query) => {
    const page = await ctx.newPage();
    await page.goto(E('agent.html?' + query));
    await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
    const out = await page.evaluate(() => JSON.parse(document.getElementById('result').textContent));
    await page.close();
    return out;
  };

  const settings = await ctx.newPage();
  await settings.goto(E('settings.html#agent'));
  await settings.waitForSelector('#agent-on');
  await settings.click('label[for="agent-on"]');
  let bridge = null;
  for (let i = 0; i < 50; i++) {
    bridge = await settings.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge);
    if (bridge && bridge.state === 'connected') break;
    await sleep(200);
  }
  check('bridge connected', bridge?.state === 'connected', JSON.stringify(bridge));

  // the task: its page, one turn with say (also in Aside's file, other whitespace), stop after the fixture's last row
  const page = await ctx.newPage();
  await page.goto(E('agent.html?cmd=open&key=aside-task&start=true&agent=aside&url=' + encodeURIComponent(BASE + '/work')));
  await page.waitForURL(BASE + '/work', { timeout: 10000 });
  let r = await agent('cmd=status&key=aside-task');
  check('the task\'s recording started', r.ok && r.result.recording, JSON.stringify(r));
  const id = r.result.sessionId, startedAt = r.result.startedAt;
  makeAsideDb(dbPath, { start: startedAt, after: startedAt + 600000 });
  const dbBytes = fs.readFileSync(dbPath);
  r = await agent('cmd=say&key=aside-task&text=' + encodeURIComponent(' Checking the totals  now'));
  check('say', r.ok, JSON.stringify(r));
  await page.click('#go');
  await sleep(Math.max(0, startedAt + 11000 - Date.now()));
  r = await agent('cmd=stop&key=aside-task');
  check('stop', r.ok && r.result.recording === false, JSON.stringify(r).slice(0, 300));
  answer('cancel');
  const chatOf = async () => ((await agent('cmd=recording.get&key=aside-task&id=' + id)).result?.steps || []).filter((s) => s.kind === 'chat');
  check('nothing imported at stop: only the say turn', (await chatOf()).length === 1);

  // no other page and no agent command can start it
  const fromSettings = await settings.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'aside.import', id }), id);
  check('another extension page is refused', fromSettings?.code === 'forbidden', JSON.stringify(fromSettings));
  r = await agent('req=' + encodeURIComponent(JSON.stringify({ cmd: 'aside.import', args: { id }, agent: 'aside' })));
  check('the agent page has no such command', r.error?.code === 'unknown_command', JSON.stringify(r).slice(0, 200));
  r = await agent('cmd=open&key=aside-task2&start=true&asideSession=' + A + '&url=' + encodeURIComponent(BASE + '/x'));
  check('asideSession is not an argument', r.ok === false && /asideSession/.test(JSON.stringify(r)), JSON.stringify(r).slice(0, 200));
  check('no window was shown for any of them', asked().length === 0, JSON.stringify(asked()));

  // Studio: the person's button
  const studio = await ctx.newPage();
  await studio.goto(E('viewer.html?id=' + id));
  await studio.waitForSelector('#convAside:not([hidden])', { timeout: 20000 });
  const label = await studio.getAttribute('#convAside', 'aria-label');
  check('Studio: "Import the task chat from Aside…" in the Conversation pane', label === 'Import the task chat from Aside…', label);
  // toasts go away after a few seconds: keep every one shown
  const watchToasts = () => studio.evaluate(() => { window.__toasts = []; new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.classList?.contains('toast')) window.__toasts.push(n.textContent); }).observe(document.getElementById('toasts'), { childList: true }); });
  await watchToasts();
  const lastToast = async (n) => { await studio.waitForFunction((n) => window.__toasts.length >= n, n, { timeout: 45000 }).catch(() => {}); return studio.evaluate(() => window.__toasts.at(-1) || ''); };
  const toasts0 = 0;
  await studio.click('#convAside');
  let t = await lastToast(toasts0 + 2);
  check('Cancel in the window: nothing imported, and Studio says so', /cancelled\. Nothing was imported/.test(t) && (await chatOf()).length === 1, t);
  const w = asked()[0];
  check('the window named the recording and listed both tasks by time and count only', w && /Add the chat of one Aside task to the Offview recording/.test(w.text) && w.choices.length === 2
    && w.text.split('\n').includes('Also added: that task\'s request from just before the recording started.') && w.choices.every((c) => /^\d\d:\d\d:\d\d – \d\d:\d\d:\d\d · \d+ events? · task …\w{4}$/.test(c)) && !/invoices|Northwind/.test(JSON.stringify(w)), JSON.stringify(w));
  answer('expire');
  await studio.click('#convAside');
  t = await lastToast(toasts0 + 4);
  check('No answer: nothing imported', /Nobody answered within 60 seconds/.test(t) && (await chatOf()).length === 1, t);

  answer('pick ' + A);
  const reloaded = studio.waitForEvent('load', { timeout: 30000 });
  await studio.click('#convAside');
  await reloaded;
  const chat = await chatOf();
  console.log('  lane: ' + chat.map((s) => s.t + 'ms ' + s.role + ': ' + s.text).join(' | '));
  check('Import: the request (placed at the start), replies, tool names, the follow-up; the say turn once', chat.length === 6
    && chat[0].role === 'person' && chat[0].t === 0 && /March invoices/.test(chat[0].text)
    && chat.some((s) => s.text === 'Used repl (4×), read_file')
    && chat.filter((s) => s.text.replace(/\s+/g, ' ').trim() === SAID.replace(/\s+/g, ' ').trim()).length === 1
    && chat.at(-1).text === 'Done: 3 invoices filed', JSON.stringify(chat.map((s) => s.text)));
  const all = JSON.stringify(await agent('cmd=recording.get&key=aside-task&id=' + id));
  check('nothing of task B, thinking, tool results, tool code, system messages or after the end', !SECRETS.some((s) => all.includes(s)) && !all.includes(B) && !all.includes('B-SECRET'), SECRETS.filter((s) => all.includes(s)).join(','));
  await studio.waitForSelector('#convList', { timeout: 20000 });
  await studio.waitForFunction(() => /Used repl/.test(document.getElementById('convList').textContent), null, { timeout: 20000 }).catch(() => {});
  const pane = await studio.evaluate(() => document.getElementById('convList').textContent);
  check('Studio shows the imported chat after the reload', /Used repl \(4×\), read_file/.test(pane) && /Done: 3 invoices filed/.test(pane), pane.slice(0, 300));
  await studio.screenshot({ path: path.join(os.tmpdir(), 'aside-import-studio.png') }).catch(() => {});

  // the terminal: counts only
  answer('pick ' + A);
  r = cli('aside-import', id);
  check('offview aside-import: nothing twice, counts only', r.code === 0 && r.json?.state === 'done' && r.json.added === 0 && r.json.duplicates === 6 && r.json.found === 6 && !/invoices|Northwind|Used repl/.test(r.stdout), r.out);
  answer('cancel');
  r = cli('aside-import');
  check('offview aside-import latest, cancelled: exit 1 and the reason', r.code === 1 && r.json?.state === 'skipped' && r.json.code === 'denied' && /Nothing was imported/.test(r.json.reason), r.out);
  r = cli('call', 'aside.import', JSON.stringify({ id }));
  check('the window was asked each time from the terminal too', asked().length === 6 && r.json?.code === 'denied', asked().length + ' ' + r.out);

  check('Aside\'s file was read, not changed or copied', fs.readFileSync(dbPath).equals(dbBytes) && fs.readdirSync(path.dirname(dbPath)).length === 1, fs.readdirSync(path.dirname(dbPath)).join(','));
  const diag = JSON.stringify(await agent('cmd=diagnostics.export'));
  check('diagnostics: the imports are logged with counts only', /chat\.aside/.test(diag) && !/invoices filed|Northwind/.test(diag), diag.match(/.{0,80}chat\.aside.{0,160}/)?.[0]);
  const outside = requests.filter((u) => !u.startsWith(BASE) && !u.startsWith('chrome-extension://') && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('about:'));
  check('zero network', outside.length === 0, outside.join(' '));
  const log = fs.readFileSync(path.join(agentDir, 'host.log'), 'utf8');
  check('host log: counts, no words', /aside-import 6 messages/.test(log) && /aside-import denied/.test(log) && !/invoices|Northwind/.test(log), log.split('\n').filter((l) => l.includes('aside')).join(' | '));
} finally {
  await ctx.close().catch(() => {});
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
const failed = results.filter((x) => !x.ok);
console.log(failed.length ? 'aside-import: ' + failed.length + ' FAILED of ' + results.length : 'aside-import: ok (' + results.length + ' checks)');
process.exit(failed.length ? 1 : 0);
