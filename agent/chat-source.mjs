// The chat page of a recording in Offview's own browser: opens the conversation, says what the site did with it, and
// after Stop keeps it recorded until the closing reply is in. It only looks at the page: no site is read in a special
// way, and a sign-in or a human check is reported, never answered.
import { setTimeout as delay } from 'node:timers/promises';
import { closingRows } from '../extension/agent/coding-record.js';
import { CLOSING_MS, LATE_MS, turnInText } from '../extension/core/chat-lane.js';
import { readCodingSession } from './coding-record.mjs';

const OPEN_MS = 15000;
const QUIET_MS = 45000;      // unchanged for this long after a change: the reply has probably ended
const SETTLE_MS = 2500;      // after the closing words are on the page, its last markup
const REFUSED = new Set([401, 403, 407, 429, 451, 503]);
const SIGN_IN = /(?:^|[/._-])(?:sign-?_?in|log-?_?in|logon|auth|oauth2?|sso|saml|challenge|captcha|verify)(?:[/._-]|$)/i;

export function chatUrl(value) {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password) throw new Error('Use --chat with the http or https address of the conversation.');
  return url.href;
}

const place = url => { const u = new URL(url); return u.hostname + u.pathname; };
// Where a conversation address ended up. The address asked for may itself contain such a word.
export function sentToSignIn(asked, shown) {
  if (!/^https?:/.test(shown) || place(asked) === place(shown)) return false;
  return SIGN_IN.test(place(shown)) && !SIGN_IN.test(place(asked));
}

export function refusal({ status, headers = {} }) {
  const mitigated = Object.entries(headers).some(([k, v]) => k.toLowerCase() === 'cf-mitigated' && /challenge/i.test(v));
  return mitigated || REFUSED.has(status);
}

// Words only: a page's own clocks and counters are not a reply.
const settled = text => text.replace(/\d+/g, '').replace(/\s+/g, ' ').trim();

// The words a page shows now, read in a world of its own. null while it is between documents.
function pageText(pipe, sessionId, frameId) {
  let world = null;
  return async () => {
    try {
      world ??= (await pipe.send('Page.createIsolatedWorld', { frameId, worldName: 'offview-chat' }, sessionId)).executionContextId;
      const { result } = await pipe.send('Runtime.evaluate', { contextId: world, returnByValue: true, expression: 'document.body ? document.body.innerText : ""' }, sessionId, { timeout: 5000 });
      return String(result.value ?? '');
    } catch {
      world = null;
      return null;
    }
  };
}

// After Stop. The work leaves the recording at once; the chat page stays until its closing reply is in.
// waiting() is called once the page is held: from then on there is something to wait for.
async function closingReply({ worker, rec, text, gone, log, waiting = () => {}, ended = () => false, waitMs = CLOSING_MS, quietMs = QUIET_MS }) {
  let before = settled(await text() ?? '');
  const held = await worker(`ABX.sessions.holdChat(${rec})`);
  if (!held) return { closing: 'cut', gaps: [] };
  waiting();
  const until = Date.now() + waitMs;
  let changed = 0, closing;
  while (!closing) {
    if (gone() || ended()) { closing = 'cut'; break; }
    if (Date.now() >= until) { closing = !changed ? 'missing' : Date.now() - changed < 5000 ? 'unsettled' : 'quiet'; break; }
    await delay(1000);
    const now = await text();
    if (now == null) continue;
    const words = settled(now);
    if (words !== before) { changed = Date.now(); before = words; }
    const reply = changed && await worker(`ABX.sessions.chat.reply(${rec})`).catch(() => null);
    if (reply && turnInText(reply, now)) {
      if (Date.now() - changed >= SETTLE_MS) closing = 'in';
    } else if (changed && Date.now() - changed >= quietMs) closing = 'quiet';
  }
  await worker(`ABX.sessions.chat.closing(${rec}, ${JSON.stringify(closing)})`);
  log('chat-page', { closing });
  return { closing, gaps: held.gaps || [] };
}

