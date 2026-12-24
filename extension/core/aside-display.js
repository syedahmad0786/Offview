const LOCAL = '[local file]', ROOT = String.raw`(?:file:\/+|(?<!\w)[a-z]:[\\/]|\\\\[^\\\s]+\\|(?<![\w:/])~?\/(?=[\w.~-]))`, REST = '[^\\r\\n"\'`<>]*';
const PATHS = new RegExp(ROOT + REST, 'gi');
export const hidePaths = text => text.replace(PATHS, LOCAL);

// Only a path through a person's own folder (/home/ada/…, /Users/ada/…, C:\Users\Ada Lovelace\…, \\server\share\Users\ada\…),
// and only up to its end, so the sentence around it stays. For words that can also be code, a page's title or a route on
// a site (/users/41, /clients/home/new), where hidePaths would take too much. A name with a space counts in a Windows
// path only, where more of the path or the closing quote shows its end.
const END = String.raw`(?:[^\s"'\x60<>|;,)\]]*[^\s"'\x60<>|;,)\].:!?])?`, PART = String.raw`[^\\/\r\n"'\x60<>|:*?]+`;
const WINDOWS = String.raw`(?:file:/*)?(?:(?<!\w)[a-z]:|(?<![\w\\])\\\\)[\\/]*(?:${PART}[\\/]+)*?(?:users|documents and settings)[\\/]+`;
// where a computer keeps home folders, apart from the top: another disk, a server's shares, Windows seen from Linux
const UNDER = String.raw`/(?:var|usr|srv|net|nfs|data|host|export|private/var|System/Volumes/Data)|/(?:mnt|media|Volumes)/[^\s/]+(?: [^\s/]+){0,3}|/[a-z](?=/Users/)|/cygdrive/[a-z]`;
const HOMES = [
  new RegExp(String.raw`(?<=(["'\x60]))${WINDOWS}${PART}(?=\1)`, 'gi'),
  new RegExp(String.raw`${WINDOWS}(?:${PART}(?=[\\/]))?${END}`, 'gi'),
  new RegExp(String.raw`(?:file://|(?<![\w:/.\\]))(?:${UNDER})?/(?:home|Users|(?<=/(?:mnt|cygdrive)/[a-z]/)users)/(?=[^\s/])${END}`, 'g'),
];
export const hideHome = text => HOMES.reduce((s, home) => s.replace(home, '[local file]'), String(text ?? ''));

const inline = /\[((?:[^[\]\n]|\[[^[\]\n]+\])+)\]\((?:[^()\n]|\([^()\n]*\))*\)|\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;

