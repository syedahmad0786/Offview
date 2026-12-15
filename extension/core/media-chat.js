// The conversation panel of a rendered walkthrough (agent media, media/paint.js): what it shows at a moment of the
// recording. The same rule as Studio's panel (stage/chat-rail.js): the instruction in force pinned on top (the
// person's latest message, else the agent's plan) and the latest turns after it underneath.
// chat: [{ t, role: 'person' | 'agent', intent, text }] in time order (compileEdit's chat). t: recording ms.
export const PANEL_RECENT = 3;

export function panelAt(chat, t) {
  const list = chat || [];
  let i = -1;
  for (let lo = 0, hi = list.length; lo < hi;) { const mid = (lo + hi) >> 1; if (list[mid].t <= t) { i = mid; lo = mid + 1; } else hi = mid; }
  if (i < 0) return { ask: null, recent: [] };
  let at = -1;
  for (let j = i; j >= 0 && at < 0; j--) if (list[j].role === 'person' || list[j].intent === 'instruction') at = j;
  if (at < 0) for (let j = i; j >= 0 && at < 0; j--) if (list[j].intent === 'plan') at = j;
  const recent = [];
  for (let j = i; j > at && recent.length < PANEL_RECENT; j--) recent.unshift(list[j]);
  return { ask: at >= 0 ? list[at] : null, recent };
}

// A short key of what the panel shows: two moments with the same key draw the same panel.
export const panelKey = (view) => (view.ask ? view.ask.t : '-') + '|' + view.recent.map((m) => m.t).join(',');
