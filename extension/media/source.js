// Frame source for agent media: "what does lane L show at time t", as verified, privacy-checked content.
// open() -> frameAt() -> a frame the painter can draw. Two implementations sit behind it:
//   page-layout (media/snapshot-source.js): the real page layout from the background renderer's seam.
//   text-rows (this file): the protected scene and layout modules; pages are rebuilt from recorded events in
//   two-minute windows, measured in a sandboxed frame, and only verified text rows are drawn.
// The page layout is used wherever it can run; the text rows are the fallback, never a silent mix: one recording
// is drawn by one of them, and every result names which (source.kind). Memory is bounded in both: a few windows.
import { createProtectedSceneWindow, ProtectedSceneError } from '../core/protected-agent-scene.js';
import { createProtectedLayout, prepareProtectedLayout, ProtectedChecksumError } from '../core/protected-agent-layout.js';
import { openSnapshotSource } from './snapshot-source.js';
import { deadline } from './deadline.js';
import { omitted } from './omissions.js';

export { deadline };

const WINDOW_MS = 120_000;
const KEEP = 3;

// model: replay overview; read({ from, to, tabIds }) -> { chunks }; settings, blur: as the protected video uses.
// rows: true asks for the text rows outright. onFallback(reason) is told why the page layout could not run.
export async function openProtectedSource({ rows = false, onFallback, ...args }) {
  if (!rows) {
    try { return await openSnapshotSource(args); }
    catch (e) {
      if (args.signal?.aborted) throw e;
      onFallback?.(String(e?.reason || e?.name || 'error').slice(0, 40));
    }
  }
  return openRowSource(args);
}

async function openRowSource({ model, settings, blur, read, signal }) {
  const layout = await createProtectedLayout(signal);
  signal = null;
  const tabs = new Map(model.tabs.filter((t) => t.kind !== 'screen').map((t) => [t.tabId, t]));
  const windows = [];
  let reads = 0;

  async function windowFor(tabId, t, signal) {
    let w = windows.find((x) => x.tabId === tabId && t >= x.from && t < x.to);
    if (w && t < w.last) { w.frame = make(w); w.last = -Infinity; }
    if (!w) {
      const from = model.start + Math.floor((t - model.start) / WINDOW_MS) * WINDOW_MS;
      const to = Math.min(Math.max(model.end, from + 1), from + WINDOW_MS);
      const data = await deadline(Promise.resolve(read({ from, to, tabIds: [tabId] })), signal, 30_000, 'The recording could not be read in time.');
      reads++;
      w = { tabId, from, to: Math.max(to, t + 1), chunks: data?.chunks || [], last: -Infinity };
      w.frame = make(w);
      windows.push(w);
      while (windows.length > KEEP) windows.shift();
    }
    return w;
  }
  function make(w) {
    try {
      return createProtectedSceneWindow(w.chunks, tabs.get(w.tabId), settings, blur, model.session.settings, model.session.blurNodes, layout.measure);
    } catch (e) {
      if (!(e instanceof ProtectedSceneError)) throw e;
      return null;
    }
  }

  return {
    kind: 'text-rows',
    get reads() { return reads; },
    // -> { coverage: 'page' | 'masked' | 'omitted', scene?, site, reason? }
    async frameAt(tabId, t, signal) {
      signal?.throwIfAborted();
      if (!tabs.has(tabId)) return omitted('', 'lane');
      const w = await windowFor(tabId, t, signal);
      let scene = null;
      try { scene = w.frame?.(t); w.last = t; }
      catch (e) {
        if (!(e instanceof ProtectedSceneError)) throw e;
        w.frame = null;
      }
      if (scene?.coverage === 'masked') return { coverage: 'masked', site: scene.site || '' };
      if (!scene?.raster?.rows.length) return omitted(scene?.site, scene?.coverage === 'unavailable' ? 'no_snapshot' : 'text_rows');
      try { await deadline(prepareProtectedLayout(scene), signal, 8000, 'The page layout took too long.'); }
      catch (e) {
        if (signal?.aborted) throw e;
        if (e instanceof ProtectedChecksumError) return omitted(scene.site, 'integrity');
        if (e?.name === 'TimeoutError') return omitted(scene.site, 'layout_timeout');
        throw e;
      }
      return { coverage: 'page', site: scene.site || '', scene };
    },
    close() { windows.length = 0; layout.close(); },
  };
}
