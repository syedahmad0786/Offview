// The chat as a lane: which picture stands for it (its own page, or a view drawn from its messages), what was saved of
// it and what is missing. Pure, so the worker, Studio, the exports and the Node side say the same thing.
import { isTerm } from './terminal.js';
import { asideTranscript, chatHidden, codingRow, hasAside, studioOnly } from './conversation.js';

export const CHAT_TAB = 0;             // the drawn chat's lane id: messages belong to no browser tab
export const CLOSING_MS = 180000;      // how long after Stop the closing reply is waited for
// agent/commands.mjs show
export const AGAIN = 'For a recording made in Offview’s own browser, offview show with its ID reads the log again.';
export const LATE_MS = 900000;         // and how long the whole chat, when a busy computer could not read it at Stop
export const CHAT_SOURCES = Object.freeze(['page', 'log', 'posted', 'aside', 'none']);

const AGENT = { claude: 'Claude Code', codex: 'Codex' };
const DRAWN = {
  claude: ['Claude Code', 'Drawn from its log, not a picture of the terminal'],
  codex: ['Codex', 'Drawn from its log, not a picture of the terminal'],
  aside: ['Aside task', 'Drawn from the task’s chat, not a picture of the sidebar'],
  posted: ['Posted turns', 'Chat page not recorded. Drawn from posted turns'],
  import: ['Imported chat', 'Chat page not recorded. Drawn from an imported transcript'],
};
// A page that never showed the conversation is not its picture.
const LOST = new Set(['refused', 'unreachable', 'sign-in', 'not-captured']);

export function chatKind(rows) {
  const row = rows?.find(codingRow);
  if (row) return row.src;
  if (hasAside(rows)) return 'aside';
  if (!rows?.length) return null;
  return rows.every(m => m.src === 'import') ? 'import' : 'posted';
}

export const chatPageTab = session => {
  const s = session?.chatSource;
  return s?.source === 'page' && Number.isSafeInteger(s.tabId) && !LOST.has(s.page) ? s.tabId : null;
};

// The chat lane of a replay model, or null. A recorded page is the picture; the messages then serve search and guides.
export function chatLane(model) {
  if (!model || chatHidden(model.session)) return null;
  const tabId = chatPageTab(model.session);
  if (tabId != null && model.tabs?.some(t => t.tabId === tabId && !t.emptyReplay && !t.errorOnly)) {
    const confirmed = model.session.chatSource.confirmed === true;
    return { tabId, picture: 'page', confirmed, label: 'Chat page', note: confirmed ? 'The recorded page' : 'Chat page opened, not confirmed' };
  }
  return drawnChat(model);
}
// The view drawn from the messages, whatever else shows the chat. Hidden words are drawn as hidden.
export function drawnChat(model) {
  const source = chatKind(asideTranscript(model.said || model.chat || []));
  if (!source) return null;
  const [label, note] = DRAWN[source];
  return { tabId: CHAT_TAB, picture: 'rendering', source, label, note };
}

// Hiding the conversation hides its page too. The rows stay stored, so showing it again brings the page back.
export function hiddenChatTab(session) {
  const tabId = session?.chatSource?.tabId;
  return chatHidden(session) && Number.isSafeInteger(tabId) ? tabId : null;
}

// A recording's rows as every reader gets them. dump: { session, tabs, steps, chunks, screens, pages } (any of them).
export function withoutHiddenChat(dump) {
  const tabId = hiddenChatTab(dump?.session);
  // what the agent's commands were and printed repeats what was said
  if (chatHidden(dump?.session) && dump.steps?.some(isTerm)) dump = { ...dump, steps: dump.steps.filter(s => !isTerm(s)) };
  if (tabId == null) return dump;
  const out = { ...dump };
  for (const key of ['tabs', 'steps', 'chunks', 'screens', 'pages']) if (Array.isArray(dump[key])) out[key] = dump[key].filter(row => row?.tabId !== tabId);
  return out;
}

// What the session row keeps of the saved messages, so a report needs no read of the steps.
export function chatTally(rows) {
  const said = (rows || []).filter(m => !studioOnly(m)).sort((a, b) => a.ts - b.ts);
  if (!said.length) return null;
  const turn = m => ({ at: m.ts, role: m.role });
  const main = said.filter(m => m.role === 'agent' && !m.actor);
  const reply = main.findLast(m => m.intent === 'result') || null;
  const last = said.at(-1);
  return { kind: chatKind(said), turns: said.length, first: turn(said[0]), last: { ...turn(last), ...(last.intent && { intent: last.intent }) },
    ...(reply && { reply: reply.ts }) };
}

