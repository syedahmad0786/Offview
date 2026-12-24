// The background tabs of an Aside "Record this" task, found by themselves. Aside keeps its own list of the tabs each
// task owns; the bridge reads it for the recording's linked task and that task's helpers (agent/aside-tabs.mjs) and
// says which address each tab is on. Aside names a tab by its debugging target, which an extension cannot see, so a
// tab is taken only when nothing else could be meant:
//   - no other recording holds it, and nobody took it out of this one;
//   - it sits in Aside's own group for agent tabs, where the person's tabs are not;
//   - its address is on this task's list, on no other working task's, and no more such tabs are open than are listed.
// Everything on the list that is not recorded is named, with the reason. Needs the person's permission for Aside's
// task log (Settings > Agent control): without it only tabs the agent opens through Offview are recorded.
import { chatMid } from '../core/conversation.js';

const READ_MS = 2000;
const RETRY_MS = [150, 500, 1500, 4000, 6000];   // a tab can open before Aside has written it down
const SETTLE_MS = 5000;                    // an address may be changing: named only when still unmatched after this
const TARGET = /^[a-f0-9]{24}$/;
export const MISSED_TAB = 2 ** 40;         // tab rows of missed tabs: above every id a browser gives

// An address is compared by its digest and kept only as its site: it can hold what a page was sent.
// Aside writes it as the agent typed it, the browser in full.
const digest = url => { try { return chatMid('address', 0, new URL(url).href); } catch { return ''; } };
const siteOf = url => { try { return new URL(url).origin + '/'; } catch { return ''; } };

export const MISSED = Object.freeze({
  gone: 'not found among the open tabs',
  unsure: 'could not be told apart from another tab at the same address',
  held: 'held by another recording',
  removed: 'taken out of the recording',
  late: 'opened just before the recording stopped',
});
const UNREAD = Object.freeze({
  off: 'Aside’s task log is off in Offview Settings',
  bridge: 'the Offview bridge did not answer',
  restarted: 'the browser restarted',
  slow: 'Aside’s files took too long to read',
  old: 'the installed Offview bridge is older than the extension; install Offview again',
});

// listed: [{ id, url, helper?, shared?, dropped?, idle?, popup? }] (dropped: no longer on Aside's list, so nothing new is taken for it;
// idle: a tab of an earlier turn that this recording's work has not touched, so it is neither taken nor missed); open: [{ id, url, kind: 'own'|'held'|'removed'|'agent'|'other' }];
// past: [{ id, url }] addresses the recording's tabs have been on; seen: { [listed id]: { tabId } } from earlier.
// -> { own: Map(listed id -> tab id), claim: Map(listed id -> tab id), missed: Map(listed id -> reason) }
export function matchTabs({ listed, open, past = [], seen = {} }) {
  const own = new Map(), claim = new Map(), missed = new Map();
  const bound = new Set(Object.values(seen).map(s => s.tabId).filter(Number.isInteger));
  const waiting = new Map();
  for (const tab of listed) if (!Number.isInteger(seen[tab.id]?.tabId)) waiting.set(tab.url, [...(waiting.get(tab.url) || []), tab]);
  for (const [url, rows] of waiting) {
    const here = open.filter(t => t.url === url && !bound.has(t.id));
    for (const t of [...here.filter(t => t.kind === 'own'), ...past.filter(t => t.url === url)]) {
      if (!rows.length || bound.has(t.id)) continue;
      bound.add(t.id);
      own.set(rows.shift().id, t.id);
    }
    if (!rows.length) continue;
    const agent = here.filter(t => t.kind === 'agent'), idle = rows.some(r => r.idle);
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].idle) rows.splice(i, 1);
    const current = idle && agent.length ? [] : rows.filter(r => !r.dropped);   // which of them is the idle one's cannot be told
    if (agent.length <= current.length && !current.some(r => r.shared)) {
      for (const t of agent.splice(0)) {
        const row = current.shift();
        claim.set(row.id, t.id);
        rows.splice(rows.indexOf(row), 1);
      }
    }
    const kinds = new Set(here.map(t => t.kind));
    const reason = agent.length ? 'unsure' : kinds.has('held') ? 'held' : kinds.has('removed') ? 'removed' : kinds.has('other') ? 'unsure' : 'gone';
    for (const row of rows) missed.set(row.id, reason);
  }
  return { own, claim, missed };
}

