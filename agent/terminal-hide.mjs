// What a command prints, with known keys hidden before anything is saved. Output arrives in pieces cut anywhere, with
// colour codes inside the words, so the words are read without the codes and an unfinished word that could still
// become a key is held back until it is whole.
import { hideAccess } from '../extension/core/conversation.js';
import '../extension/shared/detect.js';

const HIDDEN = '[secret]';
const CONTEXT = 400;          // characters of the current line kept to recognise "password: " before a value
const PIECE = 8192;
const MAX_WORD = 16384;       // a longer unfinished word is hidden, not guessed at
const CODE = /\x1b(?:\[[0-9;:?<=>!]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[ -/]*[0-~])/y;
const OPEN_CODE = /\x1b(?:\[[0-9;:?<=>! -/]*|\][^\x07\x1b]*\x1b?|[PX^_][^\x1b]*\x1b?|[ -/]*)?$/;
// link targets, window titles and other words for the terminal itself: never drawn, so they are not saved either
const UNSEEN = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\)/g;
// ... and the same with no end yet. A long one is dropped as it comes. A title or a link ends with its line at the
// latest, so a stray start costs one line; a copied text or a file (52, 1337) has line ends of its own.
const OPEN_UNSEEN = /\x1b(?:\][^\x07\x1b]*|[PX^_][^\x1b]*)\x1b?$/;
const ONE_LINE = /^\x1b\](?!52;|1337;)/;
// the beginning of every key shape detect.js knows, and of the two ways into an Offview recording
const STARTS = ['sk-', 'sk_live_', 'sk_test_', 'rk_live_', 'rk_test_', 'AKIA', 'ASIA', 'ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_',
  'xoxa-', 'xoxb-', 'xoxp-', 'xoxo-', 'xoxs-', 'xoxr-', 'AIza', 'glpat-', 'eyJ', 'ovj-', '-----BEGIN', 'ws://127.', 'http://127.', '127.0.0.1:', 'localhost:'];
