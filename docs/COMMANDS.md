# Command reference

This is the full command list. It is not the front page. After the install line on the [front page](../README.md#give-it-to-an-agent), run each command as `offview`.

## Commands

Looking at a recording, getting its video as a local file and editing it (`timeline`, `frame`, `sheet`, `render`, `job`, the `edit-*` commands) are described in [AGENT-MEDIA.md](AGENT-MEDIA.md).

The contract is `extension/agent/protocol.js` (`offview schema` prints it). Request: `{ "v": 1, "id": "...", "cmd": "...", "args": {...}, "agent": "name" }`.
Response: `{ "v": 1, "id": ..., "ok": true, "result": {...} }` or `{ "v": 1, "id": ..., "ok": false, "error": { "code", "message", "hint"? } }`. A `needs_person` video reply for a job that waits for Studio also has `error.jobId`.

| Command | Arguments | Result |
|---|---|---|
| `status` | `sessionKey?` | `{ protocol, version, recording, sessionId, startedAt, startedBy, scope, error, autopilot, autoExport, stopped?, last, agentControl }`, for this caller only. `stopped: { sessionId, reason: agent\|person\|idle\|no_tabs\|max_duration\|agent_gone\|task_ended\|interrupted\|error, note }` says why the caller's last recording ended |
| `health` | `sessionKey?`, `id?` | `{ sessionId, state: ok\|degraded\|failing\|stopped, checkedAt, tabs: [{ tabId, state, since, lastEventAt, lastHeartbeatAt, lastWriteAt, repair, action }], problems: [{ code, tabId?, message, action }], gaps }`. No URLs, titles or page text |
| `tabs.add` | `tabIds?`, `urls?`, `share?`, `sessionKey?`, `id?` | `{ sessionId, tabs: [{ tabId, outcome: added\|owned\|not_yours\|preexisting\|…, preexisting? }], hint? }`; `owned` means another live agent recording holds the tab; `not_yours` (by id) and `preexisting` (by URL pattern) mean the tab was open before the start and was not taken; `preexisting: true` marks a tab from before the start that another recording shares |
| `tabs.grant` | `to`, `tabIds?`, `revoke?`, `sessionKey`, `id?` | `{ sessionId, granted, tabIds }` (`tabIds` null: every tab the recording owns). Only the owning key grants; `to` is the other task's handle (`startedBy.handle`), never its key; a revoke of some tabs from an all-tabs grant answers them in `except`. Without a grant from the owner or the person, the other task's `tabs.add` with `share` still answers `owned` |
| `open` | `url`, `start?`, `follow?`, `autopilot?`, `quality?`, `strict?`, `label?`, `sessionKey?` | Agent page only. With `start`, the start options apply. `{ sessionId, tabId, started, opened }`; the calling tab joins the recording, then loads `url` |
| `tabs.list` | `raw?` | `{ tabs: [{ tabId, windowId, groupId, active, title, url, recordable }], redacted }`; `groupId` is `-1` for an ungrouped tab. Group titles are never returned |
| `start` | `sessionKey?`, `screen?: off\|window\|app`, `scope?: all\|window\|tab\|tabs\|urls\|group, windowId?, tabIds?, groupId?, urls?, follow?, quality?, strict?, label?, autopilot?` | `{ recording, sessionId, startedAt, scope, screen, windowCapture?, startedBy, reused, joined?, hint?, tabs?: [{ tabId, outcome, preexisting? }] }`. No scope: claim-only. Naming an open tab (`tabIds`) is refused with `not_yours`; `all`, `window`, `group` and `urls` take tabs opened after the start. `group` needs `groupId` over the native bridge; from the agent page `scope: "group"` without it means the page's own group. `autopilot: { idleMinutes?, maxMinutes?, exportVideo?, exportSop? }` |
| `stop` | `open?`, `export?: { video?, sop? }`, `cut?`, `zoom?`, `sessionKey?`, `id?` | `{ recording: false, sessionId, recordingSummary, studioOpened, export: { video, sop, cut?, zoom? }, exportSkipped? }`. On the agent page: `export=video,sop&cut=full`. `cut` and `zoom` shape the video as in `video.export` |
| `mark` | `label`, `tabId?` | `{ sessionId, ts, t, tabId, label }` |
| `note` | `text` (stored up to 100000 characters, marked [cut] if longer), `title?` (≤ 120), `tabId?` | `{ sessionId, ts, t }`. Stored as a step `{ kind: 'note', ts, text, title? }`; read back redacted in `recording.get`, the SOP and exports |
| `say` | `text` (stored up to 100000 characters, marked [cut] if longer), `role?: agent\|person`, `kind?: instruction\|plan\|action\|result`, `at?` (ISO or epoch ms), `id?`, `sessionKey?` | `{ sessionId, ts, t, role, kind?, placedAtStart?, placedAtEnd? }`; `already: true` with a `note` when an agent's message repeats the plan the recording already has (it is kept once). The live recording, else the caller's latest. Stored as a step `{ kind: 'chat', role, intent?, text }`; see [CONVERSATION.md](CONVERSATION.md) |
| `chat.import` | `messages?` (≤ 500 `{ role, text, at?\|t?, kind? }`) or `transcript?` (text), `replace?`, `id?`, `sessionKey?` | `{ sessionId, added, duplicates, removed, skipped, placedAtStart, placedAtEnd, untimed }`. Live or stopped; the same messages twice add nothing |
| `recordings.list` | `limit?`, `raw?` | `{ recordings: [summary], redacted }` |
| `recording.get` | `id`, `steps?`, `limit?`, `raw?` | `{ recording, tabs, steps: [{ ts, t, tabId, kind, text, verb, target, url, title }], stepsTotal, stepsTruncated, redacted }`. `recording.steps` is the number of steps Studio and the Library show for the recording: what was done in the pages. `stepsTotal` counts every row of the step log, which also has chat turns and rows such as a tab that opened or a gap. |
| `recording.sop` | `id`, `raw?` | `{ id, markdown, redacted }` |
| `recording.export` | `id`, `raw?` | `{ id, redacted, dump }` (the CLI and MCP write `dump` to a file) |
| `recording.handoff` | `id?`, `sessionKey?`, `blurred?` | Native bridge only: `{ id, html, redacted }`. `redacted` is `false` when the file was made without blur. The CLI and MCP write `html` to the required local `out` file. |
| `recording.delete` | `id`, `force?` | `{ id, deleted, freedBytes, pending? }`: `pending` names internal stores that have not yet removed their part (see AGENT-MEDIA.md, Deleting) |
| `recording.keep` | `id`, `keep?` | `{ id, keep }` |
| `studio.open` | `id?`, `t?` | `{ opened, id, view, url }` |
| `video.export` | explicit stopped `id` (not `latest`), `cut?`, `zoom?` | Studio visible: `{ id, status: "done", mime, frames, bytes, delivery: "viewer-requested", omittedScenes, omittedDurationMs, timelineDurationMs, cut, recordingMs, videoMs, leftOutMs, shortenedMs, lengthNote }` after the render. Studio hidden: `{ id, status: "rendering", jobId }` at once |
| `video.status` | original explicit `id`, opaque `jobId` | `{ id, jobId, status: "rendering" }`, `{ id, jobId, status: "waiting_for_visibility", message }` (plus the omission fields after a majority omission), or the completed `video.export` result with `jobId`; cancelled, expired, or failed jobs return a typed error |
| `settings.get` | | `{ settings }` (blur terms as `termsCount`) |
| `settings.set` | any of `quality, strictPrivacy, strictSites, exclusions, presets, privateSites, recordCanvas, recordIframes, recordScope, openViewerOnStop, cleanup, blur{enabled,amounts,names}`; only tightening unless the person allowed loosening (else `forbidden`) | `{ changed, settings }` |
| `diagnostics.export` | | the diagnostics export (see ARCHITECTURE.md) |
| `help` | | `{ protocol, commands }` |

Recording summaries report wall time in `durationMs`, including idle time. `timeStatus` is `complete`, `live`
(elapsed so far, `endedAt: null`), `missing-start`, `missing-end` or `invalid`. For the last three, `durationMs`
is `null`: show “unknown” rather than subtracting a missing timestamp. `recording.get` with steps also returns
`recording.interactionTime`, or `null` without timed interactions. `spanMs` runs from first to last click, typing,
key, selection or in-page navigation; `activeMs` sums only gaps under eight seconds between those interactions.
Neither estimates time spent reading, agent work or video length.

Error codes: `bad_request`, `unknown_command`, `disabled` (Agent control off), `not_found`, `conflict` (already recording,
nothing recording, Keep without force, running recording), `forbidden` (raw without the setting), `needs_person`, `not_yours` (a tab that was open before the start),
`unavailable` (browser closed, Agent control off or bridge not installed), `timeout`, `cancelled`, `export_failed`, `internal`.

**Video export** works over the native bridge (CLI and MCP) and from the agent page, with Agent control, "Agents can
export" and Offline replay on; other extension messages are refused. Use `offview video <id>`, `offview_export_video`
with `{ "id": "<id>" }` (omit the id to use this task's own recording), or `agent.html?cmd=video.export&id=<id>`.

**How much of the recording the video keeps** is the `cut`, the same choice as Studio's Export dialog:

- `walkthrough` (default for `video`): Offview's walkthrough, the same cut `stop` with `export=walkthrough&cut=walkthrough` and Studio's Length
  "Walkthrough" give for the recording (the same clips and cards, in the same order, for the same number of frames;
  see "One walkthrough" in [DIRECTOR.md](DIRECTOR.md)). It shows the tab where the work is, cuts away while a page
  loads and comes back, shows a tab that was only read for three seconds, and leaves out tabs that showed nothing
  new. Of a wait (time in which no tab works), only the stretches in which a page visibly changes (a page loading, a
  list filling in a background tab) play, fast-forward. Tabs that change at the same time make one stretch, shown on
  the tab that changes for most of it; the clip's reason (`why.changed`) names them all: about 8x, in 2 to 6 seconds of video
  each, and at most 20x, so a stretch over two minutes keeps its last two minutes; still time between them is cut. All waits together take at most 1:30 of video: past that each plays in proportionally less, and a wait
  left with under a second is left out. A wait where nothing changes shows nothing and is left out. A recording
  longer than one walkthrough holds (200 clips and cards, 30 minutes) gets Studio's own walkthrough cut: every
  action, with the same rule for waits.
- `full`: every recorded moment, from the recording's first captured moment to its end, in real time. A six-minute
  recording gives a six-minute video (within one frame).

`zoom` (default `true`) is the automatic zoom and pan toward each action; `false` shows the whole page with no zoom or
pan. Both work on `video.export` and on `stop` with `export=video`; an autopilot export uses what `stop` asked for.
A finished video always says what the cut kept: `cut`, `recordingMs` (the recording time the cut covers), `videoMs`
(the file's length), `leftOutMs` (recording time not shown: waits the walkthrough left out and pages that failed to
load), `shortenedMs` (recording time played fast-forward), `cardsMs` (video of title and note cards, which is why a
full video can run a few seconds longer than its recording) and `lengthNote`, one sentence such as "Walkthrough: 0:55
of video from 5:52 of recording. 0:40 of waiting while pages changed plays faster, in 0:05. 4:31 was left out by the
walkthrough (waiting where no page changed, all but the last two minutes of a longer wait, all but a short look at
tabs that were only read, and tabs that showed nothing new). The video adds 0:12 of title and note cards. Export
again with cut "full" for every recorded moment in real time." An auto-export's record
(`recording.autoExport.video`) carries the same fields.
**An agent export stays hidden:** it never changes the tab or window the person is looking at. It does not select
Studio, and it does not focus, raise or restore a window. If no Studio tab is open for the recording, the worker opens
one unselected and closes it when the job ends (done, failed, cancelled or timed out, also after a worker restart),
unless the person selected that tab or navigated it elsewhere meanwhile; a Studio tab the person opened is never
closed. Results, status replies and the `export.agent_surface` diagnostic name the path that painted the
video in `surface`:

- `visible`: Studio was already on screen (its tab selected in a window that is not minimized) and painted. Protected
  on-screen paint; the export command returns the result when the render ends.
- `background`: Studio was hidden, or its on-screen paint failed without writing a file. The background renderer runs
  as a job (below).
- `text`: the background renderer cannot run here (no WebCodecs H.264). The older protected text renderer runs as a
  job instead.
- `selected`: a fallback, only after the background renderer could not deliver a video (its privacy check failed, more
  than half would be omitted, or it could not encode) and Studio is a background tab of the focused window, the one
  the person is looking at. The worker selects the Studio tab in that window, Studio renders with native paint once it
  is visible, and when the job ends the tab that was selected before is selected again, unless the person has selected
  another tab meanwhile. No window is focused. If the selected Studio does not start painting within 10 seconds, the
  earlier tab is selected again and the job waits for the person (below).
- `person`: the job waited and the person brought Studio forward.

A person's own click on Export in Studio is not affected. The command can run while Studio is covered or in a
background tab.
Whether Studio is on screen is decided by the browser, not by the Studio page: only when the Studio tab is the
selected tab of a window that is not minimized does Studio check for a visible animation frame and prefer protected
on-screen paint, even if another application has focus. Some browsers (Aside on Windows) report a page in a minimized
window or an unselected tab as visible and give it animation frames; such a Studio still counts as hidden. Physical
cover alone is not a visibility signal: Chromium can keep Studio painting or mark it hidden. If the on-screen paint
fails without writing a file (it does not paint in time, or its source-marker or paint check fails), the background
renderer takes the export over. When Studio is hidden at the start (a background tab, a covered or minimized window), a
background renderer in a hidden frame of Studio replays the recording, serialises each frame of the same
composition the visible export paints, decodes it as an image and encodes 1080p H.264. It needs no paint, focus
or visible window; it does not raise the browser window, open a sharing picker, or record the desktop. The page
layout is the real one. Differences from a visible export: images that are not stored in the recording, video,
canvas and embedded frames are empty boxes, typed values are stars, and replayed scrolls land at once instead of
gliding. Detected private text, manually masked content and private pages are bars, as in Studio; screen/app
lanes and tabs hidden from export are excluded. A scene that cannot be staged, scanned or serialised safely
is replaced by a **Scene omitted** card showing the tab number and time range. `omittedScenes` lists those output
ranges and `omittedDurationMs` totals their duration. Exactly half may be omitted; if more than half would be
omitted, or the privacy checksum fails, no partial download is requested. A last picture that is held for a
moment after the recording has ended counts neither as recorded nor as omitted time.

**Hidden Studio exports run as a job.** As soon as Studio chooses the background renderer, the export command
returns `{ "id": "<id>", "status": "rendering", "jobId": "<jobId>" }` and the render goes on in Studio. Nothing needs
the person. Check the job with `offview video-status <id> <jobId> --wait`, MCP `offview_export_video_status` with
`{ "id": "<id>", "jobId": "<jobId>", "wait": true }`, or `video.status` from the agent page. The session and job IDs
must match. When the render ends, the status is the same result a visible export returns, plus `jobId`:

```
{ "id": "<id>", "jobId": "<jobId>", "status": "done", "bytes": <bytes>, "frames": <frames>, "mime": "video/mp4...",
  "delivery": "viewer-requested", "omittedScenes": [...], "omittedDurationMs": <ms>, "timelineDurationMs": <ms>,
  "cut": "walkthrough", "recordingMs": <ms>, "videoMs": <ms>, "leftOutMs": <ms>, "shortenedMs": <ms>, "cardsMs": <ms>, "lengthNote": "<one sentence>" }
```

A failed job returns the same typed errors as a failed export: `needs_person` when more than half would be
omitted (with `omittedScenes`, `omittedDurationMs` and `timelineDurationMs`) or the privacy checksum fails,
`cancelled`, `timeout`, `export_failed`. No download is requested for a failed job. A background job may render for up
to **60 minutes**; after that it ends with `timeout`. With Studio visible, the export command waits for the render and
returns the result directly, as before; that initial request, and the preparation before a hidden render is chosen, are
limited to 110 seconds.

Job status is kept in memory in the service worker, which the browser stops after 30 seconds without events. While
a video is in progress, and until a finished job's outcome has been read once (at most 10 minutes), the worker keeps
itself running by calling a cheap extension API every 20 seconds, so a long render or a caller that checks only now
and then does not lose the job. Job status does not survive a browser restart or a reload of Offview.

When the background renderer cannot deliver, the job does not fail at once. If Studio is a background tab of the
focused window and the worker can select it, it does (`surface: "selected"` above). Otherwise, when the window is minimized, or
it is covered and more than half of the background video would be omitted, the status becomes
`waiting_for_visibility` with the message **Show the browser window containing Offview Studio; export will continue** (and the omission numbers
after a majority omission). The same applies if the selected Studio still does not become visible. Open the original
window within **60 minutes**. On return
Studio can reselect its recording tab; it waits for visible animation frames before retrying with fresh protected
native paint. Do not submit another export. Closing Studio, cancelling in Studio, turning off Agent control,
or changing the recording or Offview settings ends a job with `cancelled`, `conflict`, `forbidden` or
`not_found`. Editing a recording after the job finishes does not change its reported outcome or trigger another
download. Other failures can still require manual Studio export.
With **Record canvas** on, the recording still keeps those captures. For a task's own
`stop --export walkthrough` (MCP `offview_stop` with `export.walkthrough`), `direct` without a direction,
and `video` or `stop --export video,sop`, Offview instead renders a protected copy of the pages and conversation.
Saved images, canvas drawings and screen footage stay out of that copy; some styling and graphics can be simpler.
Check `walkthrough.warnings` and the guide, or `captureNote` on the video download result. The projected cut
is not saved as an editable version. Use Studio to work with the original. This does not make a person's own
recording available to an agent.

The background renderer requires
WebCodecs H.264 support; without it the older text-row renderer (verified text and layout only) is used.

Only one agent video renders at a time: a second export while a job runs returns `conflict`. Before the job id is
returned, cancel the export request with CLI Ctrl+C or an MCP cancellation notification, or click Cancel in Studio.
After the job id is returned, Ctrl+C or MCP cancellation stops only the caller; cancel the video with Cancel in Studio
(or by closing Studio). Closing only MCP stdin does not cancel a submitted export request: keep reading
stdout for the reply. Success means Studio requested a download with a generic filename,
not that the user accepted a Save As prompt or Chrome wrote the file. Check the browser's Downloads for delivery.

`video-status` and `offview_export_video_status` poll once by default. Use CLI `--wait` or add `"wait": true`
to the MCP status arguments to watch the same job every five seconds for up to 60 minutes. On the CLI,
`--timeout SECONDS` can shorten the overall wait. Each poll has a ten-second deadline. Finishing, failing,
or expiring the job ends observation and returns its normal status result or error. Ctrl+C, MCP cancellation,
or a local wait deadline stops only observation, not the submitted video; check it again later
using the same recording and job IDs. The wait flag is client-side only. The agent page has no wait flag: call
`video.status` again every few seconds.

No replay data, video body, recording title, or download path is returned.
An unattended render can omit scenes it cannot reconstruct safely. Each `omittedScenes` entry has
`{ tab, fromMs, toMs, durationMs }`: the 1-based display tab and millisecond range on the output timeline,
with no names or URLs. Studio's result toast and local diagnostics show the omitted ranges and total.
The native renderer returns an empty omission list and zero omitted duration. When an export cannot
wait for visibility, `needs_person` explains how to use **Export → Video → Export video** in visible Studio.
No download is requested from a failed attempt. A majority-omitted failure includes the same numeric
omission fields in its `error` object when available.
