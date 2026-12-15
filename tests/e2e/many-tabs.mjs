// A many-tab demo session for layout checks, built from samples/sample-session.json: the three recorded tabs
// cloned into `active` working tabs (some opening later) and `idle` tabs with only their first snapshot, like a
// real 30-50 tab recording where most tabs are background. Usage: import { manyTabsSession } or
//   node tests/e2e/many-tabs.mjs out.json [active] [idle]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function manyTabsSession(file, { active = 9, idle = 20 } = {}) {
  const d = JSON.parse(fs.readFileSync(path.join(root, 'samples/sample-session.json'), 'utf8'));
  const src = d.tabs.map((t) => ({ meta: t, chunks: d.chunks.filter((c) => c.tabId === t.tabId), steps: d.steps.filter((s) => s.tabId === t.tabId) }));
  const tabs = [], chunks = [], steps = [];
  const shift = (e, dt) => ({ ...e, timestamp: e.timestamp + dt });
  let id = 1000;
  for (let i = 0; i < active + idle; i++) {
    const s = src[i % src.length];
    const tabId = ++id;
    const isIdle = i >= active;
    const dt = isIdle ? 0 : (i >= src.length ? (i % 4) * 4000 : 0);
    const host = isIdle ? `idle-${i - active + 1}.example.org` : null;
    const url = host ? `https://${host}/` : s.meta.url;
    tabs.push({ ...s.meta, tabId, url, title: host ? `Background page ${i - active + 1}` : s.meta.title });
    for (const c of s.chunks) {
      let ev = c.events.map((e) => shift(e, dt));
      if (isIdle) { if (c !== s.chunks[0]) continue; ev = ev.filter((e) => e.type === 2 || e.type === 4); }
      chunks.push({ ...c, tabId, pageId: `p${tabId}-${c.pageId}`, t0: c.t0 + dt, t1: isIdle ? c.t0 + dt + 1 : c.t1 + dt, events: ev });
    }
    if (!isIdle) for (const st of s.steps) steps.push({ ...st, tabId, ts: st.ts + dt, url: st.url });
  }
  const out = { ...d, session: { ...d.session, name: `Demo ${active + idle}-tab run` }, tabs, chunks, steps };
  fs.writeFileSync(file, JSON.stringify(out));
  return file;
}

if (process.argv[1] && process.argv[1].endsWith('many-tabs.mjs') && process.argv[2]) {
  manyTabsSession(path.resolve(process.argv[2]), { active: Number(process.argv[3] || 9), idle: Number(process.argv[4] || 20) });
}
