// Recording health: pure classification of what the service worker knows about each recorded tab into one
// contract the popup, side panel, agent page and CLI all read. No chrome APIs, no clock reads unless the caller
// omits `now`, and no page data: messages come from fixed templates and never carry URLs, titles or page text.
//
// Tab input (facts the worker has; all optional except tabId):
//   tabId, open, discarded, eligible (false = excluded), excluded, attached (content port connected), loading,
//   lastHeartbeatAt, lastEventAt, lastWriteAt, lastWriteError, writeErrorAt, blank ('blank'|'ok'|'unknown'),
//   blankSince (first check that saw 'blank' for this document), loadingSince, attachedAt, detachedAt, loadedAt,
//   loadFailed (the current document answered with an HTTP error status), loadFailedAt,
//   unsupported (a page no extension can record: a browser page, the Web Store; never repaired),
//   repair { attempts, lastAt, result }, prev (this tab's previous classification, to carry `since` forward).
// Closed tabs are a normal end: classifyTab returns null and sessionHealth leaves them out.
// Excluded (privacy rules, private windows) and discarded (the browser put the tab to sleep) are reported as their
// own states and never count as problems.

export const DEFAULT_THRESHOLDS = Object.freeze({
  heartbeatStaleMs: 20000,   // attached, but no heartbeat or event for this long
  attachGraceMs: 5000,       // a tab may take this long to connect after it loads or loses its port
  loadingGraceMs: 8000,      // a blank page must persist this long before it is reported
  loadingStuckMs: 60000,     // loading longer than this is reported
  repairMaxAttempts: 3,      // automatic reinjections before asking for a reload
  repairBaseMs: 2000,        // backoff after the first attempt; doubles per attempt
  repairMaxBackoffMs: 30000,
});

export const TAB_STATES = Object.freeze(['ok', 'not_attached', 'stale', 'discarded', 'blank', 'loading', 'write_failed', 'excluded', 'load_failed', 'unsupported']);
export const SESSION_STATES = Object.freeze(['ok', 'degraded', 'failing', 'stopped']);
export const REPAIR_PLANS = Object.freeze(['reinject', 'reload_needed', 'wait', 'none']);

// One plain sentence per problem and one concrete action. `many` is used when the popup groups tabs.
export const PROBLEMS = Object.freeze({
  tab_not_attached: { one: 'A tab is not connected to the recorder.', many: (n) => n + ' tabs are not connected to the recorder.',
    action: 'Wait a few seconds while Offview reconnects.', reload: 'Reload the tab to record it again.' },
  tab_stale: { one: 'A tab stopped sending updates.', many: (n) => n + ' tabs stopped sending updates.',
    action: 'Wait a few seconds while Offview reconnects.', reload: 'Reload the tab to record it again.' },
  tab_blank: { one: 'A tab is recording a blank page.', many: (n) => n + ' tabs are recording a blank page.',
    action: 'Wait a few seconds while Offview retries.', reload: 'Reload the tab to record it again.' },
  tab_loading_stuck: { one: 'A tab has been loading for over a minute.', many: (n) => n + ' tabs have been loading for over a minute.',
    action: 'Reload any tab that stays stuck.' },
  write_failed: { one: 'Recent activity in a tab could not be saved.', many: (n) => 'Recent activity in ' + n + ' tabs could not be saved.',
    action: 'Free up disk space, then stop and record again.' },
  not_recording: { one: 'No tab is being recorded right now.', many: () => 'No tab is being recorded right now.',
    action: 'Reload the tabs you want recorded, or stop recording.' },
  // the page itself is an error page (a 404): it is recorded, so this never makes the recording "failing"
  load_failed: { one: 'A tab shows a page that failed to load.', many: (n) => n + ' tabs show a page that failed to load.',
    action: 'Check the address.', actionMany: 'Check the addresses.' },
  tab_unsupported: { one: 'This page cannot be recorded by a browser extension.', many: (n) => n + ' pages cannot be recorded by a browser extension.',
    action: 'Nothing to do; the rest of the recording continues.' },
  // the tab is gone and nothing of it was stored: said for the rest of the recording, never "failing"
  tab_closed_uncaptured: { one: 'A tab closed before recording could start.', many: (n) => n + ' tabs closed before recording could start.',
    action: 'Open the page again through open if you still need it.', actionMany: 'Open the pages again through open if you still need them.' },
  unclaimed_tab: { one: 'A tab in your group is not part of any agent recording.', many: (n) => n + ' tabs in your group are not part of any agent recording.',
    action: 'Claim it with add, or open pages through open.', actionMany: 'Claim them with add, or open pages through open.' },
  task_tab_missed: { one: 'A tab of this Aside task is not recorded.', many: (n) => n + ' tabs of this Aside task are not recorded.',
    action: 'Open the page again through open, or add the tab by its id with tabs.add.', actionMany: 'Open the pages again through open, or add the tabs by id with tabs.add.' },
  styles_missing: { one: 'Some page styles could not be captured.', many: (n) => 'Some page styles could not be captured in ' + n + ' tabs.',
    action: 'Nothing to do; the page may look plain in the recording.' },
  pictures_missing: { one: 'Some pictures or fonts could not be saved.', many: (n) => 'Some pictures or fonts could not be saved in ' + n + ' tabs.',
    action: 'Nothing to do; they may need the site’s sign-in, and show as empty boxes in the recording.' },
  no_recordable_tabs: { one: 'Every tab in this recording is closed or excluded.', many: () => 'Every tab in this recording is closed or excluded.',
    action: 'Open a page to record, or stop recording.' },
  no_task_tabs: { one: 'No task tabs remain. No page is being recorded.', many: () => 'No task pages are being recorded.',
    action: 'Claim the next task tab with tabs.add, use open, or stop recording.' },
});

