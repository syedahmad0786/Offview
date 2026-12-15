// Saved pictures and fonts are part of a page like its text and do not change what can be exported. Canvas capture
// still does.
export const capturedPictures = session => !!session?.settings?.recordCanvas;
export const pageOnlyVideo = session => capturedPictures(session) && !!session.startedBy && !session.imported;
export const PAGE_ONLY_NOTE = 'This protected video omits saved images, canvas drawings and screen footage. Pages may look simpler. The original recording is unchanged in Studio.';

export function exportPrivacyIssue(session, opts) {
  const typed = session?.typed;
  if (typed?.overflow === true) return { kind: 'privacy-capacity', message: 'This recording exceeded its typed-text protection limit. A blurred export cannot be verified.' };
  if (!typed?.h?.length) return null;
  const available = opts?.typed?.h;
  const tags = typeof available?.has === 'function' ? available : new Set(available || []);
  return opts?.typed?.key && typed.h.every(tag => tags.has(tag)) ? null
    : { kind: 'privacy-key', message: 'Recorded typed-text protection is unavailable.' };
}
