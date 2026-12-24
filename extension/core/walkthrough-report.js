import { actorName } from './agent-lanes.js';
import { codingRow, studioOnly, taskRow } from './conversation.js';
import { fmtTime } from './format.js';

export const reportTime = ms => `${fmtTime(ms)}.${String(ms % 1000).padStart(3, '0')}`;
const range = (a, b) => `${reportTime(a)}–${reportTime(b)}`;
const clock = (report, ts) => Math.max(0, Math.round(ts - report.start));
const key = (lane, kind, t) => `${lane}:${kind}:${t}`;

export function reportSteps(report) {
  const times = new Map();
  for (const s of report.map.steps) {
    const id = key(s.lane, s.kind, s.t);
    if (!times.has(id)) times.set(id, new Set());
    times.get(id).add(s.outMs);
  }
  return s => {
    const t = clock(report, s.ts), lane = !s.whole && report.laneOf.get(s.tabId);
    const source = s.kind === 'note' ? 'Agent note' : s.kind === 'marker' ? 'Marker' : s.kind === 'visit' ? 'Tab' : 'Browser';
    const tags = [`R ${t} ms`, source];
    if (lane) tags.push(`lane ${lane}`);
    const matches = times.get(key(lane, s.kind, t));
    if (matches) for (const out of matches) tags.push(`V ${out} ms`);
    else if (source === 'Browser') tags.push('no mapped video step');
    return tags.join(' · ');
  };
}

export function reportMessages(model, report) {
  const messages = [], calls = new Map(), tools = new Map();
  const end = report.start + report.durationMs;
  const chat = (model.chat || []).filter(m => !studioOnly(m));
  const linked = chat.some(m => taskRow(m) && !m.actor);
  const primary = m => !m.actor && (!linked || taskRow(m) && m.task === 1);
  const request = chat.find(m => primary(m) && m.role === 'person');
  const answer = chat.findLast(m => primary(m) && m.role === 'agent' && m.intent === 'result' &&
    !m.inferred && m.ts <= model.session.endedAt);
  for (const m of chat) {
    const origin = taskRow(m) ? `Linked ${m.src === 'aside' ? 'Aside' : m.src === 'claude' ? 'Claude Code' : 'Codex'}` :
      m.src === 'post' ? 'Supplied message' : 'Imported message';
    const kind = m.role === 'person' ? (m === request ? 'Asked' : 'Person') : m.inferred ? 'Agent reply' :
      ({ plan: 'Plan', result: 'Result', action: 'Action', question: 'Question', output: 'Output', command: 'Command' })[m.intent] || 'Agent reply';
    const label = m.actor ? `${actorName(m.actor.id)} · ${kind}` : taskRow(m) && m.task !== 1 ? `Task ${m.task} · ${kind}` : kind;
    const source = [origin, m === answer && 'last explicit result before Stop', m.ts > model.session.endedAt && 'after Stop'].filter(Boolean).join(' · ');
    messages.push({ ts: m.ts, label, source, text: !codingRow(m) && m.intent === 'command' ? '[command omitted]' : m.text, message: m });
  }
  let sequence = 0;
  for (const m of model.session.chatHidden ? [] : model.traceRows || []) {
    const f = m.trace;
    if (!f || !taskRow(m) || m.role !== 'agent' || m.ts < report.start || m.ts > end ||
        m.intent === 'thinking' || m.intent === 'checklist' || f.usage?.boundary) continue;
    const id = f.call && `${m.src}:${m.task}:${f.call}`;
    const source = m.actor ? `Trace · ${actorName(m.actor.id)}` : 'Trace';
    if (f.tool) {
      const name = `Tool ${++sequence}`;
      messages.push({ ts: m.ts, label: name, source, text: f.tool });
      if (!tools.has(f.tool)) tools.set(f.tool, { name: f.tool, count: 0, first: m.ts });
      tools.get(f.tool).count++;
      if (id) calls.set(id, calls.has(id) ? null : name);
    }
    if (f.outcome || f.succeeded) {
      messages.push({ ts: m.ts, label: `${calls.get(id) || 'Unmatched tool'} outcome`, source, text: f.outcome || 'success' });
    }
  }
  const missing = [];
  if (model.session.chatHidden) missing.push('Conversation hidden. Tool evidence withheld.');
  else {
    if (!request) missing.push('Task request unavailable.');
    if (!answer) missing.push('No explicit main-agent result before Stop.');
    if (!tools.size) missing.push('No structured tool calls recorded.');
    if (report.chatInVideo === false) missing.push('Conversation disabled in video.');
  }
  return { messages: messages.sort((a, b) => a.ts - b.ts), missing, tools: [...tools.values()] };
}

