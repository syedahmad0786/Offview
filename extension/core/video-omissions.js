import '../shared/video-omissions.js';
import { fmtTime } from './format.js';

export const videoOmissions = globalThis.ABX.videoOmissions;
export const MANUAL_VIDEO_HINT = 'Restore the browser window if minimized, then click the Offview Studio tab for this recording (its title ends in “· Offview”). In Studio, click Export, select Video, then click Export video.';
export const canRetryVisible = reason => ['omitted-majority', 'privacy-checksum', 'unsupported', 'timeout', 'encode', 'no-content'].includes(reason);

export function manualVideoMessage(reason) {
  if (reason === 'omitted-majority') return 'More than half of the video could not be rendered in the background.';
  if (reason === 'privacy-checksum') return 'Studio could not verify the video privacy checksum.';
  return null;
}

const time = (ms) => `${fmtTime(ms)}.${String(ms % 1000).padStart(3, '0')}`;

export async function reportAgentVideoResult(h, result, via = 'agent-background') {
  const diag = globalThis.ABX.agentVideoDiagnostic(result, via);
  const done = result.status === 'done';
  const manual = manualVideoMessage(result.reason);
  const summary = diag.omittedDurationMs
    ? `${time(diag.omittedDurationMs)} of ${time(diag.timelineDurationMs)} omitted` : '';
  if (manual || done) {
    const lines = diag.omittedScenes?.map(({ tab, fromMs, toMs, durationMs }) =>
      `Tab ${tab} · ${time(fromMs)}–${time(toMs)} (${time(durationMs)})`) || [];
    const message = manual ? `${manual} No download requested. ${MANUAL_VIDEO_HINT}` :
      summary ? 'Video download requested.' : 'Video download requested. No scenes omitted (0:00.000).';
    h.toast?.(summary ? `${summary}. ${message}` : message, manual || summary ? 'triangle-alert' : 'check', { lines });
  }
  try {
    h.diag?.(done ? 'export.done' : result.status === 'cancelled' ? 'export.cancelled' : 'export.failed', diag);
    await h.flushDiag?.();
  } catch { /* Diagnostics must not change the result of an export. */ }
}
