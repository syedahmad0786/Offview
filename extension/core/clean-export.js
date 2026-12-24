// Clean export: one video per lane (the chat, each page tab and each window or screen lane), every lane on its own clock from
// its first recorded picture to its end, at 1x, with no cuts to other lanes and nothing added on top. Pure.
import { hideHome } from './aside-display.js';
import { EV } from './session.js';
import { chatHidden, studioOnly } from './conversation.js';
import { actorId, actorName } from './agent-lanes.js';
import { chatLane, chatReport, hiddenChatTab } from './chat-lane.js';
import { terminalLabel, terminalLanes, terminalTab } from './terminal.js';
import { pictureSpans } from './tab-video.js';
import { taskLanes } from './task-lanes.js';
import { stillSpans } from './export-index.js';
import { partSpans } from './task-waits.js';
import { CLOSING_HOLD_MS } from './recording-end.js';

const chatWasHidden = ({ session, said, chat }) => chatHidden(session) && (hiddenChatTab(session) != null || !!(said || chat)?.length);
export const firstPage = t => t.spans?.[0]?.firstFull ?? t.events?.find(e => e.type === EV.FullSnapshot)?.timestamp ?? t.start;

// The lanes a clean export makes files of, in Studio's lane order. A lane with nothing to show is listed with the
// reason it has no file; hidden and removed lanes are left out without blocking the others.
// tabVideo: whether a tab's own video may be shown. It cannot be blurred, so an export with blur on leaves it out. A tab
// has one file, start to end: its own video (real: the lane that holds it) and, where there is none, its rebuilt page.
// marked: tabs whose own video would show what the person hid by hand.
export function cleanLanes(model, { hidden = [], screens = true, chat = true, tabVideo = true, marked = [], tasks = false } = {}) {
  const { session } = model;
  const stop = Math.min(Math.max(session.endedAt ?? model.end, model.heldTo ?? 0), session.trim?.to ?? Infinity);
  const begin = Math.max(model.start, session.trim?.from ?? 0);
  const left = new Set(hidden);
  const lanes = [], skipped = [];
  // The chat is lane 0. While its page waits for the closing reply the work has already ended (stoppedAt).
  const talk = chatLane(model), workStop = Math.min(stop, session.chatSource?.stoppedAt ?? Infinity);
  if (chatWasHidden(model)) skipped.push({ tabId: hiddenChatTab(session) ?? 0, kind: 'chat', reason: 'conversation-hidden' });
  else if (talk && (!chat || left.has(talk.tabId))) skipped.push({ tabId: talk.tabId, kind: 'chat', reason: chat ? 'hidden' : 'chat-left-out' });
  else if (talk?.picture === 'rendering') {
    const last = model.said?.at(-1)?.ts ?? model.chat.at(-1).ts;
    const from = Math.max(Math.min(model.start, (model.said || model.chat)[0].ts), session.trim?.from ?? 0);
    const to = Math.min(Math.max(stop, last + CLOSING_HOLD_MS), session.trim?.to ?? Infinity);
    if (to - from >= 100) lanes.push({ tabId: talk.tabId, kind: 'chat', picture: 'rendering', from, to });
  }
  // a page that cannot be rebuilt at all still has its video
  const withVideo = (t, isChat) => {
    if (t.emptyReplay) return;
    const from = Math.max(begin, t.screen.firstFrameAt || t.start), to = Math.min(isChat ? stop : workStop, t.end);
    let lane = lanes.find(l => l.tabId === t.of);
    if (!lane) {
      if (!(to - from >= 100)) return;
      const at = skipped.findIndex(l => l.tabId === t.of);
      if (at >= 0) skipped.splice(at, 1);
      lane = { tabId: t.of, kind: 'page', from, to };
      if (isChat) lanes.unshift(Object.assign(lane, { kind: 'chat', picture: 'page' })); else lanes.push(lane);
    }
    Object.assign(lane, { real: t.tabId, from: Math.min(lane.from, from) });
  };
  for (const t of model.tabs) {
    const isChat = talk != null && talk.tabId === (t.of ?? t.tabId);
    if (isChat && (!chat || left.has(talk.tabId))) continue;
    const kind = t.kind === 'screen' ? 'window' : 'page';
    const own = t.of == null ? { tabId: t.tabId, kind } : { tabId: t.of, kind: 'tab-video' };
    if (left.has(t.tabId) || left.has(t.of)) { skipped.push({ ...own, reason: 'hidden' }); continue; }
    if (t.of != null && !tabVideo) { skipped.push({ ...own, reason: 'not-blurred' }); continue; }
    if (marked.includes(t.of)) { skipped.push({ ...own, reason: 'hidden-by-hand' }); continue; }
    if (t.of != null) { withVideo(t, isChat); continue; }
    if (kind === 'window' && !screens) { skipped.push({ tabId: t.tabId, kind, reason: 'window-left-out' }); continue; }
    if (t.emptyReplay || t.errorOnly) { skipped.push({ tabId: t.tabId, kind, reason: t.errorOnly ? 'failed-to-load' : 'blank' }); continue; }
    const from = Math.max(begin, kind === 'window' ? Math.max(t.start, t.screen?.firstFrameAt || t.start) : firstPage(t));
    // a change the work's own page wrote just after the work had stopped is seen too
    const ended = isChat ? stop : kind === 'page' && t.end > workStop && t.end <= workStop + CLOSING_HOLD_MS ? Math.min(stop, t.end + CLOSING_HOLD_MS) : workStop;
    const to = Math.min(ended, kind === 'window' ? t.end : t.closedAt || stop);
    if (!(to - from >= 100)) { skipped.push({ tabId: t.tabId, kind, reason: 'too-short' }); continue; }
    // a page that stays open after its last recorded event holds its last picture to Stop, without reading past the replay
    const holdAfter = kind === 'page' && Number.isFinite(model.end) && model.end < to ? Math.max(from, model.end) : null;
    const lane = { tabId: t.tabId, kind, from, to, ...(holdAfter != null && { holdAfter }) };
    if (isChat) lanes.unshift({ ...lane, kind: 'chat', picture: 'page' });
    else lanes.push(lane);
  }
  // what the commands of the agent and of each helper printed, drawn as text: after the tabs
  for (const t of terminalLanes(model.terminals)) {
    const lane = { tabId: terminalTab(t.actor), kind: 'terminal', picture: 'rendering', label: terminalLabel(t) };
    if (left.has(lane.tabId)) { skipped.push({ ...lane, reason: 'hidden' }); continue; }
    const from = Math.max(begin, Math.min(t.start, stop)), to = Math.min(t.end == null ? stop : t.end + CLOSING_HOLD_MS, stop);
    if (to - from >= 100) lanes.push({ ...lane, from, to }); else skipped.push({ ...lane, reason: 'too-short' });
  }
  // the Task view comes last, so no other lane's number depends on it
  const task = tasks ? taskLanes(model, { hidden, chat: chat && !(talk && left.has(talk.tabId)) }) : { lanes: [], skipped: [] };
  return { lanes: [...lanes, ...task.lanes], skipped: [...skipped, ...task.skipped] };
}

