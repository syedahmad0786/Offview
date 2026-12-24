// An agent task driving Offview through its agent page, the way an Aside task does: the task's
// tabs share one tab group with tabs the person already had there; agent.html?cmd=start with no scope claims
// nothing by itself, the task adds its own tabs by id; note and mark narrate; stop; the step log and the SOP carry
// the notes, redacted.
// Usage: node tests/e2e/group-agent.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { holdTabs } from './held-tabs.mjs';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-group-agent-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Fixture ' + req.url + '</title><button id="go">Open report</button><p id="note">loaded ' + req.url + '</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + String(detail).slice(0, 400) : '')); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const settings = await browser.newPage();
  await settings.goto(E('settings.html#agent'));
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await settings.waitForSelector('#agent-on');
  await settings.click('label[for="agent-on"]');
  await sleep(600);
  const tabOf = (page) => settings.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url || t.pendingUrl === url), page.url());
  const newest = () => settings.evaluate(async () => (await chrome.tabs.query({})).sort((x, y) => y.id - x.id)[0]);
  const group = (tabIds, groupId) => settings.evaluate((a) => chrome.tabs.group(a.groupId == null ? { tabIds: a.tabIds } : { tabIds: a.tabIds, groupId: a.groupId }), { tabIds, groupId });
  async function open(route, groupId) {
    const page = await browser.newPage();
    if (groupId != null) await group([(await newest()).id], groupId);
    await page.goto(base + route);
    return { page, tab: await tabOf(page) };
  }
  // one agent turn: a new tab (in the task's group when given) opened on the agent page with a URL command
  async function agent(query, groupId) {
    const page = await browser.newPage();
    if (groupId != null) await group([(await newest()).id], groupId);
    await page.goto(E('agent.html?' + query));
    await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
    // JSON for every command except the SOP, which the page shows as Markdown
    const out = await page.evaluate(() => { const text = document.getElementById('result').textContent; try { return JSON.parse(text); } catch (e) { return { ok: document.body.dataset.state === 'ok', markdown: text }; } });
    await page.close();
    return out;
  }
  const stored = (id) => settings.evaluate(async (sid) => {
    const { openDB, getAllBySession, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const dump = await loadSession(db, sid);
      return { text: JSON.stringify(dump.chunks), tabs: (await getAllBySession(db, 'tabs', sid)).map((t) => t.tabId), steps: await getAllBySession(db, 'steps', sid) };
    } finally { db.close(); }
  }, id);
  const say = (p, text) => p.page.locator('#note').evaluate((el, t) => { el.textContent = t; }, text);

  // the group agents share already holds a tab of the person's, and the person's own tab is beside it in the window
  const old = await open('/person-in-group'), mine = await open('/person');
  const groupId = await group([old.tab.id]);

  const start = await agent('cmd=start&agent=aside', groupId);
  check('start with no scope from the task\'s group claims no tab by itself (not the group, not the window)', start.ok && start.result.recording && start.result.scope.mode === 'tabs' && start.result.scope.tabIds.length === 0 && !('baseline' in start.result.scope), JSON.stringify(start));
  const id = start.result?.sessionId;
  // the task's two work tabs, opened in the group after the start and added by id
  const w1 = await open('/task-a', groupId), w2 = await open('/task-b', groupId);
  const tabs = await agent('cmd=tabs.list', groupId);
  const row = (id) => tabs.result.tabs.find((t) => t.tabId === id);
  check('tabs lists each tab with its group id', tabs.ok && row(w1.tab.id)?.groupId === groupId && row(w2.tab.id)?.groupId === groupId && row(old.tab.id)?.groupId === groupId && row(mine.tab.id)?.groupId === -1, JSON.stringify(tabs.result?.tabs?.map((t) => [t.tabId, t.groupId])));
  const added = { ok: true, result: await holdTabs(browser.serviceWorkers()[0] || worker, null, [w1.tab.id, w2.tab.id]) };
  check('the task adds its own tabs by id', added.ok && added.result.tabs.length === 2 && added.result.tabs.every((t) => t.outcome === 'added' && !('preexisting' in t)), JSON.stringify(added));
  const again = await agent('cmd=start&agent=aside', groupId);
  check('a second unkeyed start joins the running recording and says to pass a key', again.ok && again.result.sessionId === id && again.result.joined === true && /sessionKey/.test(again.result.hint || ''), JSON.stringify(again));

  const note1 = await agent('cmd=note&agent=aside&title=' + encodeURIComponent('Task') + '&text=' + encodeURIComponent('Reconcile the March invoices.\nContact fixture.person@example.test if totals differ.\n# not a heading'), groupId);
  check('note is stored', note1.ok && Number.isFinite(note1.result.ts), JSON.stringify(note1));
  await say(w1, 'TASK-A-WORK'); await say(mine, 'PERSON-PRIVATE-WORK'); await say(old, 'PERSON-GROUP-WORK');
  await old.page.click('#go');
  await w1.page.click('#go');
  const mark = await agent('cmd=mark&agent=aside&label=' + encodeURIComponent('agent: report opened'), groupId);
  check('mark still works beside notes', mark.ok, JSON.stringify(mark));
  const w3 = await open('/task-c', groupId);
  const added3 = { ok: true, result: await holdTabs(browser.serviceWorkers()[0] || worker, null, w3.tab.id) };
  check('a later task tab is added the same way', added3.ok && added3.result.tabs[0]?.outcome === 'added', JSON.stringify(added3));
  await say(w3, 'TASK-C-LATER-TAB');
  await w2.page.close();
  const note2 = await agent('cmd=note&agent=aside&title=' + encodeURIComponent('Result') + '&text=' + encodeURIComponent('Totals match. Nothing to fix.'), groupId);
  check('a second note after a task tab closed', note2.ok, JSON.stringify(note2));
  await sleep(1500);
  const status = await agent('cmd=status&agent=aside', groupId);
  check('status shows the recording', status.ok && status.result.recording === true && status.result.sessionId === id);
  const stop = await agent('cmd=stop&agent=aside', groupId);
  check('stop', stop.ok && stop.result.recording === false, JSON.stringify(stop));
  await sleep(1000);

  const s = await stored(id);
  check('only the task\'s tabs were recorded, the later one included', s.text.includes('TASK-A-WORK') && s.text.includes('TASK-C-LATER-TAB') && !s.text.includes('PERSON-PRIVATE-WORK') && !s.tabs.includes(mine.tab.id) && s.tabs.includes(w3.tab.id), JSON.stringify(s.tabs));
  check('the person\'s tab that was already in the group was never recorded', !s.tabs.includes(old.tab.id) && !s.text.includes('PERSON-GROUP-WORK') && !s.text.includes('person-in-group'), JSON.stringify(s.tabs));
  check('the agent\'s own command tabs never became tabs of the recording', s.tabs.length === 3 && [w1, w2, w3].every((w) => s.tabs.includes(w.tab.id)), JSON.stringify(s.tabs));
  check('the closed task tab is still in the recording', s.tabs.includes(w2.tab.id) && s.text.includes('loaded /task-b'));
  const notes = s.steps.filter((x) => x.kind === 'note');
  check('notes are stored as note steps with title and text', notes.length === 2 && notes[0].label === 'Task' && notes[0].text.includes('Reconcile') && notes[1].label === 'Result' && notes.every((n) => n.tabId === 0), JSON.stringify(notes.map((n) => [n.label, n.tabId])));

  let got = null;
  for (let i = 0; i < 40 && !(got && got.ok); i++) { got = await agent('cmd=recording.get&agent=aside&id=' + id, groupId); if (!got.ok) await sleep(500); }
  const shown = (got.result?.steps || []).filter((x) => x.kind === 'note');
  check('show returns the notes, redacted', got.ok && shown.length === 2 && shown[0].title === 'Task' && /\[email\]/.test(shown[0].text) && !/fixture\.person/.test(JSON.stringify(got.result)), JSON.stringify(shown));
  let sop = null;
  for (let i = 0; i < 60 && !(sop && sop.ok); i++) { sop = await agent('cmd=recording.sop&agent=aside&id=' + id, groupId); if (!sop.ok) await sleep(500); }
  const md = sop.markdown || JSON.stringify(sop);
  check('the SOP carries each note as its own section, redacted', sop.ok && /### Task\n\nReconcile the March invoices\./.test(md) && /### Result\n\nTotals match/.test(md) && /\[email\]/.test(md) && !/fixture\.person/.test(md) && md.includes('\\# not a heading'), md.slice(0, 700));
  check('notes are not counted as steps', !/\d+\. Note/.test(md));

  // an agent page outside any group: the same, no tab by itself (it used to record every tab)
  const loose = await agent('cmd=start&agent=aside');
  check('ungrouped agent page: no scope claims no tab either', loose.ok && loose.result.scope.mode === 'tabs' && loose.result.scope.tabIds.length === 0, JSON.stringify(loose.result || loose.error));
  await agent('cmd=stop&agent=aside');
  const bad = await agent('cmd=start&scope=group&groupId=999999');
  check('an unknown group id is refused', !bad.ok && bad.error.code === 'not_found', JSON.stringify(bad.error));
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'group agent: all checks passed');
process.exit(failed ? 1 : 0);
