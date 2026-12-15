// The control panel's list of live agent recordings: one row per recording an agent started with a session key,
// with its health in words, a Stop button for the person, and for a keyed one a Share toggle: on, other agent tasks
// may record this recording's tabs too (a keyed recording's tabs are otherwise its own). Rows are built from the worker's
// { cmd: 'agents.live' } reply; a session key or caller key is never part of that reply and never reaches the page.
import { validHealth, renderHealthBlock } from './health-block.js';
import { fmtTime } from '../core/format.js';

const STATE_TEXT = { ok: 'Recording', degraded: 'Needs attention', failing: 'Not recording' };
const NAME_MAX = 40;

const two = (n) => String(n).padStart(2, '0');
const clock = (ms) => { const d = new Date(ms); return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds()); };

function agentName(raw) {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!name) return 'Agent';
  return name.length > NAME_MAX ? name.slice(0, NAME_MAX - 1) + '\u2026' : name;
}

// The rows to show, oldest first. Anything that is not a live recording with an id and a start time is dropped.
export function agentRows(reply, now) {
  const list = reply && !reply.error && Array.isArray(reply.recordings) ? reply.recordings : [];
  const at = Number.isFinite(now) ? now : Date.now();
  return list
    .filter((r) => r && typeof r.sessionId === 'string' && r.sessionId && Number.isFinite(r.startedAt))
    .sort((a, b) => a.startedAt - b.startedAt || (a.sessionId < b.sessionId ? -1 : 1))
    .map((r) => {
      const health = validHealth(r.health) && r.health.state !== 'stopped' ? r.health : null;
      const state = health ? health.state : 'ok';
      const tabs = Number.isInteger(r.tabs) && r.tabs >= 0 ? r.tabs : 0;
      // tabs that were already open when the agent started and that it claimed by id: the person should know
      const old = Number.isInteger(r.preexisting) && r.preexisting > 0 ? r.preexisting : 0;
      return {
        sessionId: r.sessionId,
        name: agentName(r.agent),
        meta: [tabs === 1 ? '1 tab' : tabs + ' tabs', fmtTime(Math.max(0, at - r.startedAt)), 'started ' + clock(r.startedAt)].join(' \u00b7 '),
        state,
        stateText: STATE_TEXT[state] || STATE_TEXT.ok,
        health: state === 'ok' ? null : health,
        keyed: r.keyed === true,
        shared: r.keyed === true && r.shared === true,
        warn: old ? 'Includes ' + (old === 1 ? '1 tab that was' : old + ' tabs that were') + ' open before this recording started' : '',
      };
    });
}

// root: the persistent list element. Rows are keyed by recording so a refresh never moves focus off a Stop button.
export function renderAgentRows(root, rows, { busy = new Set() } = {}) {
  if (!root) return 0;
  const keep = new Set(rows.map((r) => r.sessionId));
  for (const li of [...root.children]) if (!keep.has(li.dataset.id)) li.remove();
  rows.forEach((row, i) => {
    let li = [...root.children].find((x) => x.dataset.id === row.sessionId);
    if (!li) {
      li = document.createElement('li');
      li.className = 'pp-agent';
      li.dataset.id = row.sessionId;
      const head = document.createElement('div');
      head.className = 'pp-agent-head';
      const text = document.createElement('div');
      text.className = 'pp-agent-text';
      const name = document.createElement('b');
      name.className = 'pp-agent-name';
      const state = document.createElement('span');
      state.className = 'pp-agent-state';
      const meta = document.createElement('span');
      meta.className = 'pp-agent-meta';
      text.append(name, state, meta);
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'btn btn-sm pp-agent-stop';
      stop.dataset.stop = row.sessionId;
      stop.textContent = 'Stop';
      const watch = document.createElement('button');
      watch.type = 'button';
      watch.className = 'btn btn-sm pp-agent-watch';
      watch.dataset.watch = row.sessionId;
      watch.textContent = 'Watch live';
      watch.title = 'Open Studio in a background tab';
      const share = document.createElement('button');
      share.type = 'button';
      share.className = 'btn btn-sm btn-ghost pp-agent-access';
      share.dataset.share = row.sessionId;
      share.title = 'Let other agent tasks record this recording\u2019s tabs too';
      head.append(text, share, watch, stop);
      const warn = document.createElement('p');
      warn.className = 'pp-agent-warn';
      warn.hidden = true;
      const health = document.createElement('div');
      health.className = 'pp-health pp-agent-health';
      li.append(head, warn, health);
    }
    if (root.children[i] !== li) root.insertBefore(li, root.children[i] || null);
    li.dataset.state = row.state;
    li.querySelector('.pp-agent-name').textContent = row.name;
    li.querySelector('.pp-agent-state').textContent = row.stateText;
    li.querySelector('.pp-agent-meta').textContent = row.meta;
    const warn = li.querySelector('.pp-agent-warn');
    warn.textContent = row.warn || '';
    warn.hidden = !row.warn;
    const share = li.querySelector('.pp-agent-access');
    share.hidden = !row.keyed;
    share.textContent = row.shared ? 'Shared' : 'Share';
    share.setAttribute('aria-pressed', String(row.shared));
    share.disabled = busy.has(row.sessionId);
    share.setAttribute('aria-label', 'Let other agent tasks record the tabs of ' + row.name + ', ' + row.meta.split(' \u00b7 ').pop());
    const stop = li.querySelector('.pp-agent-stop');
    li.querySelector('.pp-agent-watch').setAttribute('aria-label', 'Watch live: ' + row.name + ', ' + row.meta.split(' \u00b7 ').pop());
    stop.disabled = busy.has(row.sessionId);
    stop.setAttribute('aria-label', 'Stop the recording by ' + row.name + ', ' + row.meta.split(' \u00b7 ').pop());
    renderHealthBlock(li.querySelector('.pp-agent-health'), row.health);
  });
  return rows.length;
}
