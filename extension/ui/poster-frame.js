// The Library's poster painter, loaded in a hidden frame of library.html (ui/library-posters.js). It draws a
// recording's poster and hover frames with the renderer that draws agent pictures (media/snapshot-source.js): the
// recorded page is replayed offline with Studio's mask rules, scanned by Studio's blur scanner (names,
// typed text, URLs in text always on; amounts as the person set them), serialised without scripts or loading URLs, decoded and verified. Typed
// values are never in it; sites the person keeps private are not drawn at all. Its own frame keeps the replay
// policy, the replay library and the replayed documents out of the Library page and is thrown away when idle.
// Nothing is stored: each picture goes back to the Library as JPEG bytes and lives in its memory only.
import '../shared/privacy.js';
import '../shared/words.js';
import '../shared/given-names.js';
import '../shared/place-names.js';
import '../shared/detect.js';
import { openDB, get, getAllBySession, loadReplayIndex, loadReplayWindow } from '../db.js';
import { buildReplayOverview } from '../core/session.js';
import { exportPrivacyIssue } from '../core/export-privacy.js';
import { openSnapshotSource } from '../media/snapshot-source.js';
import { deadline } from '../media/deadline.js';
import { posterMoments, scrubMoments, isBlankFrame, SCRUB_FRAMES } from '../core/library-card.js';

export const WIDTH = 640, HEIGHT = 360;
const PAPER = '#FAF7F2';

class Skip extends Error { constructor(reason) { super(reason); this.name = 'PosterSkip'; } }

async function open(id, signal) {
  const D = globalThis.ABX.detect, P = globalThis.ABX.privacy;
  const db = await openDB();
  let source = null;
  const close = () => { try { source?.close(); } catch { /* */ } db.close(); };
  try {
    const session = await get(db, 'sessions', id);
    if (!session || session.discardedAt || !session.endedAt) throw new Skip('not finished');
    // only a sealed recording (Stop's last batches saved, its revision set): its typed-text tags are final
    if (!session.sourceRevision) throw new Skip('not sealed');
    if (session.pendingScreenTrim) throw new Skip('trim pending');
    if (session.damaged?.all) throw new Skip('damaged');
    // As for agent pictures: canvas capture is content no detector has read.
    if (session.settings?.recordCanvas) throw new Skip('canvas');
    const index = await loadReplayIndex(db, session);
    if (!index) throw new Skip('no replay index');
    const [tabs, steps] = await Promise.all(['tabs', 'steps'].map((store) => getAllBySession(db, store, id)));
    const model = buildReplayOverview(index, tabs, steps);
    const texts = [], urls = [];
    for (const t of model.tabs) {
      texts.push(t.title, t.url, t.firstUrl);
      urls.push(t.url, t.firstUrl);
      for (const n of t.navs || []) { texts.push(n.title, n.url); urls.push(n.url); }
    }
    for (const s of model.steps) if (s.url || s.title) texts.push(s.url, s.title);
    const stored = await chrome.storage.local.get(P.SETTINGS_KEY);
    const saved = P.withDefaults(stored[P.SETTINGS_KEY]);
    const typedKey = session.typed?.h?.length ? await get(db, 'abxEchoKeys', session.id) : null;
    const b = saved.blur || {};
    const blur = { amounts: !!b.amounts, names: b.names !== false, terms: b.terms || [], knownNames: [],
      self: D.selfIdentifiers ? D.selfIdentifiers(texts.filter(Boolean)) : [],
      site: D.siteWords ? D.siteWords(urls.filter(Boolean)) : new Set(), typed: typedKey ? { key: typedKey, h: new Set(session.typed.h) } : null };
    if (exportPrivacyIssue(session, blur)) throw new Skip('typed-text protection unavailable');
    const settings = { ...saved, replayOffline: true, privateSuggested: true };
    const read = (range) => loadReplayWindow(db, index, range);
    source = await openSnapshotSource({ model, settings, blur, read, signal });
    // the recording is still the one read above (same revision, not discarded) once its pictures are drawn
    const same = async () => { const now = await get(db, 'sessions', id); return !!now && !now.discardedAt && now.sourceRevision === session.sourceRevision; };
    return { model, source, close, same };
  } catch (e) { close(); throw e; }
}

// One recorded page picture, scaled to the card's width and anchored at the top of the page. null: nothing to show.
async function still(o, moment, signal) {
  let f;
  try { f = await deadline(o.source.frameAt(moment.tabId, moment.t, signal), signal, 15000, 'The page took too long to draw.'); }
  catch (e) { if (signal?.aborted) throw e; return null; }
  const scene = f?.coverage === 'page' ? f.scene : null;
  if (!scene?.image || !(scene.width > 0) || !(scene.height > 0)) return null;
  const c = new OffscreenCanvas(WIDTH, HEIGHT);
  const g = c.getContext('2d', { alpha: false, willReadFrequently: true });
  g.fillStyle = PAPER;
  g.fillRect(0, 0, WIDTH, HEIGHT);
  const k = WIDTH / scene.width;
  const srcH = Math.min(scene.height, HEIGHT / k);
  g.imageSmoothingQuality = 'high';
  g.drawImage(scene.image, 0, 0, scene.width, srcH, 0, 0, WIDTH, srcH * k);
  if (isBlankFrame(g.getImageData(0, 0, WIDTH, HEIGHT).data)) return null;
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.82 });
  return blob.arrayBuffer();
}

// kind 'poster': the first real picture after the first step. kind 'scrub': SCRUB_FRAMES pictures across the
// recording (a moment that cannot be drawn is null; the Library shows the poster there).
async function paint(id, kind, signal) {
  let o;
  try { o = await open(id, signal); }
  catch (e) { if (e instanceof Skip || e?.name === 'SnapshotError') return { frames: [], skipped: e.message || e.name }; throw e; }
  try {
    if (kind === 'scrub') {
      const frames = [];
      for (const m of scrubMoments(o.model, SCRUB_FRAMES)) frames.push(await still(o, m, signal));
      return await o.same() ? { frames } : { frames: [], skipped: 'changed' };
    }
    for (const m of posterMoments(o.model)) {
      const frame = await still(o, m, signal);
      if (frame) return await o.same() ? { frames: [frame], moment: m } : { frames: [], skipped: 'changed' };
    }
    return { frames: [] };
  } finally { o.close(); }
}

globalThis.abxPosters = { paint, WIDTH, HEIGHT };
globalThis.dispatchEvent(new Event('abx-posters-ready'));
