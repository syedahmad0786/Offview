import { agentTrace, sourceLabel } from './core/agent-trace.js';
import { traceMeasure } from './core/trace-time.js';
import { changeStats, changeTitle } from './core/code-changes.js';
import { problemRule, problemTypes, traceProblems } from './core/trace-problems.js';
import { asideSpans, hidePaths } from './core/aside-display.js';
import { fmtTime, fmtTimecode } from './core/format.js';
import { upperBound } from './core/session.js';
import { icon } from './ui/icons.js';

export function traceView({ agentTrace, traceMeasure, sourceLabel, changeStats, changeTitle, problemRule, problemTypes, traceProblems, asideSpans, hidePaths, fmtTime, fmtTimecode, upperBound, icon }) {
  const symbol = { page: 'globe', file: 'file-text', search: 'search', tools: 'cpu', skills: 'layers' };
  const batch = 40;

  return class TracePanel {
    constructor(el, text, seek, onAgent) {
      this.el = el;
      this.text = text;
      this.seek = seek;
      this.onAgent = onAgent;
      this.view = 'activity';
      this.limit = batch;
      el.onclick = e => this.click(e.target.closest('button'));
      el.onchange = e => {
        if (!e.target.matches('[data-agent-filter]')) return;
        this.onAgent(Number(e.target.value));
        this.el.querySelector('[data-agent-filter]')?.focus({ preventScroll: true });
      };
    }

    setModel(model) {
      this.model = model;
      this.allFlags = traceProblems(model);
      this.allEdits = model.chat.flatMap(({ ts, change, actor }, codeIndex) => change ? [{ ts, change, codeIndex, agentId: actor?.id ?? 1 }] : []);
      this.selectAgent(this.agentId || 0);
    }

    selectAgent(id) {
      this.agentId = id;
      const matches = row => row.agentId === id;
      this.flags = id ? this.allFlags.filter(matches) : this.allFlags;
      this.edits = id ? this.allEdits.filter(matches) : this.allEdits;
      this.limit = batch;
      this.filter = null;
      if (!this.edits.length && this.view === 'changes') this.view = 'activity';
      this.edit = -1;
      this.selectedStep = -1;
      this.selected = -1;
      this.data = null;
      this.el.replaceChildren();
      if (!this.el.hidden) this.show();
    }

    setTime(ts) {
      this.ts = ts;
      if (this.el.hidden || !this.data) return;
      const changes = this.view === 'changes', problems = this.view === 'problems';
      const rows = changes ? this.edits : problems ? this.flags : this.data.steps;
      const selected = changes ? this.edit : problems ? this.selected : this.selectedStep;
      const index = rows[selected]?.ts === ts ? selected : upperBound(rows, ts) - 1;
      if (index === this.current) return;
      this.current = index;
      this.el.querySelector('[aria-current]')?.removeAttribute('aria-current');
      this.el.querySelector(`[data-${changes ? 'change' : problems ? 'problem' : 'step'}="${index}"]`)?.setAttribute('aria-current', 'time');
    }

    time(ts) { return (this.data?.lanes ? fmtTimecode : fmtTime)(ts - this.model.start); }

    name(id) { return this.data.lanes?.find(l => l.id === id)?.name; }

    agentLabel(id) {
      return this.data.lanes && !this.agentId && id ? `<small class="tr-speaker">${this.name(id)}</small>` : '';
    }

    agents() {
      const { lanes } = this.data;
      if (!lanes || !this.onAgent) return '';
      const lane = lanes.find(l => l.id === this.agentId);
      return `<div class="tr-agents">${icon('list-tree', 16)}
        <select aria-label="Filter chat and trace by agent" data-agent-filter>
          <option value="0">All agents (${lanes.length})</option>
          ${lanes.map(l => `<option value="${l.id}"${l === lane ? ' selected' : ''}>${l.name}</option>`).join('')}
        </select>
        ${lane?.step ? `<button type="button" data-start="${lane.id}">From step ${lane.step}</button>` : ''}</div>`;
    }

    show() {
      this.data ??= agentTrace(this.model, null, this.agentId);
      if (!this.data) {
        this.el.innerHTML = '<p class="ins-lead">Conversation text is hidden. Show it in the conversation pane to see the trace.</p>';
        return;
      }
      const { steps, sources, time } = this.data;
      const map = this.view === 'map';
      const nav = [['activity', 'Activity'], ['sources', `Sources ${sources.length}`], ['tools', 'Tools & skills']];
      if (this.edits.length) nav.splice(1, 0, ['changes', `Changes ${this.edits.length}`]);
      this.el.innerHTML = `<div class="steps-head"><h2>Agent trace</h2><div class="grow"></div>
        <button type="button" class="btn btn-sm tr-count" data-view="problems" aria-pressed="${this.view === 'problems'}">${icon('triangle-alert', 14)} Problems <b>${this.flags.length}</b></button>
        <button type="button" class="btn btn-sm" data-view="${map ? 'activity' : 'map'}" aria-pressed="${map}">${icon(map ? 'list' : 'list-tree')} ${map ? 'List' : 'Map'}</button></div>
        ${this.agents()}
        <div class="seg seg-sm tr-nav" role="group" aria-label="Trace view">${nav.map(([view, title]) =>
          `<button type="button" data-view="${view}" aria-pressed="${this.view === view}">${title}</button>`).join('')}</div>
        ${this.view === 'problems' ? this.problemHeader() : ''}
        <div class="tr-body">${this[map ? 'map' : this.view]()}</div>
        <button type="button" class="tr-foot" data-view="usage" aria-pressed="${this.view === 'usage'}">
          ${icon('timer', 15)} <b>${time.tokens == null ? 'Time' : 'Time & tokens'}</b>
          <span>${traceMeasure(time.ms)}${time.tokens == null ? '' : ' · ' + traceMeasure(time.tokens, 'tokens')}</span>
          ${icon('chevron-right', 14)}</button>`;
      if (map) for (const branch of this.el.querySelectorAll('.tr-branch')) {
        branch.ontoggle = () => {
          const list = branch.querySelector('ol');
          if (!branch.open || list.childElementCount) return;
          list.innerHTML = steps.slice(Number(branch.dataset.from), Number(branch.dataset.to)).map(s => this.entry(s)).join('');
          this.current = null;
          this.setTime(this.ts);
        };
      }
      this.current = null;
      this.setTime(this.ts);
    }

    click(button) {
      if (!button) return;
      const { view, step, at, filter, item, more, problem, nextProblem, change, agent, start } = button.dataset;
      if (agent || start) {
        const lane = this.data.lanes.find(l => l.id === Number(agent || start));
        this.view = 'activity';
        this.onAgent(start ? lane.parentId : lane.id);
        const row = start && this.data.steps.find(s => s.launched === lane.id);
        if (row) this.selectedStep = row.index;
        if (row && row.index >= this.limit) { this.limit = row.index + batch; this.show(); }
        this.seek(row || { ts: lane.first ?? lane.start ?? this.model.start });
        const target = row ? `[data-step="${row.index}"]` : '[data-agent-filter]';
        this.el.querySelector(target)?.focus();
        return;
      }
      if (change != null) return this.jumpChange(Number(change));
      if (problem != null) return this.jumpProblem(Number(problem));
      if (nextProblem != null) {
        const i = this.flags[this.selected]?.ts === this.ts ? this.selected + 1 : upperBound(this.flags, this.ts);
        return this.jumpProblem(i % this.flags.length);
      }
      if (step != null) {
        this.selectedStep = Number(step);
        const row = this.data.steps[this.selectedStep];
        this.edit = this.edits.findIndex(m => m.codeIndex === row.codeIndex);
        return this.seek(row);
      }
      if (at != null) return this.seek({ ts: Number(at) });
      if (!filter && !view && more == null) return;
      const scroll = this.el.querySelector('.tr-body').scrollTop;
      if (more != null) this.limit += batch;
      else {
        this.filter = filter ? { kind: filter, name: this.data[filter][Number(item)].name } : null;
        this.limit = batch;
        this.view = view || 'activity';
      }
      this.show();
      if (more != null) this.el.querySelector('.tr-body').scrollTop = scroll;
      else this.el.querySelector(filter ? '.tr-clear' : '[data-view][aria-pressed="true"]')?.focus({ preventScroll: true });
    }

    jumpChange(i) {
      if (!this.edits[i]) return;
      this.edit = i;
      this.selectedStep = this.data.steps.findIndex(s => s.codeIndex === this.edits[i].codeIndex);
      this.seek(this.edits[i]);
      this.el.querySelector(`[data-change="${i}"]`)?.scrollIntoView({ block: 'nearest' });
    }

    changes() {
      return `<ol class="tr-flow">${this.edits.map(({ change, ts, agentId }, i) => {
        const { added, removed } = changeStats(change);
        return `<li><button type="button" class="tr-step" data-change="${i}">
          <span class="tr-node">${icon('file-text', 14)}</span>
          <span>${this.agentLabel(agentId)}<b>${this.text(change.file)}</b><small>${changeTitle(change)}${change.hidden ? '' : ` · −${removed} +${added}`}</small></span>
          <time>${fmtTimecode(ts - this.model.start)}</time>
        </button></li>`;
      }).join('')}</ol>`;
    }

    jumpProblem(i) {
      const marker = this.flags[i];
      if (!marker) return;
      this.selected = i;
      if (this.view !== 'problems' || i >= this.limit) {
        this.view = 'problems';
        this.limit = Math.max(this.limit, i + batch);
        this.show();
        this.el.querySelector('[data-next-problem]')?.focus({ preventScroll: true });
      }
      this.seek(marker);
      this.el.querySelector(`[data-problem="${i}"]`)?.scrollIntoView({ block: 'nearest' });
    }

    problemHeader() {
      const counts = new Map();
      for (const p of this.flags) counts.set(p.kind, (counts.get(p.kind) || 0) + 1);
      return `<div class="tr-problem-head">
        <details><summary>How flags work</summary>
          ${Object.values(problemTypes).map(p => `<p><b>${p.label}</b> · ${p.rule}</p>`).join('')}
          <p>Matching uses recorded action names, sources or commands, or the same click on the same tab. Different steps, output and replies break a loop. Gaps are not proof of a hang.</p>
        </details>
        <button type="button" class="btn btn-sm" data-next-problem ${this.flags.length ? '' : 'disabled'}>Next problem ${icon('arrow-right', 14)}</button>
        ${counts.size ? `<div class="tr-totals">${[...counts].map(([kind, n]) => `<span>${problemTypes[kind].label} <b>${n}</b></span>`).join('')}</div>` : ''}
      </div>`;
    }

    problems() {
      if (!this.flags.length) return `<p class="ins-lead">No problems matched the rules ${this.agentId ? 'for this agent' : 'in this recording'}.</p>`;
      return `<ol class="tr-flow">${this.flags.slice(0, this.limit).map((p, i) => `<li>
        <button type="button" class="tr-step tr-problem" data-problem="${i}">
          <span class="tr-node">${icon(problemTypes[p.kind].icon, 14)}</span>
          <span>${this.agentLabel(p.agentId)}<b>${problemTypes[p.kind].label}</b>${p.title ? `<span>${this.text(hidePaths(p.title))}</span>` : ''}<small>${problemRule(p)}</small></span>
          <time>${fmtTimecode(p.ts - this.model.start)}</time>
        </button></li>`).join('')}</ol>
        ${this.flags.length > this.limit ? `<button type="button" class="btn btn-sm" data-more>Show more (${this.flags.length - this.limit} left)</button>` : ''}`;
    }

    measure(s) {
      const u = s.usage || {};
      const duration = s.afterMs ? `${traceMeasure(s.afterMs)} after Stop` :
        `${traceMeasure(s.durationMs)} ${u.elapsedMs == null ? 'span' : 'tool'}`;
      const fields = [duration];
      if (u.responseMs != null) fields.push(`${traceMeasure(u.responseMs)} response`);
      if (u.tokens != null) fields.push(traceMeasure(u.tokens, 'tokens'));
      if (u.costUSD != null) fields.push(traceMeasure(u.costUSD, 'usd'));
      if (u.shared) fields.push('Shared response');
      if (u.model) fields.push(this.text(u.model));
      return `<small class="tr-measure">${fields.join(' · ')}</small>`;
    }

    usage() {
      const { time, steps } = this.data;
      const bar = ({ first, ms, tokens }, name) => {
        const tag = first == null ? 'div' : `button type="button" data-step="${first}"`;
        return `<${tag} class="tr-meter"><span>${name}</span>
          <span>${tokens == null ? '' : traceMeasure(tokens, 'tokens')}</span><b>${traceMeasure(ms)}</b>
          <span class="progress"><i style="width:${time.ms ? ms * 100 / time.ms : 0}%"></i></span></${first == null ? 'div' : 'button'}>`;
      };
      const gap = time.gapMs ? bar({ ms: time.gapMs }, 'Between steps') : '';
      const groups = time.groups.map(g => {
        const s = steps[g.first], first = s.number ?? g.first + 1, last = steps[g.last].number ?? g.last + 1;
        if (g.last !== g.first) return bar(g, `Steps ${first}–${last}`);
        if (s.reply && time.agents) return bar(g, `${this.name(s.agentId)} reply`);
        return bar(g, s.usage?.boundary || s.reply ? this.text(s.title) : `Step ${first}`);
      });
      const selected = this.data.lanes && this.agentId && this.name(this.agentId);
      return `<div class="tr-breakdown"><h3>Where the time went</h3>
        <div class="tr-numbers"><span><b>${traceMeasure(time.ms)}</b>${selected ? `${selected} share` : 'Recorded'}</span>
          ${time.tokens == null ? '' : `<span><b>${time.tokens.toLocaleString('en-US')}</b>Logged tokens</span>`}
          ${time.costUSD == null ? '' : `<span><b>${traceMeasure(time.costUSD, 'usd')}</b>Reported cost</span>`}</div>
        ${time.models.length ? `<p>${time.models.map(this.text).join(' · ')}</p>` : ''}
        <p>${time.counted ? `Tokens logged on ${time.counted} of ${steps.length} steps.` : 'No token counts logged.'}
          ${time.costUSD == null ? 'Cost unavailable.' : ''}
          ${time.replyAfterMs ? `Reply ${traceMeasure(time.replyAfterMs)} after Stop.` : ''}</p>
        ${time.agents ? `<section><h3>By agent</h3>${time.agents.map(a => bar(a, a.name)).join('')}${gap}</section>` : ''}
        <section><h3>By step group</h3>${groups.join('')}${gap}</section>
        <section><h3>By tool</h3>${time.tools.map(t => bar(t, this.text(t.name))).join('')}${gap}</section>
        <p>Without a tool duration, a span runs to the next step or Stop${time.agents || selected ? ', ending at a subagent’s final reply' : ''}. Overlaps count once,
          ${time.agents || selected ? 'on the deepest subagent first, then the earlier step.' : 'on the earlier step.'} Time after Stop is excluded.</p>
        ${steps.some(s => s.usage?.shared) ? '<p>Shared responses are counted once, on the first recorded call.</p>' : ''}</div>`;
    }

    entry(s) {
      const meta = [...(s.tools || []).map(t => t.name), s.skill].filter(name => name && s.title !== 'Used ' + name);
      const reason = s.reason && `<details class="tr-why">
        <summary>Reason given by agent${s.reason.hidden ? ' · Hidden in chat' : ''}</summary>
        <blockquote>${this.text(hidePaths(s.reason.text))}</blockquote></details>`;
      const branch = s.launched && this.onAgent ? `<button type="button" class="tr-child" data-agent="${s.launched}" aria-label="Open ${this.name(s.launched)} chat and trace">${icon('list-tree', 14)} View chat and trace ${icon('arrow-right', 14)}</button>` : '';
      return `<li><button type="button" class="tr-step" data-step="${s.index}">
        <span class="tr-node">${s.number ?? s.index + 1}</span>
        <span>${this.agentLabel(s.agentId)}<b>${this.text(hidePaths(s.title))}</b>${meta.length && !branch ? `<small>${meta.map(this.text).join(' · ')}</small>` : ''}
        ${s.codeIndex == null ? '' : `<small>${icon('file-text', 12)} ${this.text(this.model.chat[s.codeIndex].change.file)}</small>`}
        ${s.sources.map(src => `<small>${icon(symbol[src.kind], 12)} ${this.text(sourceLabel(src))}</small>`).join('')}${this.measure(s)}</span>
        <time>${this.time(s.ts)}</time></button>${branch}${reason || ''}</li>`;
    }

    activity() {
      const f = this.filter;
      const list = this.data.steps.filter(s => !f || (f.kind === 'skills' ? s.skill === f.name : s.tools?.some(t => t.name === f.name)));
      if (this.model.live) list.reverse();
      const chip = f ? `<button class="tr-clear" type="button" data-view="activity">Clear ${this.text(f.name)} filter ${icon('x', 14)}</button>` : '';
      return chip + (list.length ? `<ol class="tr-flow">${list.slice(0, this.limit).map(s => this.entry(s)).join('')}</ol>
        ${list.length > this.limit ? `<button type="button" class="btn btn-sm" data-more>Show more (${list.length - this.limit} left)</button>` : ''}` :
        '<p class="ins-lead">No actions were recorded for this view.</p>');
    }

    sources() {
      const { groups, steps } = this.data;
      if (!groups.length) return '<p class="ins-lead">No page visits, file reads or searches were recorded.</p>';
      return groups.map(group => `<section><h3>${icon(symbol[group.kind])} ${this.text(group.name)}</h3>${group.items.map(source => {
        const [first, ...rest] = source.uses;
        const stepLabel = i => `Step ${steps[i].number ?? i + 1}` + (!this.agentId && steps[i].agentId ? ` · ${this.name(steps[i].agentId)}` : '');
        const jump = i => `<button type="button" data-step="${i}">${stepLabel(i)} · ${this.time(steps[i].ts)}</button>`;
        return `<div class="tr-source"><button type="button" class="tr-row" data-step="${first}">
          <span><b>${this.text(sourceLabel(source))}</b><small>${stepLabel(first)}${source.cited ? ' · Linked in reply' : ''}</small></span>
          <time>${this.time(steps[first].ts)}</time></button>
          ${rest.length ? `<details><summary>${rest.length} more use${rest.length === 1 ? '' : 's'}</summary>${rest.map(jump).join('')}</details>` : ''}</div>`;
      }).join('')}</section>`).join('');
    }

    tools() {
      return [['tools', 'Tools'], ['skills', 'Skills']].map(([key, title]) =>
        `<section><h3>${icon(symbol[key])} ${title}</h3>${this.data[key].map(({ name, count, first }, i) =>
          `<button type="button" class="tr-row" data-filter="${key}" data-item="${i}">
            <span><b>${this.text(name)}</b><small>First used at ${this.time(first)}</small></span>
            <strong>${count}×</strong>${icon('chevron-right', 15)}</button>`).join('') ||
            `<p class="ins-lead">No ${title.toLowerCase()} recorded.</p>`}</section>`).join('');
    }

    map() {
      if (this.data.lanes && this.onAgent) {
        const { lanes, steps, replies, time } = this.agentId ? agentTrace(this.model) : this.data;
        return `<ol class="tr-tree">${lanes.map(lane => {
          const actions = steps.filter(s => s.agentId === lane.id);
          const measured = time.agents?.find(a => a.id === lane.id);
          const reply = replies.findLast(m => (m.actor?.id ?? 1) === lane.id);
          const start = lane.start ?? lane.first;
          const times = start == null ? '' : this.time(start) + (lane.last > start ? `–${this.time(lane.last)}` : '');
          return `<li style="--depth:${Math.min(4, lane.depth)}" ${lane.depth ? 'class="tr-descendant"' : ''}>
            ${lane.step ? `<button class="tr-link" type="button" data-start="${lane.id}">${this.name(lane.parentId)} · Step ${lane.step}</button>` : ''}
            <button class="tr-row" type="button" data-agent="${lane.id}" aria-pressed="${this.agentId === lane.id}">
              <span><b>${lane.name}</b><small>${actions.length} step${actions.length === 1 ? '' : 's'} · ${times}</small>
              ${measured ? `<small>${traceMeasure(measured.ms)} share${measured.tokens == null ? '' : ' · ' + traceMeasure(measured.tokens, 'tokens')}</small>` : ''}
              ${reply ? `<span class="tr-answer">${this.text(hidePaths(reply.text))}</span>` : ''}</span>${icon('arrow-right', 15)}
            </button></li>`;
        }).join('')}</ol>`;
      }
      const { requests, steps, replies } = this.data;
      const stream = [...requests, ...steps, ...replies].sort((a, b) => a.ts - b.ts);
      const nodes = [];
      for (const item of stream) {
        const last = nodes.at(-1);
        if (item.index == null) nodes.push(item);
        else if (Array.isArray(last) && last[0].group === item.group) last.push(item);
        else nodes.push([item]);
      }
      return `<div class="tr-map">${nodes.map(group => {
        if (!Array.isArray(group)) return `<div class="tr-turn"><button type="button" data-at="${group.ts}">
          <strong>${group.role === 'person' ? 'Request' : 'Reply'}</strong><time>${this.time(group.ts)}</time></button>
          <p>${asideSpans(group).map(span => span.style === 'strong' ? `<strong>${this.text(span.text)}</strong>` : this.text(span.text)).join('')}</p>${(group.sources || []).map(s =>
            `<button type="button" data-step="${s.step}">${icon('link', 14)} ${this.text(sourceLabel(s))}</button>`).join('')}</div>`;
        const first = group[0], last = group.at(-1);
        const summary = [
          ['source', new Set(group.flatMap(s => s.sources.map(src => `${src.kind}:${src.value}`))).size],
          ['tool', new Set(group.flatMap(s => (s.tools || []).map(t => t.name))).size],
          ['skill', new Set(group.map(s => s.skill).filter(Boolean)).size],
        ].filter(([, n]) => n).map(([label, n]) => `${n} ${label}${n > 1 ? 's' : ''}`).join(' · ');
        return `<details class="tr-branch" data-from="${first.index}" data-to="${last.index + 1}">
          <summary>${group.length === 1 ? `Step ${first.index + 1}` : `Steps ${first.index + 1}–${last.index + 1}`}
          <time>${this.time(first.ts)}${first === last ? '' : `–${this.time(last.ts)}`}</time>
          ${summary ? `<small>${icon('list-tree', 14)} ${summary}</small>` : ''}</summary>
          <ol class="tr-flow"></ol></details>`;
      }).join('')}</div>`;
    }
  };
}

export const TracePanel = traceView({ agentTrace, traceMeasure, sourceLabel, changeStats, changeTitle, problemRule, problemTypes, traceProblems, asideSpans, hidePaths, fmtTime, fmtTimecode, upperBound, icon });
