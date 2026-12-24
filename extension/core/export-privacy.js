// Saved pictures and fonts are part of a page like its text and do not change what can be exported. Canvas capture
// still does.
export const capturedPictures = session => !!session?.settings?.recordCanvas;
export const pageOnlyVideo = session => capturedPictures(session) && !!session.startedBy && !session.imported;
export const PAGE_ONLY_NOTE = 'This protected video omits saved images, canvas drawings and screen footage. Pages may look simpler. The original recording is unchanged in Studio.';

// A message or title has a protected copy with typed values taken out. Since 24 Dec 2026 (typed.v 2) that is only what may
// be a secret (shared/detect.js typedSecrets): all that was typed into a field whose words ask for one ("card", "key"), and
// what looks like a code. A version without blur shows again what is no secret by itself (backAgain). An older recording
// (v 1) took out every typed word: there the ordinary words come back, and what may be a secret does not, nor anything
// right after a word such as "key" or "code". A copy that does not fit the original is kept as it is.
const SECRET_WORD = /(?:code|key|pin|otp|password|passphrase|phrase|token|secret|mnemonic|seed)s?\b[^.\n]{0,24}$/i;
function withoutSecrets(typed) {
  const find = globalThis.ABX?.detect?.typedSecrets;
  if (!find) return '[typed]';
  return find(typed).sort((a, b) => b.length - a.length).reduce((text, secret) => text.split(secret).join('[typed]'), typed);
}
// Which hidden pieces of a version 2 copy come back: ordinary dictionary words, a colour ("#F26A1B") and a name right
// after "@". No words near one that names a secret, and none that may be a recovery phrase: three pieces close together,
// four words and more without a small word among them, eight different short ones in one text, or any in a text that speaks
// of one or numbers its words. phraseNamed: the same when any text of the recording names such a phrase.
const whole = (words) => String.raw`(?<![\p{L}\p{N}])(?:${words})(?![\p{L}\p{N}])`;
const STRONG = String.raw`pass(?:words?|codes?|phrases?|keys?|wd)|pwd|otp|2fa|mfa|secrets?|credentials?|logins?|security (?:questions?|answers?)|recover(?:y|ing)?|verif\p{L}*|kennw(?:ort|örter)|passw(?:ort|örter)|geheim\p{L}*|contraseñas?|mots? de passe|senhas?|wachtwoord(?:en)?|parola|hasł[oa]|парол\p{L}*`;
const NAMES = STRONG + String.raw`|codes?|keys?|pins?|phrases?|tokens?|mnemonic|seeds?|backups?|unlock\p{L}*|clave|schl(?:ü|ue)ssel`;
const SECRET_NAMED = new RegExp(whole(NAMES), 'iu'), STRONG_NAMED = new RegExp(whole(STRONG), 'iu');
const NAMED_BEFORE = new RegExp(whole(NAMES) + '[^.\\n]{0,24}$', 'iu');
const NAMED_AFTER = new RegExp('^["\'”’)]?\\s+(?:is|was|as|ist|war|als)(?!\\p{L})[^.\\n]{0,24}?' + whole(NAMES), 'iu');
const ABOUT_PHRASE = new RegExp(whole(String.raw`recovery|mnemonic|seed|wallet|wiederherstell\p{L}*|words? (?:no\.? ?|#)?\d{1,2}|\d{1,2}(?:st|nd|rd|th) word|(?:12|15|18|21|24|twelve|twenty-four)[ -]words?`), 'iu');
const PHRASE = new RegExp(whole(String.raw`(?:recovery|seed|backup|secret|wallet)[ -](?:phrases?|words?)|wallets?|private keys?|mnemonic|wiederherstellungs\p{L}*`), 'iu');
export const phraseNamed = (texts, agents) => [...texts, ...(Array.isArray(agents) ? agents : []).flatMap(a => [a?.title, ...(a?.inputs || []).map(m => m?.text)])].some(text => typeof text === 'string' && PHRASE.test(text));
const SMALL = new RegExp(whole('an?|the|and|or|of|for|to|in|on|at|by|with|from|is|are|was|be|its?|your|our|my|not'), 'iu'); // none of them is in a recovery phrase
const NEAR = /^(?:[^\p{L}]|\p{L}{1,3}(?!\p{L})){0,12}$/u; // no longer word between two pieces
const JOINED = /\p{L}[^\s\p{L}'’]+\p{L}|\p{Ll}\p{Lu}/u; // "coffee-river", "CoFFee": put together like a password
const wordsIn = (text) => (text.toLowerCase().match(/\p{L}[\p{L}\p{N}'’]*|\p{N}+/gu) || []).map(w => w.replace(/(?:n['’]t|['’](?:s|re|ve|ll|d|m))$/, ''));
// a colour, or a name of letters ("@fieldnote-m9t": digits only in a short part after it): no code after "#" or "@"
const isColour = ({ text, before }) => /#$/.test(before) && !/(?:confirmation|booking|order|ticket|reference|ref|case|number|no\.?):? ?#$/i.test(before) && /^[0-9a-f]{6}$/i.test(text) && /[a-f]/i.test(text);
const isHandle = ({ text, before }) => /(?:^|[\s(/:"'“‘])@$/u.test(before) && /^\p{L}{4,20}(?:[_.-](?:\p{Ll}+\d{0,4}|\p{Ll}?\d{1,4}\p{Ll}?|\p{L}+))*$/u.test(text) && /\p{Ll}{4}/u.test(text) && !/\p{Ll}\p{Lu}{2}/u.test(text);
function backAgain(pieces, gaps, text, named) {
  const commonWords = globalThis.ABX?.commonWords, groups = [];
  for (const [i, piece] of pieces.entries()) {
    piece.open = isColour(piece) || isHandle(piece);
    if (!i || !NEAR.test(gaps[i])) groups.push([]);
    groups.at(-1).push(piece);
  }
  const words = pieces.filter(p => !p.open), short = new Set(words.filter(p => !SMALL.test(p.text)).flatMap(p => wordsIn(p.text)).filter(w => /^[a-z]{3,8}$/.test(w)));
  const about = named || short.size > 7 || ABOUT_PHRASE.test(text);
  const ordinary = (typed) => {
    const list = wordsIn(typed);
    return !!commonWords && list.length > 0 && !JOINED.test(typed) && list.every(w => commonWords.has(w) || w === 'i');
  };
  return groups.flatMap((group) => {
    const typed = group.filter(p => !p.open);
    const phrase = about || typed.length > 2 || (typed.flatMap(p => wordsIn(p.text)).length > 3 && !typed.some(p => SMALL.test(p.text)));
    return group.map((p) => {
      if (p.open) return !NAMED_BEFORE.test(p.before) && !NAMED_AFTER.test(p.after) && !STRONG_NAMED.test(p.before) && !STRONG_NAMED.test(p.after);
      return !phrase && ordinary(p.text) && ![p.before, p.text, p.after].some(near => SECRET_NAMED.test(near));
    });
  });
}
export function readableCopy(text, masked, session, named = false) {
  if (typeof masked !== 'string' || masked === text) return text;
  const v = session?.typed?.v;
  if (v !== 1 && v !== 2) return masked;
  const said = String(text), parts = masked.split('[typed]'), last = parts.length - 1;
  if (!last || !said.startsWith(parts[0])) return masked;
  const pieces = [];
  for (let i = 1, at = parts[0].length; i <= last; i++) {
    const end = i === last ? said.length - parts[i].length : said.indexOf(parts[i], at);
    if (end < at || !said.startsWith(parts[i], end)) return masked;
    pieces.push({ text: said.slice(at, end), before: said.slice(Math.max(0, at - 70), at), after: said.slice(end, end + 70) });
    at = end + parts[i].length;
  }
  const back = v === 2 && backAgain(pieces, parts, said, named);
  return pieces.reduce((out, piece, i) => out + (back ? (back[i] ? piece.text : '[typed]') : SECRET_WORD.test(out) ? '[typed]' : withoutSecrets(piece.text)) + parts[i + 1], parts[0]);
}

// A recording says overflow when more different words were typed than its list of tags holds. Covered text of it
// cannot be given out then, and an agent is told so in these words. left: what the answer does about it.
export const typedOverflow = (session) => session?.typed?.overflow === true;
// whole: the recording has ended and nothing says that a part of it is missing or still to be cleaned. Only then is
// it true that it is complete, that Studio opens it and that exports without blur work.
export const overflowNote = (id, { left = 'so titles, steps and text are left out here', whole = true } = {}) =>
  `More different words were typed than Offview can cover for sure, ${left}.` + (whole ? ` The recording is complete; the person can open it with offview studio ${id}. Exports without blur work.` : '');

export function exportPrivacyIssue(session, opts) {
  if (opts?.bare) return null;
  const typed = session?.typed;
  if (typed?.overflow === true) return { kind: 'privacy-capacity', message: 'This recording exceeded its typed-text protection limit. A blurred export cannot be verified.' };
  if (!typed?.h?.length) return null;
  const available = opts?.typed?.h;
  const tags = typeof available?.has === 'function' ? available : new Set(available || []);
  return opts?.typed?.key && typed.h.every(tag => tags.has(tag)) ? null
    : { kind: 'privacy-key', message: 'Recorded typed-text protection is unavailable.' };
}
