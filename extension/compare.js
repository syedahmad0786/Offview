import './shared/privacy.js';
import { esc, fmtDate, fmtTimecode } from './core/format.js';
import { icon } from './ui/icons.js';
import { mountShell } from './ui/shell.js';

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const left = params.get('left'), right = params.get('right') !== left ? params.get('right') : null;
const path = (a, b) => 'compare.html?' + new URLSearchParams({ ...(a && { left: a }), ...(b && { right: b }) });
const viewer = id => 'viewer.html?session=' + encodeURIComponent(id);
const count = (n, label) => `${n.toLocaleString()} ${label}${n === 1 ? '' : 's'}`;
const duration = ms => ms >= 60000 ? fmtTimecode(ms) : ms > 0 && ms < 1000 ? `${ms} ms` : `${Number((ms / 1000).toFixed(2))} s`;
const change = { same: 'Same', changed: 'Changed', removed: 'Removed', added: 'Added' };
const kinds = { page: 'Site', file: 'File', search: 'Search', tool: 'Tool', skill: 'Skill' };
const batch = 60;
let worker, settings, result, next, timeout, generation = 0;

function runHtml(run, side) {
  const tag = `<span class="cmp-tag">${side}</span>`;
  if (!run) return `<div class="cmp-run">${tag}<div><h2>${side === 'A' ? 'Baseline' : 'Second run'}</h2>
    <p>${side === 'A' ? 'The original recording.' : 'The recording to compare against it.'}</p></div></div>`;
  const problems = run.problems == null ? (run.hidden ? 'Conversation hidden' : 'No problem data') : count(run.problems, 'problem');
  const href = side === 'A' ? path(null, right) : path(left, null);
  return `<section class="cmp-run" aria-label="Run ${side}">${tag}<div>
    <h2><a href="${viewer(run.id)}" target="_blank" rel="noopener">${esc(run.name)}</a></h2>
    <p>${esc(fmtDate(run.date))} · ${count(run.steps.length, 'step')} · ${problems}</p></div>
    <strong>${duration(run.duration)}</strong><a class="cmp-pick" aria-label="Change run ${side}" href="${esc(href)}">Change</a></section>`;
}

function stepHtml(run, step) {
  if (!step) return '<span class="cmp-missing" aria-label="No matching step">—</span>';
  const target = step.tabId != null ? `tab=${encodeURIComponent(step.tabId)}` : 'pane=trace';
  const details = [step.tool, step.target].filter(Boolean).map(esc).join(' · ');
  return `<a class="cmp-step" href="${viewer(run.id)}&amp;t=${step.t}&amp;${target}" target="_blank" rel="noopener">
    <time><span class="sr-only">Open run ${run === result.a ? 'A' : 'B'} in Studio at </span>${icon('play', 11)}${fmtTimecode(step.t)}</time>
    <span><b>${esc(step.title || step.tool || 'Recorded step')}</b>${details ? `<small>${details}</small>` : ''}</span>
    <span class="cmp-elapsed">${duration(step.duration)}</span></a>`;
}

function rowHtml(row) {
  const delta = row.b && row.a ? row.b.duration - row.a.duration : 0;
  return `<div class="cmp-row" data-change="${row.kind}">${stepHtml(result.a, row.a)}
    <span class="cmp-diff"><b>${change[row.kind]}</b>${delta ? `<small>${delta > 0 ? '+' : '−'}${duration(Math.abs(delta))}</small>` : ''}</span>
    ${stepHtml(result.b, row.b)}</div>`;
}