// A path with a style inside it (/home/ada/**report**/a.txt, **C:**\Users\…) comes in pieces that do not look like one.
// So where a path begins is looked for in the whole text too. It goes on to the end of its line in its own piece, as in
// hidePaths; from the next pieces it takes what stands against it, up to the first space, and a styled name between two
// parts of a path (My **Report**/a.txt). Hiding all of the line there would take the words after a path as well.
const ROOTS = new RegExp(ROOT, 'gi'), LINE = new RegExp('^' + REST), AGAINST = /^(?:[\p{L}\p{N}\p{M}_~@%+\\/-]|\.[\p{L}\p{N}_])/u;
function partOf(before, { text, style }, next) {
  if (!(AGAINST.test(text + next) && !/\s$/.test(before)) && !(style && /^[^\r\n]*\S$/.test(text) && /^[\\/]/.test(next))) return 0;
  const word = /^[^\s"'`<>]*/.exec(text)[0];
  return (style ? text : /[\\/]/.test(word) ? LINE.exec(text)[0] : word).length;
}
function hideAcross(spans) {
  const all = spans.map(s => s.text).join(''), roots = [], hidden = [], out = [];
  const find = (text, at) => {
    for (const m of text.matchAll(ROOTS)) roots.push([at + m.index, at + m.index + m[0].length, true]);
    for (let i = text.indexOf(LOCAL); i >= 0; i = text.indexOf(LOCAL, i + 1)) roots.push([at + i, at + i + LOCAL.length, false]);
  };
  const ends = [];
  let end = 0;
  for (const { text } of spans) { find(text, end); ends.push(end += text.length); }
  find(all, 0);
  roots.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let i = 0, done = 0;
  for (const [from, root, path] of roots) {
    if (from < done) continue;
    while (ends[i] < root) i++;
    let to = path ? root + LINE.exec(all.slice(root, ends[i]))[0].length : root;
    for (; to === ends[i] && i + 1 < spans.length; i++) {
      const more = partOf(spans[i].text, spans[i + 1], spans[i + 2]?.text ?? '');
      if (!more) break;
      to += more;
    }
    hidden.push([from, done = to]);
  }
  let k = 0;
  end = 0;
  for (const { text, style } of spans) {
    const begin = end;
    end += text.length;
    let shown = '', at = begin;
    for (; k < hidden.length && hidden[k][0] < end; k++) {
      const [from, to] = hidden[k];
      if (from >= begin) shown += all.slice(at, from) + LOCAL;
      at = Math.max(at, Math.min(to, end));
      if (to > end) break;
    }
    shown += all.slice(at, end);
    if (shown) out.push({ text: shown, style });
  }
  return out;
}

// across: for what is drawn or handed on. Without it every piece is hidden by itself, as search and the list of steps read it.
export function asideSpans(m, { keepFences = false, across = false } = {}) {
  const spans = pieces(m, keepFences, across && !keepFences);
  return across ? hideAcross(spans) : spans.map(({ text, style }) => ({ text: hidePaths(text), style }));
}
// drawn: a heading is its words in bold and a list has dots, as a chat shows them, not the signs they are written with.
function pieces(m, keepFences, drawn = false) {
  const spans = [];
  const put = (text, style = '') => { if (text) spans.push({ text, style }); };
  if (m.role === 'person' || m.intent === 'command' || m.intent === 'output') {
    put(m.text);
    return spans;
  }
  const body = !keepFences && m.intent === 'result' ? m.text.replace(/^Result:[ \t]+(?=`{3,}|~{3,})/, 'Result:\n') : m.text;
  let fence = '', separator = '';
  for (const line of body.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const opens = !fence && marker && (marker[1][0] === '~' || !marker[2].includes('`'));
    const closes = fence && marker?.[1].startsWith(fence) && !marker[2].trim();
    if (opens || closes) {
      fence = opens ? marker[1] : '';
      if (!keepFences) continue;
    }
    const before = separator;
    separator = '\n';
    // drawn: a heading is its words in bold and a list item starts with a dot; a code block keeps every sign
    const plain = !drawn || fence || closes;
    const heading = plain ? null : /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line)?.[1] ?? null;
    const shown = heading ?? (plain ? line : line.replace(/^(\s*)[-*+][ \t]+(?=\S)/, '$1\u2022 '));
    if (fence || closes) {
      put(before + shown, 'code');
      continue;
    }
    // the pieces of a heading keep their own ends (a path in it is hidden as far as it goes, not to the line's end)
    const base = heading == null ? '' : 'strong';
    if (base) put(before);
    const text = base ? shown : before + shown;
    let start = 0;
    for (const hit of text.matchAll(inline)) {
      put(text.slice(start, hit.index), base);
      const [, link, strong, code] = hit;
      const words = code || (link || strong).replace(inline, (_, label, bold, literal) => label || bold || literal);
      put(words, link ? 'link' : strong ? 'strong' : 'code');
      start = hit.index + hit[0].length;
    }
    put(text.slice(start), base);
  }
  return spans;
}

// An agent's words wherever a chat that was posted or imported is drawn: Markdown's **bold**, `code` and
// [links](…) become a style, or plain words where only text can be drawn, and never show their marks. What a person
// wrote, a command and its output stay exactly as they are. Paths are left alone here; asideHtml hides them.
// An agent's message is often read as one run of words (a card, a caption), so the dashes of a Markdown list would stand
// as stray hyphens between its items ("… page. - Python: … - Go: …"). Each item gets a bullet before the lines are joined.
export const listBullets = (v) => (typeof v === 'string' ? v.replace(/(^|\n)[ \t]*[-*+][ \t]+(?=\S)/g, '$1• ') : v);
const bare = (_, label, bold, code) => code ?? (label ?? bold).replace(inline, (__, l, b, c) => l ?? b ?? c);
const marked = m => m.role === 'agent' && m.intent !== 'command' && m.intent !== 'output';
export const saidText = m => (marked(m) ? String(m.text ?? '').replace(inline, bare) : String(m.text ?? ''));
export function saidHtml(m, escape) {
  const text = String(m.text ?? '');
  if (!marked(m)) return escape(text);
  const pieces = [];
  let start = 0;
  for (const hit of text.matchAll(inline)) {
    const [all, link, strong] = hit;
    pieces.push({ text: text.slice(start, hit.index), style: '' }, { text: bare(...hit), style: link != null ? 'link' : strong != null ? 'strong' : 'code' });
    start = hit.index + all.length;
  }
  pieces.push({ text: text.slice(start), style: '' });
  return styled(pieces, escape);
}

// Style never costs protection. escape is also where blur and the hiding of folders happen, and both read across the
// places where a style starts or ends: "**Phone:** 555 0100" is a number only beside its label, and a path can have a
// bold folder in it. So the whole visible text is escaped first, and the styled pieces are used only when they come to
// exactly that result. Where they differ, the protected text is shown without style.
function styled(pieces, escape) {
  const whole = escape(pieces.map(p => p.text).join('')), parts = pieces.map(p => escape(p.text));
  return parts.join('') === whole ? pieces.map((p, i) => (p.style ? `<span class="aside-${p.style}">${parts[i]}</span>` : parts[i])).join('') : whole;
}

export function asideHtml(m, escape) {
  return styled(asideSpans(m, { across: true }), escape);
}

export function asideVideoLayout(w, h) {
  const portrait = h > w;
  return { width: Math.round(w * (portrait ? .9 : .76)), size: Math.max(12, Math.round(w / (portrait ? 28 : 50))) };
}

export function workedFor(chat, i) {
  const prev = chat[i - 1];
  if (chat[i].role !== 'agent' || prev?.role !== 'person') return '';
  let j = i;
  while (j + 1 < chat.length && chat[j + 1].role !== 'person') j++;
  const ms = (chat[j].ts ?? chat[j].t) - (prev.ts ?? prev.t);
  const seconds = Math.floor(Math.max(0, ms) / 1000);
  return seconds ? `Worked for ${seconds >= 60 ? Math.floor(seconds / 60) + 'm ' : ''}${seconds % 60}s` : '';
}

export function asideFrame(card, frame, fps) {
  const { asideFrom: first, asideThrough: end, frames } = card;
  const batch = card.asideBatch || 1;
  const remaining = end == null ? 0 : Math.min(Math.ceil((end - first - 1) / batch), Math.floor((frames - 1 - frame) / fps));
  const through = end == null ? undefined : Math.max(first + 1, end - remaining * batch);
  const until = frames - remaining * fps;
  const start = end == null || through === first + 1 ? 0 : until - fps;
  const progress = Math.max(0, Math.min(1, ((frame - start) / (until - start) - .12) / .75));
  return { through, progress };
}
