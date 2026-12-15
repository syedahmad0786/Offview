// Optional anonymous usage analytics (off by default; Settings > Usage data, or `offview telemetry on`).
// This file is the whole contract: which events exist, which fields each may carry, and the only values a field
// may take. Events are built from the local diagnostics entries the service worker already writes, by an
// allow-list: a field that is not listed here, or a value that is not one of its listed words or buckets, makes
// the event invalid and it is never sent. docs/TELEMETRY.md lists the same events and fields.
// No chrome.* here: the service worker, Settings and the Node tests all import it.

// PostHog's public, write-only project key (it can add events to the project, never read them) and its US ingest
// host. Leave TOKEN empty and analytics stay inert: the switch still works and nothing is ever sent.
export const TOKEN = 'phc_uNnnCNS6CZwiycvAfeyR5hhyNJH7zSsUGVmcSTuCfdtT';
export const HOST = 'https://us.i.posthog.com';
export const PATH = '/batch/';
export const STATE_KEY = 'abxTelemetry';        // { enabled, installId, changedAt, changedFrom }
export const LOG_KEY = 'abxTelemetrySent';      // the last payloads, verbatim, for "What was sent"
export const TEST_HOST_KEY = 'abxTelemetryTestHost'; // tests only: a loopback http address; anything else is ignored
export const LOG_MAX = 20;

export const SURFACES = ['panel', 'cli', 'mcp', 'agent_page', 'sdk', 'agent', 'auto'];
export const TABS = ['0', '1', '2-3', '4-6', '7-10', '11-20', '21+'];
export const DURATIONS = ['<10s', '10s-1m', '1-5m', '5-15m', '15-60m', '1-4h', '4h+'];
export const EXPORT_KINDS = ['video', 'sop', 'session'];
export const ERROR_CODES = [
  // agent command errors (extension/agent/protocol.js ERROR_CODES)
  'bad_request', 'unknown_command', 'disabled', 'not_found', 'conflict', 'forbidden', 'needs_person', 'unavailable',
  'timeout', 'cancelled', 'export_failed', 'internal',
  // export outcomes
  'user', 'window', 'window_hidden', 'window_paint_timeout', 'window_load_timeout', 'window_open_failed', 'expired',
  'permission', 'source', 'no_tabs', 'privacy_checksum', 'error', 'skipped', 'other',
];
export const BROWSERS = ['chrome', 'edge', 'brave', 'opera', 'chromium', 'other'];
export const OSES = ['windows', 'macos', 'linux', 'chromeos', 'other'];

const VERSION_RE = /^\d{1,4}(\.\d{1,4}){0,3}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const oneOf = (list) => (v) => typeof v === 'string' && list.includes(v);

// Every property an event may carry, with the test its value must pass.
export const FIELDS = Object.freeze({
  app_version: (v) => typeof v === 'string' && VERSION_RE.test(v),
  browser_family: oneOf(BROWSERS),
  os_family: oneOf(OSES),
  surface: oneOf(SURFACES),
  tabs: oneOf(TABS),
  duration: oneOf(DURATIONS),
  export_kind: oneOf(EXPORT_KINDS),
  ok: (v) => typeof v === 'boolean',
  error_code: oneOf(ERROR_CODES),
  // PostHog controls: no person profile for this event, no GeoIP lookup from the sender's address
  $process_person_profile: (v) => v === false,
  $geoip_disable: (v) => v === true,
});
export const COMMON = ['app_version', 'browser_family', 'os_family', 'surface', '$process_person_profile', '$geoip_disable'];

// Each event: its own fields (beyond COMMON), which of them are required, and when it is sent.
export const EVENTS = Object.freeze({
  analytics_enabled: { fields: [], required: [], when: 'The switch was turned on (once per opt-in).' },
  recording_started: { fields: ['tabs'], required: [], when: 'A recording started: from the panel, Studio or the shortcut (with its tab count), or by an agent command.' },
  recording_stopped: { fields: ['duration'], required: ['duration'], when: 'A recording stopped, with its length. surface is panel, agent (any agent caller) or auto (idle, time limit, no tabs, error).' },
  export_finished: { fields: ['export_kind', 'ok', 'error_code', 'duration'], required: ['export_kind', 'ok'], when: 'A video or SOP export from Studio, an agent\'s video, an agent export of a session file or SOP, or an automatic export ended. An automatic video is counted once, from its own record (auto).' },
  agent_error: { fields: ['error_code'], required: ['error_code'], when: 'An agent command failed (at most once per caller kind and code every 10 minutes).' },
});

