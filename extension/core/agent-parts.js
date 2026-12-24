// Each agent of a recorded task as a part of its own: the main task and every helper (session.agents), what a step
// did (on its chat row) and which agent had a tab when (tab.agents). Everything is optional; what the agent's app
// does not store is absent and named in `missing`, never guessed. Pure: no DOM and no chrome APIs.
import { hideAccess } from './conversation.js';
import { safeModel } from './trace-facts.js';
import { phraseNamed, readableCopy } from './export-privacy.js';

const time = v => Number.isFinite(v) && v > 0 && v < 8.64e15 ? Math.round(v) : undefined;
const count = v => Number.isSafeInteger(v) && v > 0 && v <= 1e7 ? v : undefined;
const kept = o => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const line = (v, max, clean) => typeof v === 'string' && v.trim() ? clean(v.replace(/\s+/g, ' ').trim().slice(0, max)) || undefined : undefined;
const same = text => text;

export const DID = Object.freeze(['read', 'edited', 'added', 'removed', 'commands', 'skills', 'searches']);
export const AGENT_STATES = Object.freeze(['active', 'complete', 'failed', 'stopped']);
const KINDS = ['aside', 'claude', 'codex'];
const FIELDS = new Set(['title', 'model', 'effort', 'state', 'turns', 'inputs', 'color']);
export const HIDDEN = '[hidden]';

// Of a chat row: startedAt (a message was begun; ts is when it was complete), endedAt (a step was done; ts is when it
// began), approx (the step's ts is an estimate between two times), ok, did (counts), files.
export function rowParts(row, clean = same) {
  const did = kept(Object.fromEntries(DID.map(k => [k, count(row?.did?.[k])])));
  const files = (Array.isArray(row?.files) ? row.files : []).filter(f => f?.kind === 'image' || f?.kind === 'file').slice(0, 20)
    .map(f => kept({ kind: f.kind, name: line(f.name, 200, clean) }));
  return kept({ startedAt: time(row?.startedAt), endedAt: time(row?.endedAt), approx: row?.approx === true || undefined,
    ok: typeof row?.ok === 'boolean' ? row.ok : undefined, did: Object.keys(did).length ? did : undefined, files: files.length ? files : undefined });
}

// tab.agents as a reader gets it: numbered agents only.
export const usersOf = tab => (Array.isArray(tab?.agents) ? tab.agents : []).flatMap(a => Number.isSafeInteger(a?.id) && a.id > 0 && a.id <= 50 && time(a.from)
  ? [kept({ id: a.id, from: time(a.from), to: time(a.to) })] : []);

// The replay model's part of it: model.agents, and agents on each tab whose users are known.
export function modelAgents(session, tabs, rows) {
  for (const t of tabs) {
    const users = usersOf(rows.get(t.tabId));
    if (users.length) t.agents = users;
    else delete t.agents;
  }
  const agents = agentsOf(session);
  return agents.length ? { agents } : {};
}

// session.agents as it is stored. clean: the scrubbing every stored text gets; the original stays beside it, without what
// hide takes out of every text (typed passwords and what gives control).
export function storedAgents(list, clean = same, strict = false, hide = hideAccess) {
  const seen = new Set([1]);
  const words = (text, max) => {
    const raw = typeof text === 'string' ? hide(text).slice(0, max) : '';
    const maskedText = clean(raw);
    return raw.trim() ? { text: strict ? maskedText : raw, ...(!strict && maskedText !== raw && { maskedText }) } : null;
  };
  return (Array.isArray(list) ? list : []).slice(0, 50).flatMap((a, i) => {
    const main = i === 0;
    if (main ? a?.id !== 1 : !Number.isSafeInteger(a?.id) || a.id < 2 || seen.has(a.id) || !seen.has(a.parentId)) return [];
    seen.add(a.id);
    const title = words(typeof a.title === 'string' ? a.title.replace(/\s+/g, ' ').trim() : '', 200);
    const inputs = (Array.isArray(a.inputs) ? a.inputs : []).slice(0, 20).flatMap(m => {
      const said = time(m?.at) && words(m.text, 20000);
      return said ? [{ at: time(m.at), ...said }] : [];
    });
    const turns = (Array.isArray(a.turns) ? a.turns : []).slice(-40).flatMap(t => time(t?.from) ? [kept({ from: time(t.from), to: time(t.to) })] : []);
    return [kept({ id: a.id, parentId: main ? null : a.parentId, kind: KINDS.includes(a.kind) ? a.kind : 'aside', call: /^[a-f0-9]{24}$/.test(a.call) ? a.call : undefined,
      title: title?.text, maskedTitle: title?.maskedText, model: safeModel(a.model) ? a.model : undefined, effort: /^[a-z0-9_-]{1,40}$/i.test(a.effort) ? a.effort : undefined,
      state: AGENT_STATES.includes(a.state) ? a.state : undefined, startedAt: time(a.startedAt), endedAt: time(a.endedAt),
      turns: turns.length ? turns : undefined, inputs: inputs.length ? inputs : undefined, inputsCut: a.inputsCut === true || undefined,
      missing: (Array.isArray(a.missing) ? a.missing : []).filter(f => FIELDS.has(f)) })];
  });
}

