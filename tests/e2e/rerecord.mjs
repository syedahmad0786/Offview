// A document that is recorded a second time (a recording stopped, the page stayed, another recording takes the tab):
// the second recording must get a full snapshot with unique node ids, and later changes as removals and additions
// that replay. The capture library keeps each node's id on the node; a recorder that is injected again starts its
// counter at 1, so the ids of the first recording must not be left on the nodes. Checked by rebuilding the DOM from
// the stored events and comparing its text with the page. Two recordings that share a tab at the same time use one
// recorder and are not touched by this.
// Usage: node tests/e2e/rerecord.mjs
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-rerecord-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Fixture ' + req.url + '</title><main><button id="go">Open report</button><p id="note">loaded ' + req.url + '</p><ul id="list"><li>first</li></ul></main>');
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

// The DOM a replayer would have after these events: the last full snapshot, then every mutation in order.
// problems: what a replayer cannot apply (two nodes with one id, a removal or addition that names no live node).
function rebuild(events) {
  const nodes = new Map();
  const problems = [];
  let root = null;
  const index = (n, parent) => {
    if (nodes.has(n.id)) problems.push('two nodes with id ' + n.id);
    const x = { id: n.id, type: n.type, tag: n.tagName || '', attrs: n.attributes || {}, text: n.textContent || '', children: [], parent };
    nodes.set(n.id, x);
    for (const c of n.childNodes || []) x.children.push(index(c, x));
    return x;
  };
  const drop = (x) => { nodes.delete(x.id); x.children.forEach(drop); };
  for (const e of events) {
    if (e.type === 2) { nodes.clear(); root = index(e.data.node, null); continue; }
    if (e.type !== 3 || e.data.source !== 0) continue;
    for (const r of e.data.removes || []) {
      const p = nodes.get(r.parentId), x = nodes.get(r.id);
      if (!p || !x || x.parent !== p) { problems.push('removal of ' + r.id + ' from ' + r.parentId + ' names no such child'); continue; }
      p.children.splice(p.children.indexOf(x), 1);
      drop(x);
    }
    let waiting = [...(e.data.adds || [])];
    for (let pass = 0; waiting.length && pass < 50; pass++) {
      const later = [];
      for (const a of waiting) {
        const p = nodes.get(a.parentId);
        if (!p || (a.nextId != null && !nodes.has(a.nextId))) { later.push(a); continue; }
        if (nodes.has(a.node.id)) problems.push('addition reuses the live id ' + a.node.id);
        const x = index(a.node, p);
        const at = a.nextId != null ? p.children.findIndex((c) => c.id === a.nextId) : -1;
        if (at >= 0) p.children.splice(at, 0, x); else p.children.push(x);
      }
      if (later.length === waiting.length) { problems.push(later.length + ' addition(s) name no live parent or sibling'); break; }
      waiting = later;
    }
    for (const t of e.data.texts || []) { const x = nodes.get(t.id); if (x) x.text = t.value; else problems.push('text change for unknown node ' + t.id); }
  }
  const text = (x) => (x.type === 3 ? x.text : x.children.map(text).join(''));
  const find = (x, test) => (test(x) ? x : x.children.map((c) => find(c, test)).find(Boolean));
  const body = root && find(root, (x) => x.tag === 'body');
  return { text: body ? text(body).replace(/\s+/g, '') : null, problems, fulls: events.filter((e) => e.type === 2).length };
}