const LABEL = /(?:pass(?:words?|wd|wort|code|phrase)?|pwd|pin|otp|code|secret|key(?:[ _-]?id)?|token|signature|credentials?|auth(?:orization)?|cookie|bearer|basic)\\{0,3}["']?[ \t]{0,3}(?:is[ \t]{1,3})?[:=]?[ \t]{0,3}\\{0,3}["']?$/i;
// a program that asks: "[sudo] password for ada: ", "Enter passphrase for key '…': ". What follows on that line is the answer
const ASKED = /^((?:[^\r\n:]{0,80}\b(?:pass(?:word|phrase|code|wort)|kennwort)(?: \([^)\r\n]{1,40}\))? (?:for|of|to) [^\r\n]{1,200}?:(?!\/\/)|(?:(?:enter|new|old|current|retype|repeat|confirm|verify)\b[^\r\n:]{0,60}\b)?(?:(?<=\b(?:enter|new|old|current|retype|repeat|confirm|verify)\b[^\r\n:]{0,60})password|passphrase)(?: again| ?\([^)\r\n]{1,40}\))?:)[ \t]+)([^\s][^\r\n]*)/gim;
// PGPASSWORD=…, MYSQL_PWD=…, and a label inside quoted JSON: \"password\":\"…\"
const ASSIGNED = /((?<![A-Za-z0-9_])(?:(?:[A-Z][A-Z0-9_]*_)?PASS|SSHPASS|[A-Z][A-Z0-9_]*(?:PASSWORD|PASSWD|PASSPHRASE|_PWD)|PASSWORD|PASSWD|PASSPHRASE)=["']?)([^\s"'$`][^\s"']*)/g;
const ASKED_LAST = new RegExp(ASKED.source, 'i'); // the same for one line, without a place of its own to go on from
const QUOTED = /((?:password|passwd|passphrase|secret|token|api_?key)\\{1,3}["'][ \t]*[:=][ \t]*\\{1,3}["'])([^\s"'\\]+)/gi;
// In a command line only: well-known programs, and how they are given a password. The last group is the value.
const WORD = String.raw`("[^"$\x60]+"|'[^']+'|[^\s"'$\x60;|&]+)`, USER = String.raw`\s(?:-u|--user|--proxy-user|-U|-a)[ =]?["']?[^\s:"']+:([^\s"'$\x60]+)`;
const given = (value, ...programs) => ({ programs, value: new RegExp(value, 'dg') });
const IN_COMMAND = [
  given('\\s-p\\s*' + WORD, /\bsshpass\b/), given('\\s-p' + WORD, /\b(?:mysql|mariadb)[\w-]*\b/), given('\\s-p[ =]?' + WORD, /\b(?:docker|podman|nerdctl|buildah|skopeo|helm|oc|az)\b/, /\slogin\b/),
  given('\\s-a\\s+' + WORD, /\bredis-cli\b/), given(USER, /\b(?:curl|wget)\b/), given(USER, /(?:^|\s)https?\s/), given('\\spass:' + WORD, /\bopenssl\b/),
  given('^\\s+(?:-String\\s+)?' + WORD, /\bConvertTo-SecureString\b(?=\s)/i), given('<<<\\s*' + WORD, /\bsudo\b/, /\s-\w*S\b/),
];
const PIPED = new RegExp(String.raw`\b(?:echo|printf)\s+(?:-\w+\s+|['"]%s(?:\\n)?['"]\s+)*${WORD}\s*$`, 'd');
const LABELLED = /((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)["']?[ \t]*[:=][ \t]*)([^\r\n]+)/gi;
const IN_ADDRESS = /(:\/\/[^\s/:@]{0,200}:)([^\s/@]{1,1000})(?=@)/g;
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PRIVATE_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const SECRET_NAME = /(?:^|_)(?:KEY|TOKEN|SECRET|PASS|PASSWORD|PASSWD|CREDENTIALS?|AUTH)(?:_|$)|APIKEY|ACCESSKEY/i;

// Values Offview already knows to be secret: those its own environment names as such.
export function knownSecrets(env = process.env) {
  return Object.entries(env).filter(([k, v]) => SECRET_NAME.test(k) && typeof v === 'string' && v.length >= 8 && !/^(?:true|false|\d{1,8}|\/.*)$/i.test(v)).map(([, v]) => v);
}

// what a replay does not draw: a word reads on across it
const SILENT = /[\x00-\x07\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f-\x9f\u00ad\u200b-\u200f\u2060\ufeff]/;

function plainOf(raw) {
  let text = '';
  const at = [];
  for (let i = 0; i < raw.length;) {
    if (raw[i] === '\x1b') {
      CODE.lastIndex = i;
      const m = CODE.exec(raw);
      if (m) { i += m[0].length; continue; }
    }
    if (SILENT.test(raw[i])) { i++; continue; }
    at.push(i);
    text += raw[i++];
  }
  return { text, at };
}

function spansOf(text, known) {
  const spans = globalThis.ABX.detect.findAll(text, { names: false }).filter(m => m.kind === 'secret').map(m => [m.start, m.end]);
  for (const value of known) for (let i = text.indexOf(value); i >= 0; i = text.indexOf(value, i + value.length)) spans.push([i, i + value.length]);
  for (const re of [LABELLED, IN_ADDRESS, ASKED, ASSIGNED, QUOTED]) for (const m of text.matchAll(re)) spans.push([m.index + m[1].length, m.index + m[0].length]);
  // what lets someone into a running recording: hideAccess says what it would replace
  for (const m of text.matchAll(/ovj-[a-f0-9]{32}|(?:(?:wss?|https?):\/\/)?(?:127\.0\.0\.1|localhost):\d{2,5}\/[a-f0-9]{64}[^\s"'<>]*|(?<![a-f0-9])[a-f0-9]{64}(?![a-f0-9])/gi)) {
    if (hideAccess(m[0]) !== m[0] || /TASK_TOKEN|"token"/i.test(text.slice(Math.max(0, m.index - 40), m.index))) spans.push([m.index, m.index + m[0].length]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const s of spans) {
    const last = out.at(-1);
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else out.push([...s]);
  }
  return out;
}

// Where the text that may still turn into a secret begins: text.length when there is none.
function openFrom(text, known) {
  let word = text.length;
  while (word > 0 && !/[\s"'<>]/.test(text[word - 1])) word--;
  const line = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1;
  let from = text.length;
  if (word < text.length && LABEL.test(text.slice(line, word)) || LABEL.test(text.slice(line, text.length)) && word < text.length) from = word;
  const tail = text.slice(word);
  for (const start of STARTS) {
    const i = tail.indexOf(start);
    if (i >= 0) from = Math.min(from, word + i);
    for (let n = Math.min(start.length - 1, tail.length); n > 0; n--) if (tail.endsWith(start.slice(0, n))) { from = Math.min(from, text.length - n); break; }
  }
  if (/:\/\/[^\s/]*:[^\s/]*$/.test(tail) || /[=:]["']?[^\s"'<>]*$/.test(tail) && /(?:pass|pwd|secret|token|key|auth)/i.test(tail)) from = Math.min(from, word);
  const block = /-{1,5}(?:BEGIN[A-Z0-9 ]*-{0,5})?$/.exec(text.slice(line));
  if (block) from = Math.min(from, line + block.index);
  const header = /(?:authorization|cookie|x-api-key)["']?[ \t]*[:=][^\r\n]*$/i.exec(text.slice(line));
  if (header) from = Math.min(from, line + header.index);
  const asked = ASKED_LAST.exec(text.slice(line));
  if (asked) from = Math.min(from, line + asked[1].length);
  for (const value of known) {
    for (let n = Math.min(value.length - 1, text.length); n > 0; n--) if (text.endsWith(value.slice(0, n))) { from = Math.min(from, text.length - n); break; }
  }
  return from;
}

// push(piece) -> the text that is safe to save now; end() -> the rest. add(value) hides one more known value from here on.
export function createHider({ known = [] } = {}) {
  let held = '', before = '', blocked = false, said = false, swallow = false, unseen = null;
  const values = new Set(known.filter(v => typeof v === 'string' && v.length >= 8));

  // What follows a sequence for the terminal itself that began earlier: '' until its end has come. What is held from
  // before it waits apart from this.
  function past(piece) {
    if (!piece) return '';
    if (unseen.esc) { unseen = null; return piece[0] === '\\' ? piece.slice(1) : '\x1b' + piece; }
    const end = unseen.end.exec(piece);
    if (!end) return '';
    if (end[0] === '\x1b' && end.index === piece.length - 1) { unseen.esc = true; return ''; }
    unseen = null;
    return piece.slice(end.index + (end[0] === '\n' ? 0 : end[0] === '\x1b' ? (piece[end.index + 1] === '\\' ? 2 : 0) : 1));
  }

  function release(final) {
    const open = OPEN_UNSEEN.exec(held);
    if (open && (final || open[0].length >= 4096)) {
      unseen = { end: open[0][1] !== ']' ? /[\x1b\x18\x1a]/ : ONE_LINE.test(open[0]) ? /[\x07\x1b\x18\x1a\n]/ : /[\x07\x1b\x18\x1a]/, esc: false };
      held = held.slice(0, open.index) + past(open[0].slice(2));
    }
    // a code cut in two waits for its other half
    const cut = final ? null : OPEN_CODE.exec(held);
    const raw = cut && held.length - cut.index < 4096 ? held.slice(0, cut.index) : held;
    const rest = held.slice(raw.length);
    const { text, at } = plainOf(raw);
    const all = before + text, lead = before.length;
    let stop = final ? all.length : Math.max(lead, openFrom(all, values));
    const spans = spansOf(all, values);
    if (swallow) {
      const end = /[\s"'<>]/.exec(text);
      spans.push([lead - 1, end ? lead + end.index : all.length]);
      swallow = !end;
      if (swallow) stop = all.length;
    }
    if (!final && all.length - stop > MAX_WORD) {
      spans.push([stop, all.length]);
      stop = all.length;
      swallow = true;
    }
    for (const s of spans) if (s[0] < stop && s[1] > stop && !final) stop = Math.max(lead, s[0]);

    // a private key hides from its first line to its last, however long that takes
    let from = 0;
    const blocks = [];
    for (;;) {
      if (!blocked) {
        const m = PRIVATE_KEY.exec(all.slice(from));
        if (!m || from + m.index >= stop) break;
        blocks.push([from + m.index, all.length]);
        from += m.index + m[0].length;
        blocked = true;
      } else {
        const m = PRIVATE_END.exec(all.slice(from));
        if (!blocks.length) blocks.push([said ? lead - 1 : lead, all.length]);
        if (!m) break;
        from += m.index + m[0].length;
        blocks.at(-1)[1] = from;
        blocked = said = false;
        stop = Math.max(stop, from);
      }
    }
    if (blocked && !final) {
      // keep enough to see the last line of the key when it comes in pieces
      const keep = Math.max(blocks.at(-1)[0], all.length - 64);
      stop = Math.max(lead, Math.min(stop, keep));
    }
    const hide = [...spans, ...blocks].filter(s => s[1] > lead && s[0] < stop).sort((a, b) => a[0] - b[0]);
    const until = stop - lead < at.length ? at[stop - lead] : raw.length;
    let out = '', i = 0, span = 0;
    let last;
    for (let k = 0; k < stop - lead; k++) {
      if (i < at[k]) out += raw.slice(i, at[k]).replace(UNSEEN, '');
      i = at[k] + 1;
      const p = k + lead;
      while (span < hide.length && hide[span][1] <= p) span++;
      const s = hide[span];
      if (!s || p < s[0]) out += raw[at[k]];
      else if (last !== s) { last = s; if (s[0] >= lead) out += HIDDEN; }
    }
    out += raw.slice(i, until).replace(UNSEEN, '');
    if (blocked && last && last === hide.at(-1)) said = true;
    held = raw.slice(until) + rest;
    const seen = all.slice(0, stop), line = Math.max(seen.lastIndexOf('\n') + 1, seen.length - CONTEXT);
    before = seen.slice(line);
    return out;
  }

  return {
    push(piece) {
      let out = '';
      for (let i = 0; i < piece.length; i += PIECE) { const next = piece.slice(i, i + PIECE); held += unseen ? past(next) : next; out += release(false); }
      return out;
    },
    end() { const out = release(true); held = before = ''; blocked = said = swallow = false; unseen = null; return out; },
    add(value) { if (typeof value === 'string' && value.length >= 8) values.add(value); },
    get waiting() { return held.length; },
  };
}

// One text at once: a command line, a late block.
export function hideKeys(text, options) {
  const hider = createHider(options);
  return hider.push(String(text)) + hider.end();
}

// The values a command line gives away: those hidden in it. Words joined by dots, dashes or slashes are names of things
// (a file, a variable) more often than keys, and hiding them in all output would hide too much.
export function typedKeys(cmd) {
  const found = [];
  hideTyped(cmd, value => found.push(value));
  for (const [from, to] of spansOf(cmd.slice(0, 65536), [])) {
    const value = cmd.slice(from, to).replace(/^["']?(?:(?:bearer|basic|token)\s+)?/i, '').split(/["']/)[0];
    if (!/^[$`/~.]|^[a-z]+(?:[-_./:][a-z]+)*$/i.test(value)) found.push(value);
  }
  return found;
}

// Pieces [time, text] not saved yet: hides in them a value learned since, also where it runs over several pieces, and
// its beginning at the very end, whose rest is still to come.
export function hideBack(parts, value) {
  const { text, at } = plainOf(parts.map(p => p[1]).join('')), swap = new Map();
  const hide = (from, to) => { for (let i = from; i < to; i++) swap.set(at[i], i === from ? HIDDEN : ''); };
  let after = 0;
  for (let i; (i = text.indexOf(value, after)) >= 0; after = i + value.length) hide(i, i + value.length);
  for (let n = Math.min(value.length - 1, text.length - after); n >= 4; n--) if (text.endsWith(value.slice(0, n))) { hide(text.length - n, text.length); break; }
  if (!swap.size) return false;
  let start = 0;
  for (const p of parts) {
    const from = start;
    start += p[1].length;
    p[1] = Array.from({ length: p[1].length }, (_, i) => swap.get(from + i) ?? p[1][i]).join('');
  }
  return true;
}

// A command line: also the passwords given to well-known programs. learned(value) hears each, to hide it in what is printed.
export function hideTyped(text, learned = () => {}) {
  const cuts = [];
  const cut = ([from, to], at) => { if (/["']/.test(text[at + from])) { from++; to--; } cuts.push([at + from, at + to]); };
  // a line that goes on after its end is one line. Each is gone through once per program, however long it is
  for (const line of text.replace(/[\\`](?:\r\n|\n)/g, s => ' '.repeat(s.length)).matchAll(/[^\r\n]+/g)) {
    for (const { programs, value } of IN_COMMAND) {
      let at = 0;
      if (!programs.every(p => { const m = p.exec(line[0].slice(at)); if (m) at += m.index + m[0].length; return m; })) continue;
      for (const m of line[0].slice(at).matchAll(value)) cut(m.indices.at(-1), line.index + at);
    }
    let last = null;
    for (const part of line[0].matchAll(/[^|;&]+/g)) {
      const takes = /\bsudo\b/.test(part[0]) && /\s-\w*S\b/.test(part[0]) || part[0].includes('--password-stdin');
      const m = takes && last && line[0].slice(last.index + last[0].length, part.index) === '|' && PIPED.exec(last[0].slice(-2000));
      if (m) cut(m.indices.at(-1), line.index + last.index + Math.max(0, last[0].length - 2000));
      last = part;
    }
  }
  let out = '', at = 0;
  for (const [from, to] of cuts.sort((a, b) => a[0] - b[0])) {
    if (from < at) continue;
    learned(text.slice(from, to));
    out += text.slice(at, from) + HIDDEN;
    at = to;
  }
  return out + text.slice(at);
}
