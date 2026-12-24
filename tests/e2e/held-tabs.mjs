import { workerURL } from './worker-url.mjs';

// Puts tabs a suite has open into a running agent recording, for suites that test something else than who may take a
// tab: an agent's own command is refused such a tab (open-tab rule), the worker's own function is not.
// worker: the extension's service worker, as Playwright or the suite's own browser gives it.
export async function holdTabs(worker, callerKey, tabIds, more = {}) {
  const run = o => globalThis.ABX.sessions.addTabs(o), arg = { ...(callerKey && { callerKey }), tabIds: [].concat(tabIds).map(Number), ...more };
  const out = await worker.evaluate(run, arg);
  if (!out?.tabs?.length || out.tabs.some(t => !['added', 'already'].includes(t.outcome))) throw new Error('The tabs were not held: ' + JSON.stringify(out));
  return out;
}
// The same at the start: a recording begun with these tabs, as the worker's own function still allows.
export async function startHeld(worker, { callerKey, agent = 'aside', via = 'message', screen, ...opts }) {
  const startedBy = { agent, via, ...(callerKey ? { callerKey } : { keyed: false }), ...(screen && { screen }) };
  const out = await worker.evaluate(o => {
    const { tabIds, windowId, ...rest } = o;
    return o.startedBy.callerKey ? globalThis.ABX.sessions.start({ ...o, scope: 'tabs' })
      : globalThis.ABX.recorder.start({ ...rest, scope: { mode: 'tabs', tabIds, ...(windowId != null && { windowId }) } });
  }, { ...opts, startedBy });
  if (!out?.recording) throw new Error('No recording with these tabs: ' + JSON.stringify(out));
  return out;
}
// holdTabs in a suite's own browser (agent-video-browser.mjs). It lets go of the worker again, which could not stop otherwise.
export async function holdIn(ctx, key, tabIds) {
  const worker = await ctx.target(workerURL);
  try { return await holdTabs(worker, key, tabIds); } finally { worker.cdp.close(); }
}
// The CLI's start in a suite's media browser (agent-media-lib.mjs), then these tabs held. -> the start's answer with
// the tabs' outcomes. cli: the suite's own, which passes the key.
export async function cliHeld(b, key, cli, tabs, ...flags) {
  const start = await cli('start', ...flags);
  if (!start.recording) throw new Error('No recording: ' + JSON.stringify(start));
  const held = await holdIn(b.ctx, key, String(tabs).split(','));
  return { ...start, tabs: held.tabs };
}