// deps: pipe (the browser), identity(targetId) from the relay, worker(expression) in the extension's worker.
export async function openChat({ pipe, identity, hide = () => {}, worker, id, url, newWindow = true, log = () => {} }) {
  const asked = chatUrl(url), site = new URL(asked).hostname, rec = JSON.stringify(id);
  const { targetId } = await pipe.send('Target.createTarget', { url: 'about:blank', newWindow });
  hide(targetId);
  const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
  let state = 'opening', shown = asked, frame, tabId = null, closed = false, chain = Promise.resolve(), expected = null;
  const { promise: opened, resolve: decided } = Promise.withResolvers();

  async function tell(next) {
    if (closed || next === state) return;
    state = next;
    log('chat-page', { state });
    expected = await worker(`ABX.sessions.chat.page(${rec}, ${JSON.stringify(next)}, ${JSON.stringify(site)})`);
    if (next === 'refused' || next === 'unreachable') await pipe.send('Target.closeTarget', { targetId }).catch(() => {});
    decided();
  }
  async function mark() {
    if (closed || state === 'opened') return;
    const deadline = Date.now() + 8000;
    for (;;) {
      const page = await identity(targetId).catch(() => null);
      if (page?.sessionId === id) {
        expected = await worker(`ABX.sessions.chat.mark(${rec}, ${page.tabId}, 'start')`);
        if (expected) {
          state = 'opened';
          tabId = page.tabId;
          log('chat-page', { state });
          return decided();
        }
      }
      if (closed || Date.now() > deadline) return tell('not-captured');
      await delay(100);
    }
  }
  const next = run => { chain = chain.then(run).catch(error => log('chat-page', { error: String(error?.message).slice(0, 120) })); };

  function event(e) {
    if (e.method === 'Target.targetDestroyed' && e.params.targetId === targetId) { closed = true; decided(); return; }
    if (e.sessionId !== sessionId) return;
    const p = e.params;
    if (e.method === 'Network.responseReceived' && p.type === 'Document' && p.frameId === frame && refusal(p.response)) next(() => tell('refused'));
    else if (e.method === 'Network.loadingFailed' && p.type === 'Document' && !p.canceled && state === 'opening' && p.errorText !== 'net::ERR_ABORTED') next(() => tell('unreachable'));
    else if (e.method === 'Page.frameNavigated' && !p.frame.parentId || e.method === 'Page.navigatedWithinDocument' && p.frameId === frame) {
      const to = p.url || p.frame.url;
      if (!/^https?:/.test(to) || p.frame?.unreachableUrl) return;
      shown = to;
      next(() => ['refused', 'unreachable'].includes(state) ? null : sentToSignIn(asked, to) ? tell('sign-in') : mark());
    }
  }
  pipe.on('event', event);
  frame = (await pipe.send('Page.getFrameTree', {}, sessionId)).frameTree.frame.id;
  const text = pageText(pipe, sessionId, frame);
  await Promise.all([pipe.send('Page.enable', {}, sessionId), pipe.send('Network.enable', {}, sessionId)]);
  pipe.send('Page.navigate', { url: asked }, sessionId).then(r => {
    if (r.errorText && r.errorText !== 'net::ERR_ABORTED') next(() => tell('unreachable'));
  }, () => {});
  await Promise.race([opened, delay(OPEN_MS, null, { ref: false })]);
  if (state === 'opening') { await chain; if (state === 'opening') await tell('not-captured'); }

  return {
    targetId,
    expected: () => expected,
    recording: () => state === 'opened' && !closed,
    tab: () => tabId,

    finish: options => closingReply({ worker, rec, text, gone: () => closed, log, ...options }),

    close() {
      closed = true;
      pipe.off('event', event);
      pipe.send('Target.closeTarget', { targetId }).catch(() => {});
    },
  };
}

