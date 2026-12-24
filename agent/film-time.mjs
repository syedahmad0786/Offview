// Whether an agent's walkthrough waits for Studio's film with the real video (agent/jobs.mjs). The drawn film is there
// already, so this is decided early: from the first few per cent of the pictures, after a minute at the latest. Pure.
const TOTAL_MS = 240000, TIMES = 3, LEAST_MS = 120000; // the whole export, both films
const WORTH_MS = 20000, DECIDE_MS = 60000, OPENED = .02, SHARE = .05, SPENT_MS = 5000, SLACK = 1.1;

export const SLOW = 'Making it with the real video would have taken too long on this computer.';
export const BROKE = 'Studio could not finish the film with the real video.';

// How long the second film may take after a first one of drawnMs. 0: it is not begun.
export function filmRoom(drawnMs) {
  const room = Math.min(TOTAL_MS, Math.max(LEAST_MS, drawnMs * TIMES)) - drawnMs;
  return room >= WORTH_MS ? room : 0;
}

// -> check(now, frac): why the film is given up, or null while it is in time. frac: the share of its pictures that is made.
export function filmPace(began, room) {
  let from = null, first = 0, top = 0;
  return (now, frac = 0) => {
    if (now - began >= room) return SLOW;
    if (frac < top) return BROKE; // it began again
    top = frac;
    if (from == null && frac >= OPENED) { from = now; first = frac; } // the first page can take long to open
    const made = frac - first, spent = from == null ? 0 : now - from, late = now - began >= DECIDE_MS;
    if (late && (from == null || made <= 0)) return SLOW;
    if ((late || made >= SHARE) && spent >= SPENT_MS && now + (1 - frac) * spent / made > began + room * SLACK) return SLOW;
    return null;
  };
}
