// Steps on screen lanes (pure). The extension cannot see clicks or keys in other apps, so a screen lane's steps
// are only what it can know: when capture started and ended, markers (shortcut, capture window, agents), and when
// the browser lost or regained the system focus while a screen was being captured.
export const SCREEN_STEP_KINDS = Object.freeze(['screen', 'screen-end', 'marker', 'away', 'back']);
export const SCREEN_MINOR = new Set(['screen', 'screen-end', 'back']);

const LABELS = {
  screen: (l) => ({ verb: 'Started capturing', target: l || 'a screen' }),
  'screen-end': (l) => ({ verb: 'Stopped capturing', target: l || 'a screen' }),
  marker: (l) => ({ verb: 'Marker', target: l || '' }),
  away: () => ({ verb: 'Left the browser', target: '' }),
  back: () => ({ verb: 'Back in the browser', target: '' }),
};

export function screenStep(kind, laneId, label, ts) {
  const p = (LABELS[kind] || LABELS.marker)(String(label || '').trim());
  const text = p.target ? p.verb + (kind === 'marker' ? ': ' : ' ') + p.target : p.verb;
  return { tabId: laneId, ts, kind, verb: p.verb, target: p.target, context: '', label: text, url: '', title: '' };
}

// Which live lane a marker (or a left-the-browser step) belongs to when none is named: a whole-screen lane first
// (it shows wherever he is working), else the most recently added window.
export function pickMarkerLane(lanes) {
  const live = (lanes || []).filter((l) => l && l.state !== 'ended');
  if (!live.length) return null;
  const screens = live.filter((l) => l.surface === 'monitor');
  const pool = screens.length ? screens : live;
  return pool.slice().sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0) || a.laneId - b.laneId)[0];
}

// Director hints from screen steps: the screen lane to show at T, or null when a browser tab should lead.
// Cuts happen on markers and on leaving the browser (never on pixel changes); they end when the browser is back.
export const SCREEN_HOLD_MS = 8000;
export function screenFocusAt(steps, T, holdMs = SCREEN_HOLD_MS) {
  let away = null, marker = null;
  for (const s of steps) {
    if (s.ts > T) break;
    if (s.kind === 'away') { away = { laneId: s.tabId, until: Infinity, ts: s.ts }; marker = null; }
    else if (s.kind === 'back') away = null;
    else if (s.kind === 'marker' && s.tabId < 0) marker = { laneId: s.tabId, until: s.ts + holdMs, ts: s.ts };
    else if (s.kind === 'screen-end') {
      if (away?.laneId === s.tabId) away = null;
      if (marker?.laneId === s.tabId) marker = null;
    }
  }
  return marker && T <= marker.until ? marker : away;
}