// deps: live() -> agent recordings; edit(id, change); request(message, ms); connected(); allowed() -> bool;
// openTabs(); groups() -> [{ id, title }]; kindOf(state, tab) -> 'own'|'held'|'removed'|null;
// wasOpen(state, tab) -> open before the start; agentPage(tab); excluded(url);
// worked(tabId, at): the tab Aside wrote to last, also when the agent only read in it;
// claim(state, tabIds) -> [{ tabId, outcome }]; gap(state, { tabId, from, to, early }); visited(sessionId) -> [{ id, url }];
// save(sessionId, tabs); now()
export function asideTabs(deps) {
  const now = deps.now || Date.now;
  const running = new Map(), firstSeen = new Map(), been = new Map(), looked = new Map(), saved = new Map(), rest = new Map(), gaps = new Map();
  let retry = null;
  const linked = s => !!s?.asideTask && s.startedBy?.agent === 'aside' && s.startedBy.via === 'page' && !s.coding;

  async function read(state) {
    if (state.restartedAt) return { unread: 'restarted' };
    if (!await deps.allowed()) return { unread: 'off' };
    if (state.asideTabs?.unread === 'old') return { unread: 'old' };   // it would read the whole chat instead
    const reply = deps.connected() && await deps.request({ type: 'aside-record', tabs: true, session: state.asideTask, from: state.startedAt, to: now() }, READ_MS).catch(() => null);
    if (!reply) return { unread: 'bridge' };
    if (reply.ok && !Array.isArray(reply.tabs)) return { unread: 'old' };
    if (!reply.ok) return { unread: reply.code === 'slow' || reply.code === 'late' ? 'slow' : 'layout' };
    const listed = reply.tabs.filter(t => TARGET.test(t?.id) && typeof t.url === 'string' && /^https?:/i.test(t.url) && !deps.excluded(t.url))
      .map(t => ({ id: t.id, url: digest(t.url), site: siteOf(t.url), by: Array.isArray(t.by) && !t.idle ? t.by.filter(b => b === '' || TARGET.test(b)) : [], ...(t.helper && { helper: true }), ...(t.shared && { shared: true }), ...(t.idle && { idle: true }), ...(t.popup && { popup: true }) }));
    return { listed, last: reply.last, cut: reply.cut === true, lent: Number.isSafeInteger(reply.lent) ? reply.lent : 0 };
  }

  // Aside's group for agent tabs: the one the task's own first tab (or its command page) is in, in any window by name.
  function homeOf(state, tabs, groups) {
    const known = state.asideTabs?.home;
    if (known) return known.title ? known : { ...known, title: groups.find(g => g.id === known.id)?.title || '' };
    const tab = tabs.find(t => t.groupId >= 0 && ((deps.kindOf(state, t) === 'own' && !deps.wasOpen(state, t)) || deps.agentPage(t)));
    return tab ? { id: tab.groupId, title: groups.find(g => g.id === tab.groupId)?.title || '' } : null;
  }

  // Which agent had each listed tab, and when: [{ by, from, to? }], good to about a second when a tab opens. One that
  // left the list had it until the last look that still found it there (at most ten seconds earlier).
  function usedBy(state, listed, seen, at) {
    const old = state.asideTabs || {}, before = looked.get(state.sessionId) ?? at, used = {};
    const now = new Map(listed.map(t => [t.id, t.by]));
    for (const id of new Set([...Object.keys(old.used || {}), ...now.keys()])) {
      const spans = (old.used?.[id] || []).map(s => s.to === undefined && !now.get(id)?.includes(s.by) ? { ...s, to: Math.max(s.from, before) } : s);
      for (const by of now.get(id) || []) {
        if (spans.some(s => s.by === by && s.to === undefined)) continue;
        const from = !old.at ? state.startedAt : spans.length ? at : Math.max(state.startedAt, Math.min(at, firstSeen.get(seen[id]?.tabId) ?? at));
        spans.push({ by, from });
      }
      if (spans.length) used[id] = spans;
    }
    return used;
  }

  async function look(state, { claiming = true, final = false } = {}) {
    const answer = await read(state);
    const old = state.asideTabs || {};
    const at = now();
    if (answer.unread) return { ...old, seen: old.seen || {}, unread: answer.unread };
    const [tabs, groups] = await Promise.all([deps.openTabs(), deps.groups()]);
    const home = homeOf(state, tabs, groups);
    const inHome = new Set(home ? groups.filter(g => g.id === home.id || (home.title && g.title === home.title)).map(g => g.id) : []);
    const web = tabs.filter(t => /^https?:/i.test(t.url || '') && !t.pendingUrl);
    const open = web.map(t => ({ id: t.id, url: digest(t.url), kind: deps.kindOf(state, t) || (inHome.has(t.groupId) ? 'agent' : 'other') }));
    const paths = been.get(state.sessionId) || new Map();
    been.set(state.sessionId, paths);
    for (const t of open) if (t.kind === 'own') paths.set(t.id + ' ' + t.url, { id: t.id, url: t.url });
    const seen = { ...old.seen };
    const past = [...paths.values(), ...(final ? (await deps.visited(state.sessionId)).map(t => ({ id: t.id, url: digest(t.url) })) : [])];
    const still = new Set(answer.listed.map(t => t.id));
    const listed = [...answer.listed, ...Object.entries(seen).filter(([id, s]) => s.reason && !still.has(id)).map(([id, s]) => ({ ...s, id, dropped: true }))];
    const found = matchTabs({ listed, open, past, seen });
    for (const [id, tabId] of found.own) seen[id] = { tabId };
    if (claiming && found.claim.size) {
      const outcomes = new Map((await deps.claim(state, [...found.claim.values()])).map(o => [o.tabId, o.outcome]));
      for (const [id, tabId] of found.claim) {
        if (!['added', 'already'].includes(outcomes.get(tabId))) { found.missed.set(id, outcomes.get(tabId) === 'owned' ? 'held' : 'gone'); continue; }
        seen[id] = { tabId };
        const early = deps.wasOpen(state, { id: tabId });
        // not waited for: a page the browser has put to sleep answers only once it wakes, and later tabs must be found
        const open = gaps.get(state.sessionId) || new Set();
        gaps.set(state.sessionId, open);
        const said = Promise.resolve(deps.gap(state, { tabId, early, from: firstSeen.get(tabId) ?? looked.get(state.sessionId) ?? state.startedAt, to: now() }))
          .catch(() => {}).finally(() => open.delete(said));
        open.add(said);
      }
    } else for (const id of found.claim.keys()) found.missed.set(id, 'late');
    // Tabs already on the list and gone when recording began were closed in an earlier turn: not this recording's.
    const early = !old.at && at - state.startedAt < SETTLE_MS;
    let lent = answer.lent;
    for (const t of listed) {
      const reason = found.missed.get(t.id);
      if (reason === 'unsure' && t.popup) { lent++; continue; }   // a page opened it outside the agents' group
      if (!reason || t.dropped || (seen[t.id]?.past && seen[t.id].url === t.url)) continue;
      if (early && reason === 'gone') { seen[t.id] = { past: true, url: t.url }; continue; }
      const since = seen[t.id]?.since ?? at;
      seen[t.id] = { url: t.url, site: t.site, reason, since, ...(at - since >= SETTLE_MS && { settled: true }), ...(t.helper && { helper: true }) };
    }
    const lastTab = seen[answer.last?.id]?.tabId;
    if (Number.isInteger(lastTab) && Number.isFinite(answer.last.at)) deps.worked?.(lastTab, answer.last.at);
    const used = usedBy(state, answer.listed, seen, at);
    looked.set(state.sessionId, at);
    return { seen, used, at: old.at || at, unread: null, ...(home && { home }), ...(answer.cut && { cut: true }), ...(lent && { lent }) };
  }

  const missed = (s, final) => s.reason && s.reason !== 'removed' && (final || s.settled);
  const missing = (tabs, final) => Object.values(tabs?.seen || {}).filter(s => missed(s, final));
  // At Stop: [{ tabId, spans }] of the recorded tabs, and { missed: its place in the report's list, spans } of the others.
  function usedTabs({ seen = {}, used = {} }) {
    let n = 0;
    return Object.entries(seen).flatMap(([id, s]) => {
      const at = Number.isInteger(s.tabId) ? { tabId: s.tabId } : missed(s, true) ? { missed: n++ } : null;
      return at && used[id] ? [{ ...at, spans: used[id] }] : [];
    });
  }
  function report(tabs, final = false) {
    return { recorded: Object.values(tabs.seen || {}).filter(s => Number.isInteger(s.tabId)).length,
      missed: missing(tabs, final).map(({ site, reason, since, helper }) => ({ url: site, reason, at: since, ...(helper && { helper }) })),
      ...(tabs.unread && { unread: tabs.unread }), ...(tabs.cut && { cut: true }), ...(tabs.lent && { lent: tabs.lent }) };
  }

  // One look at a time per recording; a second request while one runs gets the next one. After a slow look the next
  // waits twice as long as it took, unless a command asks (asked): reading must never fill the time.
  function check(sessionId, asked = false) {
    if (!asked && now() < (rest.get(sessionId) || 0)) return Promise.resolve();
    const busy = running.get(sessionId);
    if (busy) {
      busy.asked ||= asked;
      return busy.next ||= busy.job.then(() => check(sessionId, busy.asked));
    }
    const entry = {}, began = now();
    entry.job = (async () => {
      const state = deps.live().find(s => s.sessionId === sessionId);
      if (!linked(state)) return;
      const tabs = await look(state);
      const said = report(tabs), text = JSON.stringify(said);
      if (saved.get(sessionId) !== text) {
        await deps.save(sessionId, said);
        saved.set(sessionId, text);
      }
      if (JSON.stringify(tabs) !== JSON.stringify(state.asideTabs)) await deps.edit(sessionId, s => ({ ...s, asideTabs: tabs }));
    })().catch(() => {}).finally(() => {
      running.delete(sessionId);
      const took = now() - began;
      if (took > 1000) rest.set(sessionId, now() + Math.min(5000, took * 2));
      else rest.delete(sessionId);
    });
    running.set(sessionId, entry);
    return entry.job;
  }

  // Is there an open agent tab that nobody has taken? Then Aside may not have written it down yet.
  async function loose() {
    const states = deps.live().filter(linked);
    if (!states.length) return false;
    const [tabs, groups] = await Promise.all([deps.openTabs(), deps.groups()]);
    return states.some(state => {
      const home = homeOf(state, tabs, groups);
      return !!home && tabs.some(t => /^https?:/i.test(t.url || '') && !deps.kindOf(state, t) &&
        groups.some(g => g.id === t.groupId && (g.id === home.id || (home.title && g.title === home.title))));
    });
  }
  async function pass(step) {
    clearTimeout(retry);
    retry = null;
    if (!await loose()) return;
    await Promise.all(deps.live().filter(linked).map(s => check(s.sessionId)));
    if (step < RETRY_MS.length && await loose()) retry ||= setTimeout(() => pass(step + 1).catch(() => {}), RETRY_MS[step]);
  }

  return {
    check,
    // At Start: the group of the page that started the recording, which may close before the first look.
    async begin(tab) {
      if (!(tab?.groupId >= 0)) return {};
      return { asideTabs: { seen: {}, home: { id: tab.groupId, title: (await deps.groups()).find(g => g.id === tab.groupId)?.title || '' } } };
    },
    checkAll: () => Promise.all(deps.live().filter(linked).map(s => check(s.sessionId))),
    // A tab opened, moved into a group or reached a page.
    changed(tab) {
      if (!deps.live().some(linked) || !/^https?:/i.test(tab?.url || '')) return;
      if (!firstSeen.has(tab.id)) firstSeen.set(tab.id, now());
      if (tab.groupId >= 0) pass(0).catch(() => {});
    },
    // A group got its name, which comes after its first tab: only then is it known as Aside's.
    named() { if (deps.live().some(linked)) pass(0).catch(() => {}); },
    closed(tabId) { firstSeen.delete(tabId); },
    missed: state => missing(state?.asideTabs).length,
    // At Stop: what the list says now, with nothing more taken, and which agent had which tab (used).
    async finish(state) {
      if (!linked(state)) return null;
      const tabs = await look(state, { claiming: false, final: true }).catch(() => ({ ...state.asideTabs, unread: 'bridge' }));
      await Promise.all(gaps.get(state.sessionId) || []);   // a gap of a tab taken just now belongs in what Stop says
      for (const map of [been, looked, saved, rest, gaps]) map.delete(state.sessionId);
      return { ...report(tabs, true), used: usedTabs(tabs) };
    },
  };
}

