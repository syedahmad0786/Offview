// A chat message's Markdown as blocks: headings, lists, code, quotes, tables and paragraphs. Pure; every piece of text goes
// through the caller's inline function, which escapes and blurs it.
const LIST = /^(\s*)(?:([-*+])|(\d{1,3})[.)])\s+(.*)$/;

export function chatBlocks(text) {
  const out = [], lines = String(text ?? '').split(/\r?\n/);
  let para = [], list = null;
  const flush = () => { if (para.length) out.push({ kind: 'p', text: para.join('\n') }); para = []; list = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      flush();
      const code = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) code.push(lines[i]);
      out.push({ kind: 'code', text: code.join('\n') });
      continue;
    }
    const head = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (head) { flush(); out.push({ kind: 'h', level: head[1].length, text: head[2] }); continue; }
    if (/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flush(); out.push({ kind: 'hr', text: '' }); continue; }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      const rows = [];
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) {
        const cells = lines[i].trim().slice(1, -1).split('|').map(c => c.trim());
        if (!cells.every(c => /^:?-+:?$/.test(c))) rows.push(cells);
      }
      i--;
      out.push({ kind: 'table', rows });
      continue;
    }
    const item = LIST.exec(line);
    if (item) {
      if (!list) { flush(); list = { kind: 'list', items: [] }; out.push(list); }
      list.items.push({ depth: Math.min(3, Math.floor(item[1].replace(/\t/g, '  ').length / 2)), mark: item[3] ? item[3] + '.' : '•', text: item[4] });
      continue;
    }
    if (!line.trim()) { if (list && LIST.test(lines[i + 1] || '')) continue; flush(); continue; }
    if (list && /^\s+/.test(line)) { list.items.at(-1).text += ' ' + line.trim(); continue; }
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quote) { flush(); out.push({ kind: 'quote', text: quote[1] }); continue; }
    if (list) flush();
    para.push(line);
  }
  flush();
  return out;
}

export function blocksHtml(text, inline) {
  return chatBlocks(text).map(b => {
    if (b.kind === 'h') return '<h' + Math.min(4, b.level + 1) + '>' + inline(b.text) + '</h' + Math.min(4, b.level + 1) + '>';
    if (b.kind === 'code') return '<pre>' + inline(b.text, true) + '</pre>';
    if (b.kind === 'hr') return '<hr>';
    if (b.kind === 'quote') return '<blockquote>' + inline(b.text) + '</blockquote>';
    if (b.kind === 'table') return '<table>' + b.rows.map(r => '<tr>' + r.map(c => '<td>' + inline(c) + '</td>').join('') + '</tr>').join('') + '</table>';
    if (b.kind === 'list') return '<div class="cb-list">' + b.items.map(x => '<div class="ti d' + x.depth + '"><i>' + x.mark + '</i><span>' + inline(x.text) + '</span></div>').join('') + '</div>';
    return '<p>' + inline(b.text) + '</p>';
  }).join('');
}