// The scene plan the Studio renderer plays: one scene per lane, no cards, and one span from its start to its end, or one
// for each part of a film without its waits.
export function cleanScenePlan(lanes, fps) {
  const dt = 1000 / fps;
  let outputFrame = 0;
  const scenes = lanes.map(l => {
    const spans = l.parts ? partSpans(l.parts, dt) : [{ lane: l.tabId, from: l.from, to: l.to, frames: Math.max(1, Math.round((l.to - l.from) / dt)), outFrame: outputFrame }];
    const frames = spans.reduce((n, s) => n + s.frames, 0);
    const scene = { tabId: l.tabId, outputFrame, frames, cardFrames: 0, clean: true, spans };
    outputFrame += frames;
    return scene;
  });
  return { dt, frames: outputFrame, scenes, skippedMs: 0, failedMs: 0, fastMs: 0, fastFrames: 0 };
}

// The moment of the recording a frame of a lane's file shows.
export function laneTime(lane, frame, dt) {
  if (!lane.parts) return lane.from + frame * dt;
  const spans = partSpans(lane.parts, dt);
  let left = frame;
  for (const s of spans) { if (left < s.frames) return s.from + left * dt; left -= s.frames; }
  return lane.to;
}

export function cleanFrameTime(lane, frame, frames, dt, tabEnd) {
  const time = lane.from + frame * dt;
  if (lane.kind !== 'page' && lane.picture !== 'page') return time;
  if (lane.holdAfter != null && time > lane.holdAfter && lane.from + (frame - 1) * dt < lane.holdAfter) return lane.holdAfter;
  if (frame !== frames - 1) return time;
  const end = Math.min(lane.holdAfter ?? lane.to, tabEnd);
  return end > time ? end : time;
}