const clock = at => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const site = url => { try { return new URL(url).host; } catch { return ''; } };
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;

// What a recording's own row says of its Aside task, for the agent: site names only, blurred like every other name.
export function asideSummary(session, text = x => x) {
  const { tabs, chat } = session?.asideReport || {};
  if (!tabs && !chat) return null;
  return { ...(tabs && { tabs: { recorded: tabs.recorded, ...(tabs.unread && { unread: tabs.unread }), ...(tabs.cut && { cut: true }), ...(tabs.lent && { lent: tabs.lent }),
    missed: tabs.missed.slice(0, 50).map(m => ({ site: text(site(m.url)), reason: m.reason, ...(m.helper && { helper: true }) })) } }),
  ...(chat && { chat }) };
}

// The same for Studio, where each missed tab has its own row already.
export const studioAsideNotice = ({ tabs, chat } = {}) => asideNotice({ chat, ...(tabs && { tabs: { ...tabs, missed: [] } }) });

export function asideNotice(summary) {
  if (!summary) return '';
  const { tabs, chat } = summary, said = [];
  if (tabs?.missed.length) {
    const names = tabs.missed.slice(0, 6).map(m => `${m.site}${m.helper ? ', opened by a helper' : ''} (${MISSED[m.reason]})`);
    if (tabs.missed.length > names.length) names.push(`${tabs.missed.length - names.length} more`);
    said.push(`${plural(tabs.missed.length, 'tab')} of this Aside task ${tabs.missed.length === 1 ? 'is' : 'are'} not recorded: ${names.join('; ')}.`);
  }
  if (tabs?.unread) said.push(`Aside’s list of this task’s tabs could not be read (${UNREAD[tabs.unread] || 'its layout is not one Offview knows'}), so a missed tab cannot be ruled out.`);
  if (tabs?.cut) said.push('This task has more tabs or helpers than Offview checks, so a missed tab cannot be ruled out.');
  if (tabs?.lent) said.push(`This task also used ${plural(tabs.lent, 'tab')} attached to its chat. ${tabs.lent === 1 ? 'It is' : 'They are'} not recorded; to record an open tab, choose it in Offview’s panel.`);
  if (chat?.missing) said.push(chat.until ? `The Aside chat after ${clock(chat.until)} is not in this recording: ${chat.missing}.` : `The Aside chat is not in this recording: ${chat.missing}.`);
  if (chat?.helpersMissing) said.push(`Messages of ${plural(chat.helpersMissing, 'helper')} are not in this recording.`);
  if (chat?.helpersWorking) said.push(chat.waited ? 'A helper was still working ten minutes after Stop, so the recording ended without the rest of its work.' : 'A helper was still working when the recording stopped; what it did later is not included.');
  else if (chat?.unsure) said.push('Offview could not tell whether a helper was still working, so this recording went on for ten minutes after Stop.');
  if (chat?.restarted) said.push('The browser restarted during this recording, so Aside messages after that are not included.');
  if (chat?.cut) said.push('The chat passed the size limit, so some earlier messages may be missing.');
  if (chat?.reply === 'missing') said.push('The final reply did not arrive within three minutes of Stop and is not in this recording.');
  if (chat?.reply === 'unanswered') said.push('The answer to a message sent before Stop was not finished within three minutes, so it may be incomplete or missing here.');
  return said.join(' ');
}
