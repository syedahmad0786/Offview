// The chat source of a recording, in the worker: which tab is the chat page, what became of it, and what the saved
// messages add up to. One place writes the tab's mark, the session's chatSource and the live mark in session storage.
import { asideRows } from './aside-chat.js';
import { CHAT_TAB, CLOSED, CLOSING_MS, RecordedText, chatPageTab, chatReport, chatTally, expectedChat, turnInText } from '../core/chat-lane.js';
import { isChat, studioOnly } from '../core/conversation.js';

export const LIVE_CHAT = 'offviewChatTab';
// Rows another process read for an ended recording, checked again: only what was said after its Stop.
export function appendedRows(rows, { endedAt }) {
  const list = (Array.isArray(rows) ? rows : []).map(r => ({ ...r, at: r?.ts, kind: r?.intent }));
  return asideRows(list).filter(m => m.at >= endedAt && m.at <= endedAt + CLOSING_MS)
    .map(({ at, kind, ...m }) => ({ ...m, ts: at, intent: kind || '' }));
}

const PAGE_STATES = new Set(['opened', 'refused', 'unreachable', 'sign-in', 'not-captured']);
const CHECKS = 60;

// deps: getSession(id), edit(id, change(session) -> patch), putTab(id, tabId, patch), getTabs(id), getSteps(id),
// pageEvents(id, tabId) -> async iterator of a tab's saved events in order (a hidden conversation's too), live: chrome.storage.session
export function chatSource({ getSession, edit, putTab, getTabs, getSteps, pageEvents, live, now = Date.now }) {
  let chain = Promise.resolve();
  const serial = run => {
    const op = chain.then(run);
    chain = op.catch(() => {});
    return op;
  };
  const patch = (id, change) => edit(id, s => {
    const next = change(s.chatSource || { v: 1, expected: 'none', source: 'none', tabId: null }, s);
    return next ? { chatSource: next } : {};
  });
  const rows = async id => (await getSteps(id)).filter(isChat);

  async function unmark(id, keep = null) {
    for (const t of await getTabs(id)) if (t.chat && t.tabId !== keep) await putTab(id, t.tabId, { chat: null });
    const held = (await live.get(LIVE_CHAT))[LIVE_CHAT];
    if (held?.sessionId === id && held.tabId !== keep) await live.remove(LIVE_CHAT);
  }

  return {
    // At Start: the source this recording can expect without a chat page.
    expect: (id, { coding, aside } = {}) => serial(() => patch(id, () => ({
      v: 1, tabId: null, ...(coding ? { expected: 'log', source: 'log', kind: coding.kind, log: coding } : aside ? { expected: 'aside', source: 'aside' } : { expected: 'posted', source: 'posted' }),
    }))),

    // This tab is the chat. by: 'start' (start --chat opened it) or 'mark' (an open tab was named).
    mark: (id, tabId, by) => serial(async () => {
      if (!Number.isSafeInteger(tabId) || tabId === CHAT_TAB) return null;
      const tab = (await getTabs(id)).find(t => t.tabId === tabId);
      if (!tab || ['excluded', 'unsupported', 'closed', 'uncaptured'].includes(tab.status)) return null;
      await unmark(id, tabId);
      const at = now();
      await putTab(id, tabId, { chat: { v: 1, source: 'page', at, by } });
      await patch(id, s => ({ ...s, expected: 'page', source: 'page', tabId, page: 'opened', by, from: s.tabId === tabId && s.from || at,
        rest: s.rest || { expected: s.expected, source: s.source, ...(s.kind && { kind: s.kind }) } }));
      await live.set({ [LIVE_CHAT]: { sessionId: id, tabId } });
      return expectedChat((await getSession(id)).chatSource);
    }),

    // What the browser saw of the chat page. A page that never showed the conversation is no picture of it: the
    // messages stand in, under their own label. One sent away after it had opened stays, but never counts as confirmed.
    page: (id, state, site) => serial(async () => {
      if (!PAGE_STATES.has(state)) return null;
      const s = (await getSession(id))?.chatSource;
      const name = typeof site === 'string' && /^[a-z0-9.:[\]-]{1,253}$/i.test(site) ? site : undefined;
      if (s?.source === 'page' && state !== 'opened') await patch(id, cur => ({ ...cur, site: name, away: now() }));
      else if (state !== 'opened') {
        await unmark(id);
        await patch(id, cur => ({ ...cur, expected: 'page', source: cur.rest?.source || cur.source, rest: cur.rest || { expected: cur.expected, source: cur.source },
          tabId: null, page: state, site: name }));
      } else if (name) await patch(id, cur => ({ ...cur, site: name }));
      return expectedChat((await getSession(id)).chatSource);
    }),

    stopping: (id) => serial(() => patch(id, s => ({ ...s, stoppedAt: s.stoppedAt || now() }))),
    // The log could not be read at Stop: it is read again, and the report says so until it is in.
    unread: (id, unread) => serial(() => patch(id, ({ unread: old, ...s }) => unread === !!old ? null : { ...s, ...(unread && { unread }) })),
    closing: (id, state) => serial(() => CLOSED.has(state) ? patch(id, s => ({ ...s, closing: state })) : null),

    // The agent's closing words posted after Stop was asked for, so the page can be watched for them.
    async reply(id) {
      const at = (await getSession(id))?.chatSource?.stoppedAt;
      if (!at) return null;
      return (await rows(id)).findLast(m => m.role === 'agent' && !m.actor && m.ts >= at && (!m.intent || m.intent === 'result'))?.text || null;
    },

    tally: (id) => serial(async () => {
      const tally = chatTally(await rows(id));
      return patch(id, (s, session) => session.chatSource ? { ...s, tally } : null);
    }),

    // Before a recording is final: the words of a known turn must be in what was recorded of the page.
    confirm: (id) => serial(async () => {
      const session = await getSession(id), tabId = chatPageTab(session);
      if (tabId == null) return;
      const said = (await rows(id)).filter(m => !studioOnly(m) && !['action', 'command', 'output'].includes(m.intent)).map(m => m.text);
      let confirmed = false, from = Infinity, to = 0;
      const seen = new RecordedText();
      const check = () => { if (!confirmed) { const spaced = seen.text(' '), joined = seen.text(''); confirmed = said.some(t => turnInText(t, spaced) || turnInText(t, joined)); } };
      const every = Math.max(2000, ((session.endedAt || now()) - (session.chatSource.from || session.startedAt)) / CHECKS);
      let due = null;
      for await (const e of pageEvents(id, tabId)) {
        if (Number.isFinite(e.timestamp)) { from = Math.min(from, e.timestamp); to = Math.max(to, e.timestamp); }
        if (confirmed || !said.length) continue;
        if (due != null && e.timestamp >= due || e.type === 2 && seen.root) { check(); due = null; }
        seen.apply(e);
        due ??= e.timestamp + every;
      }
      if (said.length && seen.root) check();
      await patch(id, s => ({ ...s, confirmed: confirmed && !s.away, ...(to && { from, to }), ...(!to && { page: 'not-captured', source: s.rest?.source || 'posted', tabId: null }) }));
      if (!to) await unmark(id);
      const held = (await live.get(LIVE_CHAT))[LIVE_CHAT];
      if (held?.sessionId === id) await live.remove(LIVE_CHAT);
    }),

    async report(id) {
      const session = await getSession(id);
      return session ? { expected: expectedChat(session.chatSource), saved: chatReport(session, { now: now() }), tab: chatPageTab(session), endedAt: session.endedAt } : null;
    },
  };
}