function showSteps(append = false) {
  const { a, b, diff } = result;
  const list = $('steps');
  if (!append) list.replaceChildren();
  const rows = $('differences')?.checked ? diff.rows.filter(r => r.kind !== 'same') : diff.rows;
  let more = false;
  if (diff.little) {
    for (const [i, run] of [a, b].entries()) {
      if (!append) list.insertAdjacentHTML('beforeend', `<div class="cmp-column"><h3>Run ${i ? 'B' : 'A'}</h3></div>`);
      const column = list.children[i];
      const start = column.children.length - 1;
      column.insertAdjacentHTML('beforeend', run.steps.slice(start, start + batch).map(s => stepHtml(run, s)).join(''));
      if (!append && !run.steps.length) column.insertAdjacentHTML('beforeend', '<p class="subtle">No visible steps recorded.</p>');
      if (run.steps.length > start + batch) more = true;
    }
  } else {
    const start = list.children.length;
    list.insertAdjacentHTML('beforeend', rows.slice(start, start + batch).map(rowHtml).join(''));
    if (!rows.length) list.innerHTML = '<p class="cmp-empty">All visible steps match.</p>';
    more = rows.length > start + batch;
  }
  $('moreSteps').hidden = !more;
}

function factHtml(f) {
  const state = f.a === f.b ? 'same' : !f.a ? 'added' : !f.b ? 'removed' : 'changed';
  const uses = n => n ? (f.kind === 'tool' || f.kind === 'skill' ? `${n}×` : 'Used') : '—';
  return `<div class="cmp-fact" data-change="${state}"><span>${kinds[f.kind]}</span><b>${esc(f.value)}</b>
    <span>A <strong>${uses(f.a)}</strong></span><span>B <strong>${uses(f.b)}</strong></span>
    <span class="cmp-diff">${change[state]}</span></div>`;
}

function replyHtml(run, side) {
  const empty = run.hidden ? 'Conversation text is hidden.' : 'No final reply recorded.';
  return `<div class="cmp-reply"><h3>Run ${side}</h3><p>${esc(run.reply || empty)}</p></div>`;
}

function comparisonHtml({ a, b, diff }) {
  const elapsed = b.duration - a.duration;
  const verdict = elapsed ? `Run B was ${duration(Math.abs(elapsed))} ${elapsed < 0 ? 'faster' : 'slower'}` : 'Both runs took the same time';
  const summary = Object.keys(change).map(kind => `${diff.rows.filter(r => r.kind === kind).length} ${kind}`).join(' · ');
  const changed = diff.facts.filter(f => f.a !== f.b), same = diff.facts.filter(f => f.a === f.b);
  return `<div class="cmp-overview"><strong>${diff.little ? 'Little in common' : verdict}</strong>
    <span>${diff.little ? 'Not enough matching steps to align these runs. Each list stays in recording order.' : summary}</span></div>
    <section class="cmp-section">
      <div class="cmp-subhead"><h2>Steps</h2>
        ${diff.little ? '' : '<label class="cmp-filter"><input id="differences" type="checkbox"> Only step changes</label>'}</div>
      <details class="cmp-rule"><summary>Matching rule: title, tool and target, in order</summary>
        <p><b>Same:</b> all three visible fields match, ignoring extra spaces. The target includes sources, skill and command. Repeats pair by occurrence. We keep the longest sequence of pairs in order.</p>
        <p><b>Changed:</b> two visible, nonempty fields match between those pairs. Other steps are <b>Removed</b> from A or <b>Added</b> in B.</p>
        <p><b>Little in common:</b> fewer than one third of the shorter run’s steps match exactly, or no match has a specific title or target beyond a generic label or mask.</p>
        <p>Timing doesn’t affect matches. Each step runs to the next step or the end, including waits. Totals include time before the first step. Tool times may be approximate.</p></details>
      ${a.hidden || b.hidden ? '<p class="cmp-note">Hidden conversations are left out. Only visible steps and sources are compared.</p>' : ''}
      <div id="steps" class="${diff.little ? 'cmp-split' : ''}"></div>
      <button id="moreSteps" class="btn" hidden>Show more steps</button>
    </section>
    <section class="cmp-section"><h2>Sources, tools &amp; skills</h2>
      ${changed.length ? changed.map(factHtml).join('') : '<p class="cmp-note">No differences in the recorded evidence.</p>'}
      ${same.length ? `<details class="cmp-common"><summary>${same.length} in both runs</summary>${same.map(factHtml).join('')}</details>` : ''}
    </section>
    <section class="cmp-section"><h2>Final replies</h2><div class="cmp-split">${replyHtml(a, 'A')}${replyHtml(b, 'B')}</div></section>`;
}