// What a window or screen lane actually shows: an entire monitor, another app's window, the Aside window the helper
// films, or a browser window the person shared. Page tabs are 'page'.
export function laneSurface(t) {
  const lane = t?.screen;
  if (t?.kind !== 'screen' || !lane) return 'page';
  if (lane.surface === 'monitor') return 'monitor';
  if (t.of != null) return 'tab';
  if (lane.source === 'agent-app') return 'app';
  if (lane.native) return 'aside';
  return 'window';
}
export const SURFACE_LABEL = { chat: 'Chat', terminal: 'Command output', task: 'Task view', page: 'Page tab', monitor: 'Entire screen', app: 'App window', aside: 'Aside window', window: 'Shared window', tab: 'Tab video' };
const SURFACE_FILE = { monitor: 'screen', app: 'app', aside: 'aside-window', window: 'window' };

const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
// The chat is lane 0 and the others count from 1, whether or not there is a chat.
export const laneNumber = (lanes, index) => lanes[index].kind === 'chat' ? 0 : lanes.slice(0, index + 1).filter(l => l.kind !== 'chat').length;
// lane-00-chat.mp4, lane-01-example-com.mp4, lane-02-window.mp4: the host only when it is shown in the index unblurred.
export function cleanFileName(index, lane, host, ext = 'mp4') {
  if (lane.kind === 'chat') return `lane-00-chat${lane.unblurred ? '-unblurred' : ''}.${ext}`;
  if (lane.kind === 'terminal') return `lane-${String(index + 1).padStart(2, '0')}-terminal${lane.unblurred ? '-unblurred' : ''}.${ext}`;
  const plain = lane.unblurred ? '-unblurred' : '';
  if (lane.kind === 'task') return lane.part !== 'agent' ? `task${lane.full ? '-full' : ''}${plain}.${ext}` : `agent-${String(lane.order).padStart(2, '0')}-${slug(lane.title) || 'subagent'}${plain}.${ext}`;
  const what = lane.kind === 'window' ? SURFACE_FILE[lane.surface] || 'window' : slug(host) || 'page';
  return `lane-${String(index + 1).padStart(2, '0')}-${what}${lane.unblurred ? '-unblurred' : ''}.${ext}`;
}

export const subtitleName = unblurred => `chat${unblurred ? '-unblurred' : ''}.srt`;

// index.json of the ZIP: what each file is, when it starts and ends in the recording, and how long it plays. shows says
// what each stretch of a page's file is: the rebuilt page (and why there is no video of it), tab video or a still. gaps
// says what the file could not show and when: the page's pictures, or the page itself. still: where no picture changed.
// events: what happened, by the lane that shows it (core/export-index.js).
// parts: a film without its waits says what it plays of the recording, each part with the moment of the film it begins at.
const partsOf = (f, startedAt, fps) => {
  let frame = 0;
  return partSpans(f.parts, 1000 / fps).map(s => {
    const part = { fromMs: Math.round(s.from - startedAt), toMs: Math.round(s.to - startedAt), videoMs: Math.round(frame * 1000 / fps), frame, frames: s.frames };
    frame += s.frames;
    return part;
  });
};
const stillOf = (f, startedAt, fps) => (f.parts
  ? partsOf(f, startedAt, fps).flatMap(p => stillSpans(f.changed.filter(n => n >= p.frame && n < p.frame + p.frames).map(n => n - p.frame), p.frames, { startMs: p.fromMs, endMs: p.toMs, fps }))
  : stillSpans(f.changed, f.frames, { startMs: f.from - startedAt, endMs: f.to - startedAt, fps }));