// A helper keeps the number this recording first gave it, though a read numbers helpers by launch time and Aside can list
// one late. known: session.agents. The parts and rows of the read come back with the recording's own numbers; a helper
// not seen before gets the next free one.
export function keepNumbers({ messages = [], agents }, known) {
  if (!agents && !known?.length) return { messages };
  const name = (parentId, call) => parentId + ' ' + call, had = new Map((known || []).map(a => [name(a.parentId, a.call), a.id]));
  const read = new Map([...(agents || []), ...messages.map(m => m?.actor)].filter(a => a?.id > 1 && a.call).map(a => [a.id, a]));
  const ids = new Map([[1, 1]]);
  let last = Math.max(1, ...had.values());
  for (const a of [...read.values()].sort((x, y) => x.id - y.id)) ids.set(a.id, had.get(name(ids.get(a.parentId), a.call)) ?? ++last);
  if (last > 50 || [...ids].every(([from, to]) => from === to)) return { messages, agents };
  const own = a => ({ ...a, id: ids.get(a.id) ?? a.id, ...(a.parentId && { parentId: ids.get(a.parentId) ?? a.parentId }) });
  return { messages: messages.map(m => m?.actor ? { ...m, task: ids.get(m.task) ?? m.task, actor: own(m.actor) } : m),
    agents: agents && agents.map(own).sort((x, y) => x.id - y.id) };
}

// For a version that leaves without blur: the words as they were said, and still nothing that may be a secret
// (readableCopy).
const said = (session, named) => ({ maskedText, ...row }) => maskedText === undefined ? row : { ...row, text: readableCopy(row.text, maskedText, session, named) };
export const asSaid = ({ session, steps, ...rest }, named = phraseNamed((steps || []).map(s => s?.text), session?.agents)) => ({ ...rest,
  session: Array.isArray(session?.agents) ? { ...session, agents: session.agents.map(({ maskedTitle, ...a }) => ({ ...a,
    ...(a.title && { title: readableCopy(a.title, maskedTitle, session, named) }), ...(Array.isArray(a.inputs) && { inputs: a.inputs.map(said(session, named)) }) })) } : session,
  steps: steps?.map(s => s?.maskedText === undefined ? s : said(session, named)(s)) });

// As a recording leaves this browser: the protected words in place of the original ones, like its chat rows.
export const protectedAgents = agents => (Array.isArray(agents) ? agents : []).filter(a => a && typeof a === 'object').map(({ maskedTitle, ...a }) => ({ ...a,
  ...(a.title && { title: maskedTitle ?? a.title }),
  ...(Array.isArray(a.inputs) && { inputs: a.inputs.filter(Boolean).map(({ maskedText, ...m }) => ({ ...m, text: maskedText ?? m.text })) }) }));

// What a reader shows: protected words unless original (Studio, for the person at this computer), none while the
// conversation is hidden. The numbers and times stay.
export function agentsOf(session, { original = false } = {}) {
  const hidden = session?.chatHidden === true;
  const pick = (text, masked) => hidden ? HIDDEN : original ? text : masked ?? text;
  return (Array.isArray(session?.agents) ? session.agents : []).map(({ call, maskedTitle, ...a }) => ({ ...a,
    ...(a.title && { title: pick(a.title, maskedTitle) }),
    ...(a.inputs && { inputs: a.inputs.map(({ maskedText, ...m }) => ({ ...m, text: pick(m.text, maskedText) })) }) }));
}

// tab.agents: [{ id, from, to? }], who had this tab and when; no `to`: still at the end. by: '' for the main task, else
// the call that launched the helper, kept only until the helper has its number.
export const tabAgents = (spans, agents, closedAt) => spans.map(({ id, by, from, to }) => {
  id ??= by === '' ? 1 : agents?.find(a => a.call === by)?.id;
  const closed = closedAt >= (to ?? from) && (to === undefined || closedAt - to < 15000);
  return kept({ id, by: id ? undefined : by, from, to: closed ? closedAt : to });
});
