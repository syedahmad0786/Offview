import '../shared/sanitize.js';
import { changeReader } from './code-changes.js';
import { helperActor } from './agent-lanes.js';
import { rowParts } from './agent-parts.js';
import { phraseNamed, readableCopy } from './export-privacy.js';

// The conversation lane: what the person and the agent said to each other while the agent worked in the
// recorded tabs. Pure: no DOM, no chrome APIs and no Node APIs, so the service worker, Studio, the agent router and
// the Node CLI import the same file.
//
// A message is stored as a step row of kind 'chat' (the recording's step store, so it is journalled, sealed and
// backed up with the recording): { tabId: 0, ts, kind: 'chat', role: 'person'|'agent', intent?, text, src, mid }.
// The replay model keeps chat out of model.steps (no cut, caption or SOP step is made from it) and lists it as
// model.chat instead.
export const CHAT_MAX = 100000;
export const CHAT_IMPORT_MAX = 500;      // messages per chat.import request
export const CHAT_PER_RECORDING = 5000;  // messages one recording keeps
export const CHAT_ROLES = Object.freeze(['person', 'agent']);
export const CHAT_INTENTS = Object.freeze(['instruction', 'plan', 'action', 'result', 'thinking', 'checklist', 'question', 'command', 'output']);
export const CHAT_SOURCES = Object.freeze(['post', 'import', 'aside', 'claude', 'codex']);

// Speaker names of the transcript formats agents and chat apps write, reduced to the two sides of the conversation.
// System prompts, tool calls and tool output are not the conversation (and tool output carries page data): null.
const PERSON = new Set(['person', 'user', 'human', 'me', 'you', 'owner', 'operator', 'customer', 'client']);
const AGENT = new Set(['agent', 'assistant', 'ai', 'bot', 'model', 'claude', 'chatgpt', 'gpt', 'codex', 'aside', 'copilot', 'gemini']);
const OTHER = new Set(['system', 'tool', 'tools', 'function', 'developer', 'tool result', 'tool call', 'observation', 'thinking']);
export function chatRole(x) {
  const r = String(x ?? '').trim().toLowerCase();
  if (PERSON.has(r)) return 'person';
  if (AGENT.has(r)) return 'agent';
  return null;
}
export function chatIntent(x) {
  const k = String(x ?? '').trim().toLowerCase();
  return CHAT_INTENTS.includes(k) ? k : '';
}

// A time as epoch milliseconds: a number (seconds before the year 5138 are taken as seconds: ChatGPT's create_time),
// or a date string (ISO 8601 and what Date.parse reads). null when there is none.
export function chatTime(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v < 1e11 ? v * 1000 : v) : null;
  const s = String(v).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return chatTime(Number(s));
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

