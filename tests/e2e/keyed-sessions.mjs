// Several agent tasks at once, the way Aside runs them: every task's tabs sit in ONE shared tab
// group, so each task passes its own session key and claims its pages through agent.html?cmd=open. Each key gets
// its own recording; the recordings never see each other's pages, are marked, noted and stopped separately, and a
// command under one key never reaches another key's recording.
// Usage: node tests/e2e/keyed-sessions.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { holdTabs } from './held-tabs.mjs';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-keyed-'));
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
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(detail).slice(0, 600) : '')); if (!ok) failed++; };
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
  // one agent turn: a new tab in the shared group, opened on the agent page with a URL command
  async function agent(query, groupId) {
    const page = await browser.newPage();
    if (groupId != null) await group([(await newest()).id], groupId);
    await page.goto(E('agent.html?' + query));
    await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
    const out = await page.evaluate(() => { const text = document.getElementById('result').textContent; try { return JSON.parse(text); } catch (e) { return { ok: document.body.dataset.state === 'ok', markdown: text }; } });
    await page.close();
    return out;
  }
  // claim-and-go: the agent page tab itself becomes the task's recorded tab and goes to the address
  async function claim(key, route, groupId, extra = '') {
    const page = await browser.newPage();
    const id = (await newest()).id;
    if (groupId != null) await group([id], groupId);
    await page.goto(E('agent.html?cmd=open&sessionKey=' + key + extra + '&url=' + encodeURIComponent(base + route)));
    try { await page.waitForURL(base + route, { timeout: 10000 }); } catch (e) {
      console.log('DEBUG ' + JSON.stringify(await settings.evaluate(async () => ({ reg: (await chrome.storage.local.get('abxActiveSessions')).abxActiveSessions.map((x) => [x.startedBy.callerKey, x.scope]), tabs: (await chrome.tabs.query({})).map((t) => [t.id, t.openerTabId, t.groupId, t.url.slice(0, 40)]) }))));
      throw new Error('open did not navigate: ' + await page.evaluate(() => document.body.dataset.state + ' ' + (document.getElementById('result') || {}).textContent).catch(() => page.url()));
    }
    await page.waitForLoadState('load');
    return { page, tab: { id } };
  }
  const stored = (id) => settings.evaluate(async (sid) => {
    const { openDB, getAllBySession, loadSession, get } = await import('/db.js');
    const db = await openDB();
    try {
      const dump = await loadSession(db, sid);
      const rows = await getAllBySession(db, 'chunks2', sid);
      const firstByPage = new Map();
      for (const c of rows.sort((a, b) => a.seq - b.seq)) if (!firstByPage.has(c.pageId)) firstByPage.set(c.pageId, c);
      return {
        text: JSON.stringify(dump.chunks), session: await get(db, 'sessions', sid),
        tabs: (await getAllBySession(db, 'tabs', sid)).map((t) => t.tabId), steps: await getAllBySession(db, 'steps', sid),
        chunks: rows.length, shared: rows.filter((c) => c.p).length, chunkTabs: [...new Set(rows.map((c) => c.tabId))],
        everyPageStartsFull: [...firstByPage.values()].every((c) => c.full > 0),
      };
    } finally { db.close(); }
  }, id);
  const say = (p, text) => p.page.locator('#note').evaluate((el, t) => { el.textContent = t; }, text);

  // the person's own tab, and a tab group every task shares
  const mine = await open('/person');
  const seed = await open('/seed');
  const groupId = await group([seed.tab.id]);

  // --- two tasks, two keys, one group ---
  const a1 = await claim('task-a', '/a1', groupId, '&start=true&agent=aside');
  const stA = await agent('cmd=status&sessionKey=task-a&agent=aside', groupId);
  check('task A: open with start=true starts its recording', stA.ok && stA.result.recording === true && !!stA.result.sessionId, JSON.stringify(stA));
  const idA = stA.result?.sessionId;
  // the first live failure in Aside: a second task's start answered "Already recording"
  const startB = await agent('cmd=start&sessionKey=task-b&agent=aside', groupId);
  await holdTabs(worker, 'task-b', seed.tab.id);
  check('REGRESSION concurrent start under another key gets its own recording', startB.ok && startB.result.recording === true && !!startB.result.sessionId && startB.result.sessionId !== idA && !startB.result.joined, JSON.stringify(startB));
  const idB = startB.result?.sessionId;
  const b1 = await claim('task-b', '/b1', groupId, '&agent=aside');
  const a2 = await claim('task-a', '/a2', groupId, '&agent=aside');
  const loose = await open('/unclaimed', groupId);
  const again = await agent('cmd=start&sessionKey=task-a&agent=aside', groupId);
  check('a second start under the same key returns the same recording', again.ok && again.result.sessionId === idA && again.result.reused === true, JSON.stringify(again));
  check('no key is shown in any answer', !/task-[ab](?![\w-]{21})/.test(JSON.stringify([stA, startB, again])), JSON.stringify([stA, startB, again]));

  // Memory Saver must not put an agent's background tabs to sleep while they are recorded
  const discardable = (ids) => settings.evaluate(async (list) => Promise.all(list.map(async (id) => (await chrome.tabs.get(id)).autoDiscardable)), ids);
  const held = await discardable([a1.tab.id, a2.tab.id, b1.tab.id, seed.tab.id, mine.tab.id, loose.tab.id]);
  check('recorded agent tabs are kept from being discarded; other tabs are left alone', held.slice(0, 4).every((x) => x === false) && held[4] === true && held[5] === true, held);
  await say(a1, 'TASK-A-WORK-ONE'); await say(a2, 'TASK-A-WORK-TWO'); await say(b1, 'TASK-B-WORK-ONE');
  await say(seed, 'TASK-B-SEED-WORK'); await say(mine, 'PERSON-PRIVATE-WORK'); await say(loose, 'UNCLAIMED-GROUP-WORK');
  await a1.page.click('#go'); await b1.page.click('#go');

  const markA = await agent('cmd=mark&sessionKey=task-a&agent=aside&label=' + encodeURIComponent('A: report opened'), groupId);
  const noteB = await agent('cmd=note&sessionKey=task-b&agent=aside&title=Result&text=' + encodeURIComponent('B is done.'), groupId);
  check('mark and note go to the caller\'s own recording', markA.ok && markA.result.sessionId === idA && noteB.ok && noteB.result.sessionId === idB, JSON.stringify([markA, noteB]));

  // a tab belongs to one live agent recording
  const steal = await agent('cmd=tabs.add&sessionKey=task-b&agent=aside&tabIds=' + a1.tab.id, groupId);
  const stolen = steal.result?.tabs?.find((t) => t.tabId === a1.tab.id);
  check('add-tabs of another task\'s tab answers owned', steal.ok && stolen?.outcome === 'owned', JSON.stringify(steal));

  // the second live failure in Aside: one task's stop ended another task's recording
  const wrong = await agent('cmd=stop&sessionKey=task-b&agent=aside&id=' + idA, groupId);
  const unkeyed = await agent('cmd=stop&agent=aside', groupId);
  const still = await agent('cmd=status&sessionKey=task-a&agent=aside', groupId);
  check('REGRESSION stop by another key is refused and does not stop', !wrong.ok && !unkeyed.ok && still.ok && still.result.recording === true && still.result.sessionId === idA, JSON.stringify([wrong, unkeyed, still.result]));
  const peek = await agent('cmd=recording.get&sessionKey=task-b&agent=aside&id=' + idA, groupId);
  check('another key cannot read the recording either', !peek.ok && peek.error.code === 'not_found', JSON.stringify(peek));
  await sleep(1500);

  // --- stop separately ---
  const stopA = await agent('cmd=stop&sessionKey=task-a&agent=aside', groupId);
  check('task A stops its own recording', stopA.ok && stopA.result.recording === false && stopA.result.sessionId === idA, JSON.stringify(stopA));
  const liveB = await agent('cmd=status&sessionKey=task-b&agent=aside', groupId);
  check('task B is still recording after A stopped', liveB.ok && liveB.result.recording === true && liveB.result.sessionId === idB, JSON.stringify(liveB.result));
  const freed = await discardable([a2.tab.id, b1.tab.id]);
  check('a stopped recording gives its tabs back to the browser; a running one keeps its own', freed[0] === true && freed[1] === false, freed);
  await say(b1, 'TASK-B-AFTER-A-STOPPED'); await say(a1, 'TASK-A-AFTER-ITS-STOP');
  await a1.page.close();
  await sleep(1500);
  const stopB = await agent('cmd=stop&sessionKey=task-b&agent=aside', groupId);
  check('task B stops its own recording', stopB.ok && stopB.result.recording === false && stopB.result.sessionId === idB, JSON.stringify(stopB));
  await sleep(1500);

  check('after the last stop no tab is held', (await discardable([a2.tab.id, b1.tab.id, seed.tab.id])).every((x) => x === true));
  const A = await stored(idA), B = await stored(idB);
  check('A recorded its two pages', A.text.includes('TASK-A-WORK-ONE') && A.text.includes('TASK-A-WORK-TWO') && A.text.includes('loaded /a1') && A.text.includes('loaded /a2'), A.tabs);
  check('A holds nothing of B, the person, or the unclaimed tab', !/TASK-B|PERSON-PRIVATE|UNCLAIMED-GROUP|\/b1|\/seed|\/person/.test(A.text));
  check('A holds nothing after its stop', !A.text.includes('TASK-A-AFTER-ITS-STOP'));
  check('A\'s tabs are exactly the ones it claimed', A.tabs.slice().sort().join() === [a1.tab.id, a2.tab.id].sort().join() && A.chunkTabs.every((t) => [a1.tab.id, a2.tab.id].includes(t)), JSON.stringify([A.tabs, A.chunkTabs]));
  check('B recorded its two pages, also after A stopped', B.text.includes('TASK-B-WORK-ONE') && B.text.includes('TASK-B-SEED-WORK') && B.text.includes('TASK-B-AFTER-A-STOPPED'), B.tabs);
  check('B holds nothing of A, the person, or the unclaimed tab', !/TASK-A|PERSON-PRIVATE|UNCLAIMED-GROUP|\/a1|\/a2|\/person/.test(B.text));
  check('B\'s tabs are exactly the ones it claimed', B.tabs.slice().sort().join() === [seed.tab.id, b1.tab.id].sort().join() && B.chunkTabs.every((t) => [seed.tab.id, b1.tab.id].includes(t)), JSON.stringify([B.tabs, B.chunkTabs]));
  check('each recording starts every page with a full snapshot', A.chunks > 0 && B.chunks > 0 && A.everyPageStartsFull && B.everyPageStartsFull, JSON.stringify([A.chunks, B.chunks]));
  const kinds = (s, k) => s.steps.filter((x) => x.kind === k);
  check('the marker is in A only, the note in B only', kinds(A, 'marker').length === 1 && kinds(A, 'note').length === 0 && kinds(B, 'note').length === 1 && kinds(B, 'marker').length === 0 && kinds(A, 'marker')[0].tabId === 0 && kinds(B, 'note')[0].tabId === 0, JSON.stringify([kinds(A, 'marker'), kinds(B, 'note')]));
  check('each recording has its own clicks', kinds(A, 'click').length >= 1 && kinds(B, 'click').length >= 1 && kinds(A, 'click').every((x) => [a1.tab.id, a2.tab.id].includes(x.tabId)) && kinds(B, 'click').every((x) => [seed.tab.id, b1.tab.id].includes(x.tabId)), JSON.stringify([kinds(A, 'click').map((x) => x.tabId), kinds(B, 'click').map((x) => x.tabId)]));
  check('both recordings are ended and owned by their keys', !!A.session.endedAt && !!B.session.endedAt && A.session.startedBy.callerKey === 'task-a' && B.session.startedBy.callerKey === 'task-b');

  let sop = null;
  for (let i = 0; i < 60 && !(sop && sop.ok); i++) { sop = await agent('cmd=recording.sop&sessionKey=task-a&agent=aside&id=' + idA, groupId); if (!sop.ok) await sleep(500); }
  check('A\'s guide is readable by A and names only A\'s work', sop.ok && !/TASK-B|b1|seed/.test(sop.markdown || ''), (sop.markdown || JSON.stringify(sop)).slice(0, 500));

  // --- a keyed start that asks for "the tab" by name and gives no id is refused (that would be whichever tab the
  // person has in front); with an id it is a claim of that exact tab. "The window" without an id is the focused
  // window, as a rule for tabs created in it after the start: the tabs already open there are not taken ---
  const front = await open('/front-tab'), other = await open('/other-tab');
  const activate = (id) => settings.evaluate(async (tabId) => { await chrome.tabs.update(tabId, { active: true }); return (await chrome.windows.getLastFocused({ windowTypes: ['normal'], populate: true })).tabs.find((t) => t.active)?.id; }, id);
  const keyedStart = (key, scope, extra = {}) => worker.evaluate(([k, sc, x]) => globalThis.ABX.sessions.start({ ...(sc ? { scope: sc } : {}), ...x, startedBy: { agent: 'aside', via: 'native', callerKey: k } }), [key, scope, extra]);
  const stopKey = (key) => worker.evaluate((k) => globalThis.ABX.sessions.stop({ callerKey: k }), key);
  const liveCount = () => worker.evaluate(() => globalThis.ABX.sessions.active().length);
  check('the web tab is the active tab of the focused window', await activate(front.tab.id) === front.tab.id);
  const liveBefore = await liveCount();
  const t0 = await keyedStart('tab-0', 'tab');
  check('start with scope tab and no id is refused and creates nothing: an open tab is never taken', t0.ok === false && t0.code === 'needs-tab-id' && /never takes an open tab/.test(t0.error) && await liveCount() === liveBefore, t0);
  const viaPage = await agent('cmd=start&scope=tab&sessionKey=tab-3&agent=aside');
  check('asked from the agent page it is refused too', viaPage.ok === false && await liveCount() === liveBefore, JSON.stringify(viaPage));
  const t1 = await keyedStart('tab-1', 'tab', { tabIds: [front.tab.id] });
  check('start with scope tab and the id claims that tab and says it was open before', t1.recording && t1.scope.tabIds.join() === String(front.tab.id) && t1.tabs?.length === 1 && t1.tabs[0].tabId === front.tab.id && t1.tabs[0].outcome === 'added' && t1.tabs[0].preexisting === true && !('baseline' in t1.scope), JSON.stringify(t1));
  await front.page.locator('#note').evaluate((el) => { el.textContent = 'ACTIVE-TAB-WORK'; });
  await sleep(1500);
  const t2 = await keyedStart('tab-2', 'tab', { tabIds: [front.tab.id] });
  check('the same tab asked by another key answers owned: that recording runs with no tab and says so', t2.recording && t2.sessionId !== t1.sessionId && t2.scope.tabIds.length === 0 && t2.tabs?.[0]?.tabId === front.tab.id && t2.tabs[0].outcome === 'owned', JSON.stringify(t2));
  const none = await keyedStart('none-1', null);
  check('a keyed start with no scope claims nothing, as before, and has no tab outcome', none.recording && none.scope.tabIds.length === 0 && !('tabs' in none) && !none.hint, JSON.stringify(none));
  const win = await agent('cmd=start&scope=window&sessionKey=win-1&agent=aside');
  const winScope = win.result?.scope || {};
  check('start with scope window and no id is the focused window, and takes none of the tabs already open in it', win.ok && win.result.recording && winScope.mode === 'window' && winScope.windowId === front.tab.windowId && winScope.tabIds.length === 0, JSON.stringify(win.result || win));
  await other.page.locator('#note').evaluate((el) => { el.textContent = 'WINDOW-OLD-TAB-WORK'; });
  const later = await open('/window-new-tab');
  await later.page.locator('#note').evaluate((el) => { el.textContent = 'WINDOW-NEW-TAB-WORK'; });
  await sleep(1800);
  for (const k of ['tab-1', 'tab-2', 'none-1', 'win-1']) await stopKey(k);
  await sleep(1500);
  const T1 = await stored(t1.sessionId), T2 = await stored(t2.sessionId), W1 = await stored(win.result.sessionId);
  check('the tab recording holds its tab\'s work and nothing else', T1.text.includes('ACTIVE-TAB-WORK') && !T1.text.includes('WINDOW-') && T1.tabs.join() === String(front.tab.id), T1.tabs);
  check('the recording that got no tab stored nothing', T2.chunks === 0 && T2.tabs.length === 0, [T2.chunks, T2.tabs]);
  check('the window recording holds the tab created in the window after its start, not the tabs that were open, and none of Offview\'s own pages', W1.text.includes('WINDOW-NEW-TAB-WORK') && !W1.text.includes('WINDOW-OLD-TAB-WORK') && !W1.text.includes('ACTIVE-TAB-WORK') && W1.tabs.join() === String(later.tab.id) && !/chrome-extension:/.test(W1.text) && W1.chunkTabs.every((t) => W1.tabs.includes(t)), W1.tabs);
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'keyed sessions: all checks passed');
process.exit(failed ? 1 : 0);
