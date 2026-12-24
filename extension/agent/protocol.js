// Offview agent control: the versioned command contract shared by every surface (service worker router,
// in-browser command page, native host, CLI, MCP server, JS client). Plain ES module: no chrome.* and no Node
// APIs, so the extension and Node import the same file. docs/AGENT-CONTROL.md is the readable form.
import '../shared/video-omissions.js';
import { MEDIA_COMMANDS, presentation } from './media-protocol.js';
import { CUTS } from '../core/export-cut.js';

export const PROTOCOL = 1;
export { HOST_NAME } from '../core/legacy.js';
// Fixed by the "key" in manifest.json (Load unpacked keeps this id whatever folder the extension is in).
export const EXTENSION_ID = 'olplfnonafpagchbloonfimafnjienhj';
// The person's consent lives in the extension's private filesystem (agent/consent.js).
// The bridge state is in chrome.storage.session (extension pages and the worker only).
export const BRIDGE_KEY = 'abxAgentBridge';
// chrome.storage.local: the browser the Windows helper last found it was started by ('aside', 'other', 'unknown')
export const SCREEN_ORIGIN_KEY = 'abxScreenOrigin';
export const AGENT_DEFAULTS = Object.freeze({ enabled: false, allowRaw: false, allowLoosen: false, allowExport: true, autoExportVideo: false, autoExportSop: false, autoStopMinutes: 0 });

export const ERROR_CODES = Object.freeze({
  bad_request: 'The request or its arguments are invalid.',
  unknown_command: 'No such command.',
  disabled: 'Agent control is off.',
  not_found: 'No such recording or tab.',
  conflict: 'The command does not fit the current state (for example Stop when nothing is recording).',
  forbidden: 'Not allowed by the person\'s settings.',
  needs_person: 'Only a person can do this step.',
  not_yours: 'The tab was open before the recording started.',
  unavailable: 'Offview is not reachable.',
  timeout: 'Offview did not answer in time.',
  cancelled: 'The command was cancelled.',
  export_failed: 'Studio could not render a protected video.',
  internal: 'Offview failed while running the command.',
});

// An agent never records a tab that was open before its recording started. The tab itself is not described.
export const OPEN_TAB_MESSAGE = 'This tab was open before the recording started, so it is not recorded.';
export const OPEN_TAB_HINT = 'Start first, then open the page in a new tab of your own and add that tab.';
export const ASIDE_TAB_HINT = 'Only tabs that Aside lists as this task’s own are recorded. Open the page in a new tab of your own; Offview finds it by itself. If Aside’s list cannot be read, open the page through open.';

const id = { type: 'string', minLength: 1, maxLength: 64, description: 'Recording id. "latest" only selects a recording owned by this caller.' };
export const sessionKey = Object.freeze({ type: 'string', minLength: 1, maxLength: 120, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$',
  description: 'Unique caller key for this task. Use the same key on each command; two tasks sharing a display name need different keys.' });
