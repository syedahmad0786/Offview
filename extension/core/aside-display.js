export function hidePaths(text) {
  return text.replace(/(?:file:\/+|(?<!\w)[a-z]:[\\/]|\\\\[^\\\s]+\\|(?<![\w:/])~?\/(?=[\w.~-]))[^\r\n"'`<>]*/gi, '[local file]');
}

const inline = /\[((?:[^[\]\n]|\[[^[\]\n]+\])+)\]\((?:[^()\n]|\([^()\n]*\))*\)|\*\*([^*\n]+)\*\*|`([^`\n]+)`/g;

export function asideSpans(m, { keepFences = false } = {}) {
  const spans = [];
  const put = (s, style = '') => { if (s) spans.push({ text: hidePaths(s), style }); };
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
    const text = separator + line;
    separator = '\n';
    if (fence || closes) {
      put(text, 'code');
      continue;
    }
    let start = 0;
    for (const hit of text.matchAll(inline)) {
      put(text.slice(start, hit.index));
      const [, link, strong, code] = hit;
      const words = code || (link || strong).replace(inline, (_, label, bold, literal) => label || bold || literal);
      put(words, link ? 'link' : strong ? 'strong' : 'code');
      start = hit.index + hit[0].length;
    }
    put(text.slice(start));
  }
  return spans;
}

export function asideHtml(m, escape) {
  return asideSpans(m).map(({ text, style }) => style ? `<span class="aside-${style}">${escape(text)}</span>` : escape(text)).join('');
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
