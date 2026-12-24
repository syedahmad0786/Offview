import { esc, fmtDate, fmtTime, fmtTimecode } from '../core/format.js';
import { matchingMoments, queryWords, recordingDocument } from '../core/library-search.js';
import { recordingTime } from '../core/summary.js';
import { icon } from './icons.js';

const kinds = {
  page: ['Site', 'globe'], file: ['File', 'file-text'], search: ['Search', 'search'],
  tool: ['Tool', 'cpu'], skill: ['Skill', 'layers'], command: ['Command', 'corner-down-left'],
  step: ['Step', 'mouse-pointer-click'], request: ['Request', 'message-square'],
};
const count = (n, label) => `${n.toLocaleString()} ${label}${n === 1 ? '' : 's'}`;
const groupBatch = 25;

function highlighted(text, words, clip = false) {
  if (!words.length) return esc(text);
  const pattern = new RegExp(words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu');
  const start = clip ? Math.max(0, text.search(pattern) - 40) : 0;
  const end = clip ? start + 180 : text.length;
  const snippet = text.slice(start, end);
  let html = start ? '…' : '', last = 0;
  for (const m of snippet.matchAll(pattern)) {
    html += esc(snippet.slice(last, m.index)) + `<mark>${esc(m[0])}</mark>`;
    last = m.index + m[0].length;
  }
  return html + esc(snippet.slice(last)) + (text.length > end ? '…' : '');
}

function momentHtml(m, href, words) {
  const [label, symbol] = kinds[m.kind];
  const target = m.tabId != null ? `tab=${encodeURIComponent(m.tabId)}` :
    m.change != null ? `pane=trace&amp;change=${m.change}` :
    `pane=${['request', 'command', 'step'].includes(m.kind) ? 'chat' : 'trace'}`;
  return `<a class="lb-moment" href="${href}&amp;t=${m.t}&amp;${target}" data-kind="${m.kind}">
    <time>${icon('play', 12)}${fmtTimecode(m.t)}</time>
    <span class="lb-kind">${icon(symbol, 15)}${label}</span>
    <span class="lb-snippet">${highlighted(m.text, words, true)}</span>${icon('arrow-right', 16)}</a>`;
}

function groupHtml(group, words, index) {
  const { id, name, moments, site, startedAt, activity } = group;
  const { durationMs } = recordingTime(group);
  const duration = durationMs == null ? 'Duration unknown' : `${fmtTime(durationMs)} elapsed`;
  const href = `viewer.html?session=${encodeURIComponent(id)}`;
  const title = `<a class="sc-link" data-id="${esc(id)}" href="${href}">${highlighted(name, words)}</a>`;
  const more = `<button type="button" class="btn btn-ghost btn-icon sc-more" data-act="menu" aria-haspopup="menu"
    aria-expanded="false" aria-label="More actions for ${esc(name)}">${icon('ellipsis', 16)}</button>`;
  const n = moments.length;
  return `<article class="sc lb-result" data-id="${esc(id)}" aria-label="${esc(name)}">
    <div class="lb-record"><div class="sc-title"><h2>${title}</h2>
      <div class="sc-meta">${esc(fmtDate(startedAt))}</div>
      <div class="sc-meta">${duration}</div>
      ${activity?.activeMs ? `<div class="sc-meta" title="Time between interactions, excluding gaps of 8 seconds or more">${fmtTime(activity.activeMs)} of interaction</div>` : ''}
    </div><div class="sc-tools">${more}</div></div>
    <div class="lb-lines">${n ? moments.slice(0, 3).map(m => momentHtml(m, href, words)).join('') :
      `<a class="lb-meta-hit" href="${href}">${icon(site ? 'globe' : 'film', 16)}${site ? highlighted(site, words) : 'Open recording'}${icon('arrow-right', 16)}</a>`}
    ${n > 3 ? `<button type="button" class="btn btn-sm btn-ghost lb-more" data-group="${index}">${icon('chevron-down', 14)}${count(n - 3, 'more moment')}</button>` : ''}</div></article>`;
}

export function librarySearch(box) {
  let worker, request = 0, words, query, groups, shown;

  function reset() {
    worker?.terminate();
    worker = null;
    query = '';
    groups = [];
    request++;
  }

  function append(limit) {
    const list = box.querySelector('.lb-results');
    const more = box.querySelector('.lb-next');
    const end = Math.min(limit, groups.length);
    const rows = groups.slice(shown, end).map((g, i) => groupHtml(g, words, shown + i));
    list.insertAdjacentHTML('beforeend', rows.join(''));
    shown = end;
    more.hidden = groups.length <= shown;
  }

  function receive(data) {
    if (data.request !== request) return;
    box.setAttribute('aria-busy', String(!!data.remaining));
    const status = box.querySelector('.lb-status');
    if (data.error) {
      status.textContent = 'Could not search recordings.';
      box.querySelector('.lb-results').innerHTML = '<button type="button" class="btn" data-act="retry">Try again</button>';
      box.querySelector('.lb-next').hidden = true;
      reset();
      return;
    }
    groups.push(...data.groups);
    append(Math.max(groupBatch, shown));
    const n = groups.reduce((sum, g) => sum + g.moments.length, 0);
    status.textContent = `${count(groups.length, 'recording')} · ${count(n, 'moment')}` +
      (data.remaining ? ` · Searching ${data.remaining} more…` : '');
    if (data.unavailable) box.querySelector('.lb-note').textContent = `${count(data.unavailable, 'recording')} still saving or unavailable.`;
    if (!data.remaining && !groups.length) box.querySelector('.lb-results').innerHTML = `<div class="empty-state lb-empty">
      ${icon('search', 28)}<h2>No matches found</h2>
      <p>Try a site, filename, command, tool or a few words from a request or step. Hidden text isn’t searched.</p>
      <button class="btn" type="button" data-act="clear">Clear search</button></div>`;
  }

  async function show(value, list) {
    if (query === value) return;
    query = value;
    const token = ++request;
    groups = [];
    shown = 0;
    words = queryWords(value);
    box.setAttribute('aria-busy', 'true');
    box.innerHTML = `<div class="lb-head lb-find"><h1>Search results</h1><span class="subtle lb-status" role="status">Searching recordings…</span></div>
      <p class="lb-note subtle"></p><div class="lb-results"></div>
      <button type="button" class="btn lb-next" hidden>Show more recordings</button>`;
    try {
      if (location.protocol !== 'chrome-extension:') {
        const groups = [];
        for (const session of list) {
          const hit = matchingMoments(recordingDocument({ session, tabs: [], steps: [], chat: [] }), words);
          if (hit) groups.push({ ...hit, startedAt: session.startedAt, endedAt: session.endedAt });
        }
        return receive({ request, groups });
      }
      worker ??= new Worker(new URL('../core/library-search-worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }) => receive(data);
      worker.onerror = () => receive({ request: token, error: true });
      const { abxSettings } = await chrome.storage.local.get('abxSettings');
      if (request === token) worker.postMessage({ request, words, settings: globalThis.ABX.privacy.withDefaults(abxSettings) });
    } catch { receive({ request: token, error: true }); }
  }

  box.addEventListener('click', e => {
    const more = e.target.closest('.lb-more');
    if (more) {
      const group = groups[more.dataset.group];
      const from = more.parentElement.childElementCount - 1;
      const rows = group.moments.slice(from, from + 25);
      const href = `viewer.html?session=${encodeURIComponent(group.id)}`;
      more.insertAdjacentHTML('beforebegin', rows.map(m => momentHtml(m, href, words)).join(''));
      more.parentElement.children[from].focus({ preventScroll: true });
      const left = group.moments.length - from - rows.length;
      if (!left) more.remove();
      else more.textContent = count(left, 'more moment');
    } else if (e.target.closest('.lb-next')) {
      const first = shown;
      append(shown + groupBatch);
      box.querySelectorAll('.sc-link')[first]?.focus();
    }
  });
  return { reset, show };
}
