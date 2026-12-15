import { fmtTime } from '../core/format.js';
import { workspaceNotice } from '../core/window-coverage.js';

const delegated = 'Delegated page coverage is unverified. Do not count the helper’s work as recorded.';
const missing = 'No task page is reporting. Check the task’s own tabs before continuing.';

export function tabNotice(counts, live = false) {
  if (!counts?.tabs || counts.closedTabs == null || counts.capturedTabs === counts.tabs) return '';
  const { tabs, capturedTabs, closedTabs, readyTabs, unreadyTabs } = counts;
  const label = live ? 'Snapshots so far' : capturedTabs ? 'Partial tab coverage' : 'No page replay';
  const saved = capturedTabs == null ? `Snapshot coverage is unverified for ${tabs} observed ${tabs === 1 ? 'tab' : 'tabs'}.`
    : `${label}: saved snapshots for ${capturedTabs} of ${tabs} observed ${tabs === 1 ? 'tab' : 'tabs'}. ${tabs - capturedTabs} without a snapshot.`;
  const ready = readyTabs == null ? '' : ` Current documents: ${readyTabs} ready, ${unreadyTabs} not ready.`;
  return `${saved} Closed tabs: ${closedTabs}.${ready}`;
}

export function withTabNotice(guide, counts, live = false) {
  const notice = tabNotice(counts, live);
  return notice && guide ? guide.replace(/^(?:# [^\n]+\n+)?/, heading => `${heading}> ${notice}\n\n`) : guide;
}

function pageWarning(h, args) {
  if (h.state === 'stopped') return 'Recording stopped. Preserve what was saved; do not restart it.';
  if (args.check === 'delegated' && !args.tabIds?.length) return delegated;
  if (!h.tabs?.length || h.problems?.some(p => p.code === 'no_task_tabs')) return missing;
  const expected = args.tabIds || [];
  const absent = expected.some(id => !h.tabs.some(t => t.tabId === id));
  if (absent) return args.check === 'delegated' ? delegated : 'A task page is missing. Check its exact tab ID and claim it before working there.';
  const tabs = expected.length ? h.tabs.filter(t => expected.includes(t.tabId)) : h.tabs;
  if (tabs.some(t => t.state === 'write_failed')) return 'Page activity could not be saved. Check storage and report the missing work.';
  if (tabs.some(t => t.state === 'stale')) return 'A task page stopped sending updates. Check for reconnection before continuing.';
  if (tabs.some(t => t.state !== 'ok' || (args.check && t.pageReady !== true))) {
    return args.check === 'delegated' ? delegated : 'Page capture is unverified. Confirm a saved snapshot of the current page before acting.';
  }
  if (h.gaps?.length) return 'Page coverage has a gap. Report it even if recording resumed.';
  if (h.state !== 'ok') return 'Recording health needs attention. Check the reported problems before continuing.';
}

function deliveryWarning(w) {
  if (!w) return;
  if (w.skipped || ['failed', 'cancelled'].includes(w.status)) return 'No video was delivered. Report the reason separately from the task result.';
  if (w.status !== 'done') return;
  const downloaded = w.delivery === 'download' || w.bridge?.code === 'no_bridge';
  if (!(downloaded ? w.video?.name : w.video?.path)) return 'No video was confirmed. Do not claim delivery.';
  if (downloaded ? !w.sop?.markdown : !w.sop?.path || !w.sidecar?.path) return 'The video was returned without all requested files. Identify what is missing.';
}

export function obscuredNotice(samples) {
  if (!samples?.length) return '';
  const where = samples.slice(0, 6).map(({ lane, outMs }) => `lane ${lane} at ${fmtTime(outMs)}.${String(outMs % 1000).padStart(3, '0')}`);
  if (samples.length > where.length) where.push(`${samples.length - where.length} more`);
  return `Privacy masks cover most sampled text near the center of the page in the video (${where.join(', ')}).`;
}

export function loadingNotice(omitted) {
  const loads = omitted?.filter(r => r.reason === 'loading');
  if (!loads?.length) return '';
  const where = loads.map(r => `lane ${r.lane} at ${r.outFromMs}–${r.outToMs} ms`);
  return `Partial video: missing footage while loading (${where.join(', ')}). Do not report complete coverage.`;
}

export function recordingResult(cmd, args, result) {
  if (cmd === 'health' && !result) return { recordingAlert: 'Page coverage is unverified. The health check returned no data.' };
  if (!result) return result;
  const notes = [];
  if (result.workspaceCoverage === 'partial') notes.push(result.windowCapture?.message || workspaceNotice);
  const counts = result.tabCounts ?? result.recordingSummary ?? result.last ?? (cmd === 'recording.get' ? result.recording : null);
  const tabWarning = tabNotice(counts, cmd === 'health' || counts?.recording);
  notes.push(tabWarning);
  if (counts?.helperCompletion?.partial) notes.push('Partial recording: Stop came before every browser helper confirmed its last action. Later work is not included.');
  if (cmd === 'helper-status' && !result.allFinished) notes.push('Browser helper completion is unverified. Wait for the final handoffs before Result, or report partial coverage if stopping now.');
  if (cmd === 'health') notes.push(pageWarning(result, args));
  if (cmd === 'delegations') {
    const { issued, claimed, captured, pending, pages, pendingPages } = result;
    if (!issued || issued !== claimed || claimed !== captured || pending !== 0 || pendingPages !== 0 || !(pages >= captured)) notes.push(delegated);
  }
  if (['start', 'tabs.add'].includes(cmd) && result.tabs?.some(t => !['added', 'already'].includes(t.outcome))) {
    notes.push('A task page was not added. Verify ownership and the exact tab ID before working there.');
  }
  if (result.pageGap) notes.push(result.pageGap.to == null ? missing : 'Page coverage has a gap. Report it even if recording resumed.');
  if (cmd === 'stop') {
    const summary = result.recordingSummary;
    if (result.saved === false) notes.push('No stored task data could be confirmed. Recheck this recording in Library before reporting a save.');
    if (summary?.capturedTabs !== null && !summary?.capturedTabs && (summary?.tabs > 0 || args.presentation === 'plain')) notes.push('No captured task pages were confirmed. Do not report the page recording as complete.');
    else if (summary?.capturedTabs && !summary.interactions && args.presentation === 'plain') notes.push('No page interactions were recorded. Verify that the intended work was read-only.');
    notes.push(deliveryWarning(result.walkthrough));
  }
  if (cmd === 'media.direct') notes.push(deliveryWarning(result));
  const video = cmd === 'stop' ? result.walkthrough : ['media.direct', 'media.job'].includes(cmd) ? result : null;
  if (video?.status === 'done') notes.push(obscuredNotice(video.obscured));
  if (video?.status === 'done' && ((video.partial && !tabWarning) || video.omitted?.length)) notes.push(loadingNotice(video.omitted) || 'The video has incomplete coverage. Report omitted footage separately.');
  if (video?.status === 'done' && video.held?.length) {
    const ms = video.held.reduce((sum, h) => sum + (h.outToMs - h.outFromMs), 0);
    const count = video.held.length === 1 ? 'once' : `${video.held.length} times`;
    notes.push(`The video held the last verified image ${count} while pages loaded (${ms} ms total).`);
  }
  const healthAlert = cmd === 'status' || cmd === 'start' ? result.recordingAlert : null;
  const recordingAlert = [healthAlert, ...new Set(notes.filter(n => n && !healthAlert?.includes(n)))].filter(Boolean).join(' ');
  if (!recordingAlert) return result;
  const { recordingAlert: previous, ...data } = result;
  return { recordingAlert, ...data };
}