const target = { id, sessionKey };
const patterns = (description) => ({ type: 'array', items: { type: 'string', minLength: 1, maxLength: 300 }, minItems: 1, maxItems: 50, description });
const tabIds = { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 200, description: 'Open tab ids from tabs.list.' };
export const validVideoJobId = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const unblurred = { type: 'boolean', description: 'true: names, emails and amounts stay readable, also when the person switched blur on; what they hid by hand stays hidden. Only for export jobs in the agents\' own library; ignored elsewhere.' };
const blurred = { type: 'boolean', description: 'false: names, emails and amounts stay readable unless the person switched blur on for this recording. Only for export jobs in the agents\' own library; ignored elsewhere. Default: covered.' };
const raw = { type: 'boolean', description: 'Unredacted output. Refused unless the person turned on "Let agents read unredacted recordings" in Settings > Agent control.' };
const QUALITY = ['lite', 'balanced', 'full'];
// The video choices video.export and stop share (core/export-cut.js); the person's Studio choices are not used.
const videoChoiceArgs = {
  presentation,
  cut: { type: 'string', enum: [...CUTS], description: 'How much of the recording the video keeps. "walkthrough" (default): every action, with the waits between actions shortened. "full": every recorded moment, from the first captured moment to the end, in real time. The result gives recordingMs, videoMs, leftOutMs and lengthNote.' },
  zoom: { type: 'boolean', description: 'Automatic zoom and pan toward each action. Default true; false shows the whole page with no zoom or pan.' },
};
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
// Options start and open (with start: true) share, so a task never needs a different command to get them.
const startOptions = {
  workspace: { type: 'boolean', description: 'Report workspace coverage now and in Studio. Requires a sessionKey and claimed tabs only. This flag alone never requests video. The bridge and MCP require screen off. Only from the agent page, explicitly set screen to window at Start to request that page’s own browser window with prior approval.' },
  screen: { type: 'string', enum: ['off', 'window', 'app'], description: 'Default off: no live screen, even with a personal share. Only if specifically requested: window films the whole approved task window, app for app-only takeover. Native capture requires separate prior approval. Without a scope the bridge needs a single eligible browser window and no other recording. Otherwise use tabs.list and specify scope window with windowId. Check status for saved frames.' },
  quality: { type: 'string', enum: QUALITY, description: 'Capture preset for this recording. Default: the Settings value.' },
  strict: { type: 'boolean', description: 'Strict privacy for this recording: sensitive text is replaced before it is saved. Permanent.' },
  label: { type: 'string', minLength: 1, maxLength: 200, description: 'Optional first marker on the timeline.' },
  autopilot: obj({
    idleMinutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'Automatically stop after this many minutes without activity in any of the recording’s tabs. Default: the person\'s Settings (off unless chosen).' },
    exportVideo: { type: 'boolean', description: 'Request a protected video when this recording stops (native bridge or agent page; needs "Agents can export").' },
    maxMinutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'Hard limit: the recording stops itself this many minutes after it started, whatever happens. Default 480 (8 hours).' },
    exportSop: { type: 'boolean', description: 'Export a redacted SOP when this recording stops. Both exports default to the person\'s Settings (off unless chosen); stop can override them.' },
  }),
};

const browserContext = { type: 'string', minLength: 36, maxLength: 36, description: 'Playwright adapter only: verify the connected Offview worker.' };

