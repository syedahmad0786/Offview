// The control panel lists live agent recordings (regression, live Aside finding: the panel showed nothing while keyed
// recordings ran). Two keyed recordings run in one tab group; one gets a tab the recorder cannot reach. The panel
// shows a row for each with the agent's name, tab count and health in words, the unhealthy one with its warning,
// never a session key, address or title; Stop on a row ends that recording only, and it is saved.
// Usage: node tests/e2e/popup-agents.mjs     (ABX_SHOTS=<dir> also saves screenshots)
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const SHOTS = process.env.ABX_SHOTS || '';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-popup-agents-'));
const ext = path.join(root, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
// the recorder cannot be put into one chosen tab while abxTestInjection names it
const swPath = path.join(ext, 'sw.js');
await fs.writeFile(swPath, `
const testExecuteScript = chrome.scripting.executeScript.bind(chrome.scripting);
chrome.scripting.executeScript = async (options) => {
  const { abxTestInjection } = await chrome.storage.local.get('abxTestInjection');
  if (abxTestInjection?.tabId === options.target.tabId) throw new Error('Synthetic executeScript failure');
  return testExecuteScript(options);
};
` + await fs.readFile(swPath, 'utf8'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>SECRET-TITLE ' + req.url + '</title><p>loaded ' + req.url + '</p>');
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
    const out = await page.evaluate(() => JSON.parse(document.getElementById('result').textContent));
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
  async function until(fn, ms = 20000, every = 500) {
    const end = Date.now() + ms;
    let last;
    while (Date.now() < end) { last = await fn(); if (last?.done) return last; await sleep(every); }
    return last;
  }

  const popup = await browser.newPage();
  await popup.setViewportSize({ width: 360, height: 600 });
  await popup.goto(E('popup.html'));
  await popup.waitForFunction(() => document.body.classList.contains('is-ready'));
  const rows = () => popup.evaluate(() => [...document.querySelectorAll('#agents > li')].map((li) => ({
    id: li.dataset.id, state: li.dataset.state, name: li.querySelector('.pp-agent-name').textContent,
    stateText: li.querySelector('.pp-agent-state').textContent, meta: li.querySelector('.pp-agent-meta').textContent,
    stop: li.querySelector('button[data-stop]')?.getAttribute('aria-label') || '', stopTag: li.querySelector('[data-stop]')?.tagName,
    health: [...li.querySelectorAll('.pp-health-list li')].map((x) => x.textContent), healthOn: li.querySelector('.pp-agent-health').classList.contains('is-on'),
    warn: (() => { const w = li.querySelector('.pp-agent-warn'); return w && !w.hidden && w.getBoundingClientRect().height > 0 ? w.textContent : ''; })(),
  })));
  const blockShown = () => popup.evaluate(() => { const b = document.getElementById('agents-block'); return !b.classList.contains('hidden') && b.getBoundingClientRect().height > 0; });
  check('no agent recording: the block is hidden', !(await blockShown()) && (await rows()).length === 0);
  if (SHOTS) await popup.screenshot({ path: path.join(SHOTS, 'popup-agents-before.png') });

  const KEY_A = 'task-alpha-KEYSECRET';
  const KEY_B = 'task-beta-KEYSECRET';
  const seed = await open('/seed');
  const groupId = await group([seed.tab.id]);
  const a1 = await claim(KEY_A, '/a1', groupId, '&start=true&agent=aside');
  await sleep(1100);
  const b1 = await claim(KEY_B, '/b1', groupId, '&start=true&agent=aside');
  const b2 = await claim(KEY_B, '/b2', groupId, '&agent=aside');
  const idA = (await agent('cmd=status&sessionKey=' + KEY_A + '&agent=aside', groupId)).result.sessionId;
  const idB = (await agent('cmd=status&sessionKey=' + KEY_B + '&agent=aside', groupId)).result.sessionId;

  const both = await until(async () => { const r = await rows(); return { r, done: r.length === 2 && r[1].meta.startsWith('2 tabs') }; });
  check('two live agent recordings: one row each, oldest first', both.done && both.r[0].id === idA && both.r[1].id === idB, both.r);
  check('each row names the agent and its tabs, elapsed time and start time', both.done && both.r.every((r) => r.name === 'aside') &&
    /^1 tab \u00b7 \d+:\d\d \u00b7 started \d\d:\d\d:\d\d$/.test(both.r[0].meta) && /^2 tabs \u00b7 /.test(both.r[1].meta) && both.r[0].meta.split('started')[1] !== both.r[1].meta.split('started')[1], both.r);
  check('each row has a real Stop button with a name that tells the recordings apart', both.done && both.r.every((r) => r.stopTag === 'BUTTON' && /^Stop the recording by aside, started /.test(r.stop)) && both.r[0].stop !== both.r[1].stop, both.r);
  check('the header says agents are recording', await popup.evaluate(() => document.getElementById('state').textContent.trim() === '2 agents are recording'), await popup.evaluate(() => document.getElementById('state').textContent));
  check('the person\'s own Record button is still offered (nothing of theirs is recording)', await popup.evaluate(() => document.getElementById('toggle').textContent.trim() === 'Record'));

  // A tab that was open before a recording started is in it only when the agent names that exact tab, and then the
  // person is told on the row. The seed tab is in the tasks' tab group and was open before both recordings.
  check('a tab that was open before both recordings is in neither, and no row warns', both.done && both.r.every((r) => r.warn === ''), both.r);
  const old = await agent('cmd=tabs.add&sessionKey=' + KEY_B + '&agent=aside&tabIds=' + seed.tab.id, groupId);
  check('claimed by its id, the reply says it was open before', old.ok && old.result.tabs?.length === 1 && old.result.tabs[0].outcome === 'added' && old.result.tabs[0].preexisting === true, old);
  const warned = await until(async () => { const r = await rows(); return { r, done: r.length === 2 && /^3 tabs /.test(r[1].meta) && r[1].warn !== '' }; });
  check('its row counts the tab and warns that it was open before the recording started', warned.done && warned.r[1].id === idB &&
    warned.r[1].warn === 'Includes 1 tab that was open before this recording started', warned.r);
  check('the other recording\'s row has no such warning', warned.done && warned.r[0].id === idA && warned.r[0].warn === '' && /^1 tab /.test(warned.r[0].meta), warned.r);
  if (SHOTS) await popup.screenshot({ path: path.join(SHOTS, 'popup-agents-preexisting.png') });

  // one recording gets a tab the recorder cannot reach
  const stuck = await open('/stuck', groupId);
  await settings.evaluate((tabId) => chrome.storage.local.set({ abxTestInjection: { tabId } }), stuck.tab.id);
  const add = await agent('cmd=tabs.add&sessionKey=' + KEY_A + '&agent=aside&tabIds=' + stuck.tab.id, groupId);
  check('the unreachable tab joined the first recording', add.ok, add);
  const bad = await until(async () => { const r = await rows(); return { r, done: r[0]?.health.some((x) => /not connected to the recorder/.test(x)) }; }, 30000);
  check('the unhealthy recording says so in words and shows its warning under the row', bad.done && bad.r[0].id === idA && ['degraded', 'failing'].includes(bad.r[0].state) &&
    ['Needs attention', 'Not recording'].includes(bad.r[0].stateText) && bad.r[0].healthOn, bad.r);
  check('the warning is not shown under the other recording for this tab', bad.done && bad.r[1].id === idB && !bad.r[1].health.some((x) => /not connected/.test(x)), bad.r);
  const dom = await popup.evaluate(() => { const b = document.getElementById('agents-block'); return { block: b.innerHTML + '\n' + b.innerText, page: document.body.innerHTML + '\n' + document.body.innerText }; });
  check('no session key is anywhere in the panel', !/KEYSECRET|task-alpha|task-beta/.test(dom.page), dom.page.match(/.{0,60}(KEYSECRET|task-alpha|task-beta).{0,60}/)?.[0]);
  check('no address, title or page text is in the agent recordings block', !/localhost|SECRET-TITLE|loaded \//.test(dom.block), dom.block.match(/.{0,60}(localhost|SECRET-TITLE|loaded \/).{0,60}/)?.[0]);
  const wire = await popup.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agents.live' }));
  check('the worker\'s reply carries no key either', wire.recordings?.length === 2 && !/KEYSECRET|task-alpha|task-beta|localhost|SECRET-TITLE/.test(JSON.stringify(wire)), wire);
  const fit = await popup.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, over: [...document.querySelectorAll('#agents-block *')].filter((el) => el.getBoundingClientRect().right > 360.5).length }));
  check('no horizontal overflow at 360 px', fit.sw <= fit.cw && fit.over === 0, fit);
  if (SHOTS) await popup.screenshot({ path: path.join(SHOTS, 'popup-agents-after.png') });

  // keyboard: the Stop buttons are in the tab order, and a refresh does not take focus away
  await popup.locator('#agents button[data-stop="' + idB + '"]').focus();
  await sleep(2300);
  check('focus stays on a Stop button across refreshes', await popup.evaluate((id) => document.activeElement?.dataset?.stop === id, idB));

  await popup.keyboard.press('Enter');
  const one = await until(async () => { const r = await rows(); return { r, done: r.length === 1 }; });
  check('Stop ends that recording only', one.done && one.r[0].id === idA, one.r);
  check('the header counts the one that is left', await popup.evaluate(() => document.getElementById('state').textContent.trim() === 'An agent is recording'));
  const stA = await agent('cmd=status&sessionKey=' + KEY_A + '&agent=aside', groupId);
  const stB = await agent('cmd=status&sessionKey=' + KEY_B + '&agent=aside', groupId);
  check('the other task is still recording; the stopped one says so to its agent', stA.result?.recording === true && stA.result.sessionId === idA && stB.result?.recording === false, [stA, stB]);
  const saved = await until(async () => {
    const s = await settings.evaluate(async (sid) => {
      const { openDB, get, getAllBySession } = await import('/db.js');
      const db = await openDB();
      try { return { session: await get(db, 'sessions', sid), tabs: (await getAllBySession(db, 'tabs', sid)).length }; } finally { db.close(); }
    }, idB);
    return { s, done: !!s.session?.endedAt };
  });
  check('the stopped recording is saved with its three tabs (two it opened, one it claimed) and says the person stopped it', saved.done && saved.s.tabs === 3 && saved.s.session.stopReason === 'person', saved.s);
  const bogus = await popup.evaluate(() => Promise.all([chrome.runtime.sendMessage({ cmd: 'agents.stop', sessionId: 'nope' }), chrome.runtime.sendMessage({ cmd: 'agents.stop' })]));
  check('stopping an unknown recording does nothing', bogus.every((r) => r && r.ok === false) && (await rows()).length === 1, bogus);

  const stopA = await agent('cmd=stop&sessionKey=' + KEY_A + '&agent=aside', groupId);
  const none = await until(async () => { const r = await rows(); return { r, done: r.length === 0 && !(await blockShown()) }; });
  check('when the agent stops the last one the block goes away', stopA.ok && none.done, [stopA, none.r]);
  check('and the header is back to Not recording', await popup.evaluate(() => document.getElementById('state').textContent.trim() === 'Not recording'));
  void a1; void b1; void b2;
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(root, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'popup agent recordings: all checks passed');
process.exit(failed ? 1 : 0);