// stoppedAt: Stop was asked for, while the chat page goes on being recorded; endedAt: the recording is over.
function closingState(session, source, tally, now) {
  const { endedAt, chatSource: s } = session;
  const stop = s.stoppedAt || endedAt;
  if (!stop) return null;
  if (source === 'page') return CLOSED.has(s.closing) ? s.closing : endedAt ? 'cut' : 'pending';
  if (source === 'posted') {
    if (tally?.last.role === 'agent' && (!tally.last.intent || tally.last.intent === 'result')) return 'in';
  } else if (tally?.reply && (tally.reply > endedAt || session.stopReason !== 'agent')) return 'in';
  return now < stop + CLOSING_MS ? 'pending' : 'missing';
}

export const CLOSED = new Set(['in', 'quiet', 'missing', 'unsettled', 'cut']);
const GAP = {
  page: { cut: 'The chat page stopped being recorded at Stop. A reply that came later is not in it.', missing: 'The closing reply did not appear on the chat page within three minutes after Stop.',
    unsettled: 'The chat page was still changing three minutes after Stop. The end of the closing reply may be missing.' },
  log: { missing: 'The closing reply was not in the chat log within three minutes after Stop.' },
  aside: { missing: 'The closing reply was not in the Aside task within three minutes after Stop.' },
  posted: { missing: 'The closing reply was not posted.' },
};

const LOST_NOTE = {
  refused: site => `${site} refused the hidden browser, so the chat page was not recorded.`,
  unreachable: site => `${site} could not be opened, so the chat page was not recorded.`,
  'sign-in': site => `${site} showed a sign-in or check page instead of the conversation. Run offview signin for this profile first.`,
  'not-captured': site => `${site} opened, but its page could not be captured.`,
};

// What start expects, in one shape for every caller.
export function expectedChat(s) {
  if (!s) return null;
  const from = s.expected === 'log' ? AGENT[s.kind] : null;
  const lost = LOST.has(s.page);
  const note = lost ? LOST_NOTE[s.page](s.site || 'The site') + ' Post both sides with say: they are labelled “Posted turns”.'
    : s.source === 'page' ? 'The chat page is recorded beside the work.'
    : s.source === 'log' ? `${from} chat is read from its log at Stop. It is drawn as a chat view.`
    : s.source === 'aside' ? 'The Aside task’s chat is read while it runs. It is drawn as a chat view.'
    : s.source === 'posted' ? 'No chat is recorded by itself: Offview found no Claude Code or Codex log it may read for this start. Post both sides with say, from the request to the closing reply.' : 'No chat is expected.';
  return { expected: s.expected || s.source, source: s.source, ...(from && { from }), ...(s.site && { site: s.site }),
    ...(s.page && { page: lost ? 'chat page not recorded' : s.page === 'opened' ? 'chat page opened' : s.page }), note };
}

// What was really saved. session.chatSource holds what the recorder observed; tally (chatTally) what the messages are.
export function chatReport(session, { rows, now = Date.now() } = {}) {
  // a recording may say only where its chat is, without what Start expected
  const s = session?.chatSource && { expected: session.chatSource.source, ...session.chatSource };
  const tally = rows ? chatTally(rows) : s?.tally || null;
  if (!s && !tally) return null;
  const pageTab = chatPageTab(session);
  const drawn = tally ? (tally.kind === 'claude' || tally.kind === 'codex' ? 'log' : tally.kind === 'aside' ? 'aside' : 'posted') : null;
  const saved = pageTab != null ? 'page' : drawn || 'none';
  const page = !s || (s.expected !== 'page' && pageTab == null) ? 'chat page not recorded'
    : LOST.has(s.page) || pageTab == null ? 'chat page not recorded'
    : s.confirmed ? 'chat page recorded' : 'chat page opened, not confirmed';
  const out = { ...(s && { expected: s.expected }), saved, label: saved === 'page' ? 'Chat page' : tally ? DRAWN[tally.kind][0] : 'No chat', page };
  if (tally) Object.assign(out, { turns: tally.turns, firstTurn: { at: tally.first.at, role: tally.first.role }, lastTurn: { at: tally.last.at, role: tally.last.role } });
  if (saved === 'page') {
    if (tally) out.transcript = drawn;
    if (s.from) out.covers = { from: s.from, to: s.to || session.endedAt || now };
    if (!tally) out.turnBoundaries = 'unknown';
  }
  const missing = [];
  if (LOST.has(s?.page)) missing.push(LOST_NOTE[s.page](s.site || 'The site'));
  if (s && saved !== 'none' && saved !== s.expected && s.expected !== 'page' && s.expected !== 'none') missing.push(`Expected ${EXPECTED[s.expected](s)}, which was not saved.`);
  if (s && (session.endedAt || s.stoppedAt) && s.expected !== 'none') {
    const source = saved === 'none' ? s.source : saved;
    const closing = closingState(session, source, tally, now), stop = s.stoppedAt || session.endedAt;
    const late = s.unread && saved !== 'log' && saved !== 'page' && session.endedAt;
    if (late && now < stop + LATE_MS) {
      out.pending = { what: 'chat', from: stop, until: stop + LATE_MS };
      missing.push(`The chat is not in the recording yet: this computer was too busy to read ${EXPECTED.log(s)} at Stop. Offview goes on reading it for 15 minutes and adds it by itself. If it is still missing then: ${AGAIN}`);
    } else if (closing === 'pending') {
      out.pending = { what: 'closing reply', until: stop + CLOSING_MS };
      if (saved === 'none' && source === 'log' && session.endedAt) missing.push(`No chat is saved yet: this recording was not found in ${EXPECTED.log(s)}. Offview looks for three minutes after Stop. Post both sides with say in that time, from the request to the closing reply.`);
    }
    else if (saved === 'none') missing.push(`No chat was saved. Expected ${EXPECTED[s.source](s)}.` + (s.source === 'log' ? ' ' + AGAIN : ''));
    else if (GAP[source]?.[closing]) {
      out.gap = { reason: closing === 'missing' ? 'closing_reply_missing' : 'closing_reply_cut', from: s.stoppedAt || session.endedAt, note: GAP[source][closing] };
      missing.push(out.gap.note);
    } else if (closing === 'quiet') out.closing = 'The page changed after Stop and then stayed still. Whether that was the whole closing reply is unknown.';
  }
  if (session.chatTruncated) missing.push('Part of the chat was cut because it was too long.');
  if (missing.length) out.missing = missing;
  return out;
}
const EXPECTED = {
  page: s => 'the chat page' + (s.site ? ' of ' + s.site : ''), log: s => (AGENT[s.kind] || 'the agent') + '’s chat log',
  aside: () => 'the Aside task’s chat', posted: () => 'turns posted with say', none: () => 'nothing',
};

