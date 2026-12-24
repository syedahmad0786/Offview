// Capture health for agent recordings: each keyed recording answers for its own tabs only, with
// tab ids and fixed wording (no address, title or page text). A tab that never attaches shows as not_attached with
// a repair attempt, the watchdog keeps retrying with backoff, and once the tab can be reached it is recorded again
// and the time it was not recorded is kept as a gap.
// Usage: node tests/e2e/keyed-health.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { holdTabs } from './held-tabs.mjs';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-keyed-health-'));
const ext = path.join(root, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
// the recorder cannot be put into one chosen tab while abxTestInjection names it
const swPath = path.join(ext, 'sw.js');
await fs.writeFile(swPath, `
const testExecuteScript = chrome.scripting.executeScript.bind(chrome.scripting);
chrome.scripting.executeScript = async (options) => {
  const { abxTestInjection } = await chrome.storage.local.get('abxTestInjection');
  if (abxTestInjection?.tabId === options.target.tabId) {
    await chrome.storage.local.set({ abxTestInjectionHits: ((await chrome.storage.local.get('abxTestInjectionHits')).abxTestInjectionHits || 0) + 1 });
    throw new Error(abxTestInjection.message || 'Synthetic executeScript failure');
  }
  return testExecuteScript(options);
};
` + await fs.readFile(swPath, 'utf8'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  // an empty page into which an installed extension put its floating button (seen live in Aside)
  if (req.url.startsWith('/empty-button')) return res.end('<!doctype html><title>t</title><body><a id="bottomBar" style="position:fixed;right:8px;bottom:8px"><img src="chrome-extension://kobncfkmjelbefaoohoblamnbackjggk/icon.png" style="width:32px;height:32px"></a></body>');
  if (req.url.startsWith('/empty')) return res.end('');
  res.end('<!doctype html><title>SECRET-TITLE ' + req.url + '</title><button id="go">Open report</button><p id="note">loaded ' + req.url + '</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(path.join(root, 'profile'), {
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
  const tabOf = (page) => settings.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url || t.pendingUrl === url), page.url());
  const newest = () => settings.evaluate(async () => (await chrome.tabs.query({})).sort((x, y) => y.id - x.id)[0]);
  const group = (tabIds, groupId) => settings.evaluate((a) => chrome.tabs.group(a.groupId == null ? { tabIds: a.tabIds } : { tabIds: a.tabIds, groupId: a.groupId }), { tabIds, groupId });
  async function open(route, groupId) {
    const page = await browser.newPage();
    if (groupId != null) await group([(await newest()).id], groupId);
    await page.goto(base + route);
    return { page, tab: await tabOf(page) };
  }
  async function agent(query, groupId) {
    const page = await browser.newPage();
    if (groupId != null) await group([(await newest()).id], groupId);
    await page.goto(E('agent.html?' + query));
    await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
    const out = await page.evaluate(() => { const text = document.getElementById('result').textContent; try { return JSON.parse(text); } catch (e) { return { ok: document.body.dataset.state === 'ok', markdown: text }; } });
    await page.close();
    return out;
  }
  async function claim(key, route, groupId, extra = '') {
    const page = await browser.newPage();
    const id = (await newest()).id;
    if (groupId != null) await group([id], groupId);
    await page.goto(E('agent.html?cmd=open&sessionKey=' + key + extra + '&url=' + encodeURIComponent(base + route)));
    await page.waitForURL(base + route, { timeout: 10000 });
    await page.waitForLoadState('load');
    return { page, tab: { id } };
  }
  const stored = (id) => settings.evaluate(async (sid) => {
    const { openDB, getAllBySession, loadSession, get } = await import('/db.js');
    const db = await openDB();
    try {
      const dump = await loadSession(db, sid);
      return { text: JSON.stringify(dump.chunks), session: await get(db, 'sessions', sid), steps: await getAllBySession(db, 'steps', sid), tabs: await getAllBySession(db, 'tabs', sid) };
    } finally { db.close(); }
  }, id);
  const health = (key, groupId, extra = '') => agent('cmd=health&agent=aside' + (key ? '&sessionKey=' + key : '') + extra, groupId);
  const row = (h, tabId) => (h.result?.tabs || []).find((t) => t.tabId === tabId);
  async function until(fn, ms = 20000, every = 1200) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) { last = await fn(); if (last?.done) return last; await sleep(every); }
    return last;
  }

  const seed = await open('/seed');
  const groupId = await group([seed.tab.id]);
  const a1 = await claim('task-a', '/a1', groupId, '&start=true&agent=aside');
  const b1 = await claim('task-b', '/b1', groupId, '&start=true&agent=aside');
  const idA = (await agent('cmd=status&sessionKey=task-a&agent=aside', groupId)).result.sessionId;
  const idB = (await agent('cmd=status&sessionKey=task-b&agent=aside', groupId)).result.sessionId;
  await sleep(1000);

  const hA = await health('task-a', groupId);
  check('health: a recording with its tab attached is ok', hA.ok && hA.result.sessionId === idA && hA.result.state !== 'failing' && row(hA, a1.tab.id)?.state === 'ok', hA);
  check('health lists only the caller\'s own tabs', hA.ok && hA.result.tabs.every((t) => t.tabId === a1.tab.id) && !row(hA, b1.tab.id), hA.result?.tabs);
  check('health carries no address, title or page text', hA.ok && !/localhost|SECRET-TITLE|loaded \/|http/.test(JSON.stringify(hA.result)), hA.result);
  const two = await health('task-a', groupId);
  check('with two keyed tasks live, the unclaimed tab of the group is named by id', two.ok && two.result.problems.some((p) => p.code === 'unclaimed_tab' && p.tabId === seed.tab.id) && two.result.state === 'degraded', two.result);
  const foreign = await health('task-b', groupId, '&id=' + idA);
  const nokey = await health('', groupId);
  check('another key, or no key, gets no health for the recording', !foreign.ok && !nokey.ok, [foreign, nokey]);
  const internal = await settings.evaluate((sid) => Promise.all([chrome.runtime.sendMessage({ cmd: 'health' }), chrome.runtime.sendMessage({ cmd: 'health', sessionId: sid })]), idA);
  check('Offview\'s own pages: health is "stopped" for the person\'s recording (none), and by id for an agent recording', internal[0]?.state === 'stopped' && internal[1]?.sessionId === idA && ['ok', 'degraded'].includes(internal[1]?.state), internal);

  // --- a tab that never attaches (the never-captured tab of the live Aside run) ---
  const stuck = await open('/stuck', groupId);
  await settings.evaluate((tabId) => chrome.storage.local.set({ abxTestInjection: { tabId }, abxTestInjectionHits: 0 }), stuck.tab.id);
  const add = { ok: true, result: await holdTabs(browser.serviceWorkers()[0] || worker, 'task-a', stuck.tab.id) };
  const added = add.result?.tabs?.find((t) => t.tabId === stuck.tab.id);
  check('add-tabs says the tab joined but is not being captured', add.ok && added?.outcome === 'added' && added.capturing === false, add);
  const bad = await until(async () => {
    const h = await health('task-a', groupId);
    const t = row(h, stuck.tab.id);
    return { h, t, done: t?.state === 'not_attached' && t.repair.attempts >= 2 && h.result.problems.some((p) => p.code === 'tab_not_attached' && p.tabId === stuck.tab.id) };
  });
  check('the tab shows as not_attached with repair attempts, and the recording as degraded', bad.done && bad.h.result.state === 'degraded' && row(bad.h, a1.tab.id)?.state === 'ok', bad.h?.result);
  check('health says what to do about it', bad.done && /reconnect|Reload/.test(bad.h.result.problems.find((p) => p.tabId === stuck.tab.id)?.action || ''), bad.h?.result?.problems);
  const hits = await settings.evaluate(async () => (await chrome.storage.local.get('abxTestInjectionHits')).abxTestInjectionHits);
  check('the watchdog retried the attach by itself', hits >= 2 && bad.t?.repair.attempts >= 2, { hits, repair: bad.t?.repair });
  const hBmid = await health('task-b', groupId);
  check('the other task\'s health does not show this tab', hBmid.ok && !row(hBmid, stuck.tab.id) && row(hBmid, b1.tab.id)?.state === 'ok', hBmid.result);
  const midA = await stored(idA);
  check('the recording keeps its health summary on the record', midA.session.health?.state === 'degraded' && midA.session.health.problems.includes('tab_not_attached'), midA.session.health);

  // the tab becomes reachable: the next retry attaches it, with no reload and no new command
  await settings.evaluate(() => chrome.storage.local.remove('abxTestInjection'));
  const good = await until(async () => {
    const h = await health('task-a', groupId);
    const t = row(h, stuck.tab.id);
    return { h, t, done: t?.state === 'ok' };
  });
  check('once reachable, the tab is attached again without a reload', good.done, good.h?.result);
  await stuck.page.locator('#note').evaluate((el) => { el.textContent = 'STUCK-TAB-NOW-RECORDED'; });
  await sleep(1500);
  // --- the browser discards a recorded background tab and gives it a NEW tab id (asked for here; Memory Saver
  // itself is held off): the same logical tab goes on, with a gap for the time it was asleep ---
  const nap = await claim('task-c', '/nap', groupId, '&start=true&agent=aside');
  const idC = (await agent('cmd=status&sessionKey=task-c&agent=aside', groupId)).result.sessionId;
  await nap.page.locator('#note').evaluate((el) => { el.textContent = 'BEFORE-THE-NAP'; });
  await sleep(1500);
  await settings.evaluate((id) => chrome.tabs.discard(id), nap.tab.id);
  await sleep(1500);
  const napNow = async () => (await settings.evaluate(async (url) => (await chrome.tabs.query({})).filter((x) => x.url === url).map((x) => ({ id: x.id, discarded: x.discarded, autoDiscardable: x.autoDiscardable })), base + '/nap'))[0];
  const asleep = await napNow();
  console.log('INFO discard: tab id ' + nap.tab.id + ' -> ' + JSON.stringify(asleep));
  const hC = await health('task-c', groupId);
  const napRow = (h) => (h.result?.tabs || []).find((t) => t.tabId === nap.tab.id);
  check('a discarded tab is still the recording\'s tab, reported as discarded with an open gap, and is not a problem', hC.ok && asleep?.discarded === true && napRow(hC)?.state === 'discarded' && hC.result.tabs.length === 1 && hC.result.gaps.some((g) => g.tabId === nap.tab.id && g.reason === 'discarded' && g.to == null) && !hC.result.problems.some((p) => /^tab_/.test(p.code)), hC.result);
  const strays = async () => {
    const hs = [await health('task-a', groupId), await health('task-b', groupId), await health('task-c', groupId)];
    return { ok: hs.every((h) => h.ok), named: hs.flatMap((h) => (h.result?.problems || []).filter((p) => p.code === 'unclaimed_tab' && (p.tabId === nap.tab.id || p.tabId === asleep.id)).map((p) => p.tabId)) };
  };
  const strayAsleep = await strays();
  check('asleep under its new id, the tab is not called unclaimed to any task of the group', strayAsleep.ok && asleep.id !== nap.tab.id && !strayAsleep.named.length, strayAsleep);
  const markC = await agent('cmd=mark&sessionKey=task-c&agent=aside&label=' + encodeURIComponent('while asleep'), groupId);
  const addC = await agent('cmd=tabs.add&sessionKey=task-c&agent=aside&tabIds=' + asleep.id, groupId);
  check('mark and add-tabs keep working; the tab under its new id is already the recording\'s', markC.ok && addC.ok && addC.result.tabs[0]?.outcome === 'already', [markC, addC]);
  // the worker dies between the discard and the reload: what it knew in memory is gone. The page says for itself
  // that it was discarded (document.wasDiscarded in its first message), and the gap still ends with the reload.
  const cdp = await browser.newCDPSession(settings);
  await cdp.send('ServiceWorker.enable');
  await (browser.serviceWorkers()[0] || worker).evaluate(() => { globalThis.__abxOldWorker = true; });
  await cdp.send('ServiceWorker.stopAllWorkers');
  await sleep(800);
  await settings.evaluate((id) => chrome.tabs.reload(id), asleep.id);
  const back = await until(async () => { const h = await health('task-c', groupId); return { h, done: h.ok && napRow(h)?.state === 'ok' && !h.result.gaps.some((g) => g.to == null) }; });
  check('after it is reloaded the tab records again and the gap is closed', back.done, back.h?.result);
  const newWorker = await browser.serviceWorkers()[0].evaluate(() => globalThis.__abxOldWorker !== true);
  const helloC = (await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'diag.export' }))).entries.filter((e) => e.type === 'page.hello' && e.tabId === asleep.id);
  check('a new worker took over, and the reloaded page\'s first message says it was discarded', newWorker && helloC.length >= 1 && helloC[0].wasDiscarded === true, { newWorker, helloC });
  const strayAwake = await strays();
  check('awake again, it is still not called unclaimed to any task', strayAwake.ok && !strayAwake.named.length, strayAwake);
  const stopC = await agent('cmd=stop&sessionKey=task-c&agent=aside', groupId);
  await sleep(1200);
  const Cs = await stored(idC);
  const naps = Cs.steps.filter((s) => s.kind === 'gap');
  check('the discarded period is kept as one gap row with reason discarded', naps.length === 1 && naps[0].reason === 'discarded' && naps[0].tabId === nap.tab.id && naps[0].to > naps[0].from, naps);
  const lifeC = Cs.steps.filter((x) => x.kind === 'discarded' || x.kind === 'restored').map((x) => x.kind);
  check('one "discarded" and one "reloaded after discard" step, though both the browser\'s event and the page said so', lifeC.join() === 'discarded,restored', lifeC);
  const napChunks = await settings.evaluate(async (sid) => { const { openDB, getAllBySession } = await import('/db.js'); const db = await openDB(); try { return (await getAllBySession(db, 'chunks2', sid)).map((c) => ({ tabId: c.tabId, pageId: c.pageId, full: c.full, t0: c.t0 })); } finally { db.close(); } }, idC);
  const sides = new Set(napChunks.filter((c) => c.full > 0).map((c) => c.pageId));
  check('the recording has both sides of the gap under the one tab, each starting with a full snapshot', stopC.ok && sides.size >= 2 && napChunks.every((c) => c.tabId === nap.tab.id) && Cs.text.includes('BEFORE-THE-NAP') && Cs.tabs.length === 1 && napChunks.some((c) => c.t0 >= naps[0]?.to - 50), { sides: [...sides], tabs: [...new Set(napChunks.map((c) => c.tabId))], rows: Cs.tabs.map((t) => [t.tabId, t.status]) });
  check('the tab is given back to the browser under its new id after stop', (await napNow())?.autoDiscardable === true, await napNow());
  // --- pages that can never be recorded, and a page with nothing on it ---
  const u1 = await claim('task-u', '/u1', groupId, '&start=true&agent=aside');
  const idU = (await agent('cmd=status&sessionKey=task-u&agent=aside', groupId)).result.sessionId;
  const empty = await claim('task-u', '/empty', groupId, '&agent=aside');   // claimed, never visited again, nothing in it
  const button = await claim('task-u', '/empty-button', groupId, '&agent=aside'); // the same, plus another extension's button
  const browserPage = await browser.newPage();
  await group([(await newest()).id], groupId);
  await browserPage.goto('chrome://version');
  const browserTab = (await newest()).id;
  const gallery = await open('/gallery', groupId);
  await settings.evaluate((tabId) => chrome.storage.local.set({ abxTestInjection: { tabId, message: 'The extensions gallery cannot be scripted.' }, abxTestInjectionHits: 0 }), gallery.tab.id);
  const addU = { ok: true, result: await holdTabs(browser.serviceWorkers()[0] || worker, 'task-u', [browserTab, gallery.tab.id]) };
  check('pages no extension can record can be claimed, and are said not to be capturing', addU.ok && addU.result.tabs.every((t) => t.outcome === 'added' && t.capturing === false), addU);
  const cannot = await until(async () => {
    const h = await health('task-u', groupId);
    return { h, done: h.ok && row(h, browserTab)?.state === 'unsupported' && row(h, gallery.tab.id)?.state === 'unsupported' && row(h, empty.tab.id)?.state === 'blank' };
  }, 30000, 2000);
  const hU = cannot.h?.result || {};
  check('a browser page and a page the browser refuses to script are "unsupported"', cannot.done || (row(cannot.h, browserTab)?.state === 'unsupported' && row(cannot.h, gallery.tab.id)?.state === 'unsupported'), hU);
  const said = (hU.problems || []).filter((p) => p.code === 'tab_unsupported');
  check('health says so plainly, once per tab, with nothing to do', said.length === 2 && said.every((p) => p.message === 'This page cannot be recorded by a browser extension.' && p.action === 'Nothing to do; the rest of the recording continues.'), hU.problems);
  check('an empty page in a claimed tab nobody looks at is reported blank', row(cannot.h, empty.tab.id)?.state === 'blank' && (hU.problems || []).some((p) => p.code === 'tab_blank' && p.tabId === empty.tab.id), hU);
  check('the recording is degraded, not failing: its good tab still records', hU.state === 'degraded' && row(cannot.h, u1.tab.id)?.state === 'ok', hU);
  const withButton = await until(async () => { const h = await health('task-u', groupId); return { h, done: row(h, button.tab.id)?.state === 'blank' }; }, 20000, 2000);
  check('an empty page with another extension\'s floating button in it is blank too', withButton.done && (withButton.h.result.problems || []).some((p) => p.code === 'tab_blank' && p.tabId === button.tab.id), withButton.h?.result);
  const hits0 = await settings.evaluate(async () => (await chrome.storage.local.get('abxTestInjectionHits')).abxTestInjectionHits);
  await sleep(7000);
  const later = await health('task-u', groupId);
  const hits1 = await settings.evaluate(async () => (await chrome.storage.local.get('abxTestInjectionHits')).abxTestInjectionHits);
  check('no repair loop on a page that cannot be recorded', hits1 === hits0 && [browserTab, gallery.tab.id].every((id) => row(later, id)?.repair.attempts === 0 && row(later, id)?.action === 'none'), { hits0, hits1, tabs: later.result?.tabs });
  // the browser page goes to a web page: it is recorded from then on and its gap ends
  await settings.evaluate(() => chrome.storage.local.remove('abxTestInjection'));
  await browserPage.goto(base + '/now-a-web-page');
  const web = await until(async () => { const h = await health('task-u', groupId); return { h, done: h.ok && row(h, browserTab)?.state === 'ok' }; });
  check('once the tab shows a web page it is recorded', web.done, web.h?.result);
  await agent('cmd=stop&sessionKey=task-u&agent=aside', groupId);
  await sleep(1200);
  const Us = await stored(idU);
  const ugaps = Us.steps.filter((s) => s.kind === 'gap');
  check('one gap row per unsupported tab, with the reason; the first closed when the tab reached a web page', ugaps.filter((g) => g.reason === 'unsupported').length === 2 && ugaps.filter((g) => g.tabId === browserTab).length === 1 && Us.text.includes('loaded /now-a-web-page'), ugaps);
  check('nothing of the browser page was recorded', !/chrome:\/\/version|Command Line|Executable Path/.test(Us.text));

  const stop = await agent('cmd=stop&sessionKey=task-a&agent=aside', groupId);
  check('stop', stop.ok && stop.result.recording === false, stop);
  const after = await health('task-a', groupId);
  check('health after stop: the caller is told it is not recording', !after.ok && after.error.code === 'conflict', after);
  await agent('cmd=stop&sessionKey=task-b&agent=aside', groupId);
  await sleep(1200);
  const A = await stored(idA), B = await stored(idB);
  const gaps = A.steps.filter((s) => s.kind === 'gap' && s.tabId === stuck.tab.id);
  check('the time the tab was not recorded is kept as a gap with its reason', gaps.length === 1 && gaps[0].reason === 'not_attached' && gaps[0].to > gaps[0].from, A.steps.filter((s) => s.kind === 'gap'));
  check('the tab\'s page is in the recording from the re-attach on', A.text.includes('STUCK-TAB-NOW-RECORDED') && A.text.includes('loaded /stuck'));
  check('the other recording has no gap and none of this tab', !B.steps.some((s) => s.kind === 'gap') && !/stuck|STUCK/.test(B.text));
  check('the record ends with the last health seen while recording', A.session.health?.state === 'ok' || A.session.health?.state === 'degraded', A.session.health);
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(root, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'keyed health: all checks passed');
process.exit(failed ? 1 : 0);
