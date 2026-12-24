// Keyed isolation: a tab a keyed recording owns is refused to every other key, whatever its share flag,
// unless the owner granted that key (tabs.grant) or the person pressed Share on the owner's row in the panel. A
// revoke, the person's un-share, or the owner's stop takes the tab back from the other task; a tab opened from a
// jointly recorded tab is the owner's.
// Usage: node tests/e2e/keyed-grants.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { holdTabs } from './held-tabs.mjs';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-grants-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Fixture ' + req.url + '</title><a id="child" href="/child" target="_blank">child</a><p id="note">loaded ' + req.url + '</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 600) : '')); if (!ok) failed++; };
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const settings = await browser.newPage();
  await settings.goto(E('settings.html#agent'));
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await settings.waitForSelector('#agent-on');
  await settings.click('label[for="agent-on"]');
  await sleep(600);
  const tabOf = (page) => settings.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url || t.pendingUrl === url)?.id, page.url());
  async function open(route) {
    const page = await browser.newPage();
    await page.goto(base + route);
    return { page, id: await tabOf(page) };
  }
  // a keyless caller uses its own agent name: one name shared with keyed tasks is refused without the key
  async function agent(key, cmd, args = {}) {
    const page = await browser.newPage();
    const q = new URLSearchParams({ cmd, agent: key ? 'aside' : 'helper', ...(key ? { sessionKey: key } : {}), ...args });
    await page.goto(E('agent.html?' + q));
    await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
    const out = await page.evaluate(() => JSON.parse(document.getElementById('result').textContent));
    await page.close();
    return out;
  }
  const owned = async (key) => (await agent(key, 'status')).result?.scope?.tabIds || [];
  const add = async (key, tabId, share = true) => (await agent(key, 'tabs.add', { tabIds: String(tabId), ...(share ? { share: 'true' } : {}) })).result?.tabs?.[0]?.outcome;

  const ta = await open('/task-a');
  const tb = await open('/task-b');
  const tc = await open('/task-c');
  const sa = await agent('key-a', 'start'), sb = await agent('key-b', 'start');
  await holdTabs(worker, 'key-a', ta.id);
  await holdTabs(worker, 'key-b', tb.id);
  check('two keyed recordings start, each with its own tab', sa.ok && sb.ok && (await owned('key-a')).includes(ta.id) && (await owned('key-b')).includes(tb.id), [sa, sb]);
  const idA = sa.result?.sessionId;
  const handleOf = async (key) => (await agent(key, 'status')).result?.startedBy?.handle;
  const hA = await handleOf('key-a'), hB = await handleOf('key-b');
  check('HANDLE each keyed task reads its own public handle in status', /^task-[A-Za-z0-9_-]{22}$/.test(hA || '') && /^task-[A-Za-z0-9_-]{22}$/.test(hB || '') && hA !== hB && sa.result?.startedBy?.handle === hA, [hA, hB, sa.result?.startedBy]);

  // --- refuse ---
  check('REFUSE another key asking to share the owner\'s tab is answered owned', await add('key-b', ta.id) === 'owned');
  // the recorder's own start, which takes share (the agent surface does not): the owner's tab stays out
  const sc = await worker.evaluate((t) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: t, share: true, startedBy: { agent: 'aside', via: 'page', callerKey: 'key-c' } }), [ta.id, tc.id]);
  check('REFUSE the share flag at start does not take it either', sc?.sessionId && sc.scope?.tabIds?.includes(tc.id) && !sc.scope.tabIds.includes(ta.id), JSON.stringify(sc).slice(0, 300));
  check('REFUSE without share it is owned as before', await add('key-b', ta.id, false) === 'owned');
  check('REFUSE the refused key records nothing of the tab', !(await owned('key-b')).includes(ta.id));

  const hC = await handleOf('key-c');
  // --- grant by owner, by handle ---
  const byKey = await agent('key-a', 'tabs.grant', { to: 'key-b', tabIds: String(ta.id) });
  check('GRANT naming the other task\'s key is refused: grants name a handle', byKey.ok === false && byKey.error.code === 'bad_request' && await add('key-b', ta.id) === 'owned', byKey);
  const bad = await agent('key-b', 'tabs.grant', { to: hC, tabIds: String(ta.id) });
  const g = await agent('key-a', 'tabs.grant', { to: hB, tabIds: String(ta.id) });
  check('only the owner grants: key-b cannot grant key-a\'s tab', bad.ok === false && bad.error.code === 'not_found' && await add('key-c', ta.id) === 'owned', bad);
  check('GRANT the owner grants key-b', g.ok && g.result.granted === true && g.result.tabIds?.includes(ta.id), g);
  check('GRANT key-b with share now records the tab', await add('key-b', ta.id) === 'added' && (await owned('key-b')).includes(ta.id));
  check('GRANT the owner keeps it', (await owned('key-a')).includes(ta.id));
  check('GRANT a key the owner did not name is still refused', await add('key-c', ta.id) === 'owned');
  // a tab opened from the jointly recorded tab is the owner's
  const childP = browser.waitForEvent('page');
  await ta.page.click('#child');
  const child = await childP;
  await child.waitForLoadState('load');
  const childId = await tabOf(child);
  await sleep(800);
  check('a tab opened from a jointly recorded tab is the owner\'s alone', (await owned('key-a')).includes(childId) || (await agent('key-a', 'status')).result?.scope?.descendants?.includes(childId), await agent('key-a', 'status'));
  check('and not the joiner\'s', !(await owned('key-b')).includes(childId) && !(await agent('key-b', 'status')).result?.scope?.descendants?.includes(childId));

  // --- the browser replaces the joint tab under a new id (a discard): the grant and the join follow it ---
  const oldId = ta.id;
  const newId = await settings.evaluate(async (id) => (await chrome.tabs.discard(id))?.id ?? null, ta.id);
  await sleep(1000);
  if (newId != null && newId !== oldId) {
    ta.id = newId;
    check('REPLACE the owner and the joiner both hold the tab under its new id', (await owned('key-a')).includes(newId) && (await owned('key-b')).includes(newId), [await owned('key-a'), await owned('key-b')]);
  } else console.log('INFO this Chromium kept the tab id on discard (' + oldId + ' -> ' + newId + '); the replacement path is covered by tests/keyed-isolation.test.js');
  await settings.evaluate((id) => chrome.tabs.reload(id), ta.id).catch(() => {});
  await sleep(1500);

  // --- revoke ---
  const rv = await agent('key-a', 'tabs.grant', { to: hB, revoke: 'true' });
  check('REVOKE the owner takes the grant back', rv.ok && rv.result.granted === false, rv);
  check('REVOKE the tab leaves key-b\'s recording at once', !(await owned('key-b')).includes(ta.id), await owned('key-b'));
  check('REVOKE and key-b is refused again', await add('key-b', ta.id) === 'owned');
  check('REVOKE the owner still has its tab', (await owned('key-a')).includes(ta.id));

  // --- grant by the person, in the panel ---
  const panel = await browser.newPage();
  await panel.goto(E('popup.html'));
  const share = panel.locator('button[data-share="' + idA + '"]');
  await share.waitFor({ timeout: 10000 });
  check('PERSON the panel offers Share on the keyed row, off', (await share.getAttribute('aria-pressed')) === 'false' && (await share.textContent()) === 'Share');
  await share.click();
  await panel.waitForFunction((sel) => document.querySelector(sel)?.getAttribute('aria-pressed') === 'true', 'button[data-share="' + idA + '"]', { timeout: 5000 }).catch(() => {});
  check('PERSON Share turns on', (await share.getAttribute('aria-pressed')) === 'true' && (await share.textContent()) === 'Shared');
  // the recording an agent started without a key takes the tab by the person's leave; a keyed task that joins after it
  // holds the tab by that same leave, not by the keyless one's
  const tu = await open('/task-u');
  const su = await agent(null, 'start');
  await holdTabs(worker, null, tu.id);
  const unkeyedHas = async (id) => !!(await agent(null, 'status')).result?.scope?.tabIds?.includes(id);
  check('PERSON the keyless recording takes the shared tab', su.ok && await add(null, ta.id) === 'added' && await unkeyedHas(ta.id), su);
  check('PERSON any other key with share now records the tab', await add('key-c', ta.id) === 'added' && (await owned('key-c')).includes(ta.id));
  check('PERSON still not without share', await add('key-b', ta.id, false) === 'owned');
  // only the panel itself grants for the person: the agent page cannot
  const fake = await browser.newPage();
  await fake.goto(E('agent.html'));
  const forged = await fake.evaluate((sessionId) => chrome.runtime.sendMessage({ cmd: 'agents.share', sessionId, on: false }), idA);
  await fake.close();
  const live = await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agents.live' }));
  const rowA = (Array.isArray(live) ? live : live?.recordings || []).find((x) => x.sessionId === idA);
  check('PANEL the agent page cannot send the person\'s grant', forged?.code === 'forbidden' && forged.error === 'The agent page can only send agent commands.' && rowA?.shared === true, [forged, rowA && { shared: rowA.shared }]);
  await share.click();
  await panel.waitForFunction((sel) => document.querySelector(sel)?.getAttribute('aria-pressed') === 'false', 'button[data-share="' + idA + '"]', { timeout: 5000 }).catch(() => {});
  check('PERSON pressing it again turns it off, and the tab leaves key-c', (await share.getAttribute('aria-pressed')) === 'false' && !(await owned('key-c')).includes(ta.id), await owned('key-c'));
  check('PERSON key-c is refused again', await add('key-c', ta.id) === 'owned');
  check('PERSON the un-share takes the tab from the keyless recording too', !(await unkeyedHas(ta.id)) && await add(null, ta.id) === 'owned');
  // Share again; the keyless recording takes the tab again, and gives it back with the owner's stop (below)
  await share.click();
  await panel.waitForFunction((sel) => document.querySelector(sel)?.getAttribute('aria-pressed') === 'true', 'button[data-share="' + idA + '"]', { timeout: 5000 }).catch(() => {});
  check('PERSON the keyless recording takes it again', await add(null, ta.id) === 'added' && await unkeyedHas(ta.id));
  await share.click();
  await panel.waitForFunction((sel) => document.querySelector(sel)?.getAttribute('aria-pressed') === 'false', 'button[data-share="' + idA + '"]', { timeout: 5000 }).catch(() => {});
  await panel.close();

  // --- an all-tabs grant, then some tabs taken back: the others stay granted ---
  const all = await agent('key-a', 'tabs.grant', { to: hB });
  check('ALL the owner grants key-b every tab', all.ok && all.result.granted === true && all.result.tabIds === null, all);
  check('ALL key-b joins two of them', await add('key-b', ta.id) === 'added' && await add('key-b', childId) === 'added', await owned('key-b'));
  const some = await agent('key-a', 'tabs.grant', { to: hB, tabIds: String(ta.id), revoke: 'true' });
  check('ALL revoking one tab keeps the grant, with that tab excepted', some.ok && some.result.granted === true && some.result.tabIds === null && some.result.except?.includes(ta.id), some);
  check('ALL that tab leaves key-b, the other stays', !(await owned('key-b')).includes(ta.id) && (await owned('key-b')).includes(childId), await owned('key-b'));
  check('ALL that tab is refused, the other still granted', await add('key-b', ta.id) === 'owned' && await add('key-b', childId) === 'already');

  // --- a grant ends with the owner's recording ---
  await agent('key-a', 'tabs.grant', { to: hB });
  check('END key-b joins under a whole-recording grant', await add('key-b', ta.id) === 'added');
  const pShare = await browser.newPage();
  await pShare.goto(E('popup.html'));
  await pShare.locator('button[data-share="' + idA + '"]').click();
  await sleep(500);
  check('END the keyless recording holds a tab by the person\'s leave', await add(null, childId) === 'added' && await unkeyedHas(childId));
  await pShare.close();
  const stopA = await agent('key-a', 'stop');
  check('END the owner stops', stopA.ok, stopA);
  await sleep(500);
  check('END the joined tab left key-b with the owner\'s stop', !(await owned('key-b')).includes(ta.id), await owned('key-b'));
  check('END key-b keeps its own tab', (await owned('key-b')).includes(tb.id));
  check('END the tab the keyless recording held by the owner\'s leave left it with the stop', !(await unkeyedHas(childId)), (await agent(null, 'status')).result?.scope);
  check('END the keyless recording keeps its own tab', await unkeyedHas(tu.id));
  check('no key appears in any answer', !/key-[abc]/.test(JSON.stringify([sa, sb, g, rv, stopA])));
  await agent('key-b', 'stop');
  await agent('key-c', 'stop');
  await agent(null, 'stop');
} catch (e) {
  console.log('FAIL ' + (e.stack || e));
  failed++;
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true });
}
console.log(failed ? failed + ' FAILED' : 'ALL PASS');
process.exit(failed ? 1 : 0);
