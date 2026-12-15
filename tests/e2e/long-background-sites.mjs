// The multi-site background fixture played back to back: every repeat reloads the same five tabs and replays the
// same clicks, scrolls and text changes, so a background render has minutes of changing frames to draw. Nothing in
// tests/fixtures/background-sites.mjs is changed; its events are only shifted in time.
import { backgroundSites } from '../fixtures/background-sites.mjs';

export function repeatedBackgroundSites({ id, asset = '', repeats = 1 }) {
  const base = backgroundSites({ id, asset });
  const start = base.session.startedAt, period = base.session.endedAt - start;
  const shift = Date.now() - 60000 - period * repeats - start;
  const at = (ts, k) => ts + shift + k * period;
  const chunks = [], steps = [];
  for (let k = 0; k < repeats; k++) {
    for (const c of base.chunks) {
      chunks.push({ ...c, ...(c.pageId && { pageId: `${c.pageId}-${k}` }),
        ...(c.t0 != null && { t0: at(c.t0, k) }), ...(c.t1 != null && { t1: at(c.t1, k) }),
        events: c.events.map(e => ({ ...e, timestamp: at(e.timestamp, k) })) });
    }
    for (const s of base.steps) if (s.kind !== 'close') steps.push({ ...s, ts: at(s.ts, k) });
  }
  const endedAt = at(base.session.endedAt, repeats - 1);
  for (const t of base.tabs) steps.push({ sessionId: id, tabId: t.tabId, ts: endedAt, kind: 'close', verb: 'Closed' });
  return { ...base, session: { ...base.session, startedAt: at(start, 0), endedAt }, chunks, steps, timelineMs: endedAt - at(start, 0) };
}
