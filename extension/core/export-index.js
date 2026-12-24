// What happened in the lanes of a clean export, for its index: the moments on the recording's clock, beside the file that
// shows them. Pure. clean(words) hides what the pictures hide.
import { hostOf } from './format.js';
import { isMinorStep, stepText, urlAt } from './session.js';
import { commandEvents, terminalTab } from './terminal.js';

const WHAT = { click: 'click', type: 'type', nav: 'page', spa: 'page', note: 'note' };
const VISIBLE_MS = 10000;
const STILL_MS = 1000;

// The part of an address after the site, without its query, for an index without blur: names in an address are not
// recognised as names. A part that can be a key or a number of somebody is not said, nor what follows a word like "reset".
const SECRET = /reset|verif|otp|code|token|invit|magic|passw|confirm|activat|secret|key|login|signin|sign-in|auth|session|unsubscribe|recover|2fa|mfa|join|share/i;
const opaque = part => part.length > 60 || /@/.test(part) || /[\p{L}\p{N}]{16,}/u.test(part) || /\p{Ll}\p{Lu}|\p{Lu}{2}\p{Ll}/u.test(part) ||
  /\d/.test(part) && !/^\d{1,3}$|^v\d{1,2}(?:\.\d{1,2})?$/i.test(part);
export function safePath(url, clean = s => s) {
  let path;
  try { path = new URL(url).pathname; } catch { return ''; }
  let after = false;
  return path.split('/').map(part => {
    if (!part) return '';
    let words = part;
    try { words = decodeURIComponent(part); } catch { /* as it is */ }
    const inner = words.split('/');
    const hide = after || inner.some((word, i) => opaque(word) || i > 0 && SECRET.test(inner[i - 1]));
    after = SECRET.test(words);
    return hide ? '[id]' : clean(words).replaceAll('/', ' ');
  }).join('/').slice(0, 300);
}

// Stretches of a second or more in which no picture changed, from the frames that brought a new one.
export function stillSpans(changed, frames, { startMs, endMs = Infinity, fps }) {
  const at = frame => Math.round(Math.min(endMs, startMs + frame * 1000 / fps)), out = [];
  [...changed, frames].forEach((frame, i, all) => {
    const from = i ? all[i - 1] : 0;
    if ((frame - from) * 1000 / fps >= STILL_MS) out.push({ fromMs: at(from), toMs: at(frame) });
  });
  return out;
}

// files: the lanes with their files, from cleanFiles of the export, each with the frames that brought a new picture
// (changed). users: which agent used which tab and when (indexAgents). first: whether this export holds the job's first
// lane, which also says what belongs to no tab. paths: whether addresses may be said. excluded(url): a page the person
// does not want in a file, so nothing that happened on it is said.
export function indexEvents({ model, files, messages = [], agents, startedAt, fps, first = true, clean = s => s, paths = false, excluded = () => false }) {
  const out = [], at = ts => Math.round(ts - startedAt), ends = model.session?.endedAt ?? model.end;
  const only = (tabId, ms) => {
    const now = (agents?.users.get(tabId) || []).filter(u => u.fromMs <= ms && (u.toMs == null || ms <= u.toMs));
    return now.length === 1 ? { agent: now[0].id } : {};
  };
  const say = step => {
    const tab = model.tabs.find(t => t.tabId === step.tabId), what = WHAT[step.kind] || 'step', ms = at(step.ts);
    const page = what === 'page' && step.url, path = page && paths && !step.urlPartial && safePath(step.url, clean);
    return { atMs: ms, what, ...(tab && only(step.tabId, ms)), text: clean(stepText(step)),
      ...(page && { host: clean(hostOf(step.url)), ...(path && { path }), ...(step.title && { title: clean(step.title) }) }) };
  };
  const tabOf = new Map(model.tabs.map(t => [t.tabId, t]));
  const gone = s => excluded(s.url || '') || tabOf.get(s.tabId)?.navs && excluded(urlAt(tabOf.get(s.tabId), s.ts));
  const steps = model.steps.filter(s => !isMinorStep(s) && s.ts >= startedAt && s.ts <= ends && !gone(s));
  for (const f of files) {
    if (f.kind === 'terminal') {
      // without its words: a command can hold something private that nothing recognises
      for (const { at: ts, agent, text, ...event } of commandEvents(model.terminals, { from: f.from, to: f.to })) {
        if (terminalTab(agent) === f.tabId) out.push({ atMs: at(ts), what: 'command', ...(agent != null && { agent }), lane: f.lane, ...event });
      }
    }
    if (f.kind === 'chat') for (const { atMs, role, agent, text } of messages) out.push({ atMs, what: 'message', role, ...(agent != null && { agent }), lane: f.lane, text });
    if (f.kind === 'task' || f.kind === 'terminal') continue;
    const own = steps.filter(s => s.tabId === f.tabId), changed = f.changed || [], began = at(f.from);
    own.forEach((step, i) => {
      const event = say(step), next = own[i + 1] ? at(own[i + 1].ts) : Infinity;
      const seen = changed.find(frame => began + frame * 1000 / fps > event.atMs), ms = seen == null ? Infinity : Math.round(began + seen * 1000 / fps);
      const visible = event.atMs >= began && ms <= event.atMs + VISIBLE_MS && ms <= next;
      out.push({ ...event, lane: f.lane, ...(visible && { visibleMs: ms }) });
    });
  }
  if (first) {
    for (const step of steps) if (!step.tabId) out.push(say(step));
    for (const a of agents?.agents || []) {
      if (a.parentId != null) out.push({ atMs: a.startedMs, what: 'agent', agent: a.id, state: 'started', ...(a.title && { text: a.title }) });
      if (a.parentId != null && a.endedMs != null) out.push({ atMs: a.endedMs, what: 'agent', agent: a.id, state: a.state || 'ended', ...(a.title && { text: a.title }) });
    }
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}
