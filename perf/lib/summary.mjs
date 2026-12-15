// Turns one run result into a compact summary (also used by perf/report.mjs).
const MB = 1e6;
const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

// On-disk model for Chromium's SQLite IndexedDB backend: bytes per record beyond its key+value
// (row header, records_by_key index, B-tree page slack) and bytes per index entry.
export function diskModel(st) {
  if (!st || !st.sqlite) return st ? { backend: st.backend, fileMB: r2(st.diskBytes / MB) } : null;
  const q = st.sqlite;
  const stores = q.stores;
  const recs = Object.values(stores).reduce((s, x) => s + x.records, 0);
  const payload = Object.values(stores).reduce((s, x) => s + x.valueBytes + x.keyBytes, 0);
  const tb = q.tableBytes || {};
  const recTable = (tb.records || 0) + (tb.records_by_key || 0);
  const idxTable = (tb.index_references || 0) + (tb.index_references_by_key || 0);
  return {
    backend: 'sqlite', fileMB: r2(q.fileBytes / MB), freeMB: r2(q.freeBytes / MB), usedMB: r2((q.fileBytes - q.freeBytes) / MB), otherDbMB: r2(((st.databases || []).filter((d) => d !== q).reduce((x, d) => x + d.fileBytes, 0)) / MB), records: recs, indexEntries: q.indexEntries,
    valuesMB: Object.fromEntries(Object.entries(stores).map(([k, v]) => [k, r2(v.valueBytes / MB)])),
    chunkRecords: (stores.chunks2 || stores.chunks || {}).records || 0,
    compressedByBrowser: Object.fromEntries(Object.entries(stores).map(([k, v]) => [k, v.compressedRecords])),
    overheadPerRecordB: recs && tb.records ? Math.round((recTable - payload) / recs) : null,
    bytesPerIndexEntryB: q.indexEntries && tb.index_references ? Math.round(idxTable / q.indexEntries) : null,
    recordsTableMB: r2(recTable / MB), indexTableMB: r2(idxTable / MB), payloadMB: r2(payload / MB),
  };
}