// Each command: name (router), tool (MCP), cli (CLI verb), summary, mutates, args (JSON Schema subset),
// clientArgs (handled by the Node client, not sent to the browser), positional (CLI positional arg names).
export const COMMANDS = Object.freeze([
  {
    name: 'status', tool: 'offview_status', cli: 'status', mutates: false,
    summary: 'Is this caller recording? Returns its active recording, protocol and extension version.',
    args: obj({ sessionKey, browserContext }),
  },
  {
    name: 'health', tool: 'offview_health', cli: 'health', mutates: false, positional: ['id'],
    summary: 'Check live capture before work and after delegation. Report recordingAlert in the actual task chat. Does not claim tabs.',
    args: obj({ ...target, check: { type: 'string', enum: ['pages', 'delegated'], description: 'Check for saved activity in the expected work tabs. Missing delegated IDs are unverified.' }, tabIds }),
  },
  {
    name: 'tabs.add', tool: 'offview_add_tabs', cli: 'add-tabs', mutates: true, positional: ['tabIds'],
    summary: 'Add tabs you opened yourself after the start to the caller’s live recording, by id or URL pattern. Add only tabs you opened. A tab that was open before the recording started is never taken: outcome "not_yours" for an id, "preexisting" for a URL pattern. status and stop list the tabs added by id (addedByNumber). A tab belongs to one live agent recording: a tab another task holds comes back as outcome "owned" unless its owner (tabs.grant) or the person granted your key and you pass share. Returns per-tab outcomes.',
    args: obj({ ...target, browserContext, tabIds, urls: patterns('Claim the tabs opened after the start whose address matches, such as "mail.google.com".'),
      share: { type: 'boolean', description: 'Also record a tab another live agent recording holds. For a keyed owner this needs its grant for your handle (tabs.grant) or the person’s Share in the panel; share alone is answered owned.' } }),
  },
  {
    name: 'tabs.grant', tool: 'offview_grant_tabs', cli: 'grant-tabs', mutates: true, positional: ['to'],
    summary: 'Let one other task record the tabs the caller’s live recording owns, or take that back (revoke). A tab a keyed recording owns is refused to every other key (outcome "owned") unless its owner granted that task’s handle here or the person allowed it in the control panel; the other task’s share flag alone never suffices. A grant ends with the owner’s recording, and a revoke takes the tabs back from the other task.',
    args: obj({ ...target, to: { type: 'string', minLength: 1, maxLength: 60, description: 'The other task’s public handle (task-…, its startedBy.handle in status or start), never its key.' },
      tabIds: { ...tabIds, description: 'Only these tabs (ids from tabs.list). Without it, every tab the recording owns, now and later. The other task still claims each tab itself (tabs.add with share).' },
      revoke: { type: 'boolean', description: 'Take the grant back, for tabIds (an all-tabs grant then keeps every other tab) or entirely.' } }, ['to']),
  },
  {
    name: 'open', tool: 'offview_open_tab', cli: 'open-tab', mutates: true,
    summary: 'Agent page only: this tab joins the caller’s live recording, then goes to url (http or https). start: true starts the recording first and takes the same options as start (autopilot, quality, strict, label). Over the bridge, open the page yourself and claim it by id with add-tabs.',
    args: obj({ ...target, url: { type: 'string', minLength: 1, maxLength: 2000, description: 'The http or https address to open in this tab.' },
      start: { type: 'boolean', description: 'Start the caller’s recording first when it is not recording. The start options below apply to that start.' },
      follow: patterns('With start: unowned tabs that open later at these patterns join the recording.'),
      ...startOptions }, ['url']),
  },
  {
    name: 'tabs.list', tool: 'offview_tabs', cli: 'tabs', mutates: false,
    summary: 'Open tabs with ids, window ids, group ids (-1 when ungrouped) and origins. Titles are available only for a live task’s own pages with its sessionKey.',
    args: obj({ sessionKey, raw }),
  },
  {
    name: 'start', tool: 'offview_start', cli: 'start', mutates: true,
    summary: 'Start this caller\'s recording, or return its existing live recording unchanged (idempotent per sessionKey). Without a scope the recording holds only tabs the caller claims: pages opened through open, tabs opened from those, and new tabs it opens itself after the start and adds with tabs.add. A tab that was open before the start is never taken: start with tabIds is refused (not_yours). The rule scopes "all", "window", "group" and "urls" take only tabs opened after the start. The recording ends itself after 2 minutes with no tab (except enabled Claude Code and Codex tasks), and at autopilot.maxMinutes (default 8 hours). Optional quality and strict privacy for this recording, and a first marker label.',
    args: obj({
      sessionKey,
      browserContext,
      name: { type: 'string', minLength: 1, maxLength: 200, description: 'A safe Library name for a keyed task. Do not include secrets or personal data.' },
      scope: { type: 'string', enum: ['all', 'window', 'tab', 'tabs', 'urls', 'group'], description: 'Default: none (claim tabs with open and tabs.add). "tabs" or "tab" with tabIds: only the agent page’s own tab, any other open tab is refused. "all", "window", "group", "urls": tabs opened after the start in that place or at those addresses; tabs already open are not taken.' },
      windowId: { type: 'integer', description: 'With scope "window": the task window id from tabs.list. Required over the bridge. The agent page defaults to its own window, not the focused window.' },
      tabIds,
      groupId: { type: 'integer', minimum: 0, description: 'With scope "group": the tab group id from tabs.list. Required over the native bridge; from the agent page, scope "group" without it means the page\'s own group. Only tabs opened in the group after the start are taken.' },
      urls: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 300 }, minItems: 1, maxItems: 50, description: 'With scope "urls": patterns such as "mail.google.com" or "*.gohighlevel.com/contacts". Tabs opened after the start at a matching address join and are then recorded wherever they navigate; tabs already open are not taken.' },
      ...startOptions,
      follow: patterns('Unowned tabs that open after the start at these patterns join this recording. Off unless given.'),
    }),
  },
  {
    name: 'stop', tool: 'offview_stop', cli: 'stop', mutates: true, positional: ['id'],
    summary: 'For “Record this”, save without export (export=none on the agent page, or export: {video:false, sop:false} in MCP). Verify the saved ID with recording.get (offview_get). Use export.walkthrough only if explicitly requested. Omitting export uses the Start or Settings defaults. Studio opens only if open is true.',
    args: obj({ ...target, open: { type: 'boolean', description: 'Open the recording in Studio for the person.' },
      export: obj({ video: { type: 'boolean', description: 'Render a protected video.' }, sop: { type: 'boolean', description: 'Save the redacted SOP.' },
        walkthrough: { type: 'boolean', description: 'Make a video and report after Stop (what direct does). The result carries it under "walkthrough"; the command line, MCP and the agent page wait for the file.' } }),
      ...videoChoiceArgs }),
  },
  {
    name: 'takeover', tool: 'offview_takeover', cli: 'takeover', mutates: true, positional: ['app'],
    summary: 'Request recording of a specific authorized app during a screen=window or app task. Does not control it. No picker by default. Check status for frames. Call with release=true when finished. Not for shell commands.',
    args: obj({ ...target, app: { type: 'string', minLength: 1, maxLength: 80, description: 'Application name only, not a document title or command.' },
      share: { type: 'boolean', description: 'Only by specific agreement: ask the person to choose the app window instead of using native capture.' },
      release: { type: 'boolean', description: 'Stop recording the app window and return control.' } }, ['app']),
  },
  {
    name: 'mark', tool: 'offview_mark', cli: 'mark', mutates: true, positional: ['label'],
    summary: 'Add a labelled marker to the running recording\'s timeline and step log, such as "agent: starting invoice task".',
    args: obj({
      ...target,
      label: { type: 'string', minLength: 1, maxLength: 200, description: 'Marker text.' },
      tabId: { type: 'integer', description: 'Tab the marker belongs to. Default: the active recorded tab.' },
    }, ['label']),
  },
  {
    name: 'note', tool: 'offview_note', cli: 'note', mutates: true, positional: ['text'],
    summary: 'Add narration to the running recording: what the task is, a decision, or the result. Shown in Studio, the video and the SOP, and redacted like other step text.',
    args: obj({
      ...target,
      text: { type: 'string', minLength: 1, maxLength: 600000, description: 'Note text. Stored up to 100000 characters, marked [cut] if longer.' },
      title: { type: 'string', minLength: 1, maxLength: 120, description: 'Optional short heading.' },
      tabId: { type: 'integer', description: 'Tab the note belongs to. Default: the active recorded tab.' },
    }, ['text']),
  },
  {
    name: 'say', tool: 'offview_say', cli: 'say', mutates: true, positional: ['text'],
    summary: 'Add one turn of the conversation between the person and the agent to this task\'s recording: the person\'s request, the agent\'s plan, an action it is taking, or its result. Cheap enough to call on every turn. Shown in Studio beside the replay, in the walkthrough video with the steps it led to, in the SOP and in the timeline. Redacted like other step text; values typed into recorded pages are removed. Goes to the live recording, else the caller\'s latest one (placed at its end).',
    args: obj({
      ...target,
      text: { type: 'string', minLength: 1, maxLength: 600000, description: 'What was said. Stored up to 100000 characters, marked [cut] if longer.' },
      role: { type: 'string', enum: ['agent', 'person'], description: 'Who said it. Default "agent". Use "person" for the person\'s own words (their request or a follow-up).' },
      kind: { type: 'string', enum: ['instruction', 'plan', 'action', 'result'], description: 'What the turn is. Default: a person\'s message is an instruction; an agent\'s last message before the person speaks again is its result.' },
      at: { type: 'string', minLength: 1, maxLength: 40, description: 'When it was said: ISO 8601 time or epoch milliseconds. Default now. A time before the recording started is placed at its start.' },
    }, ['text']),
  },
  {
    name: 'chat.page', tool: 'offview_chat_page', cli: 'chat-page', mutates: true, positional: ['tabId'],
    summary: 'Mark an open tab of this recording as the chat page, by id from tabs.list. The chat lane then shows that page as it was; posted turns serve search and guides.',
    args: obj({ ...target, tabId: { type: 'integer', minimum: 1, description: 'The recorded tab that shows the conversation.' } }, ['tabId']),
  },
  {
    name: 'chat.import', tool: 'offview_chat_import', cli: 'chat-import', mutates: true, positional: ['id'],
    summary: 'Add a whole conversation transcript to a recording after the fact (live or stopped). Pass messages, or transcript as text: JSON (an array of {role, text|content, at|timestamp|t}, OpenAI or Anthropic messages, a ChatGPT export), JSON Lines (Claude Code session files) or "Speaker: text" lines with optional [time] prefixes. Times place each message on the recording; one from before the start goes to the start. Importing the same messages again adds nothing; replace removes earlier imported messages first. Up to 500 messages per call.',
    args: obj({
      ...target,
      messages: { type: 'array', minItems: 1, maxItems: 500, description: 'The messages, in order.', items: obj({
        role: { type: 'string', enum: ['agent', 'person'], description: 'Who said it.' },
        text: { type: 'string', minLength: 1, maxLength: 600000, description: 'What was said. Stored up to 100000 characters, marked [cut] if longer.' },
        at: { type: 'string', minLength: 1, maxLength: 40, description: 'When: ISO 8601 time or epoch milliseconds.' },
        t: { type: 'integer', minimum: 0, description: 'When, as milliseconds from the start of the recording (instead of at).' },
        kind: { type: 'string', enum: ['instruction', 'plan', 'action', 'result'], description: 'What the turn is.' },
      }, ['role', 'text']) },
      transcript: { type: 'string', minLength: 1, maxLength: 600000, description: 'The transcript as text in one of the supported formats (instead of messages).' },
      replace: { type: 'boolean', description: 'Remove messages imported earlier into this recording before adding these.' },
    }),
  },
  {
    name: 'recordings.list', tool: 'offview_list', cli: 'list', mutates: false,
    summary: 'Recordings, newest first, with id, redacted name, start and end time, duration, tabs, steps, size, Keep and who started it.',
    args: obj({ sessionKey, limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 20.' }, raw }),
  },
  {
    name: 'recording.get', tool: 'offview_get', cli: 'show', mutates: false, positional: ['id'],
    summary: 'One recording\'s summary, tabs and step log as JSON. Step text, titles and URLs are redacted by default.',
    args: obj({
      ...target,
      steps: { type: 'boolean', description: 'Include the step log. Default true.' },
      limit: { type: 'integer', minimum: 1, maximum: 20000, description: 'At most this many steps (the first ones). Default 2000.' },
      raw,
    }),
  },
  {
    name: 'recording.sop', tool: 'offview_sop', cli: 'sop', mutates: false, positional: ['id'],
    summary: 'The recording\'s step-by-step guide (SOP) as Markdown, with sensitive details replaced by placeholders such as [email].',
    args: obj({ ...target, raw, blurred, unblurred }),
    clientArgs: { out: { type: 'string', description: 'Write the Markdown to this file instead of returning it.' } },
  },
  {
    name: 'recording.skill', tool: 'offview_skill', cli: 'skill', mutates: true, positional: ['id'],
    summary: 'Save a redacted SKILL.md folder in Offview exports from a stopped recording. No model or installation. Check the recorded steps and results before reuse.',
    args: obj({ ...target, blurred, unblurred }),
  },
  {
    name: 'recording.export', tool: 'offview_export', cli: 'export', mutates: false, positional: ['id'],
    summary: 'The recording as an Offview session file (JSON, importable in Studio). Redacted by default through a closed projection: page text masked, CSS rebuilt from safe declarations, links, images, titles and attributes dropped, steps generic; layout, clicks, scrolling and navigation remain. raw needs the person\'s setting.',
    args: obj({ ...target, raw }),
    clientArgs: { out: { type: 'string', description: 'File to write (required for the CLI and MCP; the export can be large).' } },
  },
  {
    name: 'recording.handoff', tool: 'offview_handoff', cli: 'handoff', mutates: false, positional: ['id'],
    summary: 'Save a stopped recording as one offline HTML file. Always redacted, but visible page text can remain readable. No screen or app video. Requires the native bridge and "Agents can export". Returns file metadata only.',
    args: obj({ ...target, blurred, unblurred }),
    clientArgs: { out: { type: 'string', description: 'Required local output path ending in .html.' } },
  },
  {
    name: 'recording.delete', tool: 'offview_delete', cli: 'delete', mutates: true, positional: ['id'],
    summary: 'Delete a recording. A recording marked Keep needs force. The running recording cannot be deleted.',
    args: obj({ ...target, force: { type: 'boolean', description: 'Also delete a recording marked Keep.' } }, ['id']),
  },
  {
    name: 'recording.keep', tool: 'offview_keep', cli: 'keep', mutates: true, positional: ['id'],
    summary: 'Mark a recording Keep (never removed by auto-cleanup), or unmark it with keep false.',
    args: obj({ ...target, keep: { type: 'boolean', description: 'Default true.' } }, ['id']),
  },
  {
    name: 'studio.open', tool: 'offview_open_studio', cli: 'open', mutates: true, positional: ['id'],
    summary: 'Open Studio for the person: a recording in the viewer (at t ms from its start), or the library when no id is given.',
    args: obj({ ...target, t: { type: 'integer', minimum: 0, description: 'Seek to this many ms.' } }),
  },
  {
    name: 'video.export', tool: 'offview_export_video', cli: 'video', mutates: true, positional: ['id'],
    summary: 'Render a protected DOM-only video from an owned stopped recording, over the native bridge or from the agent page, when the person allows "Agents can export". With Studio hidden it returns {status:"rendering", jobId, surface} at once and the render continues as a job (check it with video.status); with Studio visible it waits for the render. Returns download-request metadata, not video bytes or a file path, with how long the recording and the video are and how much time the cut left out.',
    args: obj({ ...target, ...videoChoiceArgs }),
  },
  {
    name: 'video.status', tool: 'offview_export_video_status', cli: 'video-status', mutates: false, positional: ['id', 'jobId'],
    summary: 'Check a background or deferred video export using its explicit recording id and opaque job id. Does not start or retry an export.',
    args: obj({ ...target, id: { ...id, description: 'Explicit recording id used to request the video; "latest" is not accepted.' },
      jobId: { type: 'string', minLength: 36, maxLength: 36, description: 'Opaque jobId returned by video export.' } }, ['id', 'jobId']),
  },
  {
    name: 'settings.get', tool: 'offview_settings_get', cli: 'settings', mutates: false,
    summary: 'Recording and privacy settings. Client names typed under blur terms are returned as a count only.',
    args: obj({}),
  },
  {
    name: 'settings.set', tool: 'offview_settings_set', cli: 'settings-set', mutates: true,
    summary: 'Change settings. Only the listed fields. Agents can only tighten privacy (add exclusions, strict or private sites, turn blur or strict on, shorten retention) unless the person allowed loosening in Settings > Agent control; Agent control itself is never changeable by agents.',
    args: obj({
      quality: { type: 'string', enum: QUALITY },
      strictPrivacy: { type: 'boolean' },
      strictSites: { type: 'array', items: { type: 'string', maxLength: 300 }, maxItems: 500 },
      exclusions: { type: 'array', items: { type: 'string', maxLength: 300 }, maxItems: 500 },
      privateSites: { type: 'array', items: { type: 'string', maxLength: 300 }, maxItems: 500 },
      presets: { type: 'array', items: { type: 'string', maxLength: 40 }, maxItems: 20 },
      recordCanvas: { type: 'boolean' },
      recordIframes: { type: 'boolean' },
      recordScope: { type: 'string', enum: ['all', 'window', 'tab', 'tabs'], description: 'What the popup\'s Record covers by default.' },
      openViewerOnStop: { type: 'boolean' },
      cleanup: obj({ maxAgeDays: { type: 'integer', minimum: 0, maximum: 3650 }, maxTotalMB: { type: 'integer', minimum: 0, maximum: 10000000 } }),
      blur: obj({ enabled: { type: 'boolean' }, amounts: { type: 'boolean' }, names: { type: 'boolean' } }),
    }),
  },
  {
    name: 'diagnostics.export', tool: 'offview_diagnostics', cli: 'diagnostics', mutates: false,
    summary: 'The local diagnostics log (no page content, typed text or full addresses), including every agent command.',
    args: obj({}),
    clientArgs: { out: { type: 'string', description: 'Write the JSON to this file instead of returning it.' } },
  },
  {
    name: 'help', tool: 'offview_help', cli: 'schema', mutates: false,
    summary: 'This command list with argument schemas.',
    args: obj({}),
  },
  ...MEDIA_COMMANDS,
]);

