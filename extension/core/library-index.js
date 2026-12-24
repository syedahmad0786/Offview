import { get, getAllBySession, loadReplayIndex, loadSession, sopChunks } from '../db.js';
import { getLanes, openScreenDB } from '../screen/store.js';
import { indexedSopOptions, sopOptions } from './names.js';
import { buildReplayOverview, buildSession } from './session.js';
import { maskLearned, matchingMoments, recordingDocument } from './library-search.js';
import { interactionTime, recordingTime } from './summary.js';

async function lanes(id) {
  const db = await openScreenDB();
  try { return await getLanes(db, id); }
  finally { db.close(); }
}

export async function indexRecording(db, session, settings) {
  const { id, sourceRevision } = session;
  const [index, key, screens, tabs, steps] = await Promise.all([
    loadReplayIndex(db, session),
    session.typed?.h?.length ? get(db, 'abxEchoKeys', id) : null,
    session.screenLanes?.length ? lanes(id) : [],
    session.indexedReplay ? getAllBySession(db, 'tabs', id, { icons: false }) : null,
    session.indexedReplay ? getAllBySession(db, 'steps', id) : null,
  ]);
  if (!index) {
    const dump = steps && session.chunkCount === 0 ? { session, tabs, steps, chunks: [] } : await loadSession(db, id);
    const model = buildSession({ ...dump, screens }, { density: false });
    const doc = recordingDocument(model, settings, key);
    maskLearned(doc, sopOptions({}, model, globalThis.ABX.detect));
    return { sourceRevision, doc, checked: true, activity: interactionTime(model.steps, recordingTime(session)) };
  }
  const model = buildReplayOverview(index, tabs, steps, { screens });
  return { sourceRevision, doc: recordingDocument(model, settings, key), checked: false, activity: interactionTime(model.steps, recordingTime(session)) };
}

export async function findRecording(db, session, entry, words) {
  const hit = matchingMoments(entry.doc, words);
  if (!hit || entry.checked) return hit;
  const names = await indexedSopOptions({}, { session }, globalThis.ABX.detect, sopChunks(db, session, { search: true }));
  maskLearned(entry.doc, names);
  entry.checked = true;
  return matchingMoments(entry.doc, words);
}