try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = (p) => new URL('/' + p, worker.url()).href;
  const extId = new URL(worker.url()).host;
  const control = await browser.newPage();
  await control.goto(E('settings.html'));
  await control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', openViewerOnStop: false, cleanup: {} } }));
  await sleep(400);
  const msg = (m) => control.evaluate((x) => chrome.runtime.sendMessage(x), m);
  const sw = (fn, arg) => (browser.serviceWorkers()[0] || worker).evaluate(fn, arg);
  async function open(route) {
    const page = await browser.newPage();
    // the recorder's own script world in this page, to read what the capture library left on the nodes
    const cdp = await browser.newCDPSession(page);
    const worlds = [];
    cdp.on('Runtime.executionContextCreated', (e) => { if (String(e.context.origin).includes(extId)) worlds.push(e.context.id); });
    await cdp.send('Runtime.enable');
    await page.goto(base + route);
    const tab = await control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url), page.url());
    const ids = async () => {
      for (const contextId of [...worlds].reverse()) {
        const r = await cdp.send('Runtime.evaluate', { contextId, returnByValue: true, expression: '({ doc: document.__sn ? document.__sn.id : null, ...(() => { let max = 0, count = 0; const seen = new Set(); const w = document.createTreeWalker(document, NodeFilter.SHOW_ALL); for (let n = w.currentNode; n; n = w.nextNode()) if (n.__sn && n.__sn.id > 0) { count++; seen.add(n.__sn.id); if (n.__sn.id > max) max = n.__sn.id; } return { max, clashes: count - seen.size }; })(), noteText: (() => { const t = document.getElementById("note").firstChild; return t && t.__sn ? t.__sn.id : null; })() })' }).catch(() => null);
        if (r && r.result && r.result.value) return r.result.value;
      }
      return null;
    };
    return { page, tab, ids };
  }
  const say = (p, text) => p.page.locator('#note').evaluate((el, t) => { el.textContent = t; }, text);
  const item = (p, text) => p.page.locator('#list').evaluate((el, t) => { const li = document.createElement('li'); li.textContent = t; el.appendChild(li); }, text);
  const pageText = (p) => p.page.evaluate(() => document.body.textContent.replace(/\s+/g, ''));
  const stored = (sid, tabId) => control.evaluate(async ([id, tab]) => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const chunks = (await loadSession(db, id)).chunks.filter((c) => c.tabId === tab);
      const pages = [...new Set(chunks.map((c) => c.pageId))];
      const last = pages[pages.length - 1];
      return { pages, events: chunks.filter((c) => c.pageId === last).sort((a, b) => a.seq - b.seq).flatMap((c) => c.events) };
    } finally { db.close(); }
  }, [sid, tabId]);
  // the same events through the product's own replayer (lib/afr-replay.js), in an extension page
  const replayed = (events) => control.evaluate(async (evs) => {
    if (!globalThis.rrweb) await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'lib/afr-replay.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
    const first = evs.findIndex((e) => e.type === 4);
    if (first < 0) return { error: 'no meta event' };
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-5000px;top:0;width:1200px;height:800px';
    document.body.appendChild(host);
    const warns = [];
    const ow = console.warn;
    console.warn = (...a) => { warns.push(a.map(String).join(' ').slice(0, 160)); };
    try {
      const r = new globalThis.rrweb.Replayer(evs.slice(first), { root: host, showWarning: true, mouseTail: false });
      r.pause(evs[evs.length - 1].timestamp - evs[first].timestamp + 1);
      await new Promise((x) => setTimeout(x, 100));
      const text = r.iframe.contentDocument.body.textContent.replace(/\s+/g, '');
      if (r.destroy) r.destroy();
      return { text, warnings: warns.slice(0, 4) };
    } catch (e) { return { error: String(e) }; } finally { console.warn = ow; host.remove(); }
  }, events);
  const person = (tabId) => msg({ cmd: 'start', scope: { mode: 'tabs', tabIds: [tabId] }, via: 'popup' });
  const personStop = () => msg({ cmd: 'stop', via: 'popup' });
  const keyed = (key, tabId) => sw(([k, t]) => globalThis.ABX.sessions.start({ scope: 'tabs', tabIds: [t], startedBy: { agent: 'aside', via: 'page', callerKey: k } }), [key, tabId]);
  const keyedStop = (key) => sw((k) => globalThis.ABX.sessions.stop({ callerKey: k }), key);
  // the second recording of a document: what it stored replays to the page as it is, with nothing a replayer cannot apply
  async function replays(name, p, sid) {
    await sleep(2500);
    const s = await stored(sid, p.tab.id);
    const r = rebuild(s.events);
    const real = await pageText(p);
    check(name + ': the stored events rebuild the page as it is', r.text === real && r.fulls >= 1, { rebuilt: r.text, page: real, fulls: r.fulls });
    check(name + ': every node id is unique and every change names live nodes', r.problems.length === 0, r.problems.slice(0, 6));
    const shown = await replayed(s.events);
    check(name + ': the replayer shows the page as it is', shown.text === real && !shown.warnings.length, { shown, page: real });
    return r;
  }
  // what happens in a page across two recordings: changes during the first, between them, and during the second
  async function first(p, tag) { await say(p, tag + '-DURING-FIRST'); await item(p, tag + ' item during first'); await sleep(4200); }
  async function between(p, tag) { await say(p, tag + '-BETWEEN'); await item(p, tag + ' item between'); await sleep(300); }
  async function second(p, tag) { await sleep(1500); await say(p, tag + '-DURING-SECOND'); await item(p, tag + ' item during second'); await item(p, tag + ' another'); await say(p, tag + '-LAST'); }

  // ---------- the person's recording twice ----------
  const a = await open('/a');
  const A1 = await person(a.tab.id);
  await first(a, 'A');
  const idsFirst = await a.ids();
  await personStop();
  await sleep(1500);
  await between(a, 'A');
  const idsBetween = await a.ids();
  check('the first recording leaves its node ids on the nodes; a node made while nothing records has none', idsFirst && idsFirst.doc === 1 && idsFirst.max > 5 && idsBetween && idsBetween.noteText === null, { idsFirst, idsBetween });
  const A2 = await person(a.tab.id);
  await second(a, 'A');
  const idsSecond = await a.ids();
  check('the second recorder counts from 1 again, and no two nodes of the page carry one id', idsSecond && idsSecond.doc === 1 && idsSecond.clashes === 0 && A2.sessionId !== A1.sessionId, { idsSecond });
  await replays('person then person', a, A2.sessionId);
  await personStop();
  await sleep(1500);

  // ---------- the person's recording, then an agent's ----------
  const b = await open('/b');
  await person(b.tab.id);
  await first(b, 'B');
  await personStop();
  await sleep(1500);
  await between(b, 'B');
  const B2 = await keyed('rerecord-b', b.tab.id);
  await second(b, 'B');
  await replays('person then agent', b, B2.sessionId);
  await keyedStop('rerecord-b');
  await sleep(1200);

  // ---------- an agent's recording, then another agent's ----------
  const c = await open('/c');
  await keyed('rerecord-c1', c.tab.id);
  await first(c, 'C');
  await keyedStop('rerecord-c1');
  await sleep(1500);
  await between(c, 'C');
  const C2 = await keyed('rerecord-c2', c.tab.id);
  await second(c, 'C');
  await replays('agent then agent', c, C2.sessionId);
  await keyedStop('rerecord-c2');
  await sleep(1200);

  // ---------- recorded before, unchanged in between: nodes added during the second recording ----------
  const d = await open('/d');
  await person(d.tab.id);
  await first(d, 'D');
  await personStop();
  await sleep(1500);
  const D2 = await keyed('rerecord-d', d.tab.id);
  await second(d, 'D');
  await replays('recorded before, unchanged between', d, D2.sessionId);
  await keyedStop('rerecord-d');
  await sleep(1200);

  // ---------- two recordings share the tab at the same time: one recorder, nothing is renumbered ----------
  const e = await open('/e');
  const E1 = await person(e.tab.id);
  await first(e, 'E');
  const idsAlone = await e.ids();
  const E2 = await keyed('rerecord-e', e.tab.id);
  await sleep(1500);
  const idsShared = await e.ids();
  check('a recording that joins a recorded tab does not renumber the page (the same recorder goes on)', idsAlone && idsShared && idsShared.doc === idsAlone.doc && idsShared.noteText === idsAlone.noteText && idsShared.max >= idsAlone.max, { idsAlone, idsShared });
  await say(e, 'E-SHARED'); await item(e, 'E item shared'); await say(e, 'E-LAST');
  const sharedPages = [await stored(E1.sessionId, e.tab.id), await stored(E2.sessionId, e.tab.id)];
  await replays('sharing, the recording that was there first', e, E1.sessionId);
  await replays('sharing, the recording that joined', e, E2.sessionId);
  check('both recordings have the one page of that document', sharedPages[0].pages.length === 1 && sharedPages[1].pages.length === 1 && sharedPages[0].pages[0] === sharedPages[1].pages[0], sharedPages.map((x) => x.pages));
  await keyedStop('rerecord-e');
  await personStop();
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  await browser.close();
  server.close();
  await fs.rm(profile, { recursive: true, force: true }).catch(() => {});
}
console.log(failed ? '\nrerecord: ' + failed + ' check(s) failed' : '\nrerecord: all checks passed');
process.exit(failed ? 1 : 0);