export function tabsBucket(n) {
  if (!Number.isFinite(n) || n < 0) return null;
  return n === 0 ? '0' : n === 1 ? '1' : n <= 3 ? '2-3' : n <= 6 ? '4-6' : n <= 10 ? '7-10' : n <= 20 ? '11-20' : '21+';
}
export function durationBucket(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = ms / 1000;
  return s < 10 ? '<10s' : s < 60 ? '10s-1m' : s < 300 ? '1-5m' : s < 900 ? '5-15m' : s < 3600 ? '15-60m' : s < 14400 ? '1-4h' : '4h+';
}
export function errorCode(raw) {
  if (raw == null || raw === '') return null;
  const c = String(raw).toLowerCase().replace(/-/g, '_');
  return ERROR_CODES.includes(c) ? c : 'other';
}

// Checks one event against the allow-list. Returns null when it may be sent, else the reason it may not.
export function eventProblem(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'not an object';
  const keys = Object.keys(e);
  for (const k of keys) if (!['event', 'distinct_id', 'properties'].includes(k)) return 'unknown key ' + k;
  const spec = EVENTS[e.event];
  if (!spec) return 'unknown event ' + String(e.event).slice(0, 40);
  if (typeof e.distinct_id !== 'string' || !UUID_RE.test(e.distinct_id)) return 'distinct_id is not a random install id';
  const p = e.properties;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return 'properties missing';
  const allowed = new Set([...COMMON, ...spec.fields]);
  for (const k of Object.keys(p)) {
    if (!allowed.has(k)) return e.event + ': field ' + k + ' is not allowed';
    if (!FIELDS[k](p[k])) return e.event + ': ' + k + ' has a value that is not allowed';
  }
  for (const k of [...COMMON, ...spec.required]) if (!(k in p)) return e.event + ': ' + k + ' missing';
  return null;
}

// Checks a whole request body (the JSON PostHog's /batch/ endpoint takes). Returns null or the first problem.
export function payloadProblem(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'not an object';
  for (const k of Object.keys(body)) if (k !== 'api_key' && k !== 'batch') return 'unknown key ' + k;
  if (typeof body.api_key !== 'string' || !/^phc_[A-Za-z0-9]{20,80}$/.test(body.api_key)) return 'api_key is not a project key';
  if (!Array.isArray(body.batch) || !body.batch.length || body.batch.length > 50) return 'batch must hold 1 to 50 events';
  for (const e of body.batch) { const p = eventProblem(e); if (p) return p; }
  return null;
}

