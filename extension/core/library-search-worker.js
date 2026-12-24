import { listSessions, openDB } from '../db.js';
import { indexRecording, findRecording } from './library-index.js';

const cache = new Map();
let current, running = false;

async function search({ request, words, settings }) {
  const db = await openDB();
  try {
    const list = (await listSessions(db, { icons: false })).filter(s => (s.endedAt || s.sealedAt) && !s.discardedAt);
    const ids = new Set(list.map(s => s.id));
    for (const id of cache.keys()) if (!ids.has(id)) cache.delete(id);
    const groups = [];
    let unavailable = 0, next = performance.now() + 180;
    for (let i = 0; i < list.length;) {
      const batch = list.slice(i, i + 8);
      const legacy = batch.findIndex(s => !s.indexedReplay);
      if (legacy >= 0) batch.length = legacy || 1;
      const entries = await Promise.allSettled(batch.map(async s => {
        if (s.pendingScreenTrim || s.indexedReplay && !s.sourceRevision) return;
        const prev = cache.get(s.id);
        if (prev && prev.sourceRevision === s.sourceRevision && prev.chatRev === s.chatRev) return prev;
        const entry = await indexRecording(db, s, settings);
        entry.chatRev = s.chatRev;
        cache.set(s.id, entry);
        return entry;
      }));
      for (const [j, s] of batch.entries()) {
        if (request !== current.request) return;
        const entry = entries[j].value;
        if (!entry) { unavailable++; continue; }
        try {
          const hit = await findRecording(db, s, entry, words);
          if (hit) groups.push({ ...hit, startedAt: s.startedAt, endedAt: s.endedAt, activity: entry.activity });
        } catch { unavailable++; }
        const remaining = list.length - i - j - 1;
        if (performance.now() > next && remaining) {
          postMessage({ request, groups: groups.splice(0), remaining });
          next = performance.now() + 180;
        }
      }
      i += batch.length;
    }
    postMessage({ request, groups, unavailable, remaining: 0 });
  } finally { db.close(); }
}

self.onmessage = async ({ data }) => {
  current = data;
  if (running) return;
  running = true;
  while (current) {
    const job = current;
    try { await search(job); }
    catch { postMessage({ request: job.request, error: true }); }
    if (current === job) current = null;
  }
  running = false;
};
