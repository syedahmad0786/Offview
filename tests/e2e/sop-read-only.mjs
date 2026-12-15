// regression contract: an agent that only opens and reads pages (no clicks, no typing) still gets an SOP that lists
// the pages, its marks and its notes in time order, never "No steps were captured". Pages are opened in the task's
// tab group before and during the recording, scrolled and read, through the agent page like an Aside task.
// Usage: node tests/e2e/sop-read-only.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-sop-read-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  const title = req.url === '/guide' ? 'Install guide for fixture.person@example.test' : 'Reading ' + req.url;
  res.end('<!doctype html><title>' + title + '</title><main style="height:4000px"><h1>' + req.url + '</h1><p>Long article text to read.</p></main>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + String(detail).slice(0, 900) : '')); if (!ok) failed++; };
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
  const read = async (p) => { for (let i = 0; i < 4; i++) { await p.page.mouse.wheel(0, 600); await sleep(250); } };

  // An agent's start with no scope claims no tab (regression, 11 Dec), and a tab that was open before the start is never
  // taken by a rule: the task names its group, claims the page it already has open by its id, and the page it opens
  // in the group afterwards joins by the group rule.
  const guide = await open('/guide');
  const groupId = await group([guide.tab.id]);
  const start = await agent('cmd=start&agent=aside&scope=group&groupId=' + groupId, groupId);
  const id = start.result?.sessionId;
  check('start records the task group', start.ok && start.result.scope.mode === 'group', JSON.stringify(start.result || start.error));
  const claim = await agent('cmd=tabs.add&agent=aside&tabIds=' + guide.tab.id, groupId);
  check('the page that was already open joins only when claimed by its id', claim.ok && claim.result.tabs?.[0]?.outcome === 'added' && claim.result.tabs[0].preexisting === true, JSON.stringify(claim.result || claim.error));
  await sleep(800);
  await read(guide);
  const mark = await agent('cmd=mark&agent=aside&label=' + encodeURIComponent('agent: reading the install guide'), groupId);
  check('mark', mark.ok, JSON.stringify(mark.error || ''));
  const status = await open('/status', groupId);
  await sleep(800);
  await read(status);
  const note = await agent('cmd=note&agent=aside&title=Finding&text=' + encodeURIComponent('Status is green; nothing to change.'), groupId);
  check('note', note.ok, JSON.stringify(note.error || ''));
  await sleep(800);
  const stop = await agent('cmd=stop&agent=aside', groupId);
  check('stop', stop.ok, JSON.stringify(stop.error || ''));
  await sleep(1000);

  const steps = await settings.evaluate(async (sid) => {
    const { openDB, getAllBySession } = await import('/db.js');
    const db = await openDB();
    try { return (await getAllBySession(db, 'steps', sid)).map((s) => s.kind); } finally { db.close(); }
  }, id);
  check('no interaction steps were recorded (read only)', !steps.some((k) => ['click', 'type', 'key', 'select'].includes(k)), JSON.stringify(steps));

  let sop = null;
  for (let i = 0; i < 60 && !(sop && sop.ok); i++) { sop = await agent('cmd=recording.sop&agent=aside&id=' + id, groupId); if (!sop.ok) await sleep(500); }
  const md = sop.markdown || JSON.stringify(sop);
  console.log('---- SOP ----\n' + md + '\n-------------');
  const lines = md.split('\n').filter((l) => /^\d+\. /.test(l));
  check('the SOP is not empty', sop.ok && !md.includes('No steps were captured') && lines.length >= 3, md.slice(0, 900));
  const at = (re) => md.search(re);
  const order = [at(/Opened \*\*Install guide for \\\[email\\\]\*\*/), at(/Marker \*\*agent: reading the install guide\*\*/), at(/(Opened|Went to) \*\*(Reading \/status|localhost\/status)\*\*/), at(/### Finding/)];
  check('pages, the mark and the note are listed in time order', order.every((x) => x >= 0) && order.every((x, i) => i === 0 || x > order[i - 1]), JSON.stringify(order));
  check('page names are redacted', !md.includes('fixture.person'));
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'sop read-only: all checks passed');
process.exit(failed ? 1 : 0);
