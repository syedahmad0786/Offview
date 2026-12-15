// A tab that closes (or a recording that stops) before anything of the tab was stored must never be a silent empty
// row: the tab row says so (status 'uncaptured', uncapturedReason, closedAt), one 'uncaptured' step says so, health
// names it for the rest of the recording and on the record after stop, the SOP lists it as "(not captured)", and
// Studio lists it as not captured and leaves it out of the video. Nothing is back-filled.
// Usage: node tests/e2e/closed-early.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-closed-early-'));
const ext = path.join(root, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
// the recorder cannot be put into one chosen tab while abxTestInjection names it
const swPath = path.join(ext, 'sw.js');
await fs.writeFile(swPath, `
const testExecuteScript = chrome.scripting.executeScript.bind(chrome.scripting);
chrome.scripting.executeScript = async (options) => {
  const { abxTestInjection } = await chrome.storage.local.get('abxTestInjection');
  if (abxTestInjection?.tabId === options.target.tabId || (abxTestInjection?.except && !abxTestInjection.except.includes(options.target.tabId))) {
    if (abxTestInjection.delayMs) await new Promise((res) => setTimeout(res, abxTestInjection.delayMs));
    else throw new Error(abxTestInjection.message || 'Synthetic executeScript failure');
  }
  return testExecuteScript(options);
};
` + await fs.readFile(swPath, 'utf8'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  if (req.url.startsWith('/empty')) return res.end('');
  res.end('<!doctype html><title>SECRET-TITLE ' + req.url + '</title><button id="go">Open report</button><a id="pop" target="_blank" href="/opened-from-here">Open in a new tab</a><p id="note">loaded ' + req.url + '</p>');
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


  const stub = (v) => settings.evaluate((x) => (x ? chrome.storage.local.set({ abxTestInjection: x }) : chrome.storage.local.remove('abxTestInjection')), v);
  const chunksOf = (sid) => settings.evaluate(async (id) => { const { openDB, getAllBySession } = await import('/db.js'); const db = await openDB(); try { return (await getAllBySession(db, 'chunks2', id)).map((c) => ({ tabId: c.tabId, full: c.full, n: c.n })); } finally { db.close(); } }, sid);
  const facts = async (sid, tabId) => {
    const d = await stored(sid);
    return { row: d.tabs.find((t) => t.tabId === tabId), steps: d.steps.filter((s) => s.tabId === tabId), chunks: (await chunksOf(sid)).filter((c) => c.tabId === tabId), session: d.session };
  };
  const lostProblem = (h, tabId) => (h.result?.problems || []).find((p) => p.code === 'tab_closed_uncaptured' && p.tabId === tabId);

  // --- an agent's recording: a claimed tab the recorder never reaches, closed again ---
  const seed = await open('/seed');
  const groupId = await group([seed.tab.id]);
  const a1 = await claim('task-a', '/a1', groupId, '&start=true&agent=aside');
  const idA = (await agent('cmd=status&sessionKey=task-a&agent=aside', groupId)).result.sessionId;
  const lostPage = await browser.newPage();
  const lostId = (await newest()).id;
  await group([lostId], groupId);
  await stub({ tabId: lostId });
  await lostPage.goto(E('agent.html?cmd=open&sessionKey=task-a&agent=aside&url=' + encodeURIComponent(base + '/lost-page')));
  await lostPage.waitForURL(base + '/lost-page', { timeout: 10000 });
  await sleep(700);
  await lostPage.close();
  const hA = await until(async () => { const h = await health('task-a', groupId); return { h, done: !!lostProblem(h, lostId) }; }, 8000, 500);
  const p = lostProblem(hA.h, lostId);
  check('health names the tab that closed before recording could start', hA.done && p.message === 'A tab closed before recording could start.' && p.action === 'Open the page again through open if you still need it.', hA.h?.result);
  check('the recording is degraded, not failing, and the closed tab is not one of its tabs', hA.h.result.state === 'degraded' && !row(hA.h, lostId) && row(hA.h, a1.tab.id)?.state === 'ok', hA.h.result);
  check('health carries no address, title or page text', !/localhost|SECRET-TITLE|lost-page|http/.test(JSON.stringify(hA.h.result)), hA.h.result);
  const fA = await facts(idA, lostId);
  check('its row says so: uncaptured, why, and when it closed', fA.row?.status === 'uncaptured' && fA.row.uncapturedReason === 'closed_early' && Number.isFinite(fA.row.closedAt), fA.row);
  const early = fA.steps.filter((s) => s.kind === 'uncaptured');
  check('one step says so', early.length === 1 && early[0].reason === 'closed_early' && early[0].label === 'Closed before recording could start' && early[0].ts === fA.row.closedAt, early);
  check('nothing of the tab was stored', fA.chunks.length === 0, fA.chunks);
  // a second claimed tab the recorder can never get into, which stays open to the end: the older "could not start"
  // (no reason on its row); the SOP must not be silent about it either
  const stuckPage = await browser.newPage();
  const stuckId = (await newest()).id;
  await group([stuckId], groupId);
  await stub({ tabId: stuckId });
  await stuckPage.goto(E('agent.html?cmd=open&sessionKey=task-a&agent=aside&url=' + encodeURIComponent(base + '/stuck-page')));
  await stuckPage.waitForURL(base + '/stuck-page', { timeout: 10000 });
  const a2 = await claim('task-a', '/a2', groupId, '&agent=aside');
  await a2.page.locator('#note').evaluate((el) => { el.textContent = 'WORK-GOES-ON'; });
  await sleep(6000);
  const hLater = await health('task-a', groupId);
  check('health still says so later, with the other tabs healthy', !!lostProblem(hLater, lostId) && hLater.result.state === 'degraded' && row(hLater, a2.tab.id)?.state === 'ok', hLater.result);
  const live = (await stored(idA)).session.health;
  check('it is on the recording\'s own health record', live?.problems?.includes('tab_closed_uncaptured') && live.state === 'degraded', live);
  await agent('cmd=stop&sessionKey=task-a&agent=aside', groupId);
  await sleep(1500);
  const afterStop = await stored(idA);
  check('and stays there after stop', afterStop.session.health?.problems?.includes('tab_closed_uncaptured') && afterStop.session.health.state === 'degraded' && !!afterStop.session.endedAt, afterStop.session.health);
  check('still one step and one flagged row after stop', afterStop.steps.filter((s) => s.kind === 'uncaptured').length === 1 && afterStop.tabs.filter((t) => t.uncapturedReason).length === 1, afterStop.tabs.map((t) => [t.tabId, t.status, t.uncapturedReason]));
  const stuckRow = afterStop.tabs.find((t) => t.tabId === stuckId);
  check('the tab that stayed open and never attached keeps the older status, with no reason', stuckRow?.status === 'uncaptured' && !stuckRow.uncapturedReason && !(await chunksOf(idA)).some((c) => c.tabId === stuckId), stuckRow && { ...stuckRow, favicon: '' });

  // --- the person's own recording: a tab of it closes before the recorder is in ---
  const m1 = await open('/mine-1'), m2 = await open('/mine-2');
  await stub({ tabId: m2.tab.id });
  const person = await settings.evaluate((ids) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds: ids } }), [m1.tab.id, m2.tab.id]);
  await sleep(400);
  await m2.page.close();
  const hP = await until(async () => { const h = await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'health' })); return { h, done: (h?.problems || []).some((x) => x.code === 'tab_closed_uncaptured') }; }, 8000, 500);
  const fP = await facts(person.sessionId, m2.tab.id);
  check('the person\'s recording flags it the same way', hP.done && hP.h.state === 'degraded' && fP.row?.status === 'uncaptured' && fP.row.uncapturedReason === 'closed_early' && fP.steps.filter((s) => s.kind === 'uncaptured').length === 1 && fP.chunks.length === 0, { h: hP.h, row: fP.row });
  // a tab that was recorded and then closed is an ordinary closed tab
  await m1.page.locator('#note').evaluate((el) => { el.textContent = 'RECORDED-THEN-CLOSED'; });
  await sleep(1500);
  await m1.page.close();
  await sleep(1500);
  const fM1 = await facts(person.sessionId, m1.tab.id);
  check('a tab that was recorded and then closed is a closed tab, not flagged', fM1.row?.status === 'closed' && !fM1.row.uncapturedReason && fM1.chunks.length > 0 && !fM1.steps.some((s) => s.kind === 'uncaptured'), fM1.row);
  await stub(null);
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', openViewer: false }));
  await sleep(1500);

  // --- closed 300 ms after a real claim, ten times: fully captured or flagged, never an empty row nobody explains ---
  const b1 = await claim('task-b', '/b1', groupId, '&start=true&agent=aside');
  const idB = (await agent('cmd=status&sessionKey=task-b&agent=aside', groupId)).result.sessionId;
  const quick = [];
  for (let i = 0; i < 10; i++) {
    const q = await claim('task-b', '/quick-' + i, groupId, '&agent=aside');
    await sleep(300);
    await q.page.close();
    quick.push(q.tab.id);
    await sleep(200);
  }
  await sleep(2500);
  const dB = await stored(idB), cB = await chunksOf(idB);
  const outcome = quick.map((id) => {
    const r = dB.tabs.find((t) => t.tabId === id), n = cB.filter((c) => c.tabId === id), flag = dB.steps.filter((s) => s.tabId === id && s.kind === 'uncaptured');
    return !r ? 'no-row' : n.some((c) => c.full > 0) && !r.uncapturedReason && !flag.length ? 'captured'
      : !n.length && r.status === 'uncaptured' && r.uncapturedReason === 'closed_early' && flag.length === 1 ? 'flagged' : 'SILENT:' + JSON.stringify([r.status, r.uncapturedReason, n.length, flag.length]);
  });
  console.log('INFO closed 300 ms after the claim, 10 tabs: ' + JSON.stringify(outcome.reduce((o, x) => ({ ...o, [x]: (o[x] || 0) + 1 }), {})));
  check('each of the ten is fully captured or flagged', outcome.every((x) => x === 'captured' || x === 'flagged'), outcome);
  const hB = await health('task-b', groupId);
  const flaggedIds = quick.filter((id, i) => outcome[i] === 'flagged');
  check('health names exactly the flagged ones', flaggedIds.every((id) => lostProblem(hB, id)) && (hB.result.problems || []).filter((x) => x.code === 'tab_closed_uncaptured').length === flaggedIds.length, hB.result);
  await agent('cmd=stop&sessionKey=task-b&agent=aside', groupId);

  // --- a recording that stops before the recorder is in one of its tabs: flagged when the recording is final ---
  const s1 = await open('/slow-1');
  const S = await worker.evaluate((ids) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: ids, startedBy: { agent: 'aside', via: 'page', callerKey: 'task-s' } }), [s1.tab.id]);
  await sleep(1200);
  await stub({ except: [s1.tab.id], delayMs: 6000 });
  const [late] = await Promise.all([browser.waitForEvent('page'), s1.page.click('#pop')]);
  await late.waitForURL(base + '/opened-from-here');
  const lateId = (await newest()).id;
  await sleep(500);
  await worker.evaluate(() => globalThis.ABX.sessions.stop({ callerKey: 'task-s' }));
  const atStop = (await stored(S.sessionId)).tabs.find((t) => t.tabId === lateId);
  const fin = await until(async () => { const d = await stored(S.sessionId); return { d, done: !!d.session.sourceRevision }; }, 60000, 2000);
  const rowS = fin.d?.tabs.find((t) => t.tabId === lateId), stepS = fin.d?.steps.filter((x) => x.tabId === lateId && x.kind === 'uncaptured');
  check('a tab the recorder had not reached when the recording stopped is flagged once the recording is final', atStop?.status === 'live' && fin.done && rowS?.status === 'uncaptured' && rowS.uncapturedReason === 'stopped_early' && stepS.length === 1 && stepS[0].label === 'Recording stopped before this tab was recorded' && !(await chunksOf(S.sessionId)).some((c) => c.tabId === lateId), { atStop: atStop?.status, row: rowS && { ...rowS, favicon: '' }, steps: stepS, final: fin.d?.session.sourceRevision });
  check('the tab that was recorded is not flagged', fin.d?.tabs.find((t) => t.tabId === s1.tab.id)?.uncapturedReason == null && (await chunksOf(S.sessionId)).some((c) => c.tabId === s1.tab.id));
  await stub(null);

  // --- afterwards: the SOP says "(not captured)", Studio lists it as not captured, and no video can include it ---
  await until(async () => ({ done: !!(await stored(idA)).session.sourceRevision }), 60000, 2000);
  let sop = null;
  for (let k = 0; k < 40 && !(sop && sop.ok); k++) { sop = await agent('cmd=recording.sop&sessionKey=task-a&agent=aside&id=' + idA, groupId); if (!sop.ok) await sleep(1000); }
  const missedLines = (md) => String(md || '').split('\n').filter((l) => /^\d+\. Opened \*\*[^*]+\*\* \(not captured\)$/.test(l));
  check('the agent\'s SOP lists both tabs that were never recorded as opened and not captured, by site only', sop.ok && missedLines(sop.markdown).length === 2 && !/lost-page|stuck-page/.test(sop.markdown) && String(sop.markdown).split('\n').filter((l) => /^\d+\. /.test(l)).length >= 3, (sop.markdown || JSON.stringify(sop)).slice(0, 600));
  const copied = await settings.evaluate(async (id) => {
    const [{ recordingSopMarkdown }, dbm] = await Promise.all([import('/core/studio-sop.js'), import('/db.js')]);
    return (await recordingSopMarkdown(id, { dbm, settings: {}, P: null, D: null })).md;
  }, idA);
  check('Copy SOP (Library and control panel) says the same', missedLines(copied).length === 2 && !/lost-page|stuck-page/.test(copied), copied.slice(0, 600));
  const studio = await browser.newPage();
  await studio.goto(E('viewer.html?session=' + encodeURIComponent(idA)));
  await studio.waitForSelector('#accounting:not(.hidden)', { timeout: 20000 });
  const badge = await studio.locator('#accounting').innerText();
  await studio.locator('#accounting').click();
  const listed = await studio.locator('#sourcesBody li[data-uncaptured="closed_early"]').allInnerTexts();
  const sources = await studio.locator('#sourcesBody').innerText();
  check('Studio counts it and lists it as not captured, with the reason', /Capture interrupted|1 not captured/.test(badge) && /Closed before recording could start\s*1\b/.test(sources) && listed.length === 1 && /Not captured/.test(listed[0]) && /Closed before recording could start/.test(listed[0]) && /Replay captured · 2 of 4 tabs/.test(sources) && /Could not start or resume capture\s*1\b/.test(sources) && !/lost-page/.test(sources), { badge, listed, sources: sources.slice(0, 400) });
  await studio.keyboard.press('Escape');
  await studio.locator('#export').click();
  await studio.waitForSelector('#insExport[data-open]');
  await studio.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
  const lanes = await studio.locator('#insExport [data-scene-tab]').count();
  const missedRow = studio.locator('#insExport .xd-tab[data-lane-kind="uncaptured"]');
  const missedText = await missedRow.allInnerTexts();
  check('the export dialog shows it as "Not captured" and it cannot be chosen', missedText.length === 1 && /Not captured/.test(missedText[0]) && await missedRow.locator('input').isDisabled() && await missedRow.locator('[data-scene-tab]').count() === 0, missedText);
  check('the video is made of the recorded tabs only', lanes === 2 && await studio.locator('#insExport [data-scene-tab]:checked').count() <= 2 && /of 2/.test(await studio.locator('#insExport .xd-tabs summary').innerText()), { lanes, legend: await studio.locator('#insExport .xd-tabs summary').innerText() });
  await studio.close();
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(root, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'closed early: all checks passed');
process.exit(failed ? 1 : 0);
