import { traceFixture } from './trace-fixture.mjs';

export function compareFixture(kind) {
  const base = kind === 'first', different = kind === 'other';
  const template = traceFixture();
  const start = Date.UTC(2026, 11, 11, base ? 10 : different ? 16 : 14, 30);
  const end = start + (base ? 48000 : different ? 26000 : 31000);
  const session = { id: `run-${kind}`, name: base ? 'Check the launch window' : different ? 'Repair the invoice parser' : 'Check the launch window · rerun',
    startedAt: start, endedAt: end };
  const dump = { format: 'afr-session', version: 2, session, tabs: [], steps: [], chunks: [] };
  function line(ms, intent, text, trace) {
    dump.steps.push({ ts: start + ms, tabId: 0, kind: 'chat', role: intent === 'instruction' ? 'person' : 'agent',
      text, intent, src: different ? 'claude' : base ? 'aside' : 'codex', task: 1, ...(trace && { trace }) });
  }
  const source = (kind, value) => ({ kind, value });
  if (different) {
    line(0, 'instruction', 'Fix the rounding error on invoices.');
    line(500, 'action', 'Inspect the parser', { tool: 'read_file', sources: [source('file', 'billing/parser.ts')] });
    line(6000, 'action', 'Update the currency conversion', { tool: 'Edit', skill: 'currency-rounding' });
    line(14000, 'action', 'Run the invoice checks', { tool: 'Bash' });
    line(14000, 'command', 'npm test -- invoices');
    line(25000, 'result', 'The parser now rounds once, after converting the subtotal. All six invoice checks passed.');
    return dump;
  }
  line(0, 'instruction', 'Check the launch window against the forecast and the agency calendar.');
  line(1000, 'action', 'Read the flight plan', { tool: 'read_file', skill: 'flight review', sources: [source('file', 'mission/brief.md')] });
  if (base) {
    line(7000, 'action', 'Check the archived bulletin', { tool: 'catalog_lookup', skill: 'archive lookup' });
    line(8500, 'trace', 'Error', { outcome: 'error' });
  }
  line(base ? 18000 : 6000, 'action', 'Check the range forecast', {
    tool: 'web_fetch', sources: [source('page', `https://weather.example/${base ? 'outlook' : 'hourly'}`)],
  });
  const pageAt = start + (base ? 29000 : 14000);
  const url = 'https://atlas.example/mars';
  const events = template.chunks[1].events;
  for (const e of events) e.timestamp += pageAt - template.chunks[1].t0;
  events.at(-1).timestamp = end;
  dump.tabs.push({ tabId: 42, url, title: 'Mars' });
  dump.chunks.push({ tabId: 42, pageId: 'mars', t0: pageAt, t1: end, events });
  dump.steps.push({ tabId: 42, ts: pageAt, kind: 'nav', verb: 'Opened', target: 'Mars calendar', url });
  line(base ? 37000 : 23000, 'action', 'Confirm the departure slot', { tool: 'schedule_check' });
  line(end - start - 1000, 'result', base ? 'The afternoon window looks clear. The archived bulletin was unavailable.'
    : 'The hourly forecast confirms the 14:30 window. The next weather check is at 13:45.');
  return dump;
}