export function summarize(res) {
  const min = res.durationSec / 60;
  const cpu = res.cpu || { byType: {} };
  const ct = (k) => (cpu.byType[k] ? cpu.byType[k].cpuSec : 0);
  const out = {
    run: res.name, chromium: res.env.chromium, render: res.env.renderMode, tabsOpened: res.tabs.length, minutes: r2(min),
    cpu: {
      windowSec: r1(cpu.windowSec || 0), totalSec: cpu.totalCpuSec,
      rendererSec: ct('renderer'), extensionSec: ct('extension'), browserSec: ct('browser'), gpuSec: ct('gpu-process'),
      utilitySec: r2(ct('utility') + ct('storage')),
      rendererPctCorePerTab: r2((ct('renderer') / (cpu.windowSec || 1) / res.tabs.length) * 100),
    },
    memMB: cpu.memEnd ? { pssEnd: r1(cpu.memEnd.total / MB), pssPeak: r1(cpu.memPeak.total / MB), rendererPssEnd: r1(((cpu.memEnd.byType.renderer || {}).pss || 0) / MB), extensionPssEnd: r1(((cpu.memEnd.byType.extension || {}).pss || 0) / MB) } : null,
    swHeapMB: (res.heap || []).map((h) => (h.heap ? r1(h.heap.usedSize / MB) : null)),
  };
  if (res.control || !res.analysis) return out;
  const a = res.analysis;
  const tabs = a.tabs;
  const captured = tabs.filter((t) => t.events > 0);
  const sum = (arr, k) => arr.reduce((s, t) => s + (t[k] || 0), 0);
  const bytesJson = sum(tabs, 'bytesJson') + (a.blobs ? a.blobs.bytesRaw : 0);
  const bytesStored = sum(tabs, 'bytesStored') + (a.blobs ? a.blobs.bytesStored : 0);
  const est = (res.storageAfter.estimate.usage || 0) - (res.storageBefore.estimate.usage || 0);
  const disk = (res.storageAfter.idbDiskBytes || 0) - (res.storageBefore.idbDiskBytes || 0);
  out.capture = {
    schema: a.schema, registeredTabs: a.registeredTabs.length, capturedTabs: captured.length,
    withFullSnapshot: tabs.filter((t) => t.fullSnapshots > 0).length, steps: a.steps,
    events: sum(tabs, 'events'), eventsPerSecMedianTab: median(tabs.map((t) => t.eventsPerSec)), eventsPerSecMaxTab: Math.max(0, ...tabs.map((t) => t.eventsPerSec)),
  };
  out.storage = {
    jsonMB: r2(bytesJson / MB), storedMB: r2(bytesStored / MB), estimateDeltaMB: r2(est / MB), idbDiskDeltaMB: r2(disk / MB),
    storedMBPerMin: r2(bytesStored / MB / min), estimateMBPerMin: r2(est / MB / min),
    settledDiskMB: res.storageSettled && res.storageSettled.diskBytes !== undefined ? r2(res.storageSettled.diskBytes / MB) : null,
    settledDiskMBPerMin: res.storageSettled && res.storageSettled.diskBytes !== undefined ? r2(res.storageSettled.diskBytes / MB / min) : null,
    backend: res.storageSettled ? res.storageSettled.backend : null,
    blobs: a.blobs,
    settledBeforeCompactionMB: res.storageSettledBefore && res.storageSettledBefore.diskBytes !== undefined ? r2(res.storageSettledBefore.diskBytes / MB) : null,
    disk: diskModel(res.storageSettled),
    diskBeforeCompaction: diskModel(res.storageSettledBefore),
    compaction: res.compaction || null,
  };
  const byType = {};
  for (const t of tabs) {
    const k = t.type || 'other';
    const b = byType[k] || (byType[k] = { tabs: 0, jsonMB: 0, storedMB: 0, events: 0, firstFullKB: [], fullSnapshots: 0 });
    b.tabs++; b.jsonMB += t.bytesJson / MB; b.storedMB += t.bytesStored / MB; b.events += t.events; b.fullSnapshots += t.fullSnapshots;
    if (t.firstFullBytes) b.firstFullKB.push(t.firstFullBytes / 1000);
  }
  for (const b of Object.values(byType)) {
    b.storedMBPerMinPerTab = r2(b.storedMB / min / b.tabs);
    b.eventsPerSecPerTab = r2(b.events / res.durationSec / b.tabs);
    b.firstFullKB = b.firstFullKB.length ? Math.round(b.firstFullKB.reduce((s, x) => s + x, 0) / b.firstFullKB.length) : null;
    b.jsonMB = r2(b.jsonMB); b.storedMB = r2(b.storedMB);
  }
  out.byType = byType;
  out.drops = {
    tabsWithoutData: res.tabs.filter((p) => !tabs.some((t) => t.tabId === p.tabId || (p.oldTabId && t.tabId === p.oldTabId))).map((p) => `${p.i}:${p.type}`),
    tabsWithoutFullSnapshot: tabs.filter((t) => !t.fullSnapshots).map((t) => `${t.i}:${t.type}`),
    tabsWithGaps: tabs.filter((t) => t.gaps > 0).map((t) => `${t.i}:${t.type} (${t.gaps}, max ${r1(t.maxGapMs / 1000)} s)`),
    maxGapSec: r1(Math.max(0, ...tabs.map((t) => t.maxGapMs)) / 1000),
    seqHoles: tabs.reduce((s, t) => s + (t.seqHoles ? t.seqHoles.length : 0), 0),
    startLatencyMedianMs: median(tabs.map((t) => t.startLatencyMs).filter((x) => x !== null)),
  };
  out.lifecycle = res.tabs.filter((p) => p.freeze || p.discard || p.hold).map((p) => {
    const t = tabs.find((x) => x.tabId === p.tabId) || tabs.find((x) => p.oldTabId && x.tabId === p.oldTabId);
    const registered = a.registeredTabs.some((x) => x.tabId === p.tabId);
    if (p.hold) return { tab: `${p.i}:${p.type}`, action: 'frozen before Start, never resumed', registered, status: (a.registeredTabs.find((x) => x.tabId === p.tabId) || {}).status || null, capturedAfter: null, eventsAfter: t ? t.events : 0, fullSnapshots: t ? t.fullSnapshots : 0, pageIds: t ? t.pageIds : 0 };
    return { tab: `${p.i}:${p.type}`, action: p.freeze ? 'frozen' : 'discarded', capturedAfter: t ? (t.eventsAfter || 0) > 0 : false, eventsAfter: t ? t.eventsAfter : 0, fullSnapshots: t ? t.fullSnapshots : 0, pageIds: t ? t.pageIds : 0 };
  });
  if (res.swKill) out.swKill = res.swKill;
  if (res.viewer) {
    out.viewer = {};
    for (const [m, v] of Object.entries(res.viewer)) out.viewer[m] = { medianFps: v.playing.medianFps, avgFps: v.playing.avgFps, p95FrameMs: v.playing.p95FrameMs, droppedPct: v.playing.droppedPct, loadMs: v.loadMs, iframes: v.iframes, idleMedianFps: v.idle.medianFps, blurOn: v.blurOn ?? null, playState: v.playButtonAfterSpace ?? null };
  }
  if (res.openedByExtension && res.openedByExtension.length) out.openedByExtension = res.openedByExtension;
  return out;
}
