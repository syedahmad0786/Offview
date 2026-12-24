// Agent media commands: what an attached agent may see, get and edit. Same contract rules as protocol.js:
// plain ES module, no chrome.* and no Node APIs, shared by the service worker, the agent page, the CLI and the MCP
// server. docs/AGENT-MEDIA.md is the readable form.
const id = { type: 'string', minLength: 1, maxLength: 64, description: 'Recording id. Omit it (or pass "latest") to select this caller\'s latest recording.' };
const sessionKey = { type: 'string', minLength: 1, maxLength: 120, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$',
  description: 'Unique caller key for this task. Use the same key on each command; two tasks sharing a display name need different keys.' };
const target = { id, sessionKey };
export const presentation = { type: 'string', enum: ['plain', 'guided'], description: 'For a browser walkthrough choose plain: protected pages only at 1×, full length, no zoom. Guided keeps the existing cut, conversation and note options. Omit for legacy behavior.' };
const editHandle = { type: 'string', pattern: '^edit~[0-9a-f]{64}$', description: 'Only for a Studio Edit with AI prompt. Use instead of a recording id and sessionKey. One draft, no export: direct requires a direction and render:false.' };
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const ms = (description) => ({ type: 'integer', minimum: 0, maximum: 86400000 * 2, description });
const lane = { type: 'integer', minimum: 1, maximum: 500, description: 'Lane number from timeline. Default: the lane Offview\'s director shows at that time.' };
const editVersion = { type: 'integer', minimum: 1, maximum: 100000, description: 'A saved edit version from edit.list. Default: the recording without an edit.' };
const jobId = { type: 'string', minLength: 36, maxLength: 36, pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', description: 'Job id returned by render.' };

export const MEDIA_LIMITS = Object.freeze({
  framesPerCall: 4, frameWidth: 1280, frameMinWidth: 320, frameQuality: 0.8,
  sheetTiles: 24, sheetDefaultTiles: 12, sheetCols: 6, sheetWidth: 1280,
  stillMs: 20000, imageBytes: 900 * 1024,
  scanMs: 120000, stillQueueMs: 25000, walkthroughWaitMs: 30000,
  renderOutputMs: 30 * 60 * 1000, renderMs: 30 * 60 * 1000, renderWaitMs: 20000, queueMs: 10 * 60 * 1000,
  queue: 8, queuePerCaller: 2, jobRetainMs: 30 * 60 * 1000, idleCloseMs: 30000, pauseMs: 5 * 60 * 1000,
  chunkBytes: 256 * 1024, fileBytes: 2 * 1024 ** 3, editVersions: 50, timelineSteps: 400, storyboardSheets: 4,
});
export const validJobId = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

const L = MEDIA_LIMITS;
export const MEDIA_COMMANDS = Object.freeze([
  {
    name: 'media.timeline', tool: 'offview_timeline', cli: 'timeline', mutates: false, positional: ['id'],
    summary: 'The structure of a recording as JSON: lanes (tabs), scenes, steps, notes, marks, capture gaps, health flags and saved edits. Every time is in milliseconds from the start of the recording. Use it to choose times for frame and sheet and to write an edit.',
    args: obj({ ...target,
      steps: { type: 'boolean', description: 'Include the step list. Default true.' },
      limit: { type: 'integer', minimum: 1, maximum: 5000, description: 'At most this many steps, starting at offset. Default ' + L.timelineSteps + '.' },
      offset: { type: 'integer', minimum: 0, maximum: 1000000, description: 'Skip this many steps (paging). Default 0.' },
      edit: { ...editVersion, description: 'Also return the output of this saved edit version: its clips and cards on the output clock.' } }),
  },
  {
    name: 'media.frame', tool: 'offview_frame', cli: 'frame', mutates: false, positional: ['id'],
    summary: 'Pictures of a stopped recording at given times (up to ' + L.framesPerCall + ' per call), drawn by Offview\'s protected renderer: sensitive text is covered, inputs and images are left out. Returned as JPEG files in the Offview media folder and, over MCP, as images you can look at. Needs "Agents can view frames".',
    args: obj({ ...target,
      t: { type: 'array', items: ms('Milliseconds from the start of the recording.'), minItems: 1, maxItems: L.framesPerCall, description: 'Times to picture, such as [15000] or the t of a step from timeline.' },
      lane,
      width: { type: 'integer', minimum: L.frameMinWidth, maximum: L.frameWidth, description: 'Picture width in pixels (16:9). Default ' + L.frameWidth + '; smaller costs fewer image tokens.' },
      edit: { ...editVersion, description: 'Apply this saved edit\'s blur boxes and zoom to the pictures.' } }, ['t']),
    clientArgs: { inline: { type: 'boolean', description: 'MCP only: attach the pictures as image content. Default true; false returns file paths only.' } },
  },
  {
    name: 'media.sheet', tool: 'offview_contact_sheet', cli: 'sheet', mutates: false, positional: ['id'],
    summary: 'One contact sheet of a stopped recording: up to ' + L.sheetTiles + ' small labelled pictures (number, time, lane) taken at scene starts and steps, for the whole recording, a time range, a scene or one lane. Use it to find where things happen, then ask frame for a full picture at a tile\'s time. Needs "Agents can view frames".',
    args: obj({ ...target,
      from: ms('Start of the range. Default: the start of the recording.'), to: ms('End of the range. Default: the end of the recording.'),
      scene: { type: 'integer', minimum: 1, maximum: 100000, description: 'Only this scene from timeline (sets from, to and lane).' },
      lane: { ...lane, description: 'Only this lane. Default: the lane the director shows at each time.' },
      tiles: { type: 'integer', minimum: 1, maximum: L.sheetTiles, description: 'Number of pictures. Default ' + L.sheetDefaultTiles + '.' },
      cols: { type: 'integer', minimum: 1, maximum: L.sheetCols, description: 'Columns. Default 4 (3 for nine tiles or fewer).' },
      edit: { ...editVersion, description: 'Sample this saved edit\'s output instead of the whole recording, with its blur boxes and zoom.' } }),
    clientArgs: { inline: { type: 'boolean', description: 'MCP only: attach the sheet as image content. Default true; false returns the file path only.' } },
  },
  {
    name: 'media.render', tool: 'offview_render', cli: 'render', mutates: true, positional: ['id'],
    summary: 'Render a stopped recording, or one saved edit of it, to an MP4 in the Offview media folder, with a sidecar JSON (clip, step and caption times on the output clock) and the SOP. Starts a job and answers at once with a jobId; poll media.job until status is done to get the file paths, sizes, duration and SHA-256. One render runs at a time. Needs "Agents can export" and the native bridge.',
    args: obj({ ...target, edit: editVersion,
      fps: { type: 'integer', enum: [15, 30], description: 'Frames per second. Default: the edit\'s fps, else 15.' },
      sop: { type: 'boolean', description: 'Also write the step-by-step guide (sop.md). Default true.' } }),
    clientArgs: { wait: { type: 'boolean', description: 'Wait locally (polling media.job) until the job ends, for up to 40 minutes. Cancelling the wait does not cancel the job.' } },
  },
  {
    name: 'media.job', tool: 'offview_media_job', cli: 'job', mutates: false, positional: ['jobId'],
    summary: 'Status of a render job this caller started: queued (with position), rendering (with progress 0 to 1), paused, delivering, done (with the files), failed or cancelled.',
    args: obj({ sessionKey, jobId }, ['jobId']),
    clientArgs: { wait: { type: 'boolean', description: 'Poll locally until the job ends, for up to 40 minutes. Cancelling the wait does not cancel the job.' } },
  },
  {
    name: 'media.cancel', tool: 'offview_media_cancel', cli: 'cancel-job', mutates: true, positional: ['jobId'],
    summary: 'Cancel a render job this caller started. It works until the video file is being put in place (the last step); no video is written for a cancelled job.',
    args: obj({ sessionKey, jobId }, ['jobId']),
  },
  {
    name: 'media.storyboard', tool: 'offview_storyboard', cli: 'storyboard', mutates: false, positional: ['id'],
    summary: 'The whole recording as a story, sized for a model: each lane and its part (work, read, dead with the reason), the beats (one stretch of work in one lane, with what was done and the wait after it), the conversation, notes, and the cut Offview\'s director proposes with the reason for every cut and the lanes it left out. Beat ids (b1, b2, …) are what a direction names. sheets adds contact sheets of the proposed cut, one tile per beat. Long recordings answer in parts: read on from nextFromMs.',
    args: obj({ ...target, editHandle,
      from: ms('Only beats that start at or after this time. Default: the start.'), to: ms('Only beats that start before this time. Default: the end.'),
      sheets: { type: 'integer', minimum: 0, maximum: L.storyboardSheets, description: 'Contact sheets of the proposed cut to add, one tile per beat in the order of the cut (' + L.sheetTiles + ' tiles each). Default 0. Needs "Agents can view frames".' },
      cut: { type: 'string', enum: ['walkthrough', 'full'], description: 'walkthrough (default): a wait where the page changes plays fast, a wait where nothing changes is cut. full: waits on the lane that is shown are kept.' } }),
    clientArgs: { inline: { type: 'boolean', description: 'MCP only: attach the sheets as image content. Default true; false returns file paths only.' } },
  },
  {
    name: 'media.direct', tool: 'offview_direct', cli: 'direct', mutates: true, positional: ['id'],
    summary: 'Render a stopped recording. Choose plain for your own protected pages at 1× with a separate report, without saving an edit. Guided saves the director’s cut or your direction (storyboard beat ids, order, cards and captions) as an edit version in Studio. Poll media.job with the jobId for MP4, sidecar and guide paths. Requires "Agents can export"; a direction also needs "Agents can edit".',
    args: obj({ ...target, editHandle, presentation,
      direction: { type: 'object', description: 'The direction ({"offviewDirection":1, ...}); see direction.schema. Omit it for the director\'s own cut.' },
      cut: { type: 'string', enum: ['walkthrough', 'full'], description: 'walkthrough (default): a wait where the page changes plays fast, a wait where nothing changes is cut. full: waits on the lane that is shown are kept. A direction\'s own "waits" wins.' },
      zoom: { type: 'boolean', description: 'Automatic zoom toward each action. Default true. A direction\'s own "camera" wins.' },
      render: { type: 'boolean', description: 'Render the video. Default true; false only saves the edit version.' },
      fps: { type: 'integer', enum: [15, 30], description: 'Frames per second. Default 15.' },
      sop: { type: 'boolean', description: 'Include the guide (the report for your own automatic walkthrough). Use the returned sop path or inline Markdown. Default true.' },
      label: { type: 'string', minLength: 1, maxLength: 120, description: 'Name of the saved version in Studio. Default "Walkthrough".' },
      unblurred: { type: 'boolean', description: 'true: names, emails and amounts stay readable, also when the person switched blur on; what they hid by hand stays hidden. Only for export jobs in the agents\' own library; ignored elsewhere.' },
      blurred: { type: 'boolean', description: 'false: names, emails and amounts stay readable unless the person switched blur on for this recording. Only for export jobs in the agents\' own library; ignored elsewhere. Default: covered.' },
      dryRun: { type: 'boolean', description: 'Check the direction and describe the cut (clips, reasons, length) without saving or rendering.' } }),
    clientArgs: { wait: { type: 'boolean', description: 'Wait locally (polling media.job) until the render ends, for up to 40 minutes. Cancelling the wait does not cancel the job.' } },
  },
  {
    name: 'direction.schema', tool: 'offview_direction_schema', cli: 'direction-schema', mutates: false,
    summary: 'The direction format: JSON Schema, the rules a direction must keep and an example. A direction is a short document in the beat ids of storyboard that changes the director\'s cut.',
    args: obj({ editHandle }),
  },
  {
    name: 'edit.schema', tool: 'offview_edit_schema', cli: 'edit-schema', mutates: false,
    summary: 'The edit list format: JSON Schema, limits and an example. An edit is one JSON document on the recording clock (title, lanes to keep or drop, ordered segments and cards, cuts, idle speed-up, captions, zoom, blur boxes).',
    args: obj({}),
  },
  {
    name: 'edit.save', tool: 'offview_edit_save', cli: 'edit-save', mutates: true, positional: ['id'],
    summary: 'Save an edit list as a new version for a recording. The recording itself never changes; the person sees every version in Studio and can remove it. Returns the version, what the output will be (length, clips, cards) and warnings. dryRun validates without saving. Needs "Agents can edit".',
    args: obj({ ...target,
      edit: { type: 'object', description: 'The whole edit list ({"offviewEdit":1, ...}); see edit.schema.' },
      label: { type: 'string', minLength: 1, maxLength: 120, description: 'Short name shown in Studio, such as "Two-minute cut".' },
      dryRun: { type: 'boolean', description: 'Validate and describe the output without saving.' } }, ['edit']),
  },
  {
    name: 'edit.list', tool: 'offview_edit_list', cli: 'edit-list', mutates: false, positional: ['id'],
    summary: 'Saved edit versions of a recording, newest first: version, label, who saved it, when, and a one-line description.',
    args: obj(target),
  },
  {
    name: 'edit.get', tool: 'offview_edit_get', cli: 'edit-get', mutates: false, positional: ['id'],
    summary: 'One saved edit version: its edit list and what it outputs.',
    args: obj({ ...target, version: { ...editVersion, description: 'The version from edit.list.' } }, ['version']),
  },
  {
    name: 'edit.delete', tool: 'offview_edit_delete', cli: 'edit-delete', mutates: true, positional: ['id'],
    summary: 'Delete an edit version this caller saved. The recording and other versions are not affected. Needs "Agents can edit".',
    args: obj({ ...target, version: { ...editVersion, description: 'The version from edit.list.' } }, ['version']),
  },
]);

// Stable file names inside the bridge's media folder (agent/media-store.mjs checks the same grammar).
const pad = (n, w) => String(Math.max(0, Math.round(n))).padStart(w, '0');
export const mediaNames = Object.freeze({
  frame: (t, laneNo, width, edit) => 'frames/t' + pad(t, 9) + '-l' + laneNo + '-w' + width + (edit ? '-e' + edit : '') + '.jpg',
  sheet: (from, to, tiles, laneNo, edit) => 'sheets/s-' + pad(from, 9) + '-' + pad(to, 9) + '-' + tiles + (laneNo ? '-l' + laneNo : '') + (edit ? '-e' + edit : '') + '.jpg',
  video: (edit) => (edit ? 'video-edit-' + edit : 'video') + '.mp4',
  sidecar: (edit) => (edit ? 'video-edit-' + edit : 'video') + '.json',
  sop: () => 'sop.md',
  // the name of a video the browser downloads when there is no bridge
  download: (recording, edit) => 'offview-' + String(recording).replace(/[^\w-]+/g, '').slice(0, 40) + (edit ? '-edit-' + edit : '') + '.mp4',
});