const RELOAD_MANY = 'Reload those tabs to record them again.';
const PROBLEM_FOR = { not_attached: 'tab_not_attached', stale: 'tab_stale', blank: 'tab_blank', write_failed: 'write_failed', load_failed: 'load_failed', unsupported: 'tab_unsupported' };
const SEVERITY = { write_failed: 0, not_recording: 1, no_recordable_tabs: 2, no_task_tabs: 2, tab_not_attached: 3, tab_stale: 4, tab_blank: 5, tab_loading_stuck: 6, load_failed: 7, tab_unsupported: 8, tab_closed_uncaptured: 9, unclaimed_tab: 10, task_tab_missed: 10, styles_missing: 11, pictures_missing: 12 };

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ago = (now, t) => (num(t) == null ? Infinity : now - t);
const withDefaults = (thresholds) => Object.assign({}, DEFAULT_THRESHOLDS, thresholds || {});
const clock = (now) => (num(now) == null ? Date.now() : now);

function normalizeRepair(r) {
  const attempts = Math.max(0, Math.floor(num(r?.attempts) || 0));
  const result = typeof r?.result === 'string' && /^[a-z_]{1,32}$/.test(r.result) ? r.result : null;
  return { attempts, lastAt: num(r?.lastAt), result };
}

export function repairBackoffMs(attempts, thresholds) {
  const t = withDefaults(thresholds);
  if (!(attempts > 0)) return 0;
  return Math.min(t.repairMaxBackoffMs, t.repairBaseMs * 2 ** (attempts - 1));
}

// What the worker should do about one classified tab. 'reinject' is bounded by repairMaxAttempts with exponential
// backoff between attempts; once spent, the tab needs a reload by the person.
export function repairPlan(tabHealth, now, thresholds) {
  if (!tabHealth) return 'none';
  const t = withDefaults(thresholds);
  const at = clock(now);
  const state = tabHealth.state;
  if (state === 'loading') return 'wait';
  if (state !== 'not_attached' && state !== 'stale' && state !== 'blank') return 'none';
  if (state === 'not_attached' && tabHealth.since != null && at - tabHealth.since < t.attachGraceMs) return 'wait';
  const repair = normalizeRepair(tabHealth.repair);
  if (repair.attempts >= t.repairMaxAttempts) return 'reload_needed';
  if (repair.lastAt != null && at - repair.lastAt < repairBackoffMs(repair.attempts, t)) return 'wait';
  return 'reinject';
}

function writeFailed(input) {
  if (!input.lastWriteError) return false;
  const errAt = num(input.writeErrorAt);
  const okAt = num(input.lastWriteAt);
  return errAt == null || okAt == null || errAt >= okAt;
}

