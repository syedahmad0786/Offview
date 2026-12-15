// Fake chrome.* for screenshotting the Offview pages outside the extension (tests/e2e/pages.mjs).
// Injected before page scripts. Scenario comes from ?mock=<name> or window.__ABX_MOCK:
//   recording (default), idle, fresh, empty, error, loading, storagefull, excluded, nopage, discarded, private
// ?shortcut=<ms> delays chrome.commands.getAll by that long (shortcut flash check); ?shortcutKey=none = unassigned.
(function () {
  'use strict';
  const params = new URLSearchParams(location.search);
  const scenario = window.__ABX_MOCK || params.get('mock') || 'recording';
  const NOW = window.__ABX_NOW || Date.now();
  const MIN = 60000, HOUR = 3600000, DAY = 86400000, MB = 1048576;

  function mono(letter, bg, fg) {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="' + bg + '"/>' +
      '<text x="16" y="21.5" text-anchor="middle" font-family="Inter,Arial,sans-serif" font-size="16" font-weight="700" fill="' + (fg || '#fff') + '">' + letter + '</text></svg>';
    return 'data:image/svg+xml,' + encodeURIComponent(svg);
  }
  const SITES = {
    gmail: { host: 'mail.google.com', name: 'Gmail', favicon: mono('M', '#C5221F') },
    ghl: { host: 'app.gohighlevel.com', name: 'GoHighLevel', favicon: mono('H', '#155EEF') },
    meta: { host: 'adsmanager.facebook.com', name: 'Meta Ads', favicon: mono('A', '#0866FF') },
    slack: { host: 'app.slack.com', name: 'Slack', favicon: mono('S', '#4A154B') },
    sheets: { host: 'docs.google.com', name: 'Google Sheets', favicon: mono('S', '#188038') },
    linkedin: { host: 'linkedin.com', name: 'LinkedIn', favicon: mono('in', '#0A66C2') },
    skool: { host: 'skool.com', name: 'Skool', favicon: mono('S', '#F8D481', '#1F1D1A') },
    attio: { host: 'app.attio.com', name: 'Attio', favicon: mono('A', '#1F1D1A') },
  };
  window.__ABX_FAVICONS = Object.fromEntries(Object.values(SITES).map((s) => [s.host, s.favicon]));

  function rng(seed) { let x = seed >>> 0 || 1; return () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296); }
  function activity(seed, bursts) {
    const r = rng(seed); const a = [];
    for (let i = 0; i < 48; i++) {
      let v = r() * 6;
      for (const [c, w, h] of bursts) v += h * Math.exp(-((i - c) ** 2) / (2 * w * w));
      if (r() < 0.12) v *= 0.1;
      a.push(Math.round(v));
    }
    return a;
  }
  const H = (...k) => k.map((x) => SITES[x]);
  function session(i, o) {
    const startedAt = NOW - o.ago;
    const s = {
      id: 'ses_' + (1000 + i), name: o.name, autoName: o.autoName !== false, startedAt, endedAt: o.recording ? null : startedAt + o.dur,
      keep: !!o.keep, version: 2, quality: o.quality || 'balanced', bytesRaw: Math.round(o.mb * 3.4 * MB), bytesStored: Math.round(o.mb * MB),
      chunkCount: o.tabs * 14, stepCount: o.steps, tabCount: o.tabs, capturedTabs: o.tabs - (o.frozen || 0), frozenTabs: o.frozen || 0,
      discardedTabs: 0, excludedTabs: 0, hosts: o.hosts, activity: activity(i * 7919 + 3, o.bursts || [[12, 3, 30], [33, 4, 22]]), aliases: {}, blurNodes: [],
    };
    return s;
  }
  let sessions = [
    session(1, { name: 'Gmail, GoHighLevel +4 · 9 Dec, 14:05', ago: 12 * MIN + 4000, dur: 0, recording: true, tabs: 12, frozen: 3, steps: 148, mb: 14.2, hosts: H('gmail', 'ghl', 'meta', 'sheets', 'slack', 'linkedin') }),
    session(2, { name: 'Meta Ads, Google Sheets +2 · 9 Dec, 11:20', ago: 2 * HOUR + 45 * MIN, dur: 18 * MIN + 32000, tabs: 6, steps: 312, mb: 84.6, keep: true, hosts: H('meta', 'sheets', 'gmail', 'slack'), bursts: [[6, 2, 40], [20, 5, 18], [41, 3, 26]] }),
    session(3, { name: 'Client onboarding: Northwind', autoName: false, ago: 5 * HOUR + 10 * MIN, dur: 4 * MIN + 12000, tabs: 2, steps: 41, mb: 9.8, hosts: H('gmail', 'slack'), bursts: [[30, 6, 34]] }),
    session(4, { name: 'GoHighLevel, LinkedIn +5 · 8 Dec, 16:42', ago: 1 * DAY + 2 * HOUR, dur: 41 * MIN + 5000, tabs: 23, frozen: 8, steps: 1204, mb: 212.4, hosts: H('ghl', 'linkedin', 'gmail', 'attio', 'sheets', 'meta', 'slack', 'skool'), bursts: [[4, 3, 20], [16, 2, 44], [27, 6, 25], [44, 2, 38]] }),
    session(5, { name: 'Skool, Gmail · 8 Dec, 10:03', ago: 1 * DAY + 8 * HOUR, dur: 7 * MIN + 48000, tabs: 3, steps: 66, mb: 11.3, hosts: H('skool', 'gmail'), bursts: [[10, 4, 30], [38, 3, 12]] }),
    session(6, { name: 'LinkedIn, Google Sheets +1 · 6 Dec, 09:15', ago: 3 * DAY + 5 * HOUR, dur: 26 * MIN + 2000, tabs: 4, frozen: 1, steps: 287, mb: 46.1, hosts: H('linkedin', 'sheets', 'attio'), bursts: [[20, 10, 26]] }),
    session(7, { name: 'Slack, Meta Ads · 4 Dec, 17:30', ago: 5 * DAY + 1 * HOUR, dur: 2 * MIN + 41000, tabs: 2, steps: 19, mb: 3.2, hosts: H('slack', 'meta'), bursts: [[40, 3, 30]] }),
    session(8, { name: 'Weekly report run', autoName: false, ago: 12 * DAY, dur: 1 * HOUR + 3 * MIN, tabs: 9, steps: 742, mb: 138.0, keep: true, hosts: H('gmail', 'sheets', 'ghl', 'meta', 'slack', 'linkedin', 'skool'), bursts: [[8, 4, 30], [24, 8, 20], [42, 4, 32]] }),
  ];
  let state = { recording: true, sessionId: 'ses_1001', startedAt: sessions[0].startedAt, windowId: null, scope: { mode: 'all', windowId: null, tabIds: [], removed: [] } };
  const store = { abxSettings: undefined };

  if (scenario === 'idle' || scenario === 'fresh' || scenario === 'storagefull' || scenario === 'excluded' || scenario === 'nopage' || scenario === 'discarded') {
    sessions = sessions.slice(1);
    state = { recording: false, sessionId: null, startedAt: null, windowId: null };
  }
  // private: names and the current tab hold an account address, a handle and a token (REVIEW 8.9)
  if (scenario === 'private') {
    sessions = sessions.slice(1);
    sessions[0].name = 'Follow-up for jane.doe@example.com';
    sessions[0].autoName = false;
    sessions[1].name = 'Call +92 300 1234567 back · 9 Dec, 11:20';
    state = { recording: false, sessionId: null, startedAt: null, windowId: null };
  }
  if (scenario === 'empty' || scenario === 'error' || scenario === 'loading') {
    sessions = [];
    state = { recording: false, sessionId: null };
  }
  if (scenario === 'storagefull') state.error = 'Storage full: recording stopped';
  // the newest recording is the one afrState still names after Stop (round 2: the popup skipped it)
  if (scenario === 'idle') state.sessionId = sessions[0].id;
  if (scenario === 'restored-ineligible' || scenario === 'startfail') state = { recording: false, sessionId: null };
  if (scenario === 'discarded') {
    const d = session(98, { name: 'Gmail, GoHighLevel +41 · 9 Dec, 17:01', ago: 4000, dur: 1700, tabs: 43, steps: 0, mb: 7.3, hosts: H('gmail', 'ghl') });
    d.discardedAt = Date.now();
    sessions.unshift(d);
    state = { recording: false, sessionId: d.id, startedAt: d.startedAt, windowId: null, discarded: { id: d.id, at: Date.now(), undoMs: 10000 } };
  }
  if (params.has('recent')) {
    const live = state.recording ? sessions.find((s) => s.id === state.sessionId) : null;
    sessions = (live ? [live] : []).concat(sessions.filter((s) => s !== live).slice(0, Number(params.get('recent'))));
    const first = sessions.find((s) => s !== live);
    if (first) {
      first.autoName = false;
      first.name = 'Weekly campaign planning and onboarding with Northwind, including open questions, action items, and the July reporting handoff';
      first.hosts = H('gmail', 'ghl', 'meta', 'sheets', 'slack', 'linkedin');
      first.tabCount = 12;
    }
  }
  if (scenario !== 'fresh' && scenario !== 'empty') store.abxSettings = { suggestedPresets: true, presets: ['passwords'], exclusions: ['chase.com', '*.internal.northwind.io', 'app.gusto.com/payroll'], strictSites: ['app.attio.com'], blur: { enabled: true, amounts: false, names: true, terms: ['Northwind', 'Acme Holdings'] }, cleanup: { maxAgeDays: 30, maxTotalMB: 0 } };
  if (scenario === 'restored-ineligible') store.abxSettings.recordScope = 'tabs';
  store.afrState = state;

  const listeners = [];
  function emit(changes) { for (const fn of listeners) { try { fn(changes, 'local'); } catch (e) { console.error(e); } } }
  const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const calls = (window.__abxCalls = []);
  const tick = { steps: 148 };
  let startAttempts = 0;
  const settingsObj = () => globalThis.ABX && ABX.privacy ? ABX.privacy.withDefaults(store.abxSettings) : (store.abxSettings || {});
  function setLocal(obj) {
    const changes = {};
    for (const [k, v] of Object.entries(obj)) { changes[k] = { oldValue: clone(store[k]), newValue: clone(v) }; store[k] = clone(v); }
    emit(changes);
  }

  function liveStats() {
    if (!state.recording) return { state: clone(state) };
    const s = sessions.find((x) => x.id === state.sessionId);
    const d = NOW - state.startedAt + (Date.now() - LOADED);
    tick.steps += Math.random() < 0.5 ? 1 : 0;
    const stored = s.bytesStored + Math.round((Date.now() - LOADED) * 6);
    return { state: clone(state), session: clone(s), tabs: { total: 12, captured: 9, live: 6, frozen: 2, discarded: 1, excluded: 0, unsupported: 0 },
      steps: tick.steps, bytesRaw: Math.round(stored * 3.4), bytesStored: stored, durationMs: d, eventsPerMin: 2410 };
  }
  const LOADED = Date.now();

  async function handle(msg) {
    calls.push(msg);
    await wait(40);
    const S = (id) => sessions.find((x) => x.id === id);
    switch (msg.cmd) {
      case 'stats': return liveStats();
      case 'sessions':
        if (scenario === 'loading') return new Promise(() => {});
        if (scenario === 'error') return { error: 'IndexedDB: open failed (UnknownError)' };
        return clone(sessions.filter((x) => !x.discardedAt));
      case 'recent': {
        const live = state.recording ? state.sessionId : null;
        const list = sessions.filter((x) => x.id !== live && !x.discardedAt).sort((a, b) => b.startedAt - a.startedAt).slice(0, msg.limit || 3);
        return { recording: null, recent: clone(list), total: sessions.length };
      }
      case 'studio.open': calls.push({ studio: msg.sessionId || msg.page || 'library' }); return { ok: true };
      case 'scope.add': case 'scope.remove': {
        const sc = Object.assign({ mode: 'all', tabIds: [], removed: [] }, state.scope);
        const id = msg.tabId;
        if (msg.cmd === 'scope.remove') { sc.tabIds = sc.tabIds.filter((x) => x !== id); if (sc.mode === 'all' && !sc.removed.includes(id)) sc.removed = sc.removed.concat(id); }
        else { sc.removed = sc.removed.filter((x) => x !== id); if (sc.mode !== 'all') sc.tabIds = sc.tabIds.concat(id); }
        state = Object.assign({}, state, { scope: sc }); setLocal({ afrState: state });
        return { tabId: id, inScope: msg.cmd === 'scope.add', changed: true, scope: clone(sc) };
      }
      case 'session.undoDiscard': { const s = S(msg.id); if (s) delete s.discardedAt; state = Object.assign({}, state); delete state.discarded; return { ok: true, id: msg.id }; }
      case 'start': case 'toggle': {
        if (msg.cmd === 'toggle' && state.recording) return handle({ cmd: 'stop' });
        if (scenario === 'startfail' && startAttempts++ < 2) return { error: 'Could not start this recording. Try again.' };
        const next = session(99, { name: 'New recording', ago: 0, dur: 0, recording: true, tabs: 1, steps: 0, mb: 0, hosts: H('gmail') });
        state = { recording: true, sessionId: next.id, startedAt: Date.now(), windowId: (msg.opts && msg.opts.windowId) || (msg.scope && msg.scope.windowId) || null, scope: Object.assign({ tabIds: [], removed: [] }, msg.scope || { mode: 'all' }), settings: settingsObj() };
        sessions.unshift(next);
        setLocal({ afrState: state });
        return clone(state);
      }
      case 'stop': state = { recording: false, sessionId: null }; setLocal({ afrState: state }); return clone(state);
      case 'session.rename': { const s = S(msg.id); s.name = msg.name; s.autoName = false; return clone(s); }
      case 'session.keep': { const s = S(msg.id); s.keep = !!msg.keep; return clone(s); }
      case 'session.delete': { const s = S(msg.id); sessions = sessions.filter((x) => x !== s); return { freedBytes: s ? s.bytesStored : 0 }; }
      case 'session.trim': { const s = S(msg.id); const freed = Math.round(s.bytesStored * 0.31); s.bytesStored -= freed; s.tabCount = Math.max(1, s.tabCount - (s.frozenTabs || 2)); return { freedBytes: freed }; }
      case 'storage': {
        if (scenario === 'empty') return { usage: 182 * 1024, quota: 9.6 * 1024 * MB * 1024 / 1024, sessionsBytes: 0, count: 0 };
        const sb = sessions.reduce((a, s) => a + s.bytesStored, 0);
        return { usage: sb + 12.4 * MB, quota: 4.5 * 1024 * MB + sb, sessionsBytes: sb, count: sessions.length };
      }
      case 'cleanup.run': {
        const st = settingsObj(); const cut = st.cleanup.maxAgeDays ? NOW - st.cleanup.maxAgeDays * DAY : -Infinity;
        const del = sessions.filter((s) => !s.keep && s.id !== state.sessionId && s.startedAt < cut);
        sessions = sessions.filter((s) => !del.includes(s));
        return { deleted: del.map((s) => s.id), freedBytes: del.reduce((a, s) => a + s.bytesStored, 0) };
      }
      case 'site.exclude': {
        const st = settingsObj(); const n = ABX.privacy.normalizePattern(new URL(msg.url).hostname);
        if (n && !st.exclusions.includes(n)) st.exclusions.push(n);
        setLocal({ abxSettings: st }); return clone(st);
      }
      case 'site.strict': {
        const st = settingsObj(); const n = ABX.privacy.normalizePattern(new URL(msg.url).hostname);
        st.strictSites = st.strictSites.filter((p) => p !== n); if (msg.on) st.strictSites.push(n);
        setLocal({ abxSettings: st }); return clone(st);
      }
      case 'telemetry': {
        if (msg.set !== undefined) setLocal({ abxTelemetry: msg.set === true ? { enabled: true, installId: '00000000-0000-4000-8000-000000000000', changedAt: Date.now(), changedFrom: 'panel' } : { enabled: false, changedAt: Date.now(), changedFrom: 'panel' } });
        const t = store.abxTelemetry || {};
        return { enabled: !!t.enabled, inert: false, installId: t.enabled ? t.installId : null, changedAt: t.changedAt || null, changedFrom: t.changedFrom || null, host: '', waiting: 0, sent: clone(store.abxTelemetrySent || []) };
      }
      default: return { error: 'unknown cmd ' + msg.cmd };
    }
  }

  const TAB_URL = scenario === 'private' ? 'https://x.com/janedoe/status/' + ['ey' + 'JhbGciOiJIUzI1NiJ9', 'ey' + 'JzdWIiOiJqYW5lZG9lIn0', 'Qm9ndXNTaWduYXR1cmUxMjM0NTY'].join('.') : scenario === 'excluded' ? 'https://www.chase.com/personal/checking' : scenario === 'nopage' ? 'chrome://newtab/' : 'https://mail.google.com/mail/u/0/#inbox';
  const activeTab = { id: 41, windowId: 1, active: true, url: TAB_URL, title: scenario === 'private' ? 'Inbox (3,380) - jane.doe@example.com - Example Mail' : 'Inbox (3)', favIconUrl: 'yes' };
  // two windows: the focused one (5 tabs incl. a browser page) and a second one (3 tabs)
  const T = (id, windowId, url, title) => ({ id, windowId, active: false, url, title, favIconUrl: 'yes' });
  const win1 = [activeTab,
    T(42, 1, 'https://app.gohighlevel.com/v2/location/contacts', 'Contacts · GoHighLevel'),
    T(43, 1, 'https://docs.google.com/spreadsheets/d/1/edit', 'Q4 pipeline - Google Sheets'),
    T(44, 1, 'https://www.linkedin.com/feed/', 'Feed | LinkedIn'),
    T(45, 1, 'chrome://extensions/', 'Extensions')];
  if (scenario === 'fresh') win1.push(T(46, 1, 'https://www.paypal.com/myaccount/summary', 'Summary'));
  if (scenario === 'restored-ineligible') win1.push(T(46, 1, 'https://www.chase.com/', 'Chase'));
  const win2 = [Object.assign(T(51, 2, 'https://app.slack.com/client/T1/C1', 'general (Channel) - Northwind - Slack'), { active: true }),
    T(52, 2, 'https://adsmanager.facebook.com/adsmanager/manage/campaigns', 'Campaigns - Meta Ads Manager'),
    T(53, 2, 'https://www.skool.com/community', 'Community · Skool')];
  const many = params.get('tabs') ? Number(params.get('tabs')) : 0;
  for (let i = 0; i < many; i++) win2.push(T(100 + i, 2, 'https://example.com/page/' + i, 'Example page ' + i));
  const WINDOWS = [{ id: 1, type: 'normal', focused: true, tabs: win1 }, { id: 2, type: 'normal', focused: false, tabs: win2 }];
  if (params.get('windows') === '3') {
    const win3 = Array.from({ length: 6 }, (_, i) => T(200 + i, 3, 'https://example.org/article/' + i,
      'Design review notes, accessibility checklist, and handoff for the weekly Studio planning session ' + (i + 1)));
    WINDOWS.push({ id: 3, type: 'normal', focused: false, tabs: win3 });
  }
  const allTabs = () => WINDOWS.flatMap((w) => w.tabs);
  const cmdDelay = Number(params.get('shortcut')) || 0;
  const cmdKey = params.get('shortcutKey') === 'none' ? '' : 'Alt+Shift+R';
  const sessionStore = scenario === 'restored-ineligible' ? { abxScopeTabs: [45, 46, 99] } : {};

  const chromeMock = {
    runtime: {
      id: 'mockextensionid',
      sendMessage: (msg, cb) => { const p = handle(msg).then(clone); if (cb) p.then(cb); return p; },
      getURL: (p) => location.origin + '/' + String(p).replace(/^\//, ''),
      getManifest: () => ({ name: 'Offview', version: '1.0.0', manifest_version: 3 }),
      onMessage: { addListener() {}, removeListener() {} },
      openOptionsPage: () => { calls.push({ openOptionsPage: true }); },
      lastError: undefined,
    },
    storage: {
      local: {
        get: async (keys) => {
          if (keys == null) return clone(store);
          const ks = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
          const out = {}; for (const k of ks) if (store[k] !== undefined) out[k] = clone(store[k]); return out;
        },
        set: async (obj) => { calls.push({ set: Object.keys(obj) }); setLocal(obj); },
        remove: async (k) => { for (const x of [].concat(k)) delete store[x]; },
      },
      session: {
        get: async (k) => { const out = {}; for (const x of [].concat(k)) if (sessionStore[x] !== undefined) out[x] = clone(sessionStore[x]); return out; },
        set: async (o) => { Object.assign(sessionStore, clone(o)); calls.push({ sessionSet: Object.keys(o) }); },
      },
      onChanged: { addListener: (fn) => listeners.push(fn), removeListener() {} },
    },
    tabs: {
      // every open tab (the banking suggestion only shows when a bank is open; 'fresh' has one)
      query: async (q) => (q && (q.active || q.currentWindow) ? [clone(activeTab)] : clone(allTabs())),
      create: async (o) => { calls.push({ tabsCreate: o.url }); return { id: 99 }; },
      update: async () => ({}),
    },
    windows: {
      getLastFocused: async () => ({ id: 1, type: 'normal', tabs: clone(win1) }),
      getAll: async () => clone(WINDOWS),
      getCurrent: async () => ({ id: 1, type: 'normal' }),
    },
    action: { setBadgeText() {}, openPopup: async () => {} },
    commands: { getAll: async () => { calls.push({ commandsGetAll: Date.now() }); if (cmdDelay) await wait(cmdDelay); return [{ name: 'toggle-recording', shortcut: cmdKey }]; } },
  };
  try { Object.defineProperty(window, 'chrome', { value: chromeMock, configurable: true, writable: true }); } catch (e) { window.chrome = chromeMock; }
  window.__abxMock = { scenario, store, get sessions() { return sessions; } };
})();
