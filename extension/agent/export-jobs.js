// What the export job runner (agent/jobs.mjs) asks this worker over the private debugging pipe. No page, message or
// bridge command reaches these functions. The runner has already checked who owns the recording.
import { STATE_KEY } from '../core/export-jobs.js';

const VIEWER_KEY = 'abxViewer';
const HIDING_SETTINGS = ['blur', 'studioAmounts', 'chatInVideo', 'privateSites', 'privateSuggested'];
const HIDING_CHOICES = ['chatHidden', 'codeHidden', 'pageBlur', 'screenBlur', 'blurNodes', 'trim'];
const pick = (from, keys) => keys.map(key => from?.[key] ?? null);

async function digest(value) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(hash, 0, 16), b => b.toString(16).padStart(2, '0')).join('');
}

export function exportJobs({ getSession, getSettings, prepare, exports, browser = chrome }) {
  let tabs = null;

  // The recording's revision and hiding choices, or null once it is gone. settle: finish saving it first.
  // { saving: true }: the last pages are still being written; ask again.
  // The choices are hashed because blur terms and overrides can hold recorded words.
  async function guard(id, settle = false) {
    if (settle) {
      try { await prepare(id); } catch (e) {
        if (e?.saving) return { saving: true };
        if (e?.code !== 'not_found') throw e;
      }
    }
    const session = await getSession(id);
    if (!session || session.discardedAt || !session.endedAt) return null;
    const viewer = (await browser.storage.local.get(VIEWER_KEY))[VIEWER_KEY];
    return {
      rev: `${session.sourceRevision || '-'}/${session.endedAt}`,
      hidden: await digest([pick(session, HIDING_CHOICES), pick(await getSettings(), HIDING_SETTINGS), viewer?.['exportHidden:' + id] ?? null]),
    };
  }

  function startTabs(id, job, options) {
    if (tabs && !tabs.ended) return false;
    let batch;
    try { batch = exports.unattended(id, options); } catch { return false; }
    const run = tabs = { job, batch, ended: false };
    run.batch.finished.then(result => { run.result = result; }, e => { run.error = { code: e?.code || 'internal', message: e?.code ? e.message : 'The tabs could not be exported.' }; })
      .finally(() => { run.ended = true; });
    return true;
  }

  // null: this worker does not know the job, because it restarted
  async function tabsState(job) {
    if (tabs?.job !== job) return null;
    const plan = tabs.batch.plan();
    if (tabs.ended) return { ended: true, plan, result: tabs.result, error: tabs.error };
    const running = ((await browser.storage.local.get(STATE_KEY))[STATE_KEY] || []).find(j => j.id === tabs.batch.job());
    return { ended: false, plan, frac: running?.frac || 0, rendering: !!running };
  }

  const cancelTabs = job => { if (tabs?.job === job && !tabs.ended) tabs.batch.cancel(); };

  // the job is over: Studio, kept open between its files, closes
  const endTabs = () => exports.endUnattended();

  return { guard, startTabs, tabsState, cancelTabs, endTabs };
}
