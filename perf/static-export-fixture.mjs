import { readFileSync, writeFileSync } from 'node:fs';

const dump = JSON.parse(readFileSync(new URL('../samples/sample-session.json', import.meta.url)));
const chunk = dump.chunks[0];
const start = chunk.events[0].timestamp;
dump.tabs = dump.tabs.filter(t => t.tabId === chunk.tabId);
dump.chunks = [chunk];
dump.steps = [
  { sessionId: dump.session.id, tabId: chunk.tabId, ts: start + 200, kind: 'click', verb: 'Clicked' },
  { sessionId: dump.session.id, tabId: chunk.tabId, ts: start + 30_000, kind: 'close', verb: 'Closed' },
];
dump.session.endedAt = start + 30_000;
writeFileSync(process.argv[2], JSON.stringify(dump));
