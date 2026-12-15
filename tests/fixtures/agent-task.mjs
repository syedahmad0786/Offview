// A synthetic agent task as Aside runs one: several tabs at once, long waits while pages load, few actions, and
// background tabs the person never looks at. A portable session dump (format afr-session v2) for buildSession and
// for importDump in a real extension profile. Times are whole ms from START.
export const START = 1_800_000_000_000;

const element = (id, tagName, childNodes, attributes = {}) => ({ type: 2, tagName, childNodes, attributes, id });
const text = (textContent, id) => ({ type: 3, textContent, id });
const urlFor = (tabId) => `https://task-${tabId}.example.invalid/work`;
const status = (tabId, s) => `Board ${tabId} · loading ${s} s`;

function snapshot(tabId, t) {
  const node = { type: 0, id: 1, childNodes: [element(2, 'html', [
    element(3, 'head', []),
    element(4, 'body', [
      element(5, 'main', [
        element(7, 'h1', [text(`Agent task board ${tabId}`, 8)], { style: 'font-size:44px;margin:0 0 24px' }),
        element(9, 'p', [text(status(tabId, 0), 6)], { style: 'font-size:26px;color:#6b6459' }),
        element(10, 'button', [text('Next', 11)], { style: 'margin-top:40px;font-size:24px;padding:12px 28px' }),
      ], { style: 'padding:72px' }),
    ], { style: 'margin:0;min-height:100vh;background:#f7f2e9;color:#1f1d1a;font-family:system-ui,sans-serif' }),
  ])] };
  return [
    { type: 4, timestamp: t, data: { href: urlFor(tabId), width: 1280, height: 800 } },
    { type: 2, timestamp: t + 1, data: { node, initialOffset: { left: 0, top: 0 } } },
  ];
}

// plan: per tab { start, clicks: [s], scrolls: [s], every } (seconds). Default: a six-minute, three-tab task where
// tab 1 is in front, tabs 2 and 3 load in the background, and minutes pass with no action anywhere.
export const DEFAULT_PLAN = Object.freeze({
  1: { start: 0, clicks: [8, 11, 150, 330], every: 5 },
  2: { start: 20, clicks: [95], scrolls: [60], every: 2 },
  3: { start: 40, clicks: [250], every: 3 },
});

export function makeAgentTask({ seconds = 360, plan = DEFAULT_PLAN, id = 'agent-task', name = 'Synthetic agent task', start = START } = {}) {
  const START = start, end = START + seconds * 1000;
  const tabs = [], chunks = [], steps = [];
  for (const [key, p] of Object.entries(plan)) {
    const tabId = Number(key), url = urlFor(tabId);
    tabs.push({ tabId, url, title: `Agent task board ${tabId}`, status: 'live' });
    const events = snapshot(tabId, START + p.start * 1000);
    for (let s = p.start + 1; s < seconds; s += p.every) {
      events.push({ type: 3, timestamp: START + s * 1000, data: { source: 0, adds: [], removes: [], attributes: [], texts: [{ id: 6, value: status(tabId, s - p.start) }] } });
    }
    for (const s of p.scrolls || []) events.push({ type: 3, timestamp: START + s * 1000 + 7, data: { source: 3, id: 1, x: 0, y: 120 } });
    for (const s of p.clicks || []) {
      events.push({ type: 3, timestamp: START + s * 1000 + 3, data: { source: 2, type: 2, id: 10, x: 120, y: 260 } });
      steps.push({ tabId, ts: START + s * 1000 + 3, kind: 'click', verb: 'Clicked', target: 'Next', url, title: `Agent task board ${tabId}` });
    }
    events.push({ type: 5, timestamp: end, data: { tag: 'abx-tick', payload: {} } });
    events.sort((a, b) => a.timestamp - b.timestamp);
    // one chunk per 30 s, as the recorder batches a long page
    for (let i = 0, seq = 0; i < events.length; seq++) {
      const t0 = events[i].timestamp, until = t0 + 30000;
      const part = [];
      while (i < events.length && (events[i].timestamp < until || !part.length)) part.push(events[i++]);
      chunks.push({ tabId, pageId: `board-${tabId}`, seq, t0, t1: part.at(-1).timestamp, events: part, ...(seq === 0 && { firstFull: 1 }) });
    }
    if (p.start > 0) steps.push({ tabId, ts: START + p.start * 1000, kind: 'open', url, title: `Agent task board ${tabId}` });
  }
  steps.sort((a, b) => a.ts - b.ts);
  return { format: 'afr-session', version: 2, session: { id, name, startedAt: START, endedAt: end }, tabs, chunks, steps };
}
