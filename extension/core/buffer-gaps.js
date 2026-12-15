export function bufferGap(s) {
  return s?.kind === 'gap' && !s.reason && typeof s.pageId === 'string' && !!s.pageId && Number.isInteger(s.tabId) &&
    Number.isSafeInteger(s.fromSeq) && Number.isSafeInteger(s.toSeq) && Number.isFinite(s.from) && Number.isFinite(s.to);
}

export function replaySteps(rows, chunks) {
  const seen = new Set();
  let saved;
  return rows.filter(s => {
    if (!bufferGap(s)) return true;
    const key = JSON.stringify([s.tabId, s.pageId, s.fromSeq, s.toSeq, s.from, s.to]);
    if (seen.has(key)) return false;
    seen.add(key);
    if (s.fromSeq !== s.toSeq || !chunks?.length) return true;
    saved ??= new Set(chunks.filter(c => c?.events?.length).map(c => JSON.stringify([c.tabId, c.pageId, c.seq, c.seq, c.t0, c.t1])));
    return !saved.has(key);
  });
}
