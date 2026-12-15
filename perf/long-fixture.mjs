export const HOUR = 3600000;
export const START = 1700000000000;
export const CHECKPOINT_MS = 15 * 60000;
export const BATCH_MS = 6000;
export const TARGET = 7 * HOUR + 2 * 60000 + 250;

const urlFor = (tabId) => `https://task-${tabId}.example.invalid/dashboard`;
const element = (id, tagName, childNodes, attributes = {}) => ({ type: 2, tagName, childNodes, attributes, id });
const text = (textContent, id = 6) => ({ type: 3, textContent, id });
export const fixtureText = (tabId, offset) => `Synthetic board ${tabId} · minute ${Math.floor(offset / 60000)}`;

function snapshot(tabId, offset) {
  const timestamp = START + offset;
  const node = { type: 0, id: 1, childNodes: [element(2, 'html', [
    element(3, 'head', []),
    element(4, 'body', [
      element(5, 'main', [
        element(7, 'p', [text('OFFVIEW TEST FIXTURE  /  OPERATIONS', 8)], { style: 'color:#f48a53;letter-spacing:.16em;font-size:14px' }),
        element(9, 'h1', [text(fixtureText(tabId, offset))], { style: 'font-size:48px;margin:24px 0 0' }),
        element(10, 'p', [text('Local synthetic capture · checkpoint and mutation replay', 11)], { style: 'color:#a5afbe;font-size:22px' }),
        element(12, 'section', ['Intake', 'In progress', 'Complete'].map((title, i) => element(20 + i * 2, 'div', [text(title, 21 + i * 2)], { style: 'padding:24px;background:#30394b;border-radius:16px;min-height:110px' })), { style: 'display:grid;grid-template-columns:repeat(3,1fr);gap:24px;margin-top:64px' }),
      ], { style: 'padding:72px;font-size:24px' }),
    ], { style: 'margin:0;min-height:100vh;background:#1b2333;color:#f8f7f4;font-family:system-ui,sans-serif' }),
  ])] };
  return [
    { type: 4, timestamp, data: { href: urlFor(tabId), width: 1200, height: 800 } },
    { type: 2, timestamp: timestamp + 1, data: { node, initialOffset: { left: 0, top: 0 } } },
  ];
}

export function makeLongFixture({ tabs = 8, hours = 8, batchMs = BATCH_MS } = {}) {
  const records = [], chunks = [], steps = [];
  for (let tabId = 1; tabId <= tabs; tabId++) {
    const url = urlFor(tabId), title = `Synthetic board ${tabId}`;
    records.push({ tabId, url, title, status: 'live' });
    for (let offset = 0, seq = 0; offset <= hours * HOUR; offset += batchMs, seq++) {
      const timestamp = START + offset;
      const events = offset % CHECKPOINT_MS === 0
        ? snapshot(tabId, offset)
        : [{ type: 3, timestamp, data: { source: 0, adds: [], removes: [], attributes: [], texts: [{ id: 6, value: fixtureText(tabId, offset) }] } }];
      chunks.push({ tabId, pageId: `board-${tabId}`, seq, t0: timestamp, t1: events.at(-1).timestamp, events });
      if (offset % CHECKPOINT_MS !== 0) {
        steps.push({ tabId, ts: timestamp + tabId, kind: 'click', verb: 'Clicked', target: `Card ${seq} on board ${tabId}`, url, title });
      }
    }
  }
  return {
    format: 'afr-session', version: 2,
    session: { id: 'long-fixture', name: 'Eight-hour synthetic session', startedAt: START, endedAt: START + hours * HOUR },
    tabs: records, chunks, steps,
  };
}
