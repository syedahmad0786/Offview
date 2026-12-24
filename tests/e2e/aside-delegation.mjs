import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { waitFor } from './crash-safe-lib.mjs';
import { holdTabs } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const home = mkdtempSync(path.join(os.tmpdir(), 'offview-delegation-'));
const profile = path.join(home, 'profile'), dir = path.join(home, 'bridge'), ext = path.join(dir, 'runtime/extension');
const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  OFFVIEW_AGENT_DIR: dir, OFFVIEW_MEDIA_DIR: path.join(home, 'media'), OFFVIEW_ASIDE_DB: path.join(home, 'bayside.sqlite') };
mkdirSync(profile);
const db = new DatabaseSync(env.OFFVIEW_ASIDE_DB), state = new DatabaseSync(path.join(home, 'state.db'));
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
state.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, parent_id TEXT, trigger TEXT)');
const parent = 'ParentTask', children = ['ChildNorth', 'ChildSouth'];
const save = db.prepare('INSERT INTO bayside_events VALUES(?,?,?,?,?)');
let seq = 0;
const event = (id, content, kind = 'message') => save.run(id, ++seq, Date.now(), kind,
  JSON.stringify({ message: { role: kind === 'input' ? 'user' : 'assistant', content } }));
const tool = (id, name, args) => ({ type: 'toolCall', name, id, arguments: args });
const gate = Promise.withResolvers();
let waiting = false;
const site = createServer(async (req, res) => {
  if (req.url === '/South') { waiting = true; await gate.promise; }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>Board</title><button onclick="this.textContent='Approved'">${req.url.slice(1)}</button>`);
});
await new Promise(r => site.listen(0, '127.0.0.1', r));
const base = 'http://127.0.0.1:' + site.address().port + '/';
execFileSync(process.execPath, ['agent/offview.mjs', 'install', '--profile-dir', profile, '--agents', 'none'], { env });
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = new URL('/agent.html', sw.url()).href;
  const ctl = await ctx.newPage();
  await ctl.goto(new URL('/settings.html', sw.url()).href);
  await ctl.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } }));
  await ctl.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected');
  const task = await ctl.evaluate(async () => (await chrome.tabs.getCurrent()).windowId);
  const frontEvent = ctx.waitForEvent('page');
  await ctl.evaluate(url => chrome.windows.create({ url, focused: true }), base + 'Foreground');
  const front = await frontEvent;
  await front.waitForSelector('button');
  const open = async (url = 'about:blank') => {
    const p = ctx.waitForEvent('page');
    const tab = await ctl.evaluate(([url, windowId]) => chrome.tabs.create({ active: false, windowId, url }), [url, task]);
    return { id: tab.id, page: await p };
  };
  const control = await open(page), known = await open(base + 'Existing'), prior = await open(base + 'Before');
  await control.page.waitForFunction(() => window.offview);
  const key = 'parent-owner';
  const call = (cmd, args = {}) => control.page.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, args]);
  const own = async (cmd, args = {}) => {
    const r = await call(cmd, { sessionKey: key, ...args });
    assert.ok(r.ok, r.error?.message);
    return r.result;
  };
  const navigate = async (tab, address, label) => {
    await tab.page.goto(address + encodeURIComponent(base + label));
    await tab.page.waitForFunction(() => window.offviewResult || location.protocol === 'http:');
    const error = await tab.page.evaluate(() => window.offviewResult?.error?.message);
    assert.equal(error, undefined, label + ': ' + error);
    await tab.page.waitForURL(base + label, { timeout: 8000 });
    await tab.page.waitForSelector('button');
  };
  const active = await ctl.evaluate(async () => {
    window.changes = [];
    chrome.tabs.onActivated.addListener(t => changes.push(t.tabId));
    chrome.windows.onFocusChanged.addListener(id => changes.push(id));
    return (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id;
  });
  event(parent, 'Record this: check all three boards.', 'input');
  event(parent, [], 'turnStart');
  event(parent, children.map((id, i) => {
    state.prepare('INSERT INTO sessions VALUES(?,?,?)').run(id, parent, JSON.stringify({ type: 'subagent', toolCallId: 'spawn' + i }));
    return tool('spawn' + i, 'subagent', { action: 'spawn', prompt: 'OMIT-internal' });
  }));
  event(parent + '/' + children[0], 'OMIT-prestart');
  const root = await open();
  await navigate(root, `${page}?cmd=open&agent=aside&key=${key}&asideTask=${parent}&start=true&url=`, 'Main');
  const { sessionId } = await own('status');
  const split = await open();
  await split.page.goto(`${page}?cmd=open&agent=aside&key=other-key&asideTask=${children[0]}&start=true&url=${encodeURIComponent(base + 'Split')}`);
  await split.page.waitForFunction(() => window.offviewResult);
  assert.equal(await split.page.evaluate(() => window.offviewResult.error?.code), 'conflict');
  assert.equal((await call('status', { sessionKey: 'other-key' })).result.recording, false);
  const delegate = async () => {
    await control.page.goto(`${page}?cmd=delegate&agent=aside&key=${key}`);
    await control.page.waitForFunction(() => window.offviewResult);
    assert.doesNotMatch(await control.page.locator('#result').textContent(), /ovj-|parent-owner/);
    const prefix = await control.page.evaluate(() => window.offviewResult.result?.openPrefix);
    assert.ok(prefix?.startsWith(page + '?cmd=open&agent=aside&join=ovj-'));
    return prefix;
  };
  const first = await delegate(), second = await delegate();
  const stats = () => own('delegations');
  const refused = async (tab, prefix) => {
    await tab.page.goto(prefix + encodeURIComponent(base + 'Unclaimed'));
    await tab.page.waitForFunction(() => window.offviewResult);
    assert.equal(await tab.page.evaluate(() => window.offviewResult.ok), false);
    assert.doesNotMatch(await tab.page.locator('#result').textContent(), /ovj-|parent-owner/);
  };
  await refused(prior, first);
  const other = await open(page);
  const parallel = await call('start', { sessionKey: 'parallel-key', asideTask: 'UnrelatedTask' });
  assert.ok(parallel.ok && parallel.result.sessionId !== sessionId);
  await holdTabs(sw, 'parallel-key', other.id);
  await refused(other, first);
  assert.equal((await call('stop', { sessionKey: 'parallel-key' })).result.sessionId, parallel.result.sessionId);
  await refused(await open(), first.replace('&url=', '&start=true&url='));
  assert.deepEqual(await stats(), { issued: 2, claimed: 0, captured: 0, pending: 0, pages: 0, pendingPages: 0 });
  const a = await open(), b = await open(), orphan = await open(base + 'Unrelated');
  const moving = Promise.all([navigate(a, first, 'North'), navigate(b, second, 'South')]);
  await Promise.race([moving, waitFor(async () => waiting && (await stats()).claimed === 2, 'two independent helper claims')]);
  const pending = await stats();
  assert.ok(pending.pending >= 1 && pending.pendingPages >= 1);
  await front.click('button');
  assert.equal(await front.textContent('button'), 'Approved');
  gate.resolve();
  await moving;
  for (const [i, id] of children.entries()) {
    event(parent + '/' + id, [tool('look' + i, 'repl', { title: 'Verify board ' + i, code: 'OMIT-argument' })]);
  }
  event('Unrelated/' + children[0], 'OMIT-unrelated');
  event(parent, 'Private handoff ' + first);
  const late = await open();
  await navigate(late, first, 'Later');
  assert.equal((await own('tabs.add', { tabIds: [known.id] })).tabs[0].outcome, 'not_yours', 'a number is no claim');
  await holdTabs(sw, key, known.id);
  const work = [root, a, b, late, known];
  for (const tab of [...work, orphan]) {
    await tab.page.click('button');
    assert.equal(await tab.page.textContent('button'), 'Approved');
  }
  await waitFor(async () => (await stats()).pendingPages === 0, 'persisted helper snapshots', 15000);
  await delegate();
  assert.deepEqual(await stats(), { issued: 3, claimed: 2, captured: 2, pending: 0, pages: 3, pendingPages: 0 });
  assert.deepEqual(await ctl.evaluate(async () => [changes, (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0].id]), [[], active]);
  const stopped = await own('stop', { export: { sop: true } });
  const data = await ctl.evaluate(async id => {
    const { openDB, getAllBySession, loadSession } = await import('/db.js');
    const db = await openDB();
    const { tabs, steps, chunks } = await loadSession(db, id);
    const pages = await getAllBySession(db, 'replayPages', id);
    const full = [...new Set(pages.filter(p => Number.isFinite(p.firstFull)).map(p => p.tabId))];
    return { tabs: tabs.map(t => t.tabId).sort(), full: full.sort(), clicks: steps.filter(s => s.kind === 'click').map(s => s.tabId).sort(),
      actors: steps.filter(s => s.actor && s.trace?.tool === 'repl').map(s => s.task), text: JSON.stringify({ tabs, steps, chunks }) };
  }, sessionId);
  const expected = work.map(t => t.id).sort();
  assert.deepEqual(data.tabs, expected);
  assert.deepEqual(data.full, expected);
  assert.deepEqual(data.clicks, expected);
  assert.deepEqual(data.actors, [2, 3]);
  assert.doesNotMatch(data.text, /ovj-|OMIT-|Unrelated|Foreground|Before|parent-owner/);
  const guide = stopped.export?.sop?.path ? readFileSync(stopped.export.sop.path, 'utf8') : (await own('recording.sop', { id: sessionId })).markdown;
  assert.doesNotMatch(guide, /ovj-|OMIT-|Unrelated|Foreground|Before|parent-owner/);
  assert.match(guide, /North/);
  assert.match(guide, /South/);
  await refused(await open(), first);
  await own('start', { asideTask: parent });
  await refused(await open(), first);
  assert.equal((await stats()).issued, 0);
  await own('stop');
  console.log('PASS staged parent, two verified helper traces, three delegated pages, late exact claim: 5/5 tabs, full snapshots and clicks. One unused handoff, no foreground switch or unrelated capture.');
} finally {
  gate.resolve();
  await ctx.close();
  site.close();
  db.close();
  state.close();
  rmSync(home, { recursive: true, force: true });
}
