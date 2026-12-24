import { LANE } from './screen-lane.js';

// Steps that put nothing new on the page: a still picture beside them proves nothing.
const QUIET = new Set(['term', 'focus', 'open', 'close', 'frozen', 'resumed', 'discarded', 'restored', 'excluded', 'gap', 'scope',
  'screen', 'screen-end', 'away', 'back', 'loaderror', 'uncaptured', 'note', 'marker']);
const SAVE_LAG_MS = 4000; // a live lane's last picture change reaches its record with its next save, up to 3 s later

// “Window covered, picture frozen”: the parts of a window lane in which the Windows helper saw the window fully
// behind other windows, its picture showed no change larger than a caret or a spinner, and the recording still
// logged chat rows or steps in the tab in front of that window. Chromium stops painting a covered window, so the
// video holds the last picture there while the work went on. Each span runs from the first unseen row or step to
// the next picture change or the end of the cover. A covered window with nothing logged is not marked: a still
// picture is then what was there. rows: the recording's steps and chat rows ({ ts, kind, tabId }).
export function frozenSpans(lane, rows, now = Date.now()) {
  if (!lane?.covers?.length || !rows?.length) return [];
  const end = lane.endedAt ?? now;
  const still = [...(lane.still || [])];
  const last = lane.covers.at(-1);
  if (last.to === null) {
    const from = Math.max(last.from, lane.pictureAt ?? 0);
    if (end - from >= LANE.stillMs + (lane.endedAt == null ? SAVE_LAG_MS : 0)) still.push({ from, to: end, ...(lane.endedAt == null && { open: true }) });
  }
  if (!still.length) return [];
  const front = ts => lane.foreground?.findLast(f => f.ts <= ts)?.tabId;
  const seen = rows.filter(r => Number.isFinite(r?.ts) && (r.kind === 'chat' || (!QUIET.has(r.kind) && r.tabId != null && r.tabId === front(r.ts))))
    .map(r => r.ts).sort((a, b) => a - b);
  return still.flatMap(s => {
    const first = seen.find(ts => ts >= s.from && ts <= s.to - 1000);
    return first == null ? [] : [{ from: first, to: s.to, ...(s.open && { open: true }) }];
  });
}

function receipt(lane, pending) {
  const frames = Number.isSafeInteger(lane?.frames) && lane.frames > 0 ? lane.frames : 0;
  return {
    state: lane?.gaps?.at(-1)?.to === null ? 'gap' : frames ? lane.state : pending ? 'pending' : 'unavailable',
    frames, gaps: lane?.gaps?.length || 0, partial: !!lane?.partial || lane?.endReason === 'interrupted',
    ...(frames > 0 && { firstFrameAt: lane.firstFrameAt, lastFrameAt: lane.lastFrameAt }),
  };
}

export const COVERED_LABEL = 'Window covered, picture frozen';
const COVERED_ACTION = 'Pages and chat were still recorded. To keep the video moving, leave part of the task’s window uncovered (another monitor is fine), or start Aside with the launch switch named under Record real window video in Offview Settings.';
export const workspaceNotice = 'Partial workspace coverage: no browser or app window video. Only claimed pages and separately authorized task logs can be recorded.';

const missed = {
  off: ['Window video is off in Settings.', 'Turn on Record real window video in Offview Settings before the next recording.'],
  helper: ['The Windows helper was not connected.', 'Check the Windows helper in Offview Settings before the next recording.'],
  minimized: ['The task’s browser window stayed minimized, so its video never started.', 'Keep the task’s window restored; it can be behind other windows or on another monitor.'],
  window: ['The task’s browser window could not be identified at Start.', 'Keep the approved window open, restored and separate from other Aside windows. For CLI, use offview tabs, then start a new recording with --screen window --window ID.'],
};
const seconds = ms => `${Math.round(Math.max(0, ms) / 100) / 10} s`;

function losses(lane, session, explained, frozen = []) {
  if (!lane?.frames) return '';
  const held = frozen.reduce((sum, f) => sum + f.to - f.from, 0);
  const stuck = frozen.length ? ` ${COVERED_LABEL}: ${frozen.length} stretch${frozen.length === 1 ? '' : 'es'}, ${seconds(held)}${frozen.at(-1).open ? ' so far' : ''}.` : '';
  const end = lane.endedAt ?? session.endedAt;
  const gaps = lane.gaps || [];
  const open = gaps.at(-1)?.to === null && end == null;
  const lost = gaps.reduce((sum, g) => sum + ((g.to ?? end ?? g.from) - g.from), 0);
  const early = !explained && lane.endedAt && session.endedAt && lane.endedAt < session.endedAt ? session.endedAt - lane.endedAt : 0;
  return (gaps.length ? ` ${gaps.length} ${gaps.some(g => g.reason === 'identity') ? 'window video' : 'minimized'} gap${gaps.length === 1 ? '' : 's'}, ${open ? 'one still open' : seconds(lost) + ' without video'}.` : '') +
    (early ? ` Browser video ended ${seconds(early)} before the recording stopped${lane.endReason === 'closed' ? ' when its window closed' : ''}.` : '') + stuck;
}

