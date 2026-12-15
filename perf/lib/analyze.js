// Runs inside an extension page (chrome-extension://<id>/...), so it can read the extension's
// IndexedDB directly. Works for the v0.1 schema (store `chunks`, events inline) and the v1
// schema (store `chunks2`, gzip in `z` or plain `json`, deduped strings in `blobs`).
// Exported as a string-able function: run.mjs passes it to Runtime.evaluate.
export async function analyzeSession({ sessionId, startedAt, stoppedAt, gapMs, excluded, after }) {
  const req = indexedDB.open('afr');
  const db = await new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
  const stores = [...db.objectStoreNames];
  const has = (s) => stores.includes(s);
  const all = (store, index, key) => new Promise((res, rej) => {
    const st = db.transaction(store).objectStore(store);
    const r = index ? st.index(index).getAll(key) : st.getAll();
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const each = (store, key, fn) => new Promise((res, rej) => {
    const r = db.transaction(store).objectStore(store).index('session').openCursor(IDBKeyRange.only(key));
    const pending = [];
    r.onsuccess = () => { const c = r.result; if (!c) return Promise.all(pending).then(res, rej); pending.push(fn(c.value)); c.continue(); };
    r.onerror = () => rej(r.error);
  });
  const gunzip = async (z) => new Response(new Blob([z]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  const enc = new TextEncoder();
  const session = await new Promise((res) => { const r = db.transaction('sessions').objectStore('sessions').get(sessionId); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null); });
  const tabRecs = has('tabs') ? await all('tabs', 'session', sessionId) : [];
  const stepCount = has('steps') ? (await all('steps', 'session', sessionId)).length : 0;
  const tabs = new Map();
  const T = (tabId) => {
    if (!tabs.has(tabId)) tabs.set(tabId, { tabId, chunks: 0, events: 0, bytesJson: 0, bytesStored: 0, fullSnapshots: 0, firstFullBytes: 0, fullBytes: 0, firstEventTs: null, lastEventTs: null, intervals: [], pages: {}, types: {}, eventTimes: [] });
    return tabs.get(tabId);
  };
  const addEvents = (t, events, pageId) => {
    for (const e of events) {
      t.events++;
      t.types[e.type] = (t.types[e.type] || 0) + 1;
      if (e.type === 2) {
        const b = enc.encode(JSON.stringify(e)).length;
        if (!t.fullSnapshots) t.firstFullBytes = b;
        t.fullSnapshots++; t.fullBytes += b;
      }
      if (t.firstEventTs === null || e.timestamp < t.firstEventTs) t.firstEventTs = e.timestamp;
      if (t.lastEventTs === null || e.timestamp > t.lastEventTs) t.lastEventTs = e.timestamp;
      t.eventTimes.push(e.timestamp);
    }
    const p = t.pages[pageId] || (t.pages[pageId] = { events: 0, seqs: [] });
    p.events += events.length;
  };
  let schema = 'v0.1';
  let blobBytesRaw = 0, blobBytesStored = 0, blobCount = 0;
  const blobRefs = {};
  const blobSizes = {};
  if (has('chunks2')) {
    const n = await new Promise((res) => { const r = db.transaction('chunks2').objectStore('chunks2').index('session').count(IDBKeyRange.only(sessionId)); r.onsuccess = () => res(r.result); r.onerror = () => res(0); });
    if (n > 0) schema = 'v2';
  }
  if (schema === 'v2') {
    await each('chunks2', sessionId, async (c) => {
      const t = T(c.tabId);
      t.chunks++;
      const json = c.z ? await gunzip(c.z) : (c.json || '[]');
      t.bytesJson += c.raw || enc.encode(json).length;
      t.bytesStored += c.z ? c.z.byteLength : enc.encode(c.json || '').length;
      t.intervals.push([c.t0, c.t1]);
      for (const m of json.matchAll(/\\u0000abx:([0-9A-Za-z_-]+)/g)) blobRefs[m[1]] = (blobRefs[m[1]] || 0) + 1;
      let events = [];
      try { events = JSON.parse(json); } catch { /* ignore */ }
      addEvents(t, events, c.pageId);
      t.pages[c.pageId].seqs.push(c.seq);
    });
    if (has('blobs')) await each('blobs', sessionId, async (b) => { blobCount++; blobBytesRaw += b.raw || 0; blobBytesStored += b.z ? b.z.byteLength : 0; blobSizes[b.hash] = { raw: b.raw || 0, stored: b.z ? b.z.byteLength : 0 }; });
  } else if (has('chunks')) {
    await each('chunks', sessionId, async (c) => {
      const t = T(c.tabId);
      t.chunks++;
      const b = enc.encode(JSON.stringify(c.events)).length;
      t.bytesJson += b; t.bytesStored += b;
      t.intervals.push([c.t0, c.t1]);
      addEvents(t, c.events, c.pageId);
    });
  }
  const out = [];
  for (const t of tabs.values()) {
    const rec = tabRecs.find((x) => x.tabId === t.tabId) || {};
    // Coverage gaps: stretches longer than gapMs with no event while the tab was not frozen/discarded.
    const ex = (excluded && excluded[t.tabId]) || [];
    const times = t.eventTimes.sort((a, b) => a - b);
    const gaps = [];
    let maxGap = 0;
    const lo = Math.max(startedAt, times[0] || startedAt);
    for (let i = 1; i <= times.length; i++) {
      const a = i === 0 ? lo : times[i - 1];
      const b = i < times.length ? times[i] : stoppedAt;
      if (b - a <= gapMs) continue;
      const covered = ex.some(([x, y]) => x < b && y > a);
      if (covered) continue;
      gaps.push([a, b]);
      maxGap = Math.max(maxGap, b - a);
    }
    const seqHoles = [];
    for (const [pid, p] of Object.entries(t.pages)) {
      if (!p.seqs.length) continue;
      const s = [...new Set(p.seqs)].sort((a, b) => a - b);
      for (let i = 1; i < s.length; i++) if (s[i] !== s[i - 1] + 1) seqHoles.push(`${pid}:${s[i - 1]}->${s[i]}`);
      if (s[0] > 1) seqHoles.push(`${pid}:start@${s[0]}`);
    }
    out.push({
      tabId: t.tabId, url: rec.url || '', title: rec.title || '', status: rec.status || null,
      chunks: t.chunks, events: t.events, bytesJson: t.bytesJson, bytesStored: t.bytesStored,
      fullSnapshots: t.fullSnapshots, firstFullBytes: t.firstFullBytes, fullBytes: t.fullBytes,
      firstEventTs: t.firstEventTs, lastEventTs: t.lastEventTs, pageIds: Object.keys(t.pages).length,
      types: t.types, gaps: gaps.length, maxGapMs: maxGap, gapList: gaps.slice(0, 10), seqHoles,
      startLatencyMs: t.firstEventTs === null ? null : t.firstEventTs - startedAt,
      eventsAfter: after && after[t.tabId] ? times.filter((x) => x > after[t.tabId]).length : null,
    });
  }
  db.close();
  return {
    schema, stores, session, registeredTabs: tabRecs.map((r) => ({ tabId: r.tabId, url: r.url, status: r.status || null })),
    steps: stepCount, blobs: { count: blobCount, bytesRaw: blobBytesRaw, bytesStored: blobBytesStored,
      refs: Object.values(blobRefs).reduce((x, y) => x + y, 0),
      // what the same strings would cost if every reference carried its own copy (dedupe off)
      inlinedRaw: Object.entries(blobRefs).reduce((x, [h, n]) => x + n * ((blobSizes[h] || {}).raw || 0), 0),
      inlinedStored: Object.entries(blobRefs).reduce((x, [h, n]) => x + n * ((blobSizes[h] || {}).stored || 0), 0) }, tabs: out,
  };
}