export function cleanIndex({ recording, fps, width, height, startedAt, files, skipped = [], pageBlur, hiddenByHand = false, windowMasks, chat, subtitles = false, agents, batch, events = [], endedAt }) {
  const shows = id => f => f.tabId === id && (f.kind === 'page' || f.picture === 'page');
  // a job that makes one file at a time names the others by their place among all its lanes
  const laneOf = id => { if (!batch) return files.find(shows(id))?.lane; const i = batch.findIndex(shows(id)); return i < 0 ? null : laneNumber(batch, i); };
  return JSON.stringify({
    format: 'offview-clean', version: 2, recording, startedAt: new Date(startedAt).toISOString(), ...(endedAt != null && { durationMs: Math.round(endedAt - startedAt) }), fps, width, height,
    rawPixels: files.some(f => f.kind === 'window' || f.video || f.filmed), pageBlur, ...(hiddenByHand && { hiddenByHand: 'What the person hid by hand is still hidden.' }), windowLanes: 'raw video; only the X-box masks drawn in Studio are applied',
    ...(chat && { chat: { ...chat, ...(subtitles && { subtitles: subtitleName(pageBlur === 'off'), subtitlesClock: 'The recording\'s own. To play them with a file, take that file\'s startMs off every time.' }) } }),
    ...(agents?.agents.length && { agents: agents.agents }),
    lanes: files.map(f => ({
      file: f.file, lane: f.lane, kind: f.kind, ...(f.surface && f.kind === 'window' && { surface: f.surface }),
      ...(f.kind === 'terminal' && { picture: 'drawn', label: f.label, note: 'What the commands printed, drawn as text' }),
      ...(f.kind === 'chat' && { picture: f.picture === 'page' ? 'recorded page' : 'drawn', label: f.label, note: f.note }), ...(f.kind === 'task' ? { picture: f.filmed ? 'video' : 'drawn', part: f.part, ...(f.agent != null && { agent: f.agent }), title: f.title,
        ...(f.parts && { note: 'The whole task without its waits: the one to watch first. The clock in the picture is the recording\'s own.', uncut: f.file.replace(/^task/, 'task-full'), cutMs: Math.round(f.parts.reduce((ms, p) => ms + (p.later || 0), 0)),
          parts: partsOf(f, startedAt, fps).map(({ fromMs, toMs, videoMs }) => ({ fromMs, toMs, videoMs })), partsClock: 'A moment inside a part is in this file at videoMs + moment - fromMs. A moment in no part was cut: see uncut.' }),
        large: (f.large || []).filter(s => laneOf(s.tabId) != null).map(s => ({ fromMs: Math.round(s.from - startedAt), toMs: Math.round(s.to - startedAt), lane: laneOf(s.tabId), agent: s.agent })) }
        : { ...(f.kind !== 'terminal' && { tabId: f.tabId, host: f.host }), ...(f.title && { title: f.title }), ...(f.path && { path: f.path }), ...(f.video && f.width && { width: f.width, height: f.height }), ...(agents?.users.get(f.tabId) && { agents: agents.users.get(f.tabId) }) }),
      ...(f.unblurred != null && { unblurred: f.unblurred }), startMs: Math.round(f.from - startedAt), endMs: Math.round(f.to - startedAt),
      start: new Date(f.from).toISOString(), end: new Date(f.to).toISOString(),
      durationMs: Math.round(f.parts ? f.frames * 1000 / fps : f.to - f.from), frames: f.frames, videoMs: Math.round(f.frames * 1000 / fps),
      ...(f.kind === 'window' ? { masks: windowMasks?.(f.tabId) ?? 0 } : {}), ...(f.held ? { heldMs: f.held } : {}),
      ...(f.gaps?.length && { gaps: f.gaps.map(({ missing, from, to }) => ({ missing, startMs: Math.round(from - startedAt), endMs: Math.round(to - startedAt) })) }),
      ...(f.changed && { still: stillOf(f, startedAt, fps) }),
      ...((f.kind === 'page' || f.picture === 'page') && { shows: pictureSpans(f.video, f.from, f.to).map(({ from, to, ...s }) => ({ ...s, ...(s.kind === 'gap' && { kind: 'rebuilt' }),
        startMs: Math.round(from - startedAt), endMs: Math.round(to - startedAt) })) }),
    })),
    ...(events.length && { events, eventsClock: 'atMs counts from the start of the recording, like startMs. visibleMs is the first picture that changed after the event, which need not be its result.' }),
    ...(skipped.length ? { notIncluded: skipped } : {}),
  }, null, 2) + '\n';
}

