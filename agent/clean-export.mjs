// Clean per-lane export for the owner (offview video ID --clean --per-lane, MCP offview_clean_export): the person
// approves in Offview, Studio renders one MP4 per page tab and window lane through the background export queue, and the
// ZIP (lane MP4s + index.json) lands in the export folder. Only file paths come back. Window lanes are raw video except
// for the owner's X-box masks, which is why each export needs the owner's approval in Offview.
import { statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { OffviewError } from './client.mjs';

export const CLEAN_PROMPT = 'offview: Review the clean export in the Offview tab within 90 seconds. Window lanes are raw video except for X-box masks.\n';
export const CLEAN_IDS = /^s\d{1,16}$/;

export function cleanArgs(ids, fps) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some(id => typeof id !== 'string' || !CLEAN_IDS.test(id)) || new Set(ids).size !== ids.length) {
    throw new OffviewError('bad_request', 'Choose 1–50 distinct recording IDs, such as s1734567890123. Do not use latest.');
  }
  if (fps !== undefined && fps !== 15 && fps !== 30) throw new OffviewError('bad_request', 'Use fps 15 or 30.');
  return { ids, ...(fps !== undefined && { fps }) };
}

// Waits for the batch; a result counts as done only when its ZIP is on disk at the reported size.
export async function cleanExport(offview, ids, { fps, signal, pollMs = 1000 } = {}) {
  const { batch } = await offview.call('owner.clean', cleanArgs(ids, fps), { signal });
  for (;;) {
    signal?.throwIfAborted();
    const { results, finished } = await offview.call('owner.status', { batch }, { signal });
    if (finished) {
      for (const item of results) {
        if (item.status === 'done' && statSync(item.zip?.path || '', { throwIfNoEntry: false })?.size !== item.zip?.bytes) {
          item.status = 'failed';
          item.error = { code: 'unavailable', message: 'The clean export ZIP is missing or changed on disk.' };
        }
      }
      return results;
    }
    await delay(pollMs, undefined, { signal });
  }
}