// rows: the recording's steps and chat rows, for the frozen-picture check; frozen: the spans, when already known.
// browserWaiting: the targeting code while the task's window lane waits for that window to be restored.
export function windowReceipt(session, lanes, { browserPending, browserWaiting, choice, appPending, rows, frozen } = {}) {
  const screen = session?.startedBy?.screen;
  if (!['window', 'app'].includes(screen)) return null;
  if (!lanes) return { state: 'unknown', coverage: 'unknown', message: 'Window footage could not be verified.', action: 'Check the saved window lanes in Studio.' };
  const browser = screen === 'window' && lanes.find(l => l.source === 'session-share' && l.surface === 'window' && l.native);
  const apps = lanes.filter(l => l.source === 'agent-app' && l.surface === 'window').map(l => receipt(l, l.state === 'live'));
  const appRequests = Number.isSafeInteger(session.appWindowRequests) ? session.appWindowRequests : 0;
  const stuck = !browser ? [] : frozen ? frozen(browser) : frozenSpans(browser, rows, session.endedAt ?? undefined);
  const result = { ...receipt(browser, browserPending), apps, appRequests, ...(stuck.length && { frozen: stuck.length }) };
  if (screen === 'app') result.state = 'off';
  const requests = Math.max(screen === 'app' ? 1 : 0, appRequests, apps.length);
  const missedBrowser = screen === 'window' && !result.frames;
  const savedApps = apps.filter(a => a.frames).length;
  const missedApp = savedApps < requests;
  const sources = [result, ...apps];
  const gap = sources.some(r => r.state === 'gap');
  const scopeLost = screen === 'window' && (browser?.endReason === 'scope lost' || session.windowScopeLost);
  const target = session.windowMissCode ? { targetCode: session.windowMissCode } : {};
  if (missedBrowser && browserWaiting && !session.endedAt) {
    if (browserWaiting === 'identity') return { ...result, state: 'waiting', coverage: 'partial', reason: 'identity', targetCode: browserWaiting,
      message: 'Window video is waiting because Offview could not verify the task window. Page recording continues.',
      action: choice ? `Ask the owner to open Offview in the task window and choose “Record window for task ${choice}”.`
        : 'Continue with pages only. Do not ask for another choice or move the window.' };
    return { ...result, ...target, state: 'waiting', coverage: 'partial', reason: 'minimized', targetCode: browserWaiting,
      message: 'Window video starts when the Aside window is restored (it can stay behind other windows, but not minimized). Until then only pages and task logs are recorded.',
      action: 'Continue covered work. Do not restore the window for the person.' };
  }
  const cut = scopeLost || sources.some(r => r.gaps || r.partial) ||
    (browser?.endedAt && (!session.endedAt || browser.endedAt < session.endedAt));
  const interrupted = cut || stuck.length > 0;
  if (!missedBrowser && !missedApp && !interrupted) {
    const message = !browser ? 'App window frames saved.' : savedApps ? 'Browser and app window frames saved.' : 'Browser window frames saved. No app footage.';
    return { ...result, coverage: 'recorded', message, action: 'Review the saved lanes in Studio. A video export can omit window footage.' };
  }
  const awaitingApp = apps.some(a => a.state === 'pending') || (appPending && !apps.some(a => a.state === 'live'));
  const waiting = !session.endedAt && !interrupted && (!missedBrowser || browserPending) &&
    (!missedApp || (requests - savedApps === 1 && (awaitingApp || !appRequests)));
  const coverage = waiting ? 'pending' : result.frames || savedApps ? 'partial' : 'missing';
  const message = missedBrowser && missedApp && !savedApps ? 'No browser or app window frames saved.'
    : missedBrowser ? 'No browser window frames saved.'
    : missedApp ? (savedApps ? 'An app request saved no frames.' : 'No app window frames saved.')
    : ((cut ? 'Window footage has gaps or ended early.' : '') + losses(browser, session, scopeLost, stuck)).trim();
  if (scopeLost) {
    return { ...result, ...target, coverage, message: `${message} Browser video stopped when a tab outside the named set was selected.`,
      action: 'Review the saved pages. Re-record missing video in a dedicated window with all work tabs named at Start.' };
  }
  if (missedBrowser && session.windowTargetMismatch) {
    return { ...result, ...target, coverage, message: `${message} The work tabs did not match one eligible window.`,
      action: 'Start a new recording from the approved window with all named tabs there and one of them selected.' };
  }
  const reason = missedBrowser && !waiting && missed[session.windowMissed];
  if (reason) {
    const whole = session.startedBy.workspace === true && !savedApps;
    return { ...result, ...target, coverage, reason: session.windowMissed, message: `${whole ? workspaceNotice : message} ${reason[0]}`,
      action: `${reason[1]} Check which pages and task logs were saved in Studio.` };
  }
  const action = gap ? 'Keep the approved window visible to the system, not minimized. Re-record any missing work.'
    : waiting && (browserPending || awaitingApp) ? 'Wait for saved frames in status before continuing.'
    : missedBrowser ? 'Check the Windows helper and dedicated task window before starting a new recording.'
    : missedApp ? 'Use takeover with the exact approved app in one visible window. Verify frames before acting.'
    : stuck.length ? COVERED_ACTION
    : 'Review the gaps in Studio and re-record missing work.';
  return { ...result, ...target, coverage, message, action };
}

export function modelWindowReceipt(model) {
  if (!model.session?.startedBy?.screen) return null;
  const screens = model.tabs.filter(t => t.kind === 'screen');
  return windowReceipt(model.session, screens.map(t => t.screen), {
    frozen: lane => screens.find(t => t.screen === lane).life.filter(s => s.kind === 'covered').map(s => ({ from: s.t0, to: s.t1 })),
  });
}
