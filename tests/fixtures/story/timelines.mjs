// Synthetic media timelines for the director's tests (the shape `timeline` returns; times in ms).
export const lane = (n, site, extra = {}) => ({ lane: n, kind: 'page', site, fromMs: 0, toMs: extra.toMs ?? 60000, firstPageMs: extra.fromMs ?? 0, steps: 0, idle: false, viewable: true, inCut: true, private: false, blankMs: 0, flags: [], ...extra });
export const step = (t, laneNo, text, kind = 'click') => ({ t, lane: laneNo, kind, text });
export function timeline({ durationMs = 60000, lanes, steps = [], ...rest }) {
  const sorted = [...steps].sort((a, b) => a.t - b.t).map((s, i) => ({ i, ...s }));
  return { durationMs, scanned: true, lanes: lanes.map((l) => ({ ...l, toMs: Math.min(l.toMs, durationMs) })), scenes: [], steps: sorted, notes: [], marks: [], gaps: [], loads: [], ...rest };
}

// Three tabs: mail sends and waits for a slow page while the sheet is filled in; the CRM works at the same time as
// the sheet; a docs tab was only read; a blank tab, a failed tab and a second copy of the mail address did nothing.
export const threeTabs = () => timeline({
  durationMs: 60000,
  lanes: [
    lane(1, 'mail.example.com'),
    lane(2, 'sheets.example.com', { fromMs: 1000, firstPageMs: 1400 }),
    lane(3, 'crm.example.com', { fromMs: 2000, firstPageMs: 2500 }),
    lane(4, 'docs.example.com', { fromMs: 3000, firstPageMs: 3600 }),
    lane(5, 'blank.example.com', { fromMs: 3000, firstPageMs: 3100, viewable: false, flags: ['blank'] }),
    lane(6, 'broken.example.com', { fromMs: 3200, firstPageMs: 3300, viewable: false, flags: ['load_error'] }),
    lane(7, 'mail.example.com', { fromMs: 4000, firstPageMs: 4500, copyOf: 1 }),
  ],
  steps: [
    step(2000, 1, 'Clicked Compose'), step(3500, 1, 'Typed a value in Subject', 'type'), step(5000, 1, 'Clicked Send'), step(5400, 1, 'Went to Sent', 'nav'),
    step(8000, 2, 'Clicked cell B2'), step(9500, 2, 'Typed a value in B2', 'type'), step(11000, 2, 'Pressed Enter', 'key'),
    step(10000, 3, 'Clicked New contact'), step(12000, 3, 'Typed a value in Name', 'type'), step(14500, 3, 'Clicked Save'),
    step(22000, 1, 'Clicked Archive'), step(23500, 1, 'Clicked Inbox'),
    step(40000, 2, 'Clicked Share'), step(41500, 2, 'Clicked Copy link'),
  ],
  loads: [{ lane: 1, fromMs: 0, toMs: 300 }, { lane: 1, fromMs: 5400, toMs: 16000 }, { lane: 2, fromMs: 1000, toMs: 1400 }],
  notes: [{ t: 500, lane: 1, title: 'Task', text: 'Send the March summary and log it' }, { t: 39000, lane: 2, title: 'Share the sheet', text: 'The link goes to the team' }, { t: 45000, lane: null, title: 'Result', text: 'Summary sent, sheet shared' }],
  marks: [{ t: 9000, lane: 2, label: 'agent: filling the sheet' }],
});