export const BY_NAME = new Map(COMMANDS.map((c) => [c.name, c]));
export const BY_TOOL = new Map(COMMANDS.map((c) => [c.tool, c]));
export const BY_CLI = new Map(COMMANDS.map((c) => [c.cli, c]));

// Minimal JSON Schema check for the subset used above. Returns an error string or null.
export function checkValue(schema, v, path = 'args') {
  if (v === undefined) return null;
  const t = schema.type;
  if (t === 'object') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return path + ' must be an object';
    const props = schema.properties || {};
    for (const k of Object.keys(v)) {
      if (!Object.hasOwn(props, k)) { if (schema.additionalProperties === false) return path + '.' + k + ' is not a known argument'; continue; }
      const e = checkValue(props[k], v[k], path + '.' + k);
      if (e) return e;
    }
    for (const k of schema.required || []) if (v[k] === undefined) return path + '.' + k + ' is required';
    return null;
  }
  if (t === 'array') {
    if (!Array.isArray(v)) return path + ' must be an array';
    if (schema.minItems != null && v.length < schema.minItems) return path + ' needs at least ' + schema.minItems + ' item(s)';
    if (schema.maxItems != null && v.length > schema.maxItems) return path + ' has more than ' + schema.maxItems + ' items';
    for (let i = 0; i < v.length; i++) { const e = checkValue(schema.items || {}, v[i], path + '[' + i + ']'); if (e) return e; }
    return null;
  }
  if (t === 'string') {
    if (typeof v !== 'string') return path + ' must be a string';
    if (schema.minLength != null && v.length < schema.minLength) return path + ' is empty';
    if (schema.maxLength != null && v.length > schema.maxLength) return path + ' is longer than ' + schema.maxLength + ' characters';
    if (schema.pattern && !new RegExp(schema.pattern).test(v)) return path.endsWith('.editHandle') ? 'Use the editHandle from a new Studio prompt.' : path + ' must be a task key using only letters, digits, ".", "_", ":" or "-"';
  } else if (t === 'integer' || t === 'number') {
    if (typeof v !== 'number' || !Number.isFinite(v) || (t === 'integer' && !Number.isInteger(v))) return path + ' must be ' + (t === 'integer' ? 'an integer' : 'a number');
    if (schema.minimum != null && v < schema.minimum) return path + ' must be at least ' + schema.minimum;
    if (schema.maximum != null && v > schema.maximum) return path + ' must be at most ' + schema.maximum;
  } else if (t === 'boolean') {
    if (typeof v !== 'boolean') return path + ' must be true or false';
  }
  if (schema.enum && !schema.enum.includes(v)) return path + ' must be one of ' + schema.enum.join(', ');
  return null;
}