// "1:05", "01:02:03", "00:01:05.250" -> milliseconds from the start of the recording; null otherwise.
export function clockOffset(s) {
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(String(s ?? '').trim());
  if (!m) return null;
  return ((Number(m[1] || 0) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000 + Number((m[4] || '0').padEnd(3, '0'));
}

// The words of a message in the formats the chat APIs use: a string, an array of parts ({ type: 'text', text } and
// plain strings), { text }, or { parts } (ChatGPT export). Tool calls, tool results, images and thinking are left out.
export function messageText(c, depth = 0) {
  if (c == null || depth > 4) return '';
  if (typeof c === 'string') return c;
  if (typeof c === 'number') return String(c);
  if (Array.isArray(c)) return c.map((p) => messageText(p, depth + 1)).filter(Boolean).join('\n');
  if (typeof c !== 'object') return '';
  if (c.type && !['text', 'input_text', 'output_text', 'message'].includes(c.type)) return '';
  if (typeof c.text === 'string') return c.text;
  if (c.text && typeof c.text === 'object' && typeof c.text.value === 'string') return c.text.value;
  if (Array.isArray(c.parts)) return messageText(c.parts, depth + 1);
  if (c.content != null) return messageText(c.content, depth + 1);
  return '';
}

const CUT = '… [cut]';
export function chatText(t) {
  const s = String(t ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  if (!s.trim()) return '';
  return s.length > CHAT_MAX ? s.slice(0, CHAT_MAX - CUT.length).replace(/[\uD800-\uDBFF]$/, '') + CUT : s;
}

// What gives control of a browser or a task never enters a recording, whoever says it (shared/sanitize.js).
export const hideAccess = (text) => globalThis.ABX.sanitize.hideAccess(text);

const original = Symbol('Studio text');
export function protectedStep(row, studio = false) {
  if (typeof row?.maskedText !== 'string' || (row.kind !== 'chat' && row.kind !== 'note')) return row;
  const { maskedText, ...step } = row;
  if (studio) step[original] = row.text;
  step.text = maskedText;
  return step;
}

export function studioWords(row, blur) {
  return !blur && row?.[original] != null ? { ...row, text: row[original] } : row;
}

// The same words for an export without blur, which never carries what may be a secret.
const saidWords = (row, session, named) => row?.[original] != null ? { ...row, text: readableCopy(row[original], row.text, session, named) } : row;
export function saidModel(model) {
  const named = phraseNamed([...(model.steps || []), ...(model.chat || [])].map(row => row?.[original] ?? row?.text), model.session?.agents);
  const done = new Map(), once = row => { if (!done.has(row)) done.set(row, saidWords(row, model.session, named)); return done.get(row); };
  return { ...model, ...Object.fromEntries(['steps', 'act', 'chat', 'said'].filter(k => Array.isArray(model[k])).map(k => [k, model[k].map(once)])) };
}

// One record of any supported shape -> { role, text, at?, t?, kind? } or null (not a conversation turn).
function fromRecord(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  // Claude Code session files: { type: 'user'|'assistant', message: { role, content }, timestamp }; meta lines and
  // sidechains (sub-agents) are not the conversation with the person
  if (r.isMeta === true || r.isSidechain === true) return null;
  const inner = r.message && typeof r.message === 'object' && !Array.isArray(r.message) ? r.message : null;
  const roleWord = r.role ?? inner?.role ?? r.author?.role ?? (typeof r.author === 'string' ? r.author : undefined) ?? r.speaker ?? r.from ?? r.sender ?? r.type;
  const role = chatRole(roleWord);
  if (!role) return null;
  const text = chatText(messageText(r.text ?? (inner ? inner.content : undefined) ?? r.content ?? r.body ?? r.parts ?? (typeof r.message === 'string' ? r.message : undefined)));
  if (!text) return null;
  const out = { role, text };
  const at = chatTime(r.at ?? r.ts ?? r.time ?? r.timestamp ?? r.created_at ?? r.createdAt ?? r.create_time ?? inner?.create_time ?? r.date);
  if (at != null) out.at = at;
  else if (Number.isFinite(r.t) && r.t >= 0) out.t = Math.round(r.t);
  else if (typeof r.t === 'string' && clockOffset(r.t) != null) out.t = clockOffset(r.t);
  const kind = chatIntent(r.kind ?? r.intent);
  if (kind) out.kind = kind;
  return out;
}

// ChatGPT's export: { mapping: { id: { message: { author, content, create_time } } } }, in time order.
function fromMapping(m) {
  return Object.values(m).map((n) => n && n.message).filter(Boolean)
    .map((msg) => fromRecord(msg)).filter(Boolean).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

// Plain text: one message per line that starts with a speaker, optionally after a time in brackets.
//   [2026-12-11 14:03:22] Person: Send the March invoices        absolute time
//   [00:01:05] Agent: Opened Gmail                                offset from the start of the recording
//   **User:** text  /  User: text                                 no time
// Lines that do not start a message continue the one before.
const LINE = /^\s*(?:\[([^\]]{1,40})\]\s*)?(?:\*\*)?([A-Za-z][A-Za-z ]{0,20}?)(?:\*\*)?\s*:(?:\*\*)?[ \t]?(.*)$/;
function fromText(s) {
  const out = [];
  let cur = null, skipping = false;
  let separator = '';
  for (const line of s.split(/(\r?\n)/)) {
    if (line === '\n' || line === '\r\n') { separator = line; continue; }
    const m = LINE.exec(line);
    const role = m ? chatRole(m[2]) : null;
    // a system or tool turn ends the message before it and is left out with whatever follows it
    if (m && !role && OTHER.has(m[2].trim().toLowerCase())) {
      if (cur) out.push(cur);
      cur = null;
      out.push(null);
      skipping = true;
      continue;
    }
    if (m && role) {
      skipping = false;
      if (cur) out.push(cur);
      cur = { role, text: m[3] || '' };
      const stamp = m[1] ? m[1].trim() : '';
      const off = stamp ? clockOffset(stamp) : null;
      const at = stamp && off == null ? chatTime(stamp.replace(' ', 'T')) ?? chatTime(stamp) : null;
      if (off != null) cur.t = off;
      else if (at != null) cur.at = at;
    } else if (cur && !skipping) cur.text += separator + line;
  }
  if (cur) out.push(cur);
  return out.map((x) => (x ? { ...x, text: chatText(x.text) } : null)).filter((x) => x === null || x.text);
}

function fromValue(v) {
  if (Array.isArray(v)) {
    // ChatGPT export: an array of conversations, each with a mapping
    if (v.length && v.every((x) => x && typeof x === 'object' && x.mapping && typeof x.mapping === 'object')) return v.flatMap((x) => fromMapping(x.mapping));
    return v.map(fromRecord);
  }
  if (v && typeof v === 'object') {
    if (v.mapping && typeof v.mapping === 'object') return fromMapping(v.mapping);
    for (const k of ['messages', 'conversation', 'transcript', 'chat', 'turns']) if (Array.isArray(v[k])) return fromValue(v[k]);
    return [fromRecord(v)];
  }
  return [];
}

// A transcript in any supported form -> { messages: [{ role, text, at?, t?, kind? }], skipped, format }.
// input: an array of messages, an object holding one, or text (JSON, JSON Lines, or "Speaker: text" lines).
export function parseTranscript(input) {
  let list, format;
  if (typeof input === 'string') {
    const s = input.replace(/^\uFEFF/, '').trim();
    let parsed;
    if (/^[[{]/.test(s)) { try { parsed = JSON.parse(s); } catch (e) { parsed = undefined; } }
    if (parsed !== undefined) { list = fromValue(parsed); format = 'json'; }
    else if (/^\{/.test(s)) {
      list = [];
      for (const line of s.split(/\r?\n/)) {
        const l = line.trim();
        if (!l) continue;
        try { list.push(...fromValue(JSON.parse(l))); } catch (e) { list.push(null); }
      }
      format = 'jsonl';
    } else { list = fromText(input.replace(/^\uFEFF/, '')); format = 'text'; }
  } else { list = fromValue(input); format = 'json'; }
  const messages = list.filter(Boolean);
  return { messages, skipped: list.length - messages.length, format };
}

// Where each message goes on the recording's clock. at: epoch ms; t: ms from the start; neither: just after the one
// before. A message from before the recording started (the person's request usually is) is placed at the start, one
// from after the end at the end, so the walkthrough opens with what was asked and closes with what was answered.
// -> { rows: [{ role, text, ts, intent, offset }], placed, before, after, untimed }
export function placeMessages(messages, { start, end }) {
  const rows = [];
  let before = 0, after = 0, untimed = 0, prev = null;
  for (const m of messages) {
    let ts = Number.isFinite(m.at) ? m.at : Number.isFinite(m.t) ? start + m.t : null;
    if (ts == null) { untimed++; ts = prev ?? start; }
    if (ts < start) { before++; ts = start; }
    else if (ts > end) { after++; ts = end; }
    ts = Math.round(ts);
    prev = ts;
    rows.push({ role: m.role, text: m.text, ts, intent: chatIntent(m.kind ?? m.intent), offset: ts - start });
  }
  return { rows, placed: rows.length, before, after, untimed };
}

// A short, stable id for a message (role, time and words), so an import repeated after a failure adds nothing twice.
export function chatMid(role, ts, text) {
  let h = 0x811c9dc5;
  const s = role + '|' + ts + '|' + text;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + s.length.toString(36);
}

export const isChat = (s) => !!s && s.kind === 'chat';
export const hasAside = (chat) => !!chat?.some(m => m.src === 'aside' || m.agent === 'aside');
export const codingRow = m => !!m.task && (m.src === 'claude' || m.src === 'codex');
export const taskRow = m => m.task && (m.src === 'aside' || codingRow(m));
export const hasTaskChat = chat => hasAside(chat) || !!chat?.some(codingRow);
export const taskLabel = chat => {
  const row = chat?.find(codingRow);
  return row ? (row.src === 'claude' ? 'Claude Code' : 'Codex') : hasAside(chat) ? 'Aside task' : 'Conversation';
};
export const studioOnly = m => m.intent === 'thinking' || m.intent === 'checklist' || m.intent === 'trace';
export const asideDisclosure = m => (m.intent === 'thinking' ? 'Reasoning' : 'Checklist') + (codingRow(m) ? ', Studio only' : ', hidden in Aside');
export const codingOnly = model => !model.tabs.length && !!model.chat?.some(m => codingRow(m) && !studioOnly(m));
export function asideTranscript(chat) {
  const linked = chat.some(m => m.task);
  return chat.filter(m => !studioOnly(m) && !(linked && !m.task && m.role === 'agent' && m.intent === 'result' && !m.inferred));
}
export function asideTurns(chat) {
  return asideTranscript(chat).filter(m => m.intent !== 'action');
}
const PAGE_ACTIONS = new Set(['click', 'type', 'key', 'toggle', 'select', 'nav', 'spa', 'scroll']);
export function taskActions(model) {
  return [...model.steps.filter(s => PAGE_ACTIONS.has(s.kind)), ...(model.videoEventActivity || [])].sort((a, b) => a.ts - b.ts);
}

// "Hide the conversation's words" (session.chatHidden), the person's choice for one recording: every reader (Studio's
// pane and track, the video panel, the SOP, the media timeline, agents' reads and exports) gets CHAT_HIDDEN for a
// message's text. Who spoke, when and what kind of message it was stay. The rows themselves are kept unchanged on
// this computer, so the choice can be undone.
export const CHAT_HIDDEN = '[hidden]';
export const chatHidden = (session) => !!(session && session.chatHidden === true);
// chat: chatOf() messages or chat step rows (a row's mid and pw are hashes of its words and go too)
export function maskChat(chat, session) {
  const hidden = chatHidden(session);
  if (!hidden && !session?.codeHidden) return chat;
  return chat.map((m) => {
    if (!m || (m.kind !== undefined && m.kind !== 'chat')) return m;
    const { change, ...visible } = m;
    if (!hidden) return visible;
    const { mid, pw, trace, actor, files, [original]: words, ...rest } = visible;
    return { ...rest, ...(files && { files: files.map(f => ({ kind: f.kind })) }), ...(actor && { actor: { id: actor.id, parentId: actor.parentId, kind: actor.kind } }), text: CHAT_HIDDEN };
  });
}
// A saved edit version (core/media-db.js edits row) made before the conversation was hidden still holds the words
// the default story copied into it: a card per message (its reason names the message, core/story.js sayItem) and,
// when the cut had no conversation panel, the agent's messages as captions. Read through this, such a version shows
// CHAT_HIDDEN there instead, in every reader (agents' edit.get, Studio's Edits dialog, a render or export of it).
// The row itself is kept, so showing the conversation again brings the words back.
export function maskEdit(row, session) {
  if (!chatHidden(session) || !row?.edit) return row;
  const why = Array.isArray(row.why) ? row.why : [];
  const said = (i) => { const w = why.find((x) => x && x.n === i + 1) || why[i]; return !!(w && (w.message || w.code === 'conversation')); };
  const e = row.edit;
  const segments = Array.isArray(e.segments) ? e.segments.map((seg, i) => (seg?.card && said(i) ? { ...seg, card: { ...seg.card, ...(seg.card.text ? { text: CHAT_HIDDEN } : {}) } } : seg)) : e.segments;
  const panelOff = row.direction?.conversation === 'off';
  const captions = panelOff && Array.isArray(e.captions?.items) ? { ...e.captions, items: e.captions.items.map((c) => ({ ...c, text: CHAT_HIDDEN })) } : e.captions;
  return { ...row, edit: { ...e, ...(segments ? { segments } : {}), ...(captions ? { captions } : {}) } };
}
// Any edit, whoever wrote it, while the conversation is hidden: its free text (title and subtitle, card titles and
// texts, captions) is CHAT_HIDDEN wherever it repeats a message's words. said: the messages' texts as they were sent
// (and as a caller was shown them, blurred). "Repeats" is any run of three words of a message, in order, or a whole
// message of fewer words, compared without case or punctuation; a paraphrase is not caught. Text with no such run
// is the author's own (an agent's chapter title, "Meanwhile") and stays.
const wordsOf = (t) => String(t ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
// Each message counts as sent and as the default blur shows it ("Contact [name] at [email]"), with or without
// amounts, when the detectors are loaded (shared/detect.js): a copy of the blurred words is the same words.
function blurredForms(text) {
  const D = globalThis.ABX?.detect;
  if (!D || typeof D.placeholderText !== 'function') return [];
  try { return [D.placeholderText(String(text), { names: true }), D.placeholderText(String(text), { names: true, amounts: true })]; } catch { return []; }
}
// the blur's placeholders ([email], [name], ...) are not words of the message: a run made of them alone says nothing.
// Told apart by their brackets and their names (shared/detect.js PLACEHOLDER), so a message's own word "Email" and
// its own "[Approved]" are still words.
const PLACEHOLDERS = new Set(['email', 'phone', 'card', 'number', 'id', 'address', 'amount', 'name', 'secret', 'handle', 'ip', 'typed', 'hidden']);
const tokensOf = (t) => (String(t ?? '').toLowerCase().match(/\[[a-z]+\]|[\p{L}\p{N}]+/gu) || [])
  .map((x) => (x[0] === '[' ? { w: x.slice(1, -1), placeholder: PLACEHOLDERS.has(x.slice(1, -1)) } : { w: x, placeholder: false }));
export function conversationMatcher(said) {
  const runs = new Set();
  const add = (toks) => { if (toks.some((x) => !x.placeholder)) runs.add(toks.map((x) => x.w).join(' ')); };
  for (const text of (said || []).flatMap((t) => [t, ...blurredForms(t)])) {
    const toks = tokensOf(text);
    if (!toks.length) continue;
    if (toks.length < 3) add(toks);
    else for (let i = 0; i + 3 <= toks.length; i++) add(toks.slice(i, i + 3));
  }
  const sizes = [...new Set([...runs].map((r) => r.split(' ').length))];
  return (text) => {
    const w = wordsOf(text);
    for (const n of sizes) for (let i = 0; i + n <= w.length; i++) if (runs.has(w.slice(i, i + n).join(' '))) return true;
    return false;
  };
}
export function hideConversationIn(edit, said) {
  if (!edit || typeof edit !== 'object') return edit;
  const repeats = typeof said === 'function' ? said : conversationMatcher(said);
  const h = (x) => (typeof x === 'string' && x && repeats(x) ? CHAT_HIDDEN : x);
  const e = JSON.parse(JSON.stringify(edit));
  if (typeof e.title === 'string') e.title = h(e.title);
  else if (e.title && typeof e.title === 'object') { e.title.text = h(e.title.text); if (e.title.subtitle) e.title.subtitle = h(e.title.subtitle); }
  for (const seg of Array.isArray(e.segments) ? e.segments : []) if (seg?.card) { seg.card.title = h(seg.card.title); if (seg.card.text) seg.card.text = h(seg.card.text); }
  for (const c of Array.isArray(e.captions?.items) ? e.captions.items : []) if (c) c.text = h(c.text);
  return e;
}

// A direction (core/story.js) the same way: its title, cards, captions and closing card.
export function hideConversationInDirection(direction, said) {
  if (!direction || typeof direction !== 'object') return direction;
  const repeats = typeof said === 'function' ? said : conversationMatcher(said);
  const h = (x) => (typeof x === 'string' && x && repeats(x) ? CHAT_HIDDEN : x);
  const d = JSON.parse(JSON.stringify(direction));
  if (typeof d.title === 'string') d.title = h(d.title);
  else if (d.title && typeof d.title === 'object') { d.title.text = h(d.title.text); if (d.title.subtitle) d.title.subtitle = h(d.title.subtitle); }
  for (const e of Array.isArray(d.sequence) ? d.sequence : []) {
    if (!e || typeof e !== 'object') continue;
    if (e.caption) e.caption = h(e.caption);
    if (e.card) { e.card.title = h(e.card.title); if (e.card.text) e.card.text = h(e.card.text); }
  }
  if (d.closing) { d.closing.title = h(d.closing.title); if (d.closing.text) d.closing.text = h(d.closing.text); }
  return d;
}
// A saved version as a whole: its edit, its name and the direction it keeps.
export function hideConversationInRow(row, said) {
  if (!row || typeof row !== 'object') return row;
  const repeats = typeof said === 'function' ? said : conversationMatcher(said);
  return { ...row, ...(row.edit ? { edit: hideConversationIn(row.edit, repeats) } : {}),
    ...(typeof row.label === 'string' && row.label && repeats(row.label) ? { label: CHAT_HIDDEN } : {}),
    ...(row.direction ? { direction: hideConversationInDirection(row.direction, repeats) } : {}) };
}

// The edits store as every reader sees it: rows through maskEdit with their recording's row and, while the
// conversation is hidden, through hideConversationInRow with the messages' words. sessionOf(id) -> the session row;
// saidOf(id) -> the messages' texts. When either cannot be read, the read fails rather than show a version unmasked.
export function hiddenEditReads({ list, get }, sessionOf, saidOf) {
  const view = async (id) => {
    const s = await sessionOf(id);
    if (!s || typeof s !== 'object') throw new Error('The recording ' + id + ' cannot be read, so its edits are not shown.');
    if (!chatHidden(s)) return (row) => row;
    const said = await saidOf(id);
    if (!Array.isArray(said)) throw new Error('The conversation of ' + id + ' cannot be read, so its edits are not shown.');
    const repeats = conversationMatcher(said);
    return (row) => hideConversationInRow(maskEdit(row, s), repeats);
  };
  return {
    list: async (id) => { const rows = await list(id); const v = await view(id); return rows.map(v); },
    get: async (id, version) => { const row = await get(id, version); if (!row) return row; return (await view(id))(row); },
  };
}

// One plan per task: an agent's message with the same words as a plan the recording already has says nothing new
// (a task that posts its plan with kind=plan and then sends the same text as its reply), so it is not kept twice.
// "The same words" is decided on what the agent sent, ignoring only how the white space runs, never on the stored
// text: masking (typed values, Strict privacy) makes different messages look alike ("Mail [email]") and the same
// message look different (a value typed between the two).
export const planWords = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
// The mark of the words as they were sent: a keyed hash, like the typed-value tags. mac: HMAC with the recording's
// own key (shared/detect.js hmacFor; the key is never written to the recording's sealed file and goes with the
// recording), so the mark cannot be used to test guesses of a masked text. A row carries it as `pw`; it is stored
// only on a plan. Without a key there is no mark, and nothing is taken for a repeat.
export function planMark(text, mac) {
  const s = planWords(text);
  if (!s || typeof mac !== 'function') return '';
  return Array.from(mac('plan:' + s).subarray(0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
}
// rows: an agent's chat rows about to be stored, in order, each with pw. plans: Map of pw -> ts of the plans
// already stored (rows kept here that are plans are added to it).
// -> { keep, repeats: [{ ts of the plan already there }] }
export function withoutPlanRepeats(rows, plans) {
  const keep = [], repeats = [];
  for (const r of rows) {
    const key = r.role === 'agent' && typeof r.pw === 'string' ? r.pw : '';
    if (key && plans.has(key)) { repeats.push({ ts: plans.get(key) }); continue; }
    if (key && r.intent === 'plan') plans.set(key, r.ts);
    keep.push(r);
  }
  return { keep, repeats };
}

// The conversation in a replay model: chat rows inside the trim, in time order, each with its intent filled in:
// a person's message is an instruction unless it says otherwise; an agent's last message before the person speaks
// again (or the end) is its result, except on an automatic task where Stop can interrupt a turn.
export function chatOf(steps, trim = null, includeTrace = false, session = null) {
  const readChange = changeReader();
  const linked = steps?.some(s => isChat(s) && s.opening && taskRow(s) && s.role === 'person');
  const list = (steps || []).filter((s) => isChat(s) && (includeTrace || s.intent !== 'trace') && Number.isFinite(s.ts) && (!trim || (s.ts >= trim.from && s.ts <= trim.to)) && chatRole(s.role) && s.text)
    .map(s => protectedStep(s))
    .filter(s => !linked || s.src !== 'post' || s.role !== 'person' || s.intent !== 'instruction')
    .map((s) => ({ ts: s.ts, role: chatRole(s.role), intent: s.intent === 'trace' ? 'trace' : chatIntent(s.intent), text: String(s.text), ...(s.agent ? { agent: String(s.agent) } : {}), ...(Number.isSafeInteger(s.task) && s.task > 0 ? { task: s.task } : {}), src: s.src || 'post',
      ...(s[original] != null && { [original]: s[original] }),
      ...(s.actor && { actor: helperActor(s, s.src) }),
      ...(!includeTrace && s.change && codingRow(s) && s.intent === 'action' && s.role === 'agent' && { change: readChange(s.change) }),
      ...(includeTrace && s.trace && { trace: s.trace }), ...rowParts(s) }))
    .sort((a, b) => a.ts - b.ts);
  const visible = [];
  for (const m of list) {
    const last = visible.at(-1);
    if (!m.task && m.role === 'agent' && last?.role === 'agent' && last.intent === 'plan' && (!m.intent || m.intent === 'plan') &&
        m.task === last.task && m.ts - last.ts < 2000 && !/\[[^\]]+\]|[•█]/.test(m.text) && planWords(m.text) === planWords(last.text)) continue;
    visible.push(m);
  }
  return withIntents(visible, session?.startedBy?.agent === 'aside');
}
// The conversation on the replay clock: a message from before the first page or after the last is shown at that edge.
export function clampChat(chat, start, end) {
  if (!chat.length || !(end >= start)) return chat;
  return chat.map((m) => (m.ts < start ? { ...m, ts: start } : m.ts > end ? { ...m, ts: end } : m));
}
export function withIntents(list, linkedAside = false) {
  return list.map((m, i) => {
    if (m.intent || m.role === 'agent' && (codingRow(m) || linkedAside && taskRow(m))) return m;
    if (m.role === 'person') return { ...m, intent: 'instruction', inferred: true };
    const next = list.slice(i + 1).find((x) => x.actor?.id === m.actor?.id && (x.role === 'person' || x.role === 'agent'));
    return !next || next.role === 'person' ? { ...m, intent: 'result', inferred: true } : m;
  });
}

// What to show at time T: the instruction in force (the person's latest message, else the agent's plan) and the
// conversation's latest message. chat: chatOf() output. -> { instruction, latest, index } or null before the first.
export function chatAt(chat, T) {
  let i = -1;
  for (let lo = 0, hi = (chat || []).length; lo < hi;) { const mid = (lo + hi) >> 1; if (chat[mid].ts <= T) { i = mid; lo = mid + 1; } else hi = mid; }
  if (i < 0) return null;
  let instruction = null;
  for (let j = i; j >= 0; j--) if (chat[j].role === 'person' || chat[j].intent === 'instruction') { instruction = chat[j]; break; }
  if (!instruction) for (let j = i; j >= 0; j--) if (chat[j].intent === 'plan') { instruction = chat[j]; break; }
  return { instruction, latest: chat[i], index: i };
}

// The instruction a step was done under and the result the agent gave for it: the instruction in force at the
// step, and the first result after it, before the next instruction. -> { instruction, result } (either may be null).
export function chatForStep(chat, ts) {
  const at = chatAt(chat, ts);
  const instruction = at?.instruction || null;
  let result = null;
  const from = at ? at.index + 1 : 0;
  for (let j = from; j < (chat || []).length; j++) {
    const m = chat[j];
    if (m.role === 'person' || m.intent === 'instruction') break;
    if (m.intent === 'result' && !m.actor) { result = m; break; }
  }
  return { instruction, result };
}
