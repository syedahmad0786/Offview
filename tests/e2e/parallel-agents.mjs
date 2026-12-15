// Ten agent tasks and the person's own recording at once. Every task lives in the SAME tab group, the way
// Aside runs them, so only its key and the tabs it claimed tell it apart. Each task records its own tabs, marks,
// notes and steps; none can read, mark or stop another; the person's recording overlaps all of them and each shared
// tab is captured once. The service worker is killed in the middle.
// Usage: node tests/e2e/parallel-agents.mjs [tasks=10]
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const N = Number(process.argv[2]) || 10;
const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-parallel-'));
const server = http.createServer((req, res) => {
  const name = decodeURIComponent(req.url).replace(/[^\w/-]/g, '');
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Page ' + name + '</title><h1>LOADED' + name.replaceAll('/', '-').toUpperCase() + '</h1>' +
    '<button id="go">Run ' + name + '</button> <button id="pop" onclick="window.open(\'/child' + name + '\')">Open child</button>' +
    '<label>Search <input id="q" name="q"></label><p id="echo"></p><p id="note">-</p>' +
    '<script>document.getElementById("q").addEventListener("change",(e)=>{document.getElementById("echo").textContent="You searched "+e.target.value})</script>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  ' + String(detail).slice(0, 500) : '')); if (!ok) failed++; };