function rawState(input, at, t) {
  if (input.eligible === false || input.excluded === true) return { state: 'excluded' };
  if (input.unsupported === true) return { state: 'unsupported', from: num(input.unsupportedSince) };
  if (input.discarded === true) return { state: 'discarded' };
  if (writeFailed(input)) return { state: 'write_failed', from: num(input.writeErrorAt) };
  if (input.loading === true) return { state: 'loading', from: num(input.loadingSince) };
  if (input.attached === false) return { state: 'not_attached', from: num(input.detachedAt) ?? num(input.loadedAt) };
  const alive = Math.max(num(input.lastHeartbeatAt) ?? -Infinity, num(input.lastEventAt) ?? -Infinity, num(input.attachedAt) ?? -Infinity);
  if (Number.isFinite(alive) && at - alive > t.heartbeatStaleMs) return { state: 'stale', from: alive + t.heartbeatStaleMs };
  if (input.loadFailed === true) return { state: 'load_failed', from: num(input.loadFailedAt) };
  if (input.blank === 'blank') {
    const since = num(input.blankSince) ?? num(input.loadedAt);
    if (since != null && at - since >= t.loadingGraceMs) return { state: 'blank', from: since };
  }
  return { state: 'ok' };
}

// One tab's health. Returns null for a closed tab.
export function classifyTab(input, now, thresholds) {
  if (!input || input.open === false) return null;
  const t = withDefaults(thresholds);
  const at = clock(now);
  const { state, from } = rawState(input, at, t);
  const prev = input.prev && TAB_STATES.includes(input.prev.state) ? input.prev : null;
  const since = prev && prev.state === state && num(prev.since) != null ? prev.since : from ?? at;
  const tab = {
    tabId: input.tabId,
    state,
    since,
    lastEventAt: num(input.lastEventAt),
    lastHeartbeatAt: num(input.lastHeartbeatAt),
    lastWriteAt: num(input.lastWriteAt),
    repair: normalizeRepair(input.repair),
    action: 'none',
    ...(input.preexisting === true ? { preexisting: true } : {}),
    ...(num(input.stylesMissing) > 0 ? { stylesMissing: num(input.stylesMissing) } : {}),
    ...(num(input.assetsMissing) > 0 ? { assetsMissing: num(input.assetsMissing) } : {}),
  };
  tab.action = repairPlan(tab, at, t);
  return tab;
}

function tabProblem(tab, at, t) {
  let code = PROBLEM_FOR[tab.state];
  if (tab.state === 'loading' && at - tab.since >= t.loadingStuckMs) code = 'tab_loading_stuck';
  if (!code) return null;
  if (code === 'tab_not_attached' && tab.action === 'wait' && at - tab.since < t.attachGraceMs) return null;
  const p = PROBLEMS[code];
  const action = tab.action === 'reload_needed' && p.reload ? p.reload : p.action;
  return { code, tabId: tab.tabId, message: p.one, action };
}

const GAP_REASON = /^[a-z_]{1,32}$/;
function normalizeGaps(gaps) {
  if (!Array.isArray(gaps)) return [];
  return gaps
    .filter((g) => g && num(g.from) != null && (g.to == null || (num(g.to) != null && g.to >= g.from)))
    .map((g) => ({ tabId: g.tabId ?? null, from: g.from, to: g.to ?? null, reason: GAP_REASON.test(g.reason) ? g.reason : 'unknown' }))
    .sort((a, b) => a.from - b.from);
}

export function taskPageGap(session, rows, now) {
  const by = session?.startedBy;
  if (!by?.keyed || !(by.screen === 'off' || (by.screen === 'window' && by.workspace === true)) || !['tab', 'tabs'].includes(session.scope?.mode)) return null;
  let from = 0;
  for (const row of rows) {
    const at = row.leftAt ?? row.closedAt;
    if (!Number.isFinite(at)) return null;
    from = Math.max(from, at);
  }
  const to = session.endedAt ?? null;
  if (!from || from < session.startedAt || from > (to ?? now)) return null;
  return { from, to, reason: 'no_task_tabs',
    message: to ? 'The recording continued without an open task page.' : PROBLEMS.no_task_tabs.one,
    ...(!to && { action: PROBLEMS.no_task_tabs.action }) };
}