// Validates a request envelope { v?, id?, cmd, args?, agent? }. Returns { ok, cmd, args, error }.
export function normalizeStop(cmd, args) {
  return cmd === 'stop' && args?.export === 'none' ? { ...args, export: { video: false, sop: false } } : args;
}

export function validateRequest(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) return { ok: false, error: { code: 'bad_request', message: 'The request must be a JSON object like {"cmd":"status"}' } };
  if (req.v != null && req.v !== PROTOCOL) return { ok: false, error: { code: 'bad_request', message: 'Unsupported protocol version ' + req.v + '; this Offview speaks v' + PROTOCOL } };
  if (typeof req.cmd !== 'string') return { ok: false, error: { code: 'bad_request', message: 'cmd is missing' } };
  const c = BY_NAME.get(req.cmd);
  if (!c) return { ok: false, error: { code: 'unknown_command', message: 'Unknown command: ' + req.cmd.slice(0, 60), hint: 'Commands: ' + COMMANDS.map((x) => x.name).join(', ') } };
  const args = normalizeStop(c.name, req.args ?? {});
  const e = checkValue(c.args, args);
  if (e) return { ok: false, cmd: c.name, error: { code: 'bad_request', message: e } };
  if (req.agent != null && (typeof req.agent !== 'string' || req.agent.length > 60)) return { ok: false, cmd: c.name, error: { code: 'bad_request', message: 'agent must be a short name such as "claude-code"' } };
  return { ok: true, cmd: c.name, args };
}