try {
  let worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const origin = worker.url().split('/').slice(0, 3).join('/');
  const E = (p) => origin + '/' + p;
  const settings = await browser.newPage();
  await settings.goto(E('settings.html#agent'));
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await settings.waitForSelector('#agent-on');
  await settings.click('label[for="agent-on"]');
  await sleep(600);
  const send = (msg) => settings.evaluate((m) => chrome.runtime.sendMessage(m), msg);
  const tabOf = (page) => settings.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url || t.pendingUrl === url), page.url());
  let groupId = null;
  // every new tab goes into the one shared group, like every Aside task's tabs
  async function grouped(page) {
    const tab = await settings.evaluate(async () => (await chrome.tabs.query({})).sort((x, y) => y.id - x.id)[0]);
    groupId = await settings.evaluate((a) => chrome.tabs.group(a.groupId == null ? { tabIds: [a.id] } : { tabIds: [a.id], groupId: a.groupId }), { id: tab.id, groupId });
    return page;
  }
  let lock = Promise.resolve();
  const newTab = () => { const p = lock.then(async () => grouped(await browser.newPage())); lock = p.catch(() => {}); return p; };
  const q = (o) => Object.entries(o).map(([k, v]) => k + '=' + encodeURIComponent(v)).join('&');
  // one agent turn: a new tab in the shared group on the agent page with a URL command
  async function agent(params) {
    const page = await newTab();
    await page.goto(E('agent.html?' + q(params)));
    await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
    const out = await page.evaluate(() => { const text = document.getElementById('result').textContent; try { return JSON.parse(text); } catch (e) { return { ok: document.body.dataset.state === 'ok', markdown: text }; } });
    await page.close();
    return out;
  }
  // claim-and-go: the agent opens the agent page with cmd=open; Offview claims that tab and sends it to the url
  async function openVia(key, route, extra = {}) {
    const page = await newTab();
    await page.goto(E('agent.html?' + q({ cmd: 'open', key, agent: 'aside', url: base + route, ...extra })));
    await page.waitForURL(base + route, { timeout: 15000 });
    await page.waitForSelector('#note');
    return { page, tab: await tabOf(page), route };
  }
  const say = (p, text) => p.page.locator('#note').evaluate((el, t) => { el.textContent = t; }, text);
  const store = () => settings.evaluate(async () => {
    const m = await import('/db.js');
    const db = await m.openDB();
    try {
      const sessions = await m.getAll(db, 'sessions');
      const out = {};
      for (const s of sessions) {
        const dump = await m.loadSession(db, s.id);
        const chunks = await m.getAllBySession(db, 'chunks2', s.id);
        out[s.id] = {
          key: s.startedBy?.callerKey ?? null, via: s.startedBy?.via ?? null, endedAt: s.endedAt, typed: s.typed?.h || [],
          text: JSON.stringify(dump.chunks), tabs: (await m.getAllBySession(db, 'tabs', s.id)).map((t) => t.tabId),
          steps: (await m.getAllBySession(db, 'steps', s.id)).map((x) => ({ kind: x.kind, label: x.label, text: x.text || '', tabId: x.tabId })),
          shared: chunks.filter((c) => c.p && !c.z).map((c) => c.pageId + ':' + c.seq), own: chunks.filter((c) => c.z).length, refs: chunks.filter((c) => c.p).map((c) => [c.pageId + ':' + c.seq, c.p]),
          files: chunks.filter((c) => Array.isArray(c.f)).map((c) => c.pageId),
        };
      }
      return { sessions: out, audit: await m.auditPayloads(db), payloads: (await m.getAll(db, 'payloads')).map((p) => p.refs) };
    } finally { db.close(); }
  });
  const key = (i) => 'task-' + i;

  // the person records everything by hand, before any task starts
  const person = { page: await browser.newPage() };
  await person.page.goto(base + '/person');
  const manual = await send({ cmd: 'start', scope: { mode: 'all' } });
  check('the person\'s own recording starts', manual.recording === true, JSON.stringify(manual).slice(0, 200));
  const manualId = manual.sessionId;

  // N tasks start at the same moment, each with its own key, all in one tab group
  const tasks = await Promise.all(Array.from({ length: N }, async (_, i) => {
    const a = await openVia(key(i), '/t' + i + '/a', { start: 'true' });
    const b = await openVia(key(i), '/t' + i + '/b');
    return { i, a, b };
  }));
  const status = await Promise.all(tasks.map((t) => agent({ cmd: 'status', key: key(t.i), agent: 'aside' })));
  const ids = status.map((s) => s.result?.sessionId);
  check(N + ' tasks in one tab group each got their own recording', status.every((s) => s.ok && s.result.recording) && new Set(ids).size === N && !ids.includes(manualId), JSON.stringify(ids));
  check('the person\'s recording is still running beside them', (await settings.evaluate(async () => (await chrome.storage.local.get('afrState')).afrState)).sessionId === manualId);

  // each task works in its tabs and narrates
  await Promise.all(tasks.map(async (t) => {
    await say(t.a, 'EDIT-A-OF-TASK-' + t.i + '-END');
    await say(t.b, 'EDIT-B-OF-TASK-' + t.i + '-END');
    await t.a.page.click('#go');
    t.note = await agent({ cmd: 'note', key: key(t.i), agent: 'aside', title: 'Task ' + t.i, text: 'NOTE-OF-TASK-' + t.i + '-END' });
    t.mark = await agent({ cmd: 'mark', key: key(t.i), agent: 'aside', label: 'MARK-OF-TASK-' + t.i + '-END' });
  }));
  check('every task could note and mark its own recording', tasks.every((t) => t.note.ok && t.mark.ok && t.note.result.sessionId === ids[t.i] && t.mark.result.sessionId === ids[t.i]), JSON.stringify(tasks.find((t) => !t.note.ok || !t.mark.ok)?.note));

  // a start that is repeated is the same recording; another task's recording is out of reach
  const again = await agent({ cmd: 'start', key: key(3), agent: 'aside' });
  check('a repeated start with the same key returns the same recording', again.ok && again.result.sessionId === ids[3] && again.result.reused === true, JSON.stringify(again).slice(0, 300));
  const steal = await agent({ cmd: 'stop', key: key(1), agent: 'aside', id: ids[2] });
  const markOther = await agent({ cmd: 'mark', key: key(1), agent: 'aside', id: ids[2], label: 'INTRUDER-MARK' });
  const readOther = await agent({ cmd: 'recording.get', key: key(1), agent: 'aside', id: ids[2] });
  const still = await agent({ cmd: 'status', key: key(2), agent: 'aside' });
  check('a task cannot stop, mark or read another task\'s recording', !steal.ok && !markOther.ok && !readOther.ok && still.ok && still.result.recording === true && still.result.sessionId === ids[2], JSON.stringify([steal.error?.code, markOther.error?.code, readOther.error?.code]));
  const nokey = await agent({ cmd: 'stop', agent: 'someone-else' });
  check('a caller with no key and no recording of its own stops nothing', !nokey.ok && (await Promise.all(tasks.map((t) => agent({ cmd: 'status', key: key(t.i), agent: 'aside' })))).every((s) => s.result?.recording === true), JSON.stringify(nokey.error));

  // a tab opened from a claimed tab joins that task; navigation keeps ownership
  const childPromise = browser.waitForEvent('page');
  await tasks[4].a.page.click('#pop');
  const child = { page: await childPromise };
  await child.page.waitForSelector('#note');
  await say(child, 'CHILD-OF-TASK-4-END');
  await tasks[4].b.page.goto(base + '/t4/moved');
  await say(tasks[4].b, 'MOVED-OF-TASK-4-END');

  // a tab nobody claimed belongs to no task; a tab another task holds is refused unless shared
  const loose = { page: await newTab() };
  await loose.page.goto(base + '/unclaimed');
  await say(loose, 'UNCLAIMED-TAB-END');
  const health = await agent({ cmd: 'health', key: key(0), agent: 'aside' });
  check('health names the unclaimed tab in the group', health.ok && (health.result.problems || []).some((p) => p.code === 'unclaimed_tab'), JSON.stringify(health.result?.problems || health.error).slice(0, 300));
  const grab = await agent({ cmd: 'tabs.add', key: key(5), agent: 'aside', tabIds: tasks[6].a.tab.id });
  check('claiming a tab another task holds is refused for that tab', /owned/.test(JSON.stringify(grab)), JSON.stringify(grab).slice(0, 300));
  await say(tasks[6].a, 'SIX-PRIVATE-AFTER-REFUSAL-END');
  // regression: the share flag alone is refused; the owner grants the other task by its public handle, then the share is allowed
  const asked = await agent({ cmd: 'tabs.add', key: key(5), agent: 'aside', tabIds: tasks[6].b.tab.id, share: 'true' });
  check('sharing without the owner\'s grant is refused', /"owned"/.test(JSON.stringify(asked.result)), JSON.stringify(asked).slice(0, 300));
  const handle5 = (await agent({ cmd: 'status', key: key(5), agent: 'aside' })).result?.startedBy?.handle;
  const grant = await agent({ cmd: 'tabs.grant', key: key(6), agent: 'aside', to: handle5, tabIds: tasks[6].b.tab.id });
  const share = await agent({ cmd: 'tabs.add', key: key(5), agent: 'aside', tabIds: tasks[6].b.tab.id, share: 'true' });
  check('sharing a tab on purpose is allowed once its owner grants it', grant.ok && share.ok && !/"owned"/.test(JSON.stringify(share.result)), JSON.stringify([grant, share]).slice(0, 300));
  await sleep(1200);
  await say(tasks[6].b, 'SIX-B-SHARED-WITH-FIVE-END');

  // typed values: each recording keeps its own keyed tags
  await tasks[8].a.page.fill('#q', 'Quenchmere Zorblat');
  await tasks[8].a.page.locator('#q').blur();
  await sleep(1500);

  // half the tasks stop; the rest and the person carry on
  const half = tasks.filter((t) => t.i % 2 === 0);
  const rest = tasks.filter((t) => t.i % 2 === 1);
  const stops = await Promise.all(half.map((t) => agent({ cmd: 'stop', key: key(t.i), agent: 'aside' })));
  check('half the tasks stop on their own', stops.every((s) => s.ok && s.result.recording === false), JSON.stringify(stops.find((s) => !s.ok)));
  const live = await Promise.all(rest.map((t) => agent({ cmd: 'status', key: key(t.i), agent: 'aside' })));
  check('the other tasks are still recording', live.every((s) => s.ok && s.result.recording === true));
  await Promise.all(tasks.map((t) => say(t.a, 'AFTER-HALF-STOPPED-TASK-' + t.i + '-END')));
  await sleep(1500);

  // the service worker dies; recordings carry on
  const cdp = await browser.newCDPSession(settings);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await sleep(1500);
  const afterKill = await Promise.all(rest.map((t) => agent({ cmd: 'status', key: key(t.i), agent: 'aside' })));
  check('after the worker restarts every live task still has its recording', afterKill.every((s, k) => s.ok && s.result.recording === true && s.result.sessionId === ids[rest[k].i]), JSON.stringify(afterKill.map((s) => s.result?.sessionId || s.error?.code)));
  await Promise.all(rest.map((t) => say(t.a, 'AFTER-RESTART-TASK-' + t.i + '-END')));
  await say(person, 'PERSON-AFTER-RESTART-END');
  const lateNote = await agent({ cmd: 'note', key: key(rest[0].i), agent: 'aside', text: 'LATE-NOTE-TASK-' + rest[0].i + '-END' });
  check('notes still land after the restart', lateNote.ok && lateNote.result.sessionId === ids[rest[0].i]);
  await sleep(2500);

  for (const t of rest) await agent({ cmd: 'stop', key: key(t.i), agent: 'aside' });
  const stoppedManual = await send({ cmd: 'stop', openViewer: false });
  check('the person stops their own recording last', stoppedManual.recording === false);
  await sleep(1500);

  const s = await store();
  const sess = (i) => s.sessions[ids[i]];
  const leaks = [], missing = [];
  for (const t of tasks) {
    const x = sess(t.i);
    if (!x) { missing.push('no session ' + t.i); continue; }
    const mine = ['EDIT-A-OF-TASK-' + t.i + '-END', 'EDIT-B-OF-TASK-' + t.i + '-END', 'LOADED-T' + t.i + '-A'];
    if (t.i % 2 === 1) mine.push('AFTER-HALF-STOPPED-TASK-' + t.i + '-END', 'AFTER-RESTART-TASK-' + t.i + '-END');
    for (const m of mine) if (!x.text.includes(m)) missing.push(t.i + ' lacks ' + m);
    const all = x.text + JSON.stringify(x.steps);
    for (const o of tasks) {
      if (o.i === t.i) continue;
      const shared = t.i === 5 && o.i === 6;
      for (const m of ['EDIT-A-OF-TASK-' + o.i + '-END', 'NOTE-OF-TASK-' + o.i + '-END', 'MARK-OF-TASK-' + o.i + '-END', 'AFTER-RESTART-TASK-' + o.i + '-END', 'LOADED-T' + o.i + '-A']) if (all.includes(m)) leaks.push(t.i + ' holds ' + m);
      if (!shared && all.includes('EDIT-B-OF-TASK-' + o.i + '-END')) leaks.push(t.i + ' holds B of ' + o.i);
    }
    for (const m of ['UNCLAIMED-TAB-END', 'PERSON-AFTER-RESTART-END', 'LOADED-PERSON', 'INTRUDER-MARK']) if (all.includes(m)) leaks.push(t.i + ' holds ' + m);
    if (t.i % 2 === 0 && x.text.includes('AFTER-HALF-STOPPED-TASK-' + t.i + '-END')) leaks.push(t.i + ' recorded after its stop');
    if (!x.steps.some((y) => y.kind === 'note' && y.text.includes('NOTE-OF-TASK-' + t.i + '-END')) || !x.steps.some((y) => y.kind === 'marker' && y.label.includes('MARK-OF-TASK-' + t.i + '-END'))) missing.push(t.i + ' lacks its note or mark');
  }
  check('every task holds its own pages, edits, note and mark', !missing.length, missing.slice(0, 6).join(' | '));
  check('no task holds anything of another task, of the person, or of an unclaimed tab', !leaks.length, leaks.slice(0, 6).join(' | '));
  check('a child tab and a navigated tab stay with their task', sess(4)?.text.includes('CHILD-OF-TASK-4-END') && sess(4)?.text.includes('MOVED-OF-TASK-4-END'));
  check('the refused tab stayed private; the shared one is in both', !sess(5)?.text.includes('SIX-PRIVATE-AFTER-REFUSAL-END') && sess(6)?.text.includes('SIX-PRIVATE-AFTER-REFUSAL-END') && sess(5)?.text.includes('SIX-B-SHARED-WITH-FIVE-END') && sess(6)?.text.includes('SIX-B-SHARED-WITH-FIVE-END'));
  const m = s.sessions[manualId];
  const manualHas = tasks.every((t) => m.text.includes('EDIT-A-OF-TASK-' + t.i + '-END')) && m.text.includes('PERSON-AFTER-RESTART-END') && m.text.includes('UNCLAIMED-TAB-END');
  check('the person\'s recording holds every tab, and none of the agents\' notes or marks', manualHas && !/NOTE-OF-TASK|MARK-OF-TASK/.test(JSON.stringify(m.steps)), JSON.stringify(m.steps.filter((y) => y.kind === 'note' || y.kind === 'marker')).slice(0, 200));
  // Since the crash-safe layout a batch from a tab that several recordings hold is written to each recording's own
  // file: every row points into a file, no row carries bytes, and no shared payload is kept in IndexedDB.
  const pagesOfManual = new Set(m.files);
  const sharedOk = tasks.every((t) => { const x = sess(t.i); return x.files.some((page) => pagesOfManual.has(page)); });
  const inRows = Object.values(s.sessions).reduce((n, x) => n + x.own + x.shared.length, 0);
  check('each shared tab is in both recordings, each with its bytes in its own file and none in IndexedDB', sharedOk && inRows === 0 && s.payloads.length === 0 && s.audit.orphans === 0 && s.audit.missing === 0 && s.audit.mismatched === 0,
    JSON.stringify({ audit: s.audit, rowsWithBytesOrPayload: inRows, payloads: s.payloads.length, rowsInFiles: Object.values(s.sessions).reduce((n, x) => n + x.files.length, 0) }));
  const t8 = sess(8), tags = new Set(t8.typed);
  check('typed-value tags are kept per recording under separate keys', t8.typed.length > 0 && m.typed.length > 0 && !m.typed.some((h) => tags.has(h)) && tasks.filter((t) => t.i !== 8).every((t) => !sess(t.i).typed.some((h) => tags.has(h))), JSON.stringify({ task8: t8.typed.length, person: m.typed.length }));

  // reading back: defaults select only the caller's own recording
  let own = null;
  for (let k = 0; k < 60 && !(own && own.ok); k++) { own = await agent({ cmd: 'recording.get', key: key(7), agent: 'aside' }); if (!own.ok) await sleep(500); }
  check('show with no id returns the caller\'s own recording', own.ok && own.result.recording.id === ids[7] && JSON.stringify(own.result).includes('NOTE-OF-TASK-7-END') && !/NOTE-OF-TASK-[0-689]-END/.test(JSON.stringify(own.result)));
  const list = await agent({ cmd: 'recordings.list', key: key(7), agent: 'aside', limit: '50' });
  const listed = (list.result?.recordings || []).map((r) => r.id);
  check('list shows no other task\'s recording', list.ok && listed.includes(ids[7]) && !ids.some((id, i) => i !== 7 && listed.includes(id)), JSON.stringify(listed));
  let sop = null;
  for (let k = 0; k < 60 && !(sop && sop.ok); k++) { sop = await agent({ cmd: 'recording.sop', key: key(7), agent: 'aside' }); if (!sop.ok) await sleep(500); }
  check('the SOP by key is the caller\'s own, with its note', sop.ok && /NOTE-OF-TASK-7-END/.test(sop.markdown || '') && !/TASK-[0-689]-END/.test(sop.markdown || ''), (sop.markdown || JSON.stringify(sop)).slice(0, 300));
  const key2 = await agent({ cmd: 'recording.sop', key: key(1), agent: 'aside', id: ids[7] });
  check('another task cannot fetch it', !key2.ok);
  check('the key never appears in what agents read back', !JSON.stringify([own.result, list.result]).includes('task-7'));
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true });
}
console.log(failed ? failed + ' check(s) failed' : 'parallel agents: all checks passed');
process.exit(failed ? 1 : 0);