// Health of one recording. `gaps` are periods the worker knows were not recorded; tabs that are currently not
// recording add an open gap (to: null) from the moment they stopped. `unclaimedTabs` are ids of tabs in the caller's
// tab group that belong to no agent session (the worker sends them only while two or more keyed sessions are live);
// each is an `unclaimed_tab` problem that degrades the session but never makes it failing. `closedUncaptured` are
// ids of tabs of this recording that closed before anything of them was stored: one `tab_closed_uncaptured` problem
// each, for as long as the recording runs (the tab is gone, so it is not in `tabs`); degraded, never failing.
// `missedTabs` is how many tabs an Aside task has open or had open that this recording does not have.
export function sessionHealth({ sessionId = null, recording = false, tabs = [], gaps = [], unclaimedTabs = [], closedUncaptured = [], missedTabs = 0, pageGap = null } = {}, now, thresholds) {
  const t = withDefaults(thresholds);
  const at = clock(now);
  const known = normalizeGaps(gaps);
  if (!recording) return { sessionId, state: 'stopped', checkedAt: at, tabs: [], problems: [], gaps: known };
  const list = (Array.isArray(tabs) ? tabs : []).map((x) => classifyTab(x, at, t)).filter(Boolean);
  const problems = list.map((x) => tabProblem(x, at, t)).filter(Boolean);
  if (!list.length && pageGap) {
    problems.push({ code: 'no_task_tabs', message: PROBLEMS.no_task_tabs.one, action: PROBLEMS.no_task_tabs.action });
    known.push({ tabId: null, from: pageGap.from, to: null, reason: 'no_task_tabs' });
  }
  const active = list.filter((x) => x.state !== 'excluded' && x.state !== 'discarded' && x.state !== 'unsupported');
  const failing = problems.some((p) => p.code === 'write_failed') ||
    (active.length > 0 && active.every((x) => problems.some((p) => p.tabId === x.tabId && p.code !== 'load_failed') && x.state !== 'loading'));
  // a page whose stylesheets the recording does not have is recorded, only plainer: said, never a failure
  for (const x of list) {
    if (x.stylesMissing > 0 && x.state !== 'excluded' && x.state !== 'unsupported') problems.push({ code: 'styles_missing', tabId: x.tabId, message: PROBLEMS.styles_missing.one, action: PROBLEMS.styles_missing.action });
    if (x.assetsMissing > 0 && x.state !== 'excluded' && x.state !== 'unsupported') problems.push({ code: 'pictures_missing', tabId: x.tabId, count: x.assetsMissing, message: PROBLEMS.pictures_missing.one, action: PROBLEMS.pictures_missing.action });
  }
  if (active.length > 0 && failing && !problems.some((p) => p.code === 'write_failed')) {
    problems.push({ code: 'not_recording', message: PROBLEMS.not_recording.one, action: PROBLEMS.not_recording.action });
  }
  const anyTabs = Array.isArray(tabs) && tabs.some(Boolean);
  if (anyTabs && list.every((x) => x.state === 'excluded')) {
    problems.push({ code: 'no_recordable_tabs', message: PROBLEMS.no_recordable_tabs.one, action: PROBLEMS.no_recordable_tabs.action });
  }
  const own = new Set(list.map((x) => x.tabId));
  const unclaimed = [...new Set(Array.isArray(unclaimedTabs) ? unclaimedTabs : [])].filter((id) => Number.isInteger(id) && id >= 0 && !own.has(id));
  for (const tabId of unclaimed) problems.push({ code: 'unclaimed_tab', tabId, message: PROBLEMS.unclaimed_tab.one, action: PROBLEMS.unclaimed_tab.action });
  const lost = [...new Set(Array.isArray(closedUncaptured) ? closedUncaptured : [])].filter((id) => Number.isInteger(id) && id >= 0 && !own.has(id));
  for (const tabId of lost) problems.push({ code: 'tab_closed_uncaptured', tabId, message: PROBLEMS.tab_closed_uncaptured.one, action: PROBLEMS.tab_closed_uncaptured.action });
  for (let i = 0; i < missedTabs; i++) problems.push({ code: 'task_tab_missed', message: PROBLEMS.task_tab_missed.one, action: PROBLEMS.task_tab_missed.action });
  problems.sort((a, b) => SEVERITY[a.code] - SEVERITY[b.code]);
  const open = new Set(known.filter((g) => g.to == null).map((g) => g.tabId));
  for (const x of list) {
    if (open.has(x.tabId) || !['not_attached', 'stale', 'write_failed'].includes(x.state)) continue;
    if (!problems.some((p) => p.tabId === x.tabId)) continue;
    const seen = Math.max(x.lastHeartbeatAt ?? -Infinity, x.lastEventAt ?? -Infinity);
    const from = x.state === 'stale' && Number.isFinite(seen) ? seen : x.since;
    known.push({ tabId: x.tabId, from, to: null, reason: x.state });
  }
  known.sort((a, b) => a.from - b.from);
  const state = failing ? 'failing' : problems.length ? 'degraded' : 'ok';
  return { sessionId, state, checkedAt: at, tabs: list, problems, gaps: known };
}