// ---------- is it the right conversation? ----------
export const chatWords = t => String(t ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
const RUN = 6, SAMPLES = 12;

// Whether the words of a turn are in a page's text. Markup splits a message, so runs of six words are looked for; a
// shorter message must be there whole, and one too short to tell anything never counts.
export function turnInText(turn, text) {
  const words = chatWords(turn);
  if (words.join('').length < 8) return false;
  const page = ' ' + chatWords(text).join(' ') + ' ';
  if (words.length <= RUN) return page.includes(' ' + words.join(' ') + ' ');
  const last = words.length - RUN, step = Math.max(1, Math.floor(last / SAMPLES));
  let hits = 0, tried = 0;
  for (let i = 0; i <= last; i += step) {
    tried++;
    if (page.includes(' ' + words.slice(i, i + RUN).join(' ') + ' ')) hits++;
  }
  return hits * 2 >= tried;
}

// The text a recorded page showed, from its stored events: the visible text nodes in document order.
const SILENT = new Set(['script', 'style', 'noscript', 'template', 'head', 'title']);
export class RecordedText {
  constructor() { this.nodes = new Map(); this.root = null; }
  #add(n, parent, next) {
    const node = { id: n.id, text: n.type === 3 && !n.isStyle ? n.textContent || '' : null, silent: n.type === 2 && SILENT.has(n.tagName), kids: [], parent };
    this.nodes.set(n.id, node);
    if (parent) {
      const at = next == null ? -1 : parent.kids.findIndex(k => k.id === next);
      if (at < 0) parent.kids.push(node); else parent.kids.splice(at, 0, node);
    }
    for (const k of n.childNodes || []) this.#add(k, node);
    return node;
  }
  #drop(id) {
    const node = this.nodes.get(id);
    if (!node) return;
    if (node.parent) node.parent.kids = node.parent.kids.filter(k => k !== node);
    const all = [node];
    for (const x of all) { this.nodes.delete(x.id); all.push(...x.kids); }
  }
  apply(e) {
    if (e?.type === 2 && e.data?.node) {
      this.nodes.clear();
      this.root = this.#add(e.data.node, null);
    } else if (e?.type === 3 && e.data?.source === 0) {
      for (const r of e.data.removes || []) this.#drop(r.id);
      let left = (e.data.adds || []).filter(a => a.node);
      for (let pass = 0; left.length && pass < 20; pass++) {
        const wait = [];
        for (const a of left) {
          const parent = this.nodes.get(a.parentId);
          if (!parent || a.nextId != null && !this.nodes.has(a.nextId) && pass < 19) { wait.push(a); continue; }
          this.#drop(a.node.id);
          this.#add(a.node, parent, a.nextId);
        }
        if (wait.length === left.length) pass = 18;
        left = wait;
      }
      for (const t of e.data.texts || []) { const node = this.nodes.get(t.id); if (node?.text != null) node.text = t.value || ''; }
    }
  }
  text(join) {
    const out = [];
    const walk = node => {
      if (node.silent) return;
      if (node.text) out.push(node.text);
      for (const k of node.kids) walk(k);
    };
    if (this.root) walk(this.root);
    return out.join(join);
  }
}