// The chat page is a tab the agent opened and marked itself (chat.page). Offview only watches it: closing it is the
// agent's business. null when the tab is gone.
export async function markedChat({ pipe, identity, worker, id, tabId, log = () => {} }) {
  const { targetInfos } = await pipe.send('Target.getTargets');
  const pages = await Promise.all(targetInfos.filter(t => t.type === 'page').map(t => identity(t.targetId).catch(() => null)));
  const targetId = pages.find(p => p?.sessionId === id && p.tabId === tabId)?.targetId;
  if (!targetId) return null;
  const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
  let closed = false;
  const event = e => { if (e.method === 'Target.targetDestroyed' && e.params.targetId === targetId) closed = true; };
  pipe.on('event', event);
  const { frameTree } = await pipe.send('Page.getFrameTree', {}, sessionId);
  const text = pageText(pipe, sessionId, frameTree.frame.id);
  return {
    recording: () => !closed,
    finish: options => closingReply({ worker, rec: JSON.stringify(id), text, gone: () => closed, log, ...options }),
    close() {
      closed = true;
      pipe.off('event', event);
      pipe.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    },
  };
}

const LASTING = new Set(['bad_request', 'ambiguous', 'truncated']);
const NOT_THERE = new Set(['unlinked', 'unavailable']);   // no log, or none of this recording: it may still be written, but nothing is slow
// The chat of an ended recording, read once more and given to the library. -> { linked, added, chat, code }
export async function wholeLog({ coding, id, key, from, to, whole, read = readCodingSession }) {
  const reply = await read({ ...coding, recording: id, key, from, to, code: true, usage: true }).catch(() => null);
  if (!reply?.ok) return { code: reply?.code || 'error' };
  return await whole(coding.kind, reply).catch(() => null) || { code: 'error' };
}

// A chat read from the agent's log: its last reply is written only when the agent ends its turn, after Stop. Read until
// then, for three minutes at most. append(rows, src) -> { added, chat }: the saved recording and its report.
// whole(kind, reply) -> { linked, chat }: given when Stop could not read the log. The chat of the recording itself is then
// read first, however long that takes, and tried again for 15 minutes; for three where there is no such log. tail false: no closing reply is waited for.
export async function logReply({ coding, id, key, from, to, append, whole, tail = true, lateMs = LATE_MS, allowed = () => true, read = readCodingSession, everyMs = 5000, waitMs = CLOSING_MS }) {
  const until = to + waitMs;
  let added = 0, sent = '', chat = null;
  while (whole && allowed()) {
    const result = await wholeLog({ coding, id, key, from, to, read, whole });
    if (result.linked) { added += result.added || 0; chat = result.chat || chat; break; }
    if (LASTING.has(result.code) || Date.now() >= to + (NOT_THERE.has(result.code) ? waitMs : lateMs)) { tail = false; break; }
    await delay(everyMs);
  }
  while (tail && allowed()) {
    const tailTo = Math.min(Date.now(), until), last = tailTo === until;
    const reply = await read({ ...coding, recording: id, key, from, to, tailTo, code: false, usage: true }).catch(() => null);
    const rows = reply?.ok ? closingRows(coding.kind, reply, { from, to, tailTo, last }) : null;
    const words = JSON.stringify(rows || []);
    if (rows?.length && words !== sent) {
      const result = await append(rows, coding.kind).catch(() => null);
      if (result) {
        sent = words;
        added += result.added;
        chat = result.chat || chat;
      }
    }
    if (last || sent && reply?.done) break;
    await delay(Math.min(everyMs, Math.max(50, until - Date.now())));
  }
  // Taken back or uninstalled: asking would start the library again.
  if (!allowed()) return { added, chat };
  // with nothing to add, the recording is only asked what it holds
  return { added, chat: chat && !chat.pending ? chat : (await append([], coding.kind).catch(() => null))?.chat || chat };
}
