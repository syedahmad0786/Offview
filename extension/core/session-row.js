// What a session row may take.
//
// Chrome keeps a stored row above 64 KB as a file of its own. Under many writes at once the commit of such a row can
// hang for good, and every later write of the recorder then waits behind it: a busy recording whose row had passed
// that size saved nothing more from one moment on, and no restart of the worker cured it. So a session row is kept
// under ROW_ROOM bytes at every write (db.js).
// In any row, first: Studio's saved list of what it found to blur on the pages (pageDetections) is shortened from
// its end. Studio finds those again when the pages are shown. A final recording's row gives up nothing else: its
// tags and prompts are the recording.
// In the row of a recording that is not final yet, what grows, and what gives way, in this order:
//   1. sites: only the HOSTS_KEPT most used stay in the list (the counts, and every tab's own record, stay whole);
//   2. helpers' prompts: cut, all to one length, down to INPUTS_FLOOR bytes together, and marked inputsCut;
//   3. typed-word tags: the newest go, and the recording says overflow, as it always did past its last tag;
//   4. helpers' prompts again, below their floor, and then all but each helper's last TURNS_KEPT turns, if the row
//      is still too large;
//   5. tags of what may be a secret, the newest first, only when nothing else is left to give.
// What a person hid by hand (blurNodes) never gives way: a text cut there would be back in every shared file. A place
// that does not fit is refused whole before it is written (hideRefusal). A row that holds more of them than HIDDEN_ROOM,
// from before that rule, keeps them, and what is above HIDDEN_ROOM takes nothing from the rest of the row either.
// Tags are taken in (addTyped) up to TYPED_MAX and only as far as the row has room with the prompts at their floor.
// The tags of what may be a secret stand first in the list, typed.secrets says how many, and in a full list each new
// one takes the place of an ordinary word's. A recording from before typed.secrets keeps its list in the order typed.
export const ROW_ROOM = 60000;
export const TYPED_MAX = 3000;
export const HOSTS_KEPT = 60;
export const INPUTS_FLOOR = 16000;
export const TURNS_KEPT = 8;
export const HIDDEN_ROOM = 8000;

// The bytes a value takes when the browser stores it (the format of structuredClone), a little above rather than
// below. A string with one character outside Latin-1 takes two bytes for every character. A list that was read from
// the database and is written back is stored with a number beside each entry: a tag then takes 16 bytes, not 13.
const lengthBytes = (n) => (n < 128 ? 1 : n < 16384 ? 2 : 3);
function textBytes(s) {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 255) return 2 + lengthBytes(2 * s.length) + 2 * s.length;
  return 1 + lengthBytes(s.length) + s.length;
}
export function rowBytes(value, key = '') {
  if (typeof value === 'string') return key === 'favicon' ? 3 : textBytes(value); // an icon is stored apart; the row holds its number
  if (typeof value === 'number') return key !== null && Number.isInteger(value) && Math.abs(value) < 2 ** 27 ? 2 + lengthBytes(2 * Math.abs(value)) : 9;
  if (value === null || typeof value !== 'object') return 1;
  if (Array.isArray(value)) return 12 + value.reduce((n, item, i) => n + 1 + lengthBytes(2 * i) + rowBytes(item, null), 0);
  let n = 6;
  for (const k of Object.keys(value)) if (value[k] !== undefined) n += textBytes(k) + rowBytes(value[k], k);
  return n;
}
const TAG_BYTES = 16;

const fewerHosts = (row) => (Array.isArray(row?.hosts) && row.hosts.length > HOSTS_KEPT ? { ...row, hosts: row.hosts.slice(0, HOSTS_KEPT) } : row);
const WORDS = ['text', 'maskedText'];
const inputsOf = (row) => (Array.isArray(row?.agents) ? row.agents : []).flatMap(a => (Array.isArray(a?.inputs) ? a.inputs : []));
const cutBytes = (inputs, max) => inputs.reduce((n, m) => n + WORDS.reduce((k, w) => k + (typeof m?.[w] === 'string' ? textBytes(m[w].slice(0, max)) : 0), 0), 0);
const inputsBytes = (row) => cutBytes(inputsOf(row), Infinity);
// every prompt cut to the same length, the longest that lets them take no more than room bytes together
function cutInputs(row, room) {
  const inputs = inputsOf(row);
  if (cutBytes(inputs, Infinity) <= room) return row;
  let low = 0, high = inputs.reduce((n, m) => Math.max(n, ...WORDS.map(w => m?.[w]?.length || 0)), 0);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (cutBytes(inputs, mid) <= room) low = mid; else high = mid - 1;
  }
  return { ...row, agents: row.agents.map((a) => {
    if (!Array.isArray(a?.inputs) || !a.inputs.some(m => WORDS.some(w => m?.[w]?.length > low))) return a;
    return { ...a, inputsCut: true, inputs: a.inputs.map(m => ({ ...m, ...Object.fromEntries(WORDS.filter(w => typeof m?.[w] === 'string').map(w => [w, m[w].slice(0, low)])) })) };
  }) };
}

const hiddenBytes = (row) => (row?.blurNodes?.length ? rowBytes(row.blurNodes) : 0);
const overHidden = (row) => Math.max(0, hiddenBytes(row) - HIDDEN_ROOM); // only in a row from before hideRefusal

