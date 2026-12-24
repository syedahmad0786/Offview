import { chatSameKey, txDone } from '../db.js';
import { CHAT_PER_RECORDING, isChat, taskRow } from './conversation.js';
import { buildReplayOverview, privateModel } from './session.js';

export async function readLiveIndex(db, id, previous) {
  const tx = db.transaction(['sessions', 'tabs', 'steps', 'replayPages', 'abxEchoKeys']);
  const session = tx.objectStore('sessions').get(id);
  const bySession = name => tx.objectStore(name).index('session');
  const tabs = bySession('tabs').getAll(id);
  const pages = bySession('replayPages').getAll(id);
  const key = tx.objectStore('abxEchoKeys').get(id);
  const steps = bySession('steps');
  const count = steps.count(id);
  let rows;
  count.onsuccess = () => {
    const prior = previous?.session.chatRev === session.result?.chatRev ? previous?.rows : null;
    const added = count.result - (prior?.length || 0);
    if (prior && !added) rows = prior;
    else if (prior && added > 0 && steps.getAllRecords) {
      const tail = steps.getAllRecords({ query: id, direction: 'prev', count: added });
      tail.onsuccess = () => { rows = prior.concat(tail.result.reverse().map(r => r.value)); };
    } else {
      const all = steps.getAll(id);
      all.onsuccess = () => { rows = all.result; };
    }
  };
  await txDone(tx);
  if (!session.result || session.result.discardedAt || session.result.endedAt) return null;
  const { startedAt, typed, chatHidden, chatSource, codeHidden, chatRev, settings, blurNodes, pageBlur, startsClear, originalFields, imported, agents } = session.result;
  if (typed?.h?.length && !key.result) throw new Error('Typed-text protection is unavailable.');
  return {
    session: { startedAt, typed, chatHidden, ...(chatSource && { chatSource }), codeHidden: codeHidden ?? settings?.hideCode, chatRev, blurNodes,
      ...(pageBlur && { pageBlur }), ...(startsClear && { startsClear }), ...(originalFields && { originalFields }), ...(imported && { imported }), ...(agents && { agents }) },
    rows, key: key.result, tabs: tabs.result, pages: pages.result.filter(p => Number.isFinite(p.firstFull)),
  };
}

export function liveSteps(rows, { aside, preview = [] }) {
  const stored = aside ? rows : rows.filter(r => r.src !== 'aside');
  if (!preview.length) return stored;
  const seen = new Set(), posted = new Map();
  let count = 0;
  for (const row of stored) {
    if (!isChat(row)) continue;
    count++;
    if (row.mid) seen.add(row.mid);
    if (taskRow(row)) continue;
    const key = chatSameKey(row.role, row.text);
    if (!posted.has(key)) posted.set(key, []);
    posted.get(key).push(row);
  }
  const echoes = new Set(), fresh = [];
  for (const row of preview) {
    if (seen.has(row.mid)) continue;
    const echo = posted.get(chatSameKey(row.role, row.text))?.shift();
    if (echo) echoes.add(echo);
    fresh.push(!row.intent && echo?.intent ? { ...row, intent: echo.intent } : row);
  }
  const limit = CHAT_PER_RECORDING - count + echoes.size;
  if (fresh.length > limit) fresh.splice(fresh[0]?.opening ? 1 : 0, fresh.length - limit);
  return stored.filter(row => !echoes.has(row)).concat(fresh);
}

export function liveSession(index, update, isPrivate, now) {
  const { session, tabs, pages } = index;
  const rows = liveSteps(index.rows, update);
  const first = pages.length ? pages.reduce((ts, p) => Math.min(ts, p.t0), Infinity) :
    rows.reduce((ts, r) => isChat(r) && r.intent !== 'trace' ? Math.min(ts, r.ts) : ts, Infinity);
  const clock = { session, start: Number.isFinite(first) ? first : session.startedAt, end: now, pages };
  const model = buildReplayOverview(clock, tabs, rows);
  return { ...privateModel(model, isPrivate), live: true };
}
