// Between the worker (tab-pictures.js) and the encoder page (tab-stream.js): { from, n, method, values } and { to, n, value | error }.
export const STREAM_CHANNEL = 'offview-tab-stream';
// The live view (live-work.js) asks here for the newest pictures of the tabs it may show, only the encoder page answers:
// { from, sessionId, known: { tab: time of the picture it has } } and { to, tabs: { tab: { ts, data? } | { gap } } }.
export const LIVE_CHANNEL = 'offview-live-pictures';
