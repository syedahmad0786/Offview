// The baseline of an agent recording: the tabs that are open when it starts are the person's own. No scope rule
// (no scope, group, window, URL pattern) ever takes one, and an agent that names one by id is refused. One that is
// held all the same (shared by another recording) is marked `preexisting`. Also: an agent recording with no tab ends itself after two minutes, every agent
// recording has a maximum duration, and the idle clock hears only the recording's own tabs. The person's own
// recording is unchanged. The two minutes and the minute of the maximum are shortened in a copy of the worker.
// Usage: node tests/e2e/baseline.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const NO_TABS_MS = 8000, MINUTE_MS = 1000;
const ext = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-baseline-ext-'));
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
const swPath = path.join(ext, 'sw.js');
const swText = await fs.readFile(swPath, 'utf8');
const CLOCKS = 'const STOP_CLOCKS = { noTabsMs: 120000, minuteMs: 60000 };';
if (!swText.includes(CLOCKS)) throw new Error('sw.js: the stop clocks line was not found');
await fs.writeFile(swPath, swText.replace(CLOCKS, 'const STOP_CLOCKS = { noTabsMs: ' + NO_TABS_MS + ', minuteMs: ' + MINUTE_MS + ' };'));

const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-baseline-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Fixture ' + req.url + '</title><button id="go">Open report</button><input id="f"><p id="note">loaded ' + req.url + '</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : '')); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const settings = await browser.newPage();
  await settings.goto(E('settings.html#agent'));
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await settings.waitForSelector('#agent-on');
  await settings.click('label[for="agent-on"]');
  await sleep(600);
  const msg = (m) => settings.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const sw = async (fn, arg) => { await msg({ cmd: 'stats' }); return (browser.serviceWorkers()[0] || worker).evaluate(fn, arg); };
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
    const out = await page.evaluate(() => { const text = document.getElementById('result').textContent; try { return JSON.parse(text); } catch (e) { return { ok: document.body.dataset.state === 'ok', markdown: text }; } });
    await page.close();
    return out;
  }
  const stored = (id) => settings.evaluate(async (sid) => {
    const { openDB, get, getAllBySession, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const dump = await loadSession(db, sid);
      return { session: await get(db, 'sessions', sid), chunks: dump.chunks.length, chunkTabs: [...new Set(dump.chunks.map((c) => c.tabId))], text: JSON.stringify(dump.chunks), tabs: (await getAllBySession(db, 'tabs', sid)).map((t) => t.tabId).sort((a, b) => a - b), steps: await getAllBySession(db, 'steps', sid) };
    } finally { db.close(); }
  }, id);
  const registry = async (sid) => ((await settings.evaluate(() => chrome.storage.local.get('abxActiveSessions'))).abxActiveSessions || []).find((a) => a.sessionId === sid);
  const say = (p, text) => p.page.locator('#note').evaluate((el, t) => { el.textContent = t; }, text);
  // what a person does in a tab: reads something new, clicks, types (the typed words are not the marker: text a
  // person typed is scrubbed from the page text of a recording wherever it is echoed)
  const work = async (p, text) => { await say(p, text); await p.page.click('#go'); await p.page.fill('#f', 'keyboard input'); };
  const sorted = (list) => [...list].sort((a, b) => a - b);
  const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
  async function until(fn, ms) { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(300); } return false; }
  const cdp = await browser.newCDPSession(settings);
  await cdp.send('ServiceWorker.enable');
  const mark = () => sw(() => { globalThis.__abxOldWorker = true; });
  const kill = async () => { await mark(); await cdp.send('ServiceWorker.stopAllWorkers'); };

  // The person's browser before any agent recording: eight tabs in the tab group agents share, two outside it,
  // one in another window.
  const mine = [];
  for (let i = 1; i <= 8; i++) mine.push(await open('/person-' + i));
  const outsider = await open('/outsider'), outsider2 = await open('/outsider-2');
  const mainWindow = mine[0].tab.windowId;
  const groupId = await group(mine.map((p) => p.tab.id));
  const other = await settings.evaluate(async (url) => { const w = await chrome.windows.create({ url }); return { windowId: w.id, tabId: w.tabs[0].id }; }, base + '/other-window');
  await sleep(800);
  const personal = mine.map((p) => p.tab.id);

  // ---------- (f) the person's own recording of "this window" still records the tabs that are open ----------
  const own = await msg({ cmd: 'start', scope: { mode: 'window', windowId: mainWindow }, via: 'popup' });
  check('the person\'s own recording of a window starts with no baseline', own.recording === true && own.scope.mode === 'window' && !('baseline' in own.scope) && !own.autopilot, own);

  // ---------- (a) the agent page in that group starts with a key, autopilot and no scope ----------
  const t0 = Date.now();
  const start = await agent('cmd=start&key=incident&agent=aside&autopilot=' + encodeURIComponent(JSON.stringify({ idleMinutes: 10 })), groupId);
  const sid = start.result?.sessionId;
  check('start with a key, autopilot and no scope answers ok and names no tab', start.ok && start.result.recording === true && start.result.scope.mode === 'tabs' && start.result.scope.tabIds.length === 0 && !('baseline' in start.result.scope), start);
  const auto0 = (await stored(sid)).session.autopilot;
  check('the recording has the maximum duration without being asked', auto0?.maxMinutes === 480 && auto0.idleMinutes === 10, auto0);
  for (let i = 0; i < mine.length; i++) await work(mine[i], 'PERSONAL-' + i);
  await work(outsider, 'PERSONAL-OUT');
  await sleep(2500);
  const h0 = await agent('cmd=health&key=incident&agent=aside', groupId);
  check('its health lists no tab', h0.ok && Array.isArray(h0.result.tabs) && h0.result.tabs.length === 0, h0);
  const live0 = (await msg({ cmd: 'agents.live' })).recordings.find((r) => r.sessionId === sid);
  check('the panel row says 0 tabs, 0 from before', live0 && live0.tabs === 0 && live0.preexisting === 0, live0);
  const r0 = await stored(sid);
  check('typing and clicking in the eight tabs left the agent\'s recording with no tab, no step and no stored chunk', r0.tabs.length === 0 && r0.steps.length === 0 && r0.chunks === 0 && !/PERSONAL|keyboard input/.test(r0.text), { tabs: r0.tabs, steps: r0.steps.map((s) => s.kind), chunks: r0.chunks });
  const reg0 = await registry(sid);
  check('the baseline (every tab open at the start) is on disk with the recording', personal.every((id) => reg0.scope.baseline.includes(id)) && reg0.scope.baseline.includes(outsider.tab.id) && reg0.scope.baseline.includes(other.tabId) && reg0.hadTab === false, reg0?.scope);
  // "the tab" without an id is whichever tab the person has in front: refused, nothing is created
  const before = await sw(() => globalThis.ABX.sessions.active().length);
  const noId = await sw(() => globalThis.ABX.sessions.start({ scope: 'tab', startedBy: { agent: 'aside', via: 'page', callerKey: 'no-id' } }));
  check('scope tab with no id is refused for a keyed agent recording and nothing is created', noId.ok === false && noId.code === 'needs-tab-id' && await sw(() => globalThis.ABX.sessions.active().length) === before, noId);
  // it ends itself: no tab was claimed
  const ended = await until(async () => !(await registry(sid)), NO_TABS_MS + 8000 - (Date.now() - t0));
  await sleep(1500);
  const e0 = await stored(sid);
  const ranMs = e0.session.endedAt - e0.session.startedAt;
  check('with no tab claimed the recording ends itself after the two minutes (shortened here), reason no_tabs', ended && e0.session.stopReason === 'no_tabs' && ranMs >= NO_TABS_MS - 500 && ranMs < NO_TABS_MS + 6000, { reason: e0.session.stopReason, ranMs });
  check('the record says why in plain words', e0.session.stopNote === 'No tab was claimed within 2 minutes, so the recording ended.' && e0.tabs.length === 0 && e0.chunks === 0, e0.session.stopNote);
  const st0 = await agent('cmd=status&key=incident&agent=aside', groupId);
  check('status tells the agent that it ended and why', st0.ok && st0.result.recording === false && st0.result.stopped?.reason === 'no_tabs' && /No tab was claimed/.test(JSON.stringify(st0.result.stopped)), st0.result);

  // ---------- (f) meanwhile the person's own recording recorded those very tabs ----------
  await sleep(500);
  await msg({ cmd: 'stop', via: 'popup' });
  await sleep(1500);
  const p0 = await stored(own.sessionId);
  check('the person\'s own window recording has the open tabs of that window and what was done in them', personal.every((id) => p0.tabs.includes(id)) && p0.tabs.includes(outsider.tab.id) && !p0.tabs.includes(other.tabId) && /PERSONAL-0/.test(p0.text) && /PERSONAL-7/.test(p0.text) && p0.steps.some((s) => s.kind === 'click'), { tabs: p0.tabs, chunks: p0.chunks });
  await mine[7].page.bringToFront();
  const ownTab = await msg({ cmd: 'start', scope: { mode: 'tab' }, via: 'popup' });
  check('the person\'s own "this tab" still means the tab in front', ownTab.recording === true && ownTab.scope.mode === 'tab' && ownTab.scope.tabIds.length === 1 && !('baseline' in ownTab.scope), ownTab.scope);
  await sleep(4000);
  await msg({ cmd: 'stop', via: 'popup' });
  await sleep(1200);
  const noIdUnkeyed = await sw(() => globalThis.ABX.recorder.start({ scope: { mode: 'tab' }, startedBy: { agent: 'aside', via: 'page' } }));
  check('scope tab with no id is refused for an agent recording without a key too, and nothing is recording', noIdUnkeyed.ok === false && noIdUnkeyed.code === 'needs-tab-id' && (await msg({ cmd: 'stats' })).state.recording !== true, noIdUnkeyed);
  const noScope = await sw(() => globalThis.ABX.recorder.start({ startedBy: { agent: 'aside', via: 'page' } }));
  check('an agent start with no scope at all never falls back to the person\'s last choice in the popup: it names no tab', noScope.recording === true && noScope.scope.mode === 'tabs' && noScope.scope.tabIds.length === 0 && (await stored(noScope.sessionId)).tabs.length === 0, noScope.scope);
  await sw(() => globalThis.ABX.recorder.stop({ openViewer: false }));
  await sleep(1200);

  // ---------- idle: only the recording's own tabs count as activity ----------
  const IDLE_S = 6;
  const idle = await sw((s) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: [], claimOnly: true, startedBy: { agent: 'aside', via: 'page', callerKey: 'idle-own' }, autopilot: { idleMinutes: s / 60 } }), IDLE_S);
  const task = await open('/task-idle');
  const addedIdle = await sw((id) => globalThis.ABX.sessions.addTabs({ callerKey: 'idle-own', tabIds: [id] }), task.tab.id);
  await task.page.click('#go');
  const lastOwnAt = Date.now();
  check('a tab opened after the start and added by id is a tab of the recording, not marked', addedIdle.tabs[0].outcome === 'added' && !('preexisting' in addedIdle.tabs[0]), addedIdle);
  while (Date.now() - lastOwnAt < IDLE_S * 1000 + 5000 && await registry(idle.sessionId)) { await work(mine[0], 'PERSONAL-BUSY'); await sleep(900); }
  await sleep(1500);
  const sIdle = (await stored(idle.sessionId)).session;
  check('the person working in his own tabs does not keep the agent\'s recording alive: it stops idle on its own clock', sIdle.stopReason === 'idle' && sIdle.endedAt - lastOwnAt >= IDLE_S * 1000 - 1500 && sIdle.endedAt - lastOwnAt < IDLE_S * 1000 + 5000, { reason: sIdle.stopReason, ms: sIdle.endedAt && sIdle.endedAt - lastOwnAt });
  await task.page.close();

  // ---------- The idle clock starts with the first tab ----------
  // A recording with a short idle stop and no tab yet is not idle: it waits for its first tab (up to the two
  // minutes), and the idle time is counted from that tab on.
  const WAIT_S = 2;
  const late = await open('/task-late');
  const waiting = await sw((s) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: [], claimOnly: true, startedBy: { agent: 'aside', via: 'page', callerKey: 'idle-late' }, autopilot: { idleMinutes: s / 60 } }), WAIT_S);
  await sleep(WAIT_S * 1000 + 700);
  check('a recording with no tab yet is still live after its idle time has passed', !!(await registry(waiting.sessionId)), (await stored(waiting.sessionId)).session?.stopReason);
  const addedLate = await sw((id) => globalThis.ABX.sessions.addTabs({ callerKey: 'idle-late', tabIds: [id] }), late.tab.id);
  const claimedAt = Date.now();
  await sleep(1000);
  check('its first tab, claimed after that time, does not end it at once', addedLate?.tabs?.[0]?.outcome === 'added' && !!(await registry(waiting.sessionId)), addedLate);
  await until(async () => !(await registry(waiting.sessionId)), NO_TABS_MS + 2000);
  await sleep(1500);
  const sLate = (await stored(waiting.sessionId)).session;
  // (the alarm set at the start was for the two minutes, 8 s here: an idle stop before that shows it was set again)
  check('it stops idle, counted from the claim, without waiting for the alarm of the two minutes', sLate.stopReason === 'idle' && sLate.endedAt - claimedAt >= WAIT_S * 1000 - 500 && sLate.endedAt - claimedAt < WAIT_S * 1000 + 2500 && sLate.endedAt - sLate.startedAt < NO_TABS_MS - 500,
    { reason: sLate.stopReason, sinceClaim: sLate.endedAt && sLate.endedAt - claimedAt, ran: sLate.endedAt && sLate.endedAt - sLate.startedAt });
  // and with no tab at all, the short idle stop never fires: the two minutes (shortened here) end it, as no_tabs
  const empty = await sw((s) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: [], claimOnly: true, startedBy: { agent: 'aside', via: 'page', callerKey: 'idle-none' }, autopilot: { idleMinutes: s / 60, exportSop: true } }), WAIT_S);
  await until(async () => !(await registry(empty.sessionId)), NO_TABS_MS + 8000);
  await until(async () => (await stored(empty.sessionId)).session?.autoExport?.sop?.state === 'skipped', 75000);
  const sEmpty = (await stored(empty.sessionId)).session;
  check('a recording that never has a tab ends as no_tabs, not as idle, whatever its idle time', sEmpty.stopReason === 'no_tabs' && sEmpty.endedAt - sEmpty.startedAt >= NO_TABS_MS - 500 && sEmpty.endedAt - sEmpty.startedAt < NO_TABS_MS + 6000, { reason: sEmpty.stopReason, ms: sEmpty.endedAt - sEmpty.startedAt });
  check('and its SOP is not written: skipped, code no_tabs', sEmpty.autoExport?.sop?.state === 'skipped' && sEmpty.autoExport.sop.code === 'no_tabs' && sEmpty.autoExport.sop.bytes == null, { autoExport: sEmpty.autoExport || null, final: !!sEmpty.sourceRevision, autopilot: sEmpty.autopilot });
  await late.page.close();

  // ---------- (b) an explicit group scope: only tabs created after the start ----------
  // (the command pages of this recording are opened outside the group: a new tab put into the group is a tab of it)
  const gs = await agent('cmd=start&key=grp&scope=group&agent=aside&groupId=' + groupId);
  const gid = gs.result?.sessionId;
  check('start with scope group answers ok', gs.ok && gs.result.recording === true && gs.result.scope.mode === 'group' && gs.result.scope.groupId === groupId, gs);
  const fresh = await open('/task-new', groupId);
  await work(fresh, 'TASK-NEW');
  await group([outsider.tab.id], groupId); // an old tab moved into the group after the start
  for (let i = 0; i < mine.length; i++) await work(mine[i], 'PERSONAL-B' + i);
  await work(outsider, 'PERSONAL-MOVED');
  await mine[0].page.reload();
  await mine[1].page.goto(base + '/person-2-elsewhere');
  await outsider.page.goto(base + '/outsider-elsewhere');
  await sleep(2500);
  const hb = await agent('cmd=health&key=grp&agent=aside');
  const rb = await stored(gid);
  check('the group tabs that were open before are not tabs of the recording; the tab created in the group after the start is', same(rb.tabs, [fresh.tab.id]) && same(hb.result.tabs.map((t) => t.tabId), [fresh.tab.id]) && /TASK-NEW/.test(rb.text), { tabs: rb.tabs, health: hb.result?.tabs });
  check('an old tab moved into the group after the start does not join, nor does one that reloads or navigates', !rb.tabs.includes(outsider.tab.id) && !/PERSONAL|outsider|person-/.test(rb.text), rb.tabs);

  // ---------- (c) naming an old tab by id is refused; one that is held is marked ----------
  // (the first of the eight: it was reloaded above, so its document was never recorded before. A document that
  // was recorded once and changed while nothing recorded it loses later additions: an older recorder limit, not
  // part of this suite)
  const add = await agent('cmd=tabs.add&key=grp&agent=aside&tabIds=' + mine[0].tab.id);
  check('tabs.add by id of a tab from before is refused', add.ok && add.result.tabs.length === 1 && add.result.tabs[0].outcome === 'not_yours' && !('preexisting' in add.result.tabs[0]), add);
  // a recording can still hold an old tab (shared by another one, or taken before this rule): the worker's own claim
  const held = await sw((id) => globalThis.ABX.sessions.addTabs({ callerKey: 'grp', tabIds: [id] }), mine[0].tab.id);
  check('the worker\'s own claim of a tab from before is marked preexisting', held.tabs.length === 1 && held.tabs[0].outcome === 'added' && held.tabs[0].preexisting === true, held);
  await work(mine[0], 'CLAIMED-BY-ID');
  await sleep(1200);
  const hc = await agent('cmd=health&key=grp&agent=aside');
  const row = (id) => hc.result.tabs.find((t) => t.tabId === id);
  check('health marks that tab preexisting and no other', row(mine[0].tab.id)?.preexisting === true && row(fresh.tab.id) && !('preexisting' in row(fresh.tab.id)) && hc.result.tabs.length === 2 && !/https?:|localhost/.test(JSON.stringify(hc.result)), hc.result);
  const liveC = (await msg({ cmd: 'agents.live' })).recordings.find((r) => r.sessionId === gid);
  check('the panel row counts 2 tabs, 1 from before', liveC && liveC.tabs === 2 && liveC.preexisting === 1, liveC && { tabs: liveC.tabs, preexisting: liveC.preexisting });
  await until(async () => /CLAIMED-BY-ID/.test((await stored(gid)).text), 6000);
  const rc = await stored(gid);
  check('the claimed tab is recorded from the claim on', same(rc.tabs, [fresh.tab.id, mine[0].tab.id]) && /CLAIMED-BY-ID/.test(rc.text), { tabs: rc.tabs, chunkTabs: rc.chunkTabs });
  const byUrl = await agent('cmd=tabs.add&key=grp&agent=aside&urls=localhost');
  const outcomes = (byUrl.result?.tabs || []).filter((t) => personal.includes(t.tabId) && t.tabId !== mine[0].tab.id).map((t) => t.outcome);
  check('tabs.add by URL pattern takes none of the old tabs: each is answered not_yours', byUrl.ok && outcomes.length === 7 && outcomes.every((o) => o === 'not_yours'), byUrl);
  await sleep(1200);
  check('and none of them became a tab of the recording', same((await stored(gid)).tabs, [fresh.tab.id, mine[0].tab.id]), (await stored(gid)).tabs);

  // ---------- (d) the baseline survives a worker kill ----------
  await kill();
  await sleep(1500);
  const afterKill = await registry(gid);
  check('after the worker was killed the baseline is still on disk', await sw(() => globalThis.__abxOldWorker !== true) && personal.every((id) => afterKill.scope.baseline.includes(id)) && afterKill.scope.baseline.includes(outsider2.tab.id), afterKill?.scope);
  await group([outsider2.tab.id], groupId);
  await work(outsider2, 'PERSONAL-AFTER-KILL');
  await mine[3].page.goto(base + '/person-4-after-kill');
  await mine[4].page.reload();
  await work(mine[5], 'PERSONAL-AFTER-KILL-5');
  const fresh2 = await open('/task-after-kill', groupId);
  await work(fresh2, 'TASK-AFTER-KILL');
  await sleep(2500);
  const rd = await stored(gid);
  check('the new worker does not run the rule over the old tabs: only the tab created now joins', same(rd.tabs, [fresh.tab.id, mine[0].tab.id, fresh2.tab.id]) && /TASK-AFTER-KILL/.test(rd.text) && !/PERSONAL-AFTER-KILL|person-4-after-kill/.test(rd.text), rd.tabs);

  // ---------- a discarded old tab comes back under a new id: still an old tab ----------
  const discarded = await settings.evaluate(async (id) => { const t = await chrome.tabs.discard(id); return t ? t.id : null; }, mine[6].tab.id);
  await sleep(800);
  const afterDiscard = await registry(gid);
  check('a replaced old tab is in the baseline under its new id', discarded != null && afterDiscard.scope.baseline.includes(discarded) && (discarded === mine[6].tab.id || !afterDiscard.scope.baseline.includes(mine[6].tab.id)), { old: mine[6].tab.id, discarded });
  await settings.evaluate((id) => chrome.tabs.reload(id), discarded);
  await sleep(3000);
  const re = await stored(gid);
  check('and it does not join when it loads again', same(re.tabs, [fresh.tab.id, mine[0].tab.id, fresh2.tab.id]) && !re.tabs.includes(discarded), re.tabs);
  // a discarded tab the recording had claimed stays its tab
  const kept = await settings.evaluate(async (id) => { const t = await chrome.tabs.discard(id); return t ? t.id : null; }, mine[0].tab.id);
  await sleep(800);
  await settings.evaluate((id) => chrome.tabs.reload(id), kept);
  await sleep(3000);
  const hk = await agent('cmd=health&key=grp&agent=aside');
  check('a claimed old tab that was replaced is still the recording\'s tab, still marked preexisting', hk.result.tabs.some((t) => t.tabId === mine[0].tab.id && t.preexisting === true) && same((await stored(gid)).tabs, [fresh.tab.id, mine[0].tab.id, fresh2.tab.id]), hk.result.tabs);
  const stopG = await agent('cmd=stop&key=grp&agent=aside');
  check('the group recording stops', stopG.ok && stopG.result.recording === false, stopG);
  await sleep(1500);

  // ---------- the same rule for a start without a key (scope group) ----------
  const us = await agent('cmd=start&scope=group&agent=aside', groupId);
  const uid = us.result?.sessionId;
  check('an unkeyed start with scope group answers ok', us.ok && us.result.recording === true && us.result.scope.mode === 'group', us);
  const fresh3 = await open('/task-unkeyed', groupId);
  await work(fresh3, 'TASK-UNKEYED');
  for (const i of [1, 3, 5]) await work(mine[i], 'PERSONAL-U' + i); // (the discarded tabs have no page handle left)
  await mine[5].page.reload();
  await sleep(2500);
  const ru = await stored(uid);
  check('without a key too: the old group tabs stay out, the new one is recorded', same(ru.tabs, [fresh3.tab.id]) && /TASK-UNKEYED/.test(ru.text) && !/PERSONAL/.test(ru.text), ru.tabs);
  const addU = await agent('cmd=tabs.add&agent=aside&tabIds=' + mine[2].tab.id, groupId);
  check('tabs.add by id of an old tab, no key: refused too', addU.ok && addU.result.tabs[0].outcome === 'not_yours', addU);
  const heldU = await sw((id) => globalThis.ABX.sessions.addTabs({ tabIds: [id] }), mine[2].tab.id);
  check('held all the same, it is marked preexisting', heldU.tabs[0].outcome === 'added' && heldU.tabs[0].preexisting === true, heldU);
  const hu = await agent('cmd=health&agent=aside', groupId);
  check('its health marks that tab', hu.result.tabs.some((t) => t.tabId === mine[2].tab.id && t.preexisting === true) && hu.result.tabs.some((t) => t.tabId === fresh3.tab.id && !('preexisting' in t)), hu.result.tabs);
  await agent('cmd=stop&agent=aside', groupId);
  await sleep(1500);
  // A stop by the agent says so for a recording without a key too
  const afterU = await agent('cmd=status&agent=aside', groupId);
  check('an agent stop of the recording without a key is reported as stopped by the agent', (await stored(us.result.sessionId)).session.stopReason === 'agent' && afterU.result.stopped?.reason === 'agent' && afterU.result.stopped.sessionId === us.result.sessionId, afterU.result);

  // ---------- The first tab of a recording without a key sets the stop alarm again ----------
  // An already loaded tab claimed by id makes no tab event. The alarm of the start is for the two minutes (8 s here);
  // the idle stop that the claim starts comes sooner.
  const lateU = await open('/task-late-unkeyed');
  // (through the worker's own calls: the agent page takes whole minutes only, and opening one is a tab event)
  const startU = await sw(() => globalThis.ABX.recorder.start({ scope: { mode: 'tabs', tabIds: [] }, claimOnly: true, startedBy: { agent: 'aside', via: 'page' }, autopilot: { idleMinutes: 2 / 60 } }));
  const addLateU = await sw((id) => globalThis.ABX.sessions.addTabs({ tabIds: [id] }), lateU.tab.id);
  const claimedU = Date.now();
  await until(async () => !!(await stored(startU.sessionId)).session?.endedAt, NO_TABS_MS + 4000);
  await sleep(1500);
  const sU = (await stored(startU.sessionId)).session;
  check('an idle stop that the first claim starts is not held up until the alarm of the two minutes (no key)', startU.recording === true && addLateU?.tabs?.[0]?.outcome === 'added' && sU.stopReason === 'idle' && sU.endedAt - claimedU < 2000 + 2500 && sU.endedAt - sU.startedAt < NO_TABS_MS - 500,
    { start: startU.recording, add: addLateU?.tabs, reason: sU.stopReason, sinceClaim: sU.endedAt && sU.endedAt - claimedU, ran: sU.endedAt && sU.endedAt - sU.startedAt });
  await lateU.page.close();

  // ---------- the agent page a start comes from is the task's own tab, not an old one ----------
  // start from an agent page, then open from that same tab: it was not "open before the recording started"
  for (const [name, key] of [['with a key', '&sessionKey=own-tab'], ['without a key', '']]) {
    const page = await browser.newPage();
    await group([(await newest()).id], groupId);
    await page.goto(E('agent.html?cmd=start&agent=aside' + key));
    await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
    const started = await page.evaluate(() => JSON.parse(document.getElementById('result').textContent));
    await page.goto(E('agent.html?cmd=open&agent=aside' + key + '&url=' + encodeURIComponent(base + '/own-tab')));
    await page.waitForURL(base + '/own-tab', { timeout: 10000 });
    await page.waitForLoadState('load');
    const own = await tabOf(page);
    const ho = await agent('cmd=health&agent=aside' + key, groupId);
    const lo = (await msg({ cmd: 'agents.live' })).recordings?.find((r) => r.sessionId === started.result?.sessionId);
    check('the agent page that started a recording ' + name + ', then opened a page in its own tab, is not called a tab from before',
      started.ok && ho.ok && ho.result.tabs.some((t) => t.tabId === own.id) && ho.result.tabs.every((t) => !('preexisting' in t)) && (!key || (lo && lo.preexisting === 0)), { started, tabs: ho.result?.tabs, live: lo });
    await agent('cmd=stop&agent=aside' + key, groupId);
    await page.close();
    await sleep(1200);
  }

  // ---------- window scope and URL patterns: tabs created later only; a tab dragged into the window stays out ----------
  const ws = await sw((windowId) => globalThis.ABX.sessions.start({ scope: 'window', windowId, startedBy: { agent: 'aside', via: 'page', callerKey: 'win' } }), mainWindow);
  check('a keyed start with scope window names no old tab', ws.recording === true && ws.scope.mode === 'window' && !('baseline' in ws.scope) && !ws.tabs, ws);
  await settings.evaluate((a) => chrome.tabs.move(a.tabId, { windowId: a.windowId, index: -1 }), { tabId: other.tabId, windowId: mainWindow });
  await sleep(500);
  await settings.evaluate((a) => chrome.tabs.update(a.tabId, { url: a.url }), { tabId: other.tabId, url: base + '/dragged-in' });
  await work(mine[1], 'PERSONAL-W');
  const fresh4 = await open('/task-window');
  await work(fresh4, 'TASK-WINDOW');
  await sleep(2500);
  const rw = await stored(ws.sessionId);
  check('window scope: the old tabs of the window and the old tab dragged into it stay out; a tab created in it joins', same(rw.tabs, [fresh4.tab.id]) && /TASK-WINDOW/.test(rw.text) && !/PERSONAL|dragged-in/.test(rw.text), rw.tabs);
  await sw(() => globalThis.ABX.sessions.stop({ callerKey: 'win' }));
  await sleep(1200);
  const fs0 = await agent('cmd=start&key=fol&scope=urls&urls=localhost&agent=aside', groupId);
  check('a keyed start with URL patterns answers ok and takes no open tab', fs0.ok && fs0.result.recording === true && fs0.result.scope.tabIds.length === 0 && fs0.result.scope.follow.length === 1, fs0);
  await mine[1].page.reload();
  await work(mine[1], 'PERSONAL-F');
  await mine[3].page.goto(base + '/person-4-matching');
  const fresh5 = await open('/task-pattern');
  await work(fresh5, 'TASK-PATTERN');
  await sleep(2500);
  const rf = await stored(fs0.result.sessionId);
  check('URL patterns: an old tab at a matching address stays out, even when it reloads or navigates there; a new tab joins', same(rf.tabs, [fresh5.tab.id]) && /TASK-PATTERN/.test(rf.text) && !/PERSONAL|person-4-matching/.test(rf.text), rf.tabs);
  await agent('cmd=stop&key=fol&agent=aside', groupId);
  await sleep(1200);

  // ---------- (e) the maximum duration, by alarm ----------
  const MAX_A = 12, MAX_B = 24;
  const ma = await sw(([id, m]) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: [id], startedBy: { agent: 'aside', via: 'page', callerKey: 'max-a' }, autopilot: { maxMinutes: m } }), [mine[4].tab.id, MAX_A]);
  check('a start that names an old tab by id gets it, marked preexisting in the start result', ma.recording === true && ma.tabs?.length === 1 && ma.tabs[0].tabId === mine[4].tab.id && ma.tabs[0].outcome === 'added' && ma.tabs[0].preexisting === true && ma.autopilot.maxMinutes === MAX_A && ma.autopilot.idleMinutes === null, ma);
  let aliveAt8 = null;
  while (await registry(ma.sessionId) && Date.now() - ma.startedAt < MAX_A * MINUTE_MS + 8000) {
    await mine[4].page.click('#go');
    await sleep(1000);
    if (aliveAt8 == null && Date.now() - ma.startedAt > 8 * MINUTE_MS) aliveAt8 = !!(await registry(ma.sessionId));
  }
  await sleep(1500);
  const sa = (await stored(ma.sessionId)).session;
  const ranA = sa.endedAt - sa.startedAt;
  check('a recording that is in use the whole time still ends at its maximum duration, reason max_duration', aliveAt8 === true && sa.stopReason === 'max_duration' && ranA >= MAX_A * MINUTE_MS - 500 && ranA < MAX_A * MINUTE_MS + 6000 && /maximum duration of 12 minutes/.test(sa.stopNote || ''), { aliveAt8, reason: sa.stopReason, ranA, note: sa.stopNote });
  // keyed and unkeyed, with the worker killed mid-wait and no extension page open
  const mb = await sw(([id, m]) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: [id], startedBy: { agent: 'aside', via: 'page', callerKey: 'max-b' }, autopilot: { maxMinutes: m } }), [mine[5].tab.id, MAX_B]);
  const mu = await sw(([id, m]) => globalThis.ABX.recorder.start({ scope: { mode: 'tabs', tabIds: [id] }, startedBy: { agent: 'aside', via: 'page' }, autopilot: { maxMinutes: m } }), [mine[7].tab.id, MAX_B]);
  check('an unkeyed agent start that names an old tab by id gets it, marked preexisting', mu.recording === true && mu.tabs?.[0]?.outcome === 'added' && mu.tabs[0].preexisting === true && mu.autopilot.maxMinutes === MAX_B, mu);
  await sleep(4000);
  await mark();
  await settings.goto(base + '/parked');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await sleep(Math.max(0, mb.startedAt + MAX_B * MINUTE_MS + 12000 - Date.now()));
  await settings.goto(E('settings.html'));
  await sleep(1500);
  const sb = (await stored(mb.sessionId)).session, su = (await stored(mu.sessionId)).session;
  const onTime = (x) => x.stopReason === 'max_duration' && !!x.endedAt && x.endedAt - x.startedAt >= MAX_B * MINUTE_MS - 500 && x.endedAt - x.startedAt < MAX_B * MINUTE_MS + 9000;
  check('with the worker killed and no extension page open, the keyed recording still ended at its maximum duration', onTime(sb), { reason: sb.stopReason, ms: sb.endedAt && sb.endedAt - sb.startedAt });
  check('so did the recording started without a key', onTime(su) && !su.discardedAt, { reason: su.stopReason, ms: su.endedAt && su.endedAt - su.startedAt });
  check('a new worker did it', await sw(() => globalThis.__abxOldWorker !== true));
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
  await fs.rm(ext, { recursive: true, force: true }).catch(() => {});
}
console.log(failed ? '\nbaseline: ' + failed + ' check(s) failed' : '\nbaseline: all checks passed');
process.exit(failed ? 1 : 0);
