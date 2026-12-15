// Why Studio could not open a recording, and what it says (pure). A link to a recording that is not on this
// computer (deleted, discarded, or from another browser) is "not found"; a recording that exists but cannot be
// read back is "damaged". The two used to share one message.
export class RecordingNotFound extends Error {
  constructor(id) { super('Recording not found: ' + id); this.name = 'RecordingNotFound'; this.id = id; }
}

export function openFailureKind(error) {
  if (!error) return 'none';
  if (error.name === 'RecordingNotFound' || /^Session not found\b/.test(String(error.message || ''))) return 'not-found';
  return 'damaged';
}

export const OPEN_FAILURE_COPY = Object.freeze({
  'not-found': Object.freeze({ title: 'Recording not found', text: 'There is no recording at this link on this computer. It may have been deleted, or the link came from another browser.', action: 'Open recordings' }),
  damaged: Object.freeze({ title: 'Could not open this recording', text: 'It may be incomplete or damaged, for example if saving was cut off. Other recordings are not affected.', action: 'Back to library' }),
  none: Object.freeze({ title: 'No recordings yet', text: 'Open the Offview control panel from the toolbar and press Record.', action: 'Open recordings' }),
});

export function openFailureCopy(kind) {
  return OPEN_FAILURE_COPY[kind] || OPEN_FAILURE_COPY.damaged;
}