// Problems grouped by code for compact display: [{ code, count, message, action }], most severe first.
// The tabs of a recording that are gone although it never heard them close (no tabs.onRemoved reached the worker:
// the browser's last window closed while its process stayed up, or the event was lost). A row counts when it is not
// closed (and, in an agent's recording, not taken out of it) and no open tab stands behind it, under its own id or an
// id that replaced it (aliases: replacing id -> replaced id). Returns [{ tabId, ids }]: the row's id and every tab id
// that stood for it, newest last, for the caller to confirm and close.
export function vanishedTabs(rows, aliases, openIds, { keyed = false } = {}) {
  const logical = (id) => { let x = id; for (let i = 0; aliases && aliases[x] != null && i < 10; i++) x = aliases[x]; return x; };
  const open = new Set([...openIds].map(logical));
  const standIns = new Map();
  for (const k of Object.keys(aliases || {})) {
    const id = Number(k);
    if (!Number.isInteger(id)) continue;
    const to = logical(id);
    if (!standIns.has(to)) standIns.set(to, []);
    standIns.get(to).push(id);
  }
  return rows.filter((row) => row && Number.isInteger(row.tabId) && !open.has(row.tabId)
    && row.status !== 'closed' && !row.closedAt && !(keyed && row.leftAt))
    .map((row) => ({ tabId: row.tabId, ids: [row.tabId, ...(standIns.get(row.tabId) || []).sort((a, b) => a - b)] }));
}

// The vanished tabs of every recording as one list of tabs to close: entries that share an id are one tab (one
// recording may know it by the id it had before a replacement, another only by the new one). Each tab is closed once,
// by its newest id (the highest: tab ids only grow), which every recording maps to its own row.
export function mergeVanished(candidates) {
  const groups = [];
  for (const c of candidates) {
    const ids = new Set(c.ids);
    for (let i = groups.length - 1; i >= 0; i--) {
      if ([...groups[i]].some((id) => ids.has(id))) { for (const id of groups[i]) ids.add(id); groups.splice(i, 1); }
    }
    groups.push(ids);
  }
  return groups.map((g) => [...g].sort((a, b) => a - b));
}

export function summarizeProblems(health) {
  const groups = new Map();
  for (const p of Array.isArray(health?.problems) ? health.problems : []) {
    const def = PROBLEMS[p?.code];
    if (!def) continue;
    const g = groups.get(p.code) || { code: p.code, count: 0, reload: 0 };
    g.count++;
    if (def.reload && p.action === def.reload) g.reload++;
    groups.set(p.code, g);
  }
  return [...groups.values()]
    .sort((a, b) => SEVERITY[a.code] - SEVERITY[b.code])
    .map((g) => {
      const def = PROBLEMS[g.code];
      return { code: g.code, count: g.count, message: g.count > 1 ? def.many(g.count) : def.one, action: g.reload && def.reload ? (g.reload > 1 ? RELOAD_MANY : def.reload) : g.count > 1 && def.actionMany ? def.actionMany : def.action };
    });
}

const HEADLINE = { ok: 'Recording: all tabs OK.', degraded: 'Recording: needs attention.', failing: 'Not recording: needs attention.', stopped: 'Not recording.' };

// Short plain-text lines for the CLI and agent page.
export function formatHealth(health) {
  if (!health || !SESSION_STATES.includes(health.state)) return 'Recording health is unavailable.';
  const lines = [HEADLINE[health.state]];
  if (health.state !== 'stopped') {
    const counts = {};
    for (const x of health.tabs || []) counts[x.state] = (counts[x.state] || 0) + 1;
    const parts = TAB_STATES.filter((s) => counts[s]).map((s) => counts[s] + ' ' + s.replace('_', ' '));
    if (parts.length) lines.push('Tabs: ' + parts.join(', ') + '.');
  }
  for (const p of summarizeProblems(health)) lines.push('- ' + p.message + ' ' + p.action);
  const gaps = Array.isArray(health.gaps) ? health.gaps : [];
  if (gaps.length) {
    const ongoing = gaps.filter((g) => g.to == null).length;
    lines.push('Gaps: ' + gaps.length + (ongoing ? ' (' + ongoing + ' ongoing)' : '') + '.');
  }
  return lines.join('\n');
}