export function browserFamily(nav) {
  const brands = ((nav && nav.userAgentData && nav.userAgentData.brands) || []).map((b) => String(b.brand || ''));
  const ua = String((nav && nav.userAgent) || '');
  if (brands.includes('Microsoft Edge') || / Edg\//.test(ua)) return 'edge';
  if (brands.includes('Opera') || / OPR\//.test(ua)) return 'opera';
  if (brands.includes('Brave')) return 'brave';
  if (brands.includes('Google Chrome')) return 'chrome';
  if (brands.includes('Chromium') || /Chrome\//.test(ua)) return 'chromium';
  return 'other';
}
export function osFamily(nav) {
  const p = String((nav && nav.userAgentData && nav.userAgentData.platform) || (nav && nav.platform) || '').toLowerCase();
  const ua = String((nav && nav.userAgent) || '');
  if (p.startsWith('win') || /Windows NT/.test(ua)) return 'windows';
  if (p.startsWith('mac') || /Mac OS X/.test(ua)) return 'macos';
  if (p.includes('chrome os') || p.includes('chromeos') || /CrOS/.test(ua)) return 'chromeos';
  if (p.startsWith('linux') || /Linux/.test(ua)) return 'linux';
  return 'other';
}

// The caller kind of an agent command: the native bridge says whether the offview command or the MCP server sent
// it (the "client" the Node SDK sets); the agent page is Offview's own page.
function agentSurface(via, client) {
  if (via === 'native') return client === 'cli' ? 'cli' : client === 'mcp' ? 'mcp' : 'sdk';
  if (via === 'page') return 'agent_page';
  return null;
}
const PERSON_VIAS = new Set(['popup', 'shortcut', 'icon', 'menu', 'library', 'viewer', 'page']);
const AUTO_STOPS = new Set(['idle', 'max_duration', 'no_tabs', 'interrupted', 'error']);
const EXPORT_DONE = { 'export.done': true, 'export.failed': false, 'export.cancelled': false };
const AGENT_VIA = new Set(['agent-background', 'agent-native']);

// One sanitized diagnostics entry ({ type, src, ...fields }) -> { event, props } or null. Only the entries named
// here become events, and only through the bucket and word functions above: no string from the entry is copied.
export function fromDiag(d) {
  if (!d || typeof d !== 'object') return null;
  const t = d.type;
  if (t === 'recording.start' && d.src === 'sw') {
    if (!PERSON_VIAS.has(d.via)) return null; // agent starts are counted from the agent command, with its caller
    const tabs = tabsBucket(d.tabs);
    return { event: 'recording_started', props: { surface: 'panel', ...(tabs ? { tabs } : {}) } };
  }
  if (t === 'recording.stop' && d.src === 'sw') {
    const duration = durationBucket(d.ms);
    if (!duration) return null;
    // keyed agent recordings log their stop reason as via; the person's own recording logs via and, for its
    // automatic stops, the reason
    const surface = d.error === true || AUTO_STOPS.has(d.via) || AUTO_STOPS.has(d.reason) ? 'auto'
      : d.via === 'agent' ? 'agent' : d.via === 'person' || PERSON_VIAS.has(d.via) ? 'panel' : null;
    return surface ? { event: 'recording_stopped', props: { surface, duration } } : null;
  }
  if (t in EXPORT_DONE && d.src === 'viewer' && (d.kind === 'video' || d.kind === 'sop')) {
    const agent = AGENT_VIA.has(d.via);
    if (!agent && d.agent === true) return null; // the agent's own result entry follows; count that one
    const ok = EXPORT_DONE[t];
    const duration = durationBucket(d.ms);
    const code = ok ? null : t === 'export.cancelled' ? errorCode(d.reason || 'cancelled') : errorCode(d.reason || 'error');
    // agentVideo: while an automatic video runs, Studio's agent result belongs to it and its own record counts it
    return { event: 'export_finished', props: { surface: agent ? 'agent' : 'panel', export_kind: d.kind, ok, ...(code ? { error_code: code } : {}), ...(duration ? { duration } : {}) }, ...(agent && d.kind === 'video' ? { agentVideo: true } : {}) };
  }
  // An automatic export's final record. A video's needs_person with a job waits for Studio (it ends done or failed
  // later); without a job it is final, like auto-export's own terminal() says.
  const waiting = d.kind === 'video' && (d.state === 'running' || (d.state === 'needs_person' && d.job === true));
  if (t === 'autoexport' && d.src === 'sw' && (d.kind === 'video' || d.kind === 'sop') && !waiting && ['done', 'failed', 'skipped', 'needs_person'].includes(d.state)) {
    const ok = d.state === 'done';
    const code = ok ? null : d.state === 'failed' ? errorCode(d.code || 'error') : errorCode(d.state);
    return { event: 'export_finished', props: { surface: 'auto', export_kind: d.kind, ok, ...(code ? { error_code: code } : {}) }, ...(d.kind === 'video' ? { autoVideo: 'ended' } : {}) };
  }
  if (t === 'autoexport' && d.src === 'sw' && waiting) return { event: null, autoVideo: 'running' };
  if (t === 'agent.cmd' && d.src === 'sw') {
    const surface = agentSurface(d.via, d.client);
    if (!surface) return null;
    if (d.ok !== true) return { event: 'agent_error', props: { surface, error_code: errorCode(d.code || 'internal') }, throttle: surface + ':' + (d.code || '') };
    if (d.cmd === 'start') return { event: 'recording_started', props: { surface } };
    if (d.cmd === 'recording.export' || d.cmd === 'recording.sop') {
      const duration = durationBucket(d.ms);
      return { event: 'export_finished', props: { surface, export_kind: d.cmd === 'recording.export' ? 'session' : 'sop', ok: true, ...(duration ? { duration } : {}) } };
    }
    return null;
  }
  return null;
}

// The event as PostHog takes it: the event name, the install id and the allowed properties, nothing else.
export function buildEvent(mapped, { installId, version, browser, os }) {
  return {
    event: mapped.event,
    distinct_id: installId,
    properties: { app_version: version, browser_family: browser, os_family: os, ...mapped.props, $process_person_profile: false, $geoip_disable: true },
  };
}