// Whether the places hidden by hand of an edited row may be stored: null, or why not. Compared with the row before the
// edit, so that taking places back always works. 'live': the recording still runs, and its row is still being filled;
// 'size': this place holds too much, smaller parts of it would fit; 'room': nothing more fits in this recording.
const SMALL_PLACE = 500;
export function hideRefusal(before, after, { room = ROW_ROOM } = {}) {
  const had = new Map();
  for (const n of before?.blurNodes || []) { const k = JSON.stringify(n); had.set(k, (had.get(k) || 0) + 1); }
  // an entry that stands there once more than before is a new one, although it is equal
  const blurNodes = (after?.blurNodes || []).filter((n) => { const k = JSON.stringify(n), left = had.get(k) || 0; had.set(k, left - 1); return left > 0; });
  if (blurNodes.length === (after?.blurNodes || []).length) return null;
  if (after.endedAt == null && !after.imported) return 'live';
  // Studio's own list of what it found gives way at every write
  const row = { ...(after.summarizedAt ? after : fewerHosts(after)), pageDetections: undefined };
  const without = { ...row, blurNodes };
  const left = Math.min(HIDDEN_ROOM - rowBytes(without.blurNodes), room - rowBytes(without));
  if (hiddenBytes(row) - rowBytes(without.blurNodes) <= left) return null;
  return left > SMALL_PLACE ? 'size' : 'room';
}

// -> the row as it may be stored. final: the recording's last summary is written.
export function fitRow(row, { room = ROW_ROOM, final = false } = {}) {
  let out = final ? row : fewerHosts(row);
  const kept = overHidden(row), over = () => rowBytes(out) - room - kept;
  if (over() <= 0) return out;
  if (Array.isArray(out.pageDetections) && out.pageDetections.length) {
    const found = out.pageDetections;
    let keep = found.length;
    while (keep > 0 && over() > 0) {
      for (let need = over(); keep > 0 && need > 0;) need -= rowBytes(found[--keep], null) + 4;
      out = { ...out, pageDetections: found.slice(0, keep) };
    }
  }
  if (final || over() <= 0) return out;
  // More than once: the mark on a cut prompt takes a few bytes itself. Without the second cut those few bytes were
  // taken from the typed tags, and the recording said overflow although the prompts had far more to give.
  for (let pass = 0; pass < 4 && over() > 0 && inputsBytes(out) > INPUTS_FLOOR; pass++) {
    out = cutInputs(out, Math.max(INPUTS_FLOOR, inputsBytes(out) - over()));
  }
  const cutTags = (floor) => {
    const h = out.typed?.h;
    if (over() > 0 && Array.isArray(h) && h.length > floor) {
      out = { ...out, typed: { ...out.typed, h: h.slice(0, Math.max(floor, h.length - Math.ceil(over() / TAG_BYTES))), overflow: true } };
    }
  };
  cutTags(secretTags(out.typed));
  for (let pass = 0; pass < 4 && over() > 0 && inputsBytes(out) > 0; pass++) out = cutInputs(out, Math.max(0, inputsBytes(out) - over()));
  if (over() > 0 && Array.isArray(out.agents)) out = { ...out, agents: out.agents.map(a => (a?.turns?.length > TURNS_KEPT ? { ...a, turns: a.turns.slice(-TURNS_KEPT) } : a)) };
  cutTags(0);
  return out;
}
const secretTags = (typed) => (Number.isInteger(typed?.secrets) ? Math.min(typed.secrets, typed.h?.length || 0) : 0);

// The helpers of a task as the row may hold them, whatever the recording's state. A recording counts as final from
// its first summary at Stop, but the recorder goes on writing its row after that (a read of the task half a minute
// later, the summary when the last batches are in). Prompts that had to be cut while it ran stay cut then: written
// back whole, they put the row above what the browser stores inline in the very seconds after Stop.
export function fittedAgents(session, agents) {
  // twice: the mark on a cut prompt takes room itself, and the second pass gives what a write would store
  const once = fitRow({ ...session, agents }).agents;
  return fitRow({ ...session, agents: once }).agents;
}

// -> the patch for a session row that takes these tags in, {} for a session that keeps none. '~<tag>' is one
// of an ordinary word.
export function addTyped(session, tags, overflow = false, { max = TYPED_MAX, room = ROW_ROOM } = {}) {
  const t = session?.typed;
  if (!t) return {};
  const ordered = Number.isInteger(t.secrets), first = secretTags(t);
  const secrets = new Set((t.h || []).slice(0, first)), words = new Set((t.h || []).slice(first));
  overflow ||= t.overflow === true;
  const row = fewerHosts(session);
  // Prompts above their floor give way to tags, but only while the row is still cut at every write: from the first
  // summary at Stop it is not, and tags of a late batch may take only the room that is really there.
  const yields = session.summarizedAt ? 0 : Math.max(0, inputsBytes(row) - INPUTS_FLOOR);
  let left = Math.floor((room + overHidden(row) - rowBytes(row) + yields) / TAG_BYTES);
  for (const entry of tags) {
    const x = entry.replace('~', ''), secret = ordered && x === entry;
    if (secrets.has(x) || (!secret && words.has(x))) continue;
    if (secret && words.delete(x)) { secrets.add(x); continue; }
    if (secrets.size + words.size >= max || left <= 0) {
      overflow = true;
      if (!secret || !words.size) continue;
      words.delete([...words].pop());
    } else left--;
    (secret ? secrets : words).add(x);
  }
  return { typed: { v: t.v || 1, ...(ordered && { secrets: secrets.size }), h: [...secrets, ...words], ...(overflow ? { overflow: true } : {}) } };
}