// Turns string values (URL query, CLI flags) into typed arguments using the schema: "true"/"false",
// numbers, comma lists, JSON for objects. Unknown keys pass through as strings so validation names them.
// stop's export from a query string or CLI flag: "video", "sop", "walkthrough", "video,sop" or "none" (JSON objects also work).
function exportWords(raw) {
  const t = raw.trim();
  if (t.startsWith('{')) { try { return JSON.parse(t); } catch (e) { return raw; } }
  const words = t.toLowerCase().split(/[\s,]+/).filter(Boolean);
  if (!words.length || words.some((w) => !['video', 'sop', 'walkthrough', 'none'].includes(w)) || (words.includes('none') && words.length > 1)) return raw;
  return { video: words.includes('video'), sop: words.includes('sop'), ...(words.includes('walkthrough') ? { walkthrough: true } : {}) };
}

export function coerceArgs(cmdName, flat) {
  const c = BY_NAME.get(cmdName);
  const out = coerceFlags((c && c.args.properties) || {}, flat);
  if (cmdName === 'stop' && typeof out.export === 'string') out.export = exportWords(out.export);
  return out;
}
export function coerceFlags(props, flat) {
  const out = {};
  for (const [k, raw] of Object.entries(flat || {})) {
    const s = props[k];
    if (!s || typeof raw !== 'string') { out[k] = raw; continue; }
    out[k] = coerceOne(s, raw);
  }
  return out;
}
function coerceOne(s, raw) {
  const t = s.type;
  if (t === 'boolean') return raw === '' || raw === 'true' || raw === '1' ? true : raw === 'false' || raw === '0' ? false : raw;
  if (t === 'integer' || t === 'number') return /^-?\d+(\.\d+)?$/.test(raw.trim()) ? Number(raw) : raw;
  if (t === 'array') {
    const txt = raw.trim();
    if (txt.startsWith('[')) { try { return JSON.parse(txt); } catch (e) { return raw; } }
    return txt.split(',').map((x) => x.trim()).filter(Boolean).map((x) => coerceOne(s.items || { type: 'string' }, x));
  }
  if (t === 'object') { try { return JSON.parse(raw); } catch (e) { return raw; } }
  return raw;
}