function fail() {
  worker?.terminate();
  $('runs').innerHTML = `<div class="empty-state" role="alert"><h2>Couldn’t open this comparison</h2>
    <p>A recording may still be saving, no longer available or missing the data needed to mask it.</p>
    <a class="btn" href="compare.html">Choose recordings</a></div>`;
  $('comparison').replaceChildren();
  $('picker').hidden = true;
}

function request(data, receive) {
  worker?.terminate();
  const job = worker = new Worker('core/compare-worker.js', { type: 'module' });
  job.onerror = () => { if (worker === job) fail(); };
  job.onmessage = e => {
    if (worker !== job) return;
    if (e.data.error) fail();
    else receive(e.data);
  };
  job.postMessage({ ...data, settings });
}

function pick(offset = 0) {
  const list = $('choices');
  if (!offset) list.replaceChildren();
  $('progress').textContent = 'Checking recordings…';
  $('more').hidden = true;
  request({ exclude: left || right, query: $('find').value.trim(), offset }, data => {
    if (data.choice) {
      const { id, name, date, count: n, duration: ms } = data.choice;
      const href = left ? path(left, id) : path(id, right);
      list.insertAdjacentHTML('beforeend', `<a class="cmp-choice" href="${esc(href)}">${icon('film', 17)}
        <b>${esc(name)}</b><span>${esc(fmtDate(date))}</span><span>${count(n, 'step')}</span>
        <time>${duration(ms)}</time>${icon('arrow-right', 16)}</a>`);
    } else {
      next = data.next;
      $('more').hidden = next == null;
      $('progress').textContent = data.unavailable ? 'Some recordings could not be checked.' :
        list.childElementCount ? '' : $('find').value.trim() ? 'No other saved recordings match. Try a different name or date.' :
          'No other recordings are ready. Save another recording, then try again.';
      worker.terminate();
    }
  });
}

async function load() {
  clearTimeout(timeout);
  const version = ++generation;
  worker?.terminate();
  worker = null;
  result = null;
  $('picker').hidden = $('swap').hidden = true;
  $('comparison').replaceChildren();
  $('choices').replaceChildren();
  $('runs').innerHTML = '<p class="cmp-empty">Opening recordings…</p>';
  try {
    const saved = await chrome.storage.local.get('abxSettings');
    if (version !== generation) return;
    settings = globalThis.ABX.privacy.withDefaults(saved.abxSettings);
    request({ left, right }, data => {
      worker.terminate();
      result = data;
      $('runs').innerHTML = runHtml(data.a, 'A') + runHtml(data.b, 'B');
      if (!data.diff) {
        $('picker').hidden = false;
        $('choose').textContent = left ? 'Choose run B' : 'Choose run A';
        pick();
        return;
      }
      $('swap').href = path(right, left);
      $('swap').hidden = false;
      $('comparison').innerHTML = comparisonHtml(data);
      $('differences')?.addEventListener('change', () => showSteps());
      $('moreSteps').onclick = () => showSteps(true);
      showSteps();
    });
  } catch { if (version === generation) fail(); }
}

mountShell();
$('glass').outerHTML = icon('search', 16);
$('swap').insertAdjacentHTML('afterbegin', icon('rotate-ccw', 15));
$('restart').hidden = !left && !right;
$('find').oninput = () => { clearTimeout(timeout); timeout = setTimeout(() => pick(), 120); };
$('more').onclick = () => pick(next);
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.abxSettings) load(); });
chrome.runtime.onMessage.addListener(msg => {
  if (msg?.cmd !== 'library.changed') return;
  if (!msg.id || msg.id === left || msg.id === right) load();
  else if (!$('picker').hidden) pick();
});
load();
