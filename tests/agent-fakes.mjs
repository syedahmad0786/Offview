// In-memory recorder used by the agent tests: the router's deps without a browser.
import fs from 'node:fs';
import '../extension/shared/privacy.js';
import '../extension/shared/detect.js';
import { stepText, buildSession, privateModel } from '../extension/core/session.js';
import { buildSopMarkdown } from '../extension/core/sop.js';
import { withoutFailedPages } from '../extension/core/export-scenes.js';
import { sopOptions } from '../extension/core/names.js';
import { planMark, withoutPlanRepeats } from '../extension/core/conversation.js';

export function fakeDeps(over = {}) {
  const P = globalThis.ABX.privacy;
  const log = [];
  const db = {
    agent: { enabled: true, allowRaw: false },
    state: { recording: false },
    settings: P.withDefaults({ blur: { enabled: true, chosen: true, amounts: false, names: true, terms: ['Northwind'] } }),
    sessions: new Map(),
    tabs: new Map(),
    steps: new Map(),
    openTabs: [
      { id: 11, windowId: 1, active: true, title: 'Inbox (3) - sara.ahmed@northwind.io - Gmail', url: 'https://mail.google.com/mail/u/0/#inbox' },
      { id: 12, windowId: 1, active: false, title: 'Contacts', url: 'https://app.gohighlevel.com/contacts' },
      { id: 13, windowId: 2, active: true, title: 'New Tab', url: 'chrome://newtab/' },
    ],
    opened: [],
    started: [],
    baseline: new Set(), // tab ids that were open before the caller's recording started
    live: new Map(),
    claims: [],
    owned: new Map(),
    openedTabs: [],
    stops: [],
    stopped: 0,
    deleted: [],
  };
  function addSession(id, extra = {}) {
    const s = Object.assign({ id, name: 'Gmail and HighLevel, 9 Dec', startedAt: 1000, endedAt: 61000, keep: false, tabCount: 2, capturedTabs: 2, stepCount: 2, bytesStored: 1234, hosts: [{ host: 'mail.google.com', name: 'Gmail', interactions: 2, tabs: 1 }], settings: { quality: 'balanced', strictPrivacy: false } }, extra);
    db.sessions.set(id, s);
    db.tabs.set(id, [{ sessionId: id, tabId: 11, windowId: 1, url: 'https://mail.google.com/mail/u/0/#inbox', title: 'Inbox - sara.ahmed@northwind.io - Gmail', status: 'live' }]);
    db.steps.set(id, [
      { sessionId: id, tabId: 11, ts: 2000, kind: 'click', label: 'Clicked "Reply to sara.ahmed@northwind.io"', verb: 'Clicked', target: 'Reply to sara.ahmed@northwind.io', context: '', url: 'https://mail.google.com/mail/u/0/#inbox', title: 'Inbox - sara.ahmed@northwind.io - Gmail' },
      { sessionId: id, tabId: 11, ts: 3000, kind: 'type', label: 'Typed in "Phone +92 300 1234567"', verb: 'Typed in', target: 'Phone +92 300 1234567', context: '', url: '', title: '' },
    ]);
    return s;
  }
  const deps = {
    version: '1.0.0-test',
    detect: globalThis.ABX.detect,
    privacy: globalThis.ABX.privacy,
    now: () => 100000,
    log: (type, f) => log.push(Object.assign({ type }, f)),
    agentSettings: async () => db.agent,
    // multi-session recorder: one live state per session, owner checked like the worker does
    status: async ({ callerKey = null, agent = null } = {}) => {
      for (const st of db.live.values()) {
        const by = st.startedBy || {};
        if (callerKey ? by.callerKey === callerKey : !by.callerKey && (by.agent || null) === agent) return st;
      }
      return db.state;
    },
    start: async (opts) => {
      db.started.push(opts);
      const key = opts.startedBy && opts.startedBy.callerKey;
      if (key) for (const st of db.live.values()) if (st.startedBy.callerKey === key) return Object.assign({}, st, { reused: true });
      const id = 's' + (5000 + 1000 * db.live.size + 1000 * db.stopped);
      const st = { recording: true, sessionId: id, startedAt: 5000, windowId: opts.windowId || null, startedBy: opts.startedBy, scope: { mode: opts.scope, tabIds: opts.tabIds || [], windowId: opts.windowId || null, removed: [] }, ...(opts.autopilot ? { autopilot: opts.autopilot } : {}) };
      db.live.set(id, st);
      addSession(id, { startedAt: 5000, endedAt: null, startedBy: opts.startedBy, ...(opts.autopilot ? { autopilot: opts.autopilot } : {}) });
      return st;
    },
    stop: async ({ sessionId, callerKey = null }) => {
      const st = db.live.get(sessionId);
      if (!st || (st.startedBy.callerKey || null) !== (callerKey || null)) return { recording: false, error: 'not owner' };
      db.live.delete(sessionId); db.stopped++;
      db.stops.push(sessionId);
      db.sessions.get(sessionId).endedAt = 9000;
      return { recording: false, sessionId };
    },
    mark: async ({ sessionId, label, tabId, agent }) => {
      if (!db.live.has(sessionId)) return null;
      if (tabId != null && tabId !== 11 && tabId !== 0) return null;
      const st = { sessionId, tabId: tabId ?? 11, ts: 7000, kind: 'marker', verb: 'Marker', target: label, label, agent: agent || '' };
      db.steps.get(sessionId).push(st);
      return st;
    },
    note: async ({ sessionId, text, title, tabId, agent }) => {
      if (!db.live.has(sessionId)) return null;
      const head = title || 'Note';
      const st = { sessionId, tabId: tabId ?? 11, ts: 7500, kind: 'note', verb: 'Note', target: head, label: head, text, url: '', title: '', agent: agent || '' };
      db.steps.get(sessionId).push(st);
      return { ok: true, ts: st.ts };
    },
    // the conversation lane: like the worker, a message already there (same mid) is not added twice; replace
    // removes earlier imported ones from a stopped recording
    chat: async ({ sessionId, rows, src, replace = false, live, agent }) => {
      const list = db.steps.get(sessionId);
      if (!list) return { ok: false, code: 'not_found' };
      let removed = 0, duplicates = 0, added = 0;
      if (replace && !live) for (let i = list.length - 1; i >= 0; i--) if (list[i].kind === 'chat' && list[i].src === 'import') { list.splice(i, 1); removed++; }
      // like the worker (db.js writeChatRows): what an agent posts with say is not kept when it repeats a plan
      // (the mark is of the words as sent; db.mask, when a test sets it, stands for the worker's masking of the stored text)
      const mask = db.mask || ((t) => t);
      const mac = globalThis.ABX.detect.hmacFor('ZmFrZS1rZXk');
      const plans = new Map(list.filter((x) => x.kind === 'chat' && x.role === 'agent' && x.intent === 'plan' && x.pw).reverse().map((x) => [x.pw, x.ts]));
      const said = src === 'post' ? withoutPlanRepeats(rows.map((r) => ({ ...r, sent: r.text, text: mask(r.text), ...(r.role === 'agent' ? { pw: planMark(r.text, mac) } : {}) })), plans) : { keep: rows, repeats: [] };
      for (const r of said.keep) {
        const mid = r.role + '|' + r.ts + '|' + (r.sent ?? r.text);
        if (list.some((x) => x.kind === 'chat' && x.mid === mid)) { duplicates++; continue; }
        list.push({ sessionId, tabId: 0, ts: r.ts, kind: 'chat', role: r.role, ...(r.intent ? { intent: r.intent } : {}), text: r.text, verb: r.role === 'person' ? 'Person' : 'Agent', label: r.role === 'person' ? 'Person' : 'Agent', url: '', title: '', agent: r.role === 'agent' ? agent || '' : '', src, mid, live, ...(r.pw && r.intent === 'plan' ? { pw: r.pw } : {}) });
        added++;
      }
      return { ok: true, added, duplicates, removed, ...(said.repeats.length ? { planAt: said.repeats[0].ts } : {}) };
    },
    // byRule: ids the router matched from a URL pattern; the recorder refuses those that were open before the start
    addTabs: async ({ sessionId, tabIds, share, byRule }) => {
      db.claims.push({ sessionId, tabIds, share, ...(byRule ? { byRule: true } : {}) });
      return { sessionId, tabs: tabIds.map((tabId) => ({ tabId, outcome: db.baseline.has(tabId) ? (byRule ? 'preexisting' : 'not_yours') : db.owned.has(tabId) && db.owned.get(tabId) !== sessionId && !share ? 'owned' : tabId === 11 || tabId === 12 || db.owned.has(tabId) ? 'added' : 'not_found' })) };
    },
    openTab: async (o) => { db.openedTabs.push(o); return { ok: true, tabId: o.callerTab.id }; },
    health: async ({ sessionId }) => ({ sessionId, state: 'ok', checkedAt: 8000, tabs: [], problems: [], gaps: [] }),
    queryTabs: async () => db.openTabs,
    matchUrl: (url, p) => { const n = P.normalizePattern(p); return !!n && P.patternMatches(n, url); },
    listSessions: async () => [...db.sessions.values()],
    getSession: async (id) => db.sessions.get(id) || null,
    getTabs: async (id) => (db.tabs.get(id) || []).slice(),
    getSteps: async (id) => (db.steps.get(id) || []).slice(),
    loadSession: async (id) => ({
      format: 'afr-session', version: 2, session: JSON.parse(JSON.stringify(Object.assign({}, db.sessions.get(id), { blurNodes: [{ tabId: 11, nodeId: 4, text: 'Jane Secret' }], settings: { blur: { terms: ['Northwind'] }, exclusions: ['bank.com'] } }))),
      tabs: db.tabs.get(id), steps: db.steps.get(id),
      chunks: [{ tabId: 11, pageId: 'p1', seq: 0, t0: 1000, t1: 2000, events: [
        { type: 4, timestamp: 1000, data: { href: 'https://mail.google.com/mail/u/0/?q=invoice#inbox', width: 1200, height: 800 } },
        { type: 2, timestamp: 1001, data: { node: { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
          { type: 2, id: 3, tagName: 'style', attributes: { _cssText: '.a{color:red}' }, childNodes: [{ type: 3, id: 9, textContent: '.b{color:blue}', isStyle: true }] },
          { type: 2, id: 4, tagName: 'div', attributes: { class: 'msg', title: 'From Jane Secret', 'aria-label': 'Invoice 4411', href: 'https://mail.google.com/mail/u/0/#inbox/abc' }, childNodes: [{ type: 3, id: 5, textContent: 'Dear Jane, invoice total 4,500 for Northwind' }] },
          { type: 2, id: 6, tagName: 'img', attributes: { src: 'https://lh3.googleusercontent.com/a/photo.jpg', alt: 'Jane' }, childNodes: [] },
        ] }] } } },
        { type: 3, timestamp: 1500, data: { source: 0, texts: [{ id: 5, value: 'Second secret body' }], attributes: [{ id: 4, attributes: { title: 'New title text', class: 'msg read' } }], adds: [{ parentId: 2, node: { type: 3, id: 7, textContent: 'Added secret' } }], removes: [] } },
        { type: 3, timestamp: 1600, data: { source: 5, id: 8, text: '*****', isChecked: false } },
      ] }],
    }),
    // the service worker's composition (sw.js deps.buildSop): Studio's model, private-site model and SOP term set
    buildSop: async (dump, { blur, opts, isPrivate }) => {
      const m = withoutFailedPages(buildSession(dump));
      return buildSopMarkdown(blur && isPrivate ? privateModel(m, isPrivate) : m, { blur, detect: globalThis.ABX.detect, opts: blur ? sopOptions(opts, m, globalThis.ABX.detect) : opts });
    },
    textOf: (s) => stepText(s),
    deleteSession: async (id) => { db.deleted.push(id); db.sessions.delete(id); return { freedBytes: 42 }; },
    keepSession: async (id, keep) => { db.sessions.get(id).keep = keep; },
    openStudio: async (o) => { db.opened.push(o); return { url: 'chrome-extension://x/' + (o.id ? 'viewer.html?session=' + o.id : 'library.html') }; },
    exportVideo: async (id) => ({ id, status: 'done', bytes: 123, frames: 2, mime: 'video/mp4', delivery: 'viewer-requested' }),
    getSettings: async () => db.settings,
    saveSettings: async (next) => { db.settings = P.withDefaults(next); return db.settings; },
    diagExport: async () => ({ kind: 'offview-diagnostics', entries: log.slice() }),
  };
  addSession('s1000');
  return { deps: Object.assign(deps, over), db, log, addSession };
}

// Test cleanup that also works on Windows: a killed host still holds host.log open until it has exited, so wait
// for every child to exit before deleting its folder, and retry the delete while Windows releases the handles.
export async function stopProcs(procs) {
  await Promise.all(procs.map((p) => {
    if (p.exitCode !== null || p.signalCode !== null) return null;
    const gone = new Promise((resolve) => p.once('exit', resolve));
    p.kill();
    return Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5000))]);
  }));
}
export function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}