export function ok(id, result) { return { v: PROTOCOL, id: id == null ? null : id, ok: true, result }; }
export function fail(id, code, message, hint, omissions, jobId, recordingId) {
  const error = { code: ERROR_CODES[code] ? code : 'internal', message: String(message || ERROR_CODES[code] || 'Error') };
  if (hint) error.hint = String(hint);
  if (code === 'needs_person' && omissions) Object.assign(error, globalThis.ABX.videoOmissions(omissions, true));
  if (code === 'needs_person' && validVideoJobId(jobId)) {
    error.jobId = jobId;
    if (typeof recordingId === 'string' && recordingId.length > 0 && recordingId.length <= 64) error.recordingId = recordingId;
  }
  return { v: PROTOCOL, id: id == null ? null : id, ok: false, error };
}
export class AgentError extends Error {
  constructor(code, message, hint) { super(message || ERROR_CODES[code]); this.code = code; if (hint) this.hint = hint; }
}

// A stopped recording whose replay source is not sealed yet: the one conflict worth asking again a moment later.
export const stillSaving = (message, hint) => Object.assign(new AgentError('conflict', message, hint), { saving: true });

// Public listing for help, the command page and MCP tools/list.
export function describeCommands() {
  return COMMANDS.map((c) => ({ name: c.name, tool: c.tool, cli: c.cli, summary: c.summary, mutates: c.mutates, args: c.args, ...(c.clientArgs ? { clientArgs: c.clientArgs } : {}) }));
}