// What the owner approves for a clean export from the CLI or MCP, computed by Studio from the same inputs as the
// export itself: the recording's revision and end, the frame rate, each included lane with what it shows and its
// X-box masks, the lanes left out and why, and the page blur with its reveals. The worker shows it for approval and
// Studio recomputes it before rendering; any difference (a mask, a hidden lane, blur or a reveal changed, the
// recording re-saved) refuses the export until the owner reviews it again.
export function cleanReview({ model, session, fps, lanes, skipped, blur, boxes }) {
  const tab = id => model.tabs.find(t => t.tabId === id);
  const talk = chatLane(model);
  const nameOf = t => String((t?.kind === 'screen' ? t?.name : t?.host || t?.name) || t?.title || '').slice(0, 80);
  const masksOf = id => (boxes || []).filter(b => b.laneId === id);
  const describe = l => {
    const t = tab(l.tabId), surface = ['chat', 'terminal', 'task'].includes(l.kind) ? l.kind : l.kind === 'tab-video' ? 'tab' : laneSurface(t);
    return { tabId: l.tabId, kind: l.kind, ...(l.real != null && { video: true }), surface, ...(l.agent != null && { agent: l.agent }), name: l.kind === 'task' ? l.part === 'agent' ? String(l.title).slice(0, 80) : l.part === 'short' ? 'whole task without its waits' : 'whole task' : l.kind === 'terminal' ? l.label : l.picture === 'rendering' ? talk.label : nameOf(t),
      ...(l.from != null && { from: Math.round(l.from), to: Math.round(l.to) }),
      ...(l.reason && { reason: l.reason }),
      ...(l.kind === 'window' && { masks: masksOf(l.tabId).length, maskSig: JSON.stringify(masksOf(l.tabId)) }) };
  };
  const on = blur ? Object.entries(blur.categories || {}).filter(([, v]) => v === true).map(([k]) => k).sort() : null;
  const overrides = blur?.overrides || [];
  return {
    id: session?.id || null, revision: session?.sourceRevision || null, endedAt: session?.endedAt ?? null, fps,
    lanes: (lanes || []).map(describe), skipped: (skipped || []).map(describe),
    pageBlur: blur ? { editable: true, enabled: blur.enabled !== false, categories: on,
      revealed: overrides.filter(o => Array.isArray(o) && o[1] === false).length, added: overrides.filter(o => Array.isArray(o) && o[1] === true).length,
      sig: JSON.stringify(overrides) } : { editable: false, enabled: true },
  };
}
export const sameReview = (a, b) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b);

// The chat in index.json: what was saved, its first and last turn, and anything pending or missing, with times read
// from the recording's start like the lanes.
export function cleanChat(model, now) {
  const { session } = model;
  if (chatWasHidden(model)) return { saved: 'left out', note: 'The conversation is hidden in this recording, with its page.' };
  const report = chatReport(session, { now, ...(!session.chatSource && { rows: model.said || model.chat }) });
  if (!report) return null;
  const at = ms => ({ ms: Math.round(ms - session.startedAt), time: new Date(ms).toISOString() });
  const turn = t => ({ role: t.role, ...at(t.at) });
  return { ...report, ...(report.firstTurn && { firstTurn: turn(report.firstTurn), lastTurn: turn(report.lastTurn) }),
    ...(report.covers && { covers: { from: at(report.covers.from), to: at(report.covers.to) } }),
    ...(report.pending && { pending: { what: report.pending.what, until: new Date(report.pending.until).toISOString() } }),
    ...(report.gap && { gap: { ...report.gap, from: at(report.gap.from) } }) };
}

// What the person and the agent said, on the recording's clock, for as long as the chat is one of the files: a chat
// that is hidden, left out or cut off before its file was made has no words beside the videos either.
// An export stopped early ends the words with the pictures: frames is what the file really holds.
// text(words) -> the words as the pictures show them, with what is blurred there taken out.
const TOOL = new Set(['action', 'command', 'output']);
export function chatMessages(model, files, text, fps) {
  const lane = files.find(f => f.kind === 'chat'), startedAt = model.session.startedAt ?? model.start;
  if (!lane || chatHidden(model.session)) return [];
  const shownTo = Math.min(lane.to, lane.from + (lane.frames + 1) * 1000 / fps);
  const several = (model.said || model.chat || []).some(m => m.actor);
  return (model.said || model.chat || []).filter(m => !studioOnly(m) && !TOOL.has(m.intent) && m.ts <= shownTo).map(m => ({
    atMs: Math.max(0, Math.round(m.ts - startedAt)), role: m.role, agent: m.role === 'agent' ? actorId(m) : null,
    name: m.role === 'person' ? 'You' : several ? actorName(actorId(m)) : 'Agent', text: hideHome(text(m.text)).trim(),
  })).filter(m => m.text);
}

// The same words as subtitles. A message has a moment, not a length: it stays until the next one, or for the time it
// takes to read, and always for a second.
const srtTime = ms => `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${new Date(ms % 3600000).toISOString().slice(14, 23).replace('.', ',')}`;
export function chatSubtitles(messages) {
  return messages.map((m, i) => {
    const next = messages.slice(i + 1).find(n => n.atMs > m.atMs)?.atMs ?? Infinity;
    const to = m.atMs + Math.max(1000, Math.min(next - m.atMs, Math.max(2000, Math.min(20000, m.text.length * 60))));
    const words = m.text.replaceAll('-->', '\u2192').split(/\r?\n/).map(line => line.trim()).filter(Boolean).join('\n');
    return `${i + 1}\n${srtTime(m.atMs)} --> ${srtTime(to)}\n${m.name}: ${words}\n`;
  }).join('\n');
}
