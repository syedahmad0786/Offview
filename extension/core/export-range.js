import { get, loadReplayIndex, loadReplayWindow, openDB } from '../db.js';
import { REPLAY_WINDOW_MS } from './replay-window.js';
import { buildReplayStage } from './session.js';
import { selectVideoModel } from './export-scenes.js';
import { sameRecording } from './video-spool-files.js';

export async function openRangeSource(overview, expected, signal) {
  const db = await openDB();
  const close = () => db.close();
  const check = async () => {
    const session = await get(db, 'sessions', overview.session.id);
    if (!session || !sameRecording(session, expected)) throw new Error('This recording changed. Reopen it before exporting.');
    return session;
  };
  try {
    signal?.throwIfAborted();
    signal?.addEventListener('abort', close, { once: true });
    const session = await check();
    signal?.throwIfAborted();
    const index = await loadReplayIndex(db, session);
    signal?.throwIfAborted();
    if (!index) throw new Error('The recording index is unavailable.');
    const readChunks = async range => {
      signal?.throwIfAborted();
      await check();
      const loaded = await loadReplayWindow(db, index, range);
      signal?.throwIfAborted();
      await check();
      return loaded;
    };
    return {
      readChunks,
      async read(time, tabIds) {
        const from = Math.max(overview.start, Math.min(time, overview.end));
        const range = { from, to: Math.min(overview.end, from + REPLAY_WINDOW_MS) };
        const selected = selectVideoModel(overview, tabIds);
        const { chunks, bytes, reads } = await readChunks({ ...range, tabIds: selected.tabs.map(t => t.tabId) });
        const model = buildReplayStage(selected, chunks, range);
        return { model, range, bytes, reads };
      },
      check, close,
    };
  } catch (e) { close(); throw e; }
  finally { signal?.removeEventListener('abort', close); }
}
