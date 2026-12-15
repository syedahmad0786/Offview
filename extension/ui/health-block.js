// Live recording warnings for the popup and side panel: a compact "Not recording" / "Needs attention" block fed by
// the worker's { cmd: 'health' } reply (core/health.js contract). Text is rebuilt from problem codes, so nothing
// from the reply (URLs, titles, page text) is ever shown. Any missing, failed or unknown reply hides the block.
import { SESSION_STATES, summarizeProblems } from '../core/health.js';
import { icon } from './icons.js';

const MAX_ITEMS = 3;
const TITLE = { failing: 'Not recording', degraded: 'Needs attention' };

export function validHealth(h) {
  return !!h && typeof h === 'object' && !h.error && SESSION_STATES.includes(h.state) && Array.isArray(h.problems);
}

// The warnings to show for a reply, or null when the block should be hidden.
export function healthView(h) {
  if (!validHealth(h) || !TITLE[h.state]) return null;
  let items = summarizeProblems(h);
  // the "Not recording" title already says it; keep the per-tab reasons and their actions
  if (items.length > 1) items = items.filter((x) => x.code !== 'not_recording');
  if (!items.length) return null;
  const shown = items.slice(0, MAX_ITEMS);
  const more = items.slice(MAX_ITEMS).reduce((n, x) => n + x.count, 0);
  return { state: h.state, title: TITLE[h.state], items: shown, more };
}

// root: a persistent role="status" live region. It stays in the DOM so screen readers announce changes; only its
// content and the .is-on class change.
export function renderHealthBlock(root, h) {
  if (!root) return false;
  const view = healthView(h);
  const sig = view ? JSON.stringify(view) : '';
  if (root.dataset.sig === sig) return !!view;
  root.dataset.sig = sig;
  root.classList.toggle('is-on', !!view);
  root.dataset.state = view ? view.state : '';
  root.replaceChildren();
  if (!view) return false;
  const card = document.createElement('div');
  card.className = 'pp-health-card';
  card.insertAdjacentHTML('afterbegin', icon(view.state === 'failing' ? 'triangle-alert' : 'info', 16));
  const body = document.createElement('div');
  const title = document.createElement('b');
  title.className = 'pp-health-title';
  title.textContent = view.title;
  const list = document.createElement('ul');
  list.className = 'pp-health-list';
  for (const it of view.items) {
    const li = document.createElement('li');
    li.dataset.code = it.code;
    const msg = document.createElement('span');
    msg.textContent = it.message;
    const act = document.createElement('span');
    act.className = 'pp-health-act';
    act.textContent = it.action;
    li.append(msg, ' ', act);
    list.append(li);
  }
  if (view.more) {
    const li = document.createElement('li');
    li.className = 'pp-health-more';
    li.textContent = view.more === 1 ? 'And 1 more problem.' : 'And ' + view.more + ' more problems.';
    list.append(li);
  }
  body.append(title, list);
  card.append(body);
  root.append(card);
  return true;
}
