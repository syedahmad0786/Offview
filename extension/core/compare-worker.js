import * as dbm from '../db.js';
import { getLanes, openScreenDB } from '../screen/store.js';
import { compareRuns, projectRun } from './compare-runs.js';
import { fmtDate } from './format.js';
import { displayName } from './library-search.js';
import { studioSopOptions } from './names.js';
import { recordingForExport, sopNotReady } from './studio-sop.js';

async function lanes(id) {
  const db = await openScreenDB();
  try { return await getLanes(db, id); }
  finally { db.close(); }
}

async function readRun(db, id, settings, preferIndex = false) {
  const { detect: D, privacy } = globalThis.ABX;
  const { model, replay, opts } = await recordingForExport(db, id, { dbm, settings, D, lanes, preferIndex });
  const full = await studioSopOptions({ model, replay, db }, opts, D);
  const privateUrls = new Map();
  const run = projectRun(model, full, url => {
    if (!privateUrls.has(url)) privateUrls.set(url, !!url && !!privacy.privateFor(url, settings));
    return privateUrls.get(url);
  });
  const current = await dbm.get(db, 'sessions', id);
  if (sopNotReady(current) || current.sourceRevision !== model.session.sourceRevision ||
      current.chatHidden !== model.session.chatHidden || JSON.stringify(current.blurNodes) !== JSON.stringify(model.session.blurNodes)) {
    throw new Error('Recording changed');
  }
  return run;
}

async function choices(db, { exclude, offset, query, settings }) {
  const list = await dbm.listSessions(db, { icons: false });
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (name, date) => {
    const text = `${name} ${fmtDate(date)}`.toLowerCase();
    return words.every(word => text.includes(word));
  };
  let sent = 0, unavailable = 0;
  for (let i = offset; i < list.length; i++) {
    const s = list[i];
    if (s.id === exclude || sopNotReady(s) || !matches(displayName(s), s.startedAt)) continue;
    try {
      const { id, name, date, duration, steps } = await readRun(db, s.id, settings, true);
      if (!matches(name, date)) continue;
      if (sent >= 10) { postMessage({ next: i, unavailable }); return; }
      postMessage({ choice: { id, name, date, duration, count: steps.length } });
      sent++;
    } catch { if (!words.length) unavailable++; }
  }
  postMessage({ next: null, unavailable });
}

self.onmessage = async ({ data }) => {
  let db;
  try {
    db = await dbm.openDB();
    const { left, right, settings } = data;
    if (data.query != null) return await choices(db, data);
    const a = left ? await readRun(db, left, settings) : null;
    const b = right ? await readRun(db, right, settings) : null;
    postMessage({ a, b, diff: a && b ? compareRuns(a, b) : null });
  } catch { postMessage({ error: true }); }
  finally { db?.close(); }
};