export function cardAnchors(compiled, story) {
  const messages = new Map(story.messages?.map(m => [m.id, m.t]));
  return compiled.items.filter(it => it.kind === 'card').map(it => {
    const shot = story.shots[it.seg];
    const note = it.role === 'title' ? story.titleNote : shot?.note;
    if (note != null) return `note · R ${note} ms`;
    const t = it.asideAt ?? messages.get(shot?.message);
    return t != null ? `conversation · R ${t} ms` : '';
  });
}

export const NO_EXCEPTIONS = 'No capture gaps, missing frames or held frames reported by the renderer. This checks rendered sources only.';
export const GAVE_WAY = 'Rebuilt page for a real picture that could not be had';
export const footageLine = (label, e) => `- ${label}${e.reason === 'loading' ? ' while loading' : ''} · lane ${e.lane} · V ${range(e.outFromMs, e.outToMs)} · R sample ${reportTime(e.srcMs)}`;

export function videoMap(map, render, { video, sidecar, partial, anchors }) {
  const plain = map.presentation === 'plain';
  const lines = ['## Video map', '',
    `Original export: \`${video}\` · ${reportTime(render.durationMs)} · ${render.frames} frames.` +
      (sidecar ? ` Timing data: \`${sidecar}\` (${plain ? 'steps, notes, messages, clips and exceptions' : 'steps, clips, cards, captions and omissions'}).` : ' No separate timing file.'),
    '', plain ? 'Plain · protected pages at 1×, one tab at a time. R = recording time. V = video time. Notes and conversation are in this report, not on screen. Mapped times are seek points, not proof of what was visible.' :
      'R = recording time. V = video time. The cut can skip, repeat or speed up footage and add cards. Mapped times are seek points, not proof of what was visible. Check exceptions below.', ''];
  if (partial) lines.push('**Partial walkthrough.** The video covers only part of the task.', '');
  const spans = [
    ...map.clips.map(c => ({ ...c, label: `lane ${c.lane} · R ${range(c.srcFromMs, c.srcToMs)} · ${c.speed}×` })),
    ...map.cards.map((c, i) => ({ ...c, label: `card ${i + 1}${anchors?.[i] ? ` · ${anchors[i]}` : ''}` })),
  ];
  for (const s of spans.sort((a, b) => a.outFromMs - b.outFromMs)) lines.push(`- V ${range(s.outFromMs, s.outToMs)} · ${s.label}`);
  lines.push('', '### Footage exceptions', '');
  for (const r of map.unfinishedReloads || []) lines.push(`- Reload without a saved page before Stop · lane ${r.lane} · R ${reportTime(r.t)} · not shown`);
  for (const g of map.gaps || []) lines.push(`- Recording gap · lane ${g.lane} · R ${range(g.fromMs, g.toMs)}`);
  for (const [label, entries] of [['Missing', render.omitted], ['Held frame', render.held], [GAVE_WAY, render.gaveWay]]) {
    for (const e of entries || []) lines.push(footageLine(label, e));
  }
  for (const e of render.obscured || []) lines.push(`- Text obscured by privacy masks · lane ${e.lane} · V ${reportTime(e.outMs)}`);
  if (!map.unfinishedReloads?.length && !map.gaps?.length && !render.omitted?.length && !render.held?.length && !render.obscured?.length) lines.push(NO_EXCEPTIONS);
  return lines.join('\n') + '\n';
}
