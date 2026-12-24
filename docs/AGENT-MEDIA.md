# <img src="../extension/icons/icon-48.png" width="32" alt=""> Agent media: see, get and edit a recording

Reference for agent media. Agents that are attached to Offview (Claude Code, Claude Desktop, Codex, the
ChatGPT desktop app, Aside tasks) can look at a recording, get its video and guide as local files, and make
non-destructive edits that Offview renders. Everything stays on the computer: the stdio MCP server, the native
bridge and local files. Nothing here changes a recording.

- [What an agent can do](#what-an-agent-can-do) · [How each client attaches](#how-each-client-attaches) · [Commands](#commands) · [Edit list](#edit-list) · [Files](#files) · [Limits](#limits) · [Privacy and ownership](#privacy-and-ownership) · [How it works](#how-it-works) · [Other software used and not used](#other-software-used-and-not-used) · [Out of scope](#out-of-scope)

## What an agent can do

| | Command | Result |
|---|---|---|
| See the structure | `timeline` | Lanes (tabs), scenes, steps, notes, marks, the conversation, gaps and health flags as JSON, with every time in milliseconds from the start of the recording |
| See pictures | `frame`, `sheet` | Up to 4 frames per call, or one contact sheet of up to 24 labelled tiles, as JPEG files and (over MCP) as image content the model looks at |
| Get the video and guide | `render`, then `job` | An MP4, a sidecar JSON (scene and step times on the output clock) and the SOP as files in the bridge's media folder, with size, duration and SHA-256. No browser download |
| Edit | `edit-save`, `edit-list`, `edit-get`, `edit-delete`, `edit-schema` | A saved edit version (JSON edit list). `render --edit N` renders it; `frame` and `sheet` accept `--edit N` to preview it. The person sees every version in Studio and can remove it |

Models do not take video files (measured from the clients' documentation and source, December 2026: Claude, Codex and
ChatGPT accept PNG, JPEG, GIF and WebP only), so frames and contact sheets are how a model sees a recording. The MP4
is for the person and for agents with a shell, which can cut it further with their own tools using the sidecar.

## How each client attaches

| Client | Local attach | What it shows the model | Limits that shaped this design |
|---|---|---|---|
| Claude Code | stdio MCP (`claude mcp add --scope user offview -- node /path/agent/mcp.mjs`) or the `offview` command | Image content inline; it also saves the original image to a file | 25,000 tokens per tool result, images included |
| Claude Desktop | stdio MCP in `claude_desktop_config.json` | Image content | About 1 MB per tool result (reported by users, not in Anthropic's documentation) |
| Codex CLI, Codex IDE extension, ChatGPT desktop app | stdio MCP (`codex mcp add offview -- node /path/agent/mcp.mjs`, or Settings > MCP servers > STDIO in the app); one shared `~/.codex/config.toml` | Image content at high detail. A tool result that sets `structuredContent` loses its images, so Offview never sets it | Tool calls time out after 60 s by default; text is cut at 10,000 tokens |
| ChatGPT on the web | None. It accepts only remote servers (SSE or streaming HTTP) or a tunnel that relays through OpenAI | | Not local-only, so Offview does not offer it. Use the ChatGPT desktop app or Codex CLI instead |
| Aside tasks | The agent page (`agent.html`) | The page shows frames and sheets as pictures the task can look at, with the JSON | No native bridge needed for pictures; files on disk need the bridge |

Consequences: a result carries at most 4 images and stays under about 900 KB; frames are 1280×720 JPEG (about 1,200
image tokens in both model families, not resized by either); every image is also a file whose path is in the text;
rendering is a job that answers at once and is polled, never one long tool call.

## Commands

All commands take the caller's `sessionKey` and select only that caller's recordings, exactly like the commands in
[AGENT-CONTROL.md](AGENT-CONTROL.md). `ID` may be omitted to mean the caller's latest recording. Times are whole
milliseconds from the start of the recording (`t: 0`). Lanes are numbered from 1 in the order `timeline` lists them.

| CLI | MCP tool | Router name | Needs |
|---|---|---|---|
| `offview timeline [ID] [--steps false] [--limit N] [--offset N] [--edit N]` | `offview_timeline` | `media.timeline` | Agent control |
| `offview frame [ID] --t MS[,MS…] [--lane N] [--width PX] [--edit N]` | `offview_frame` | `media.frame` | Agents can view frames; a stopped recording |
| `offview sheet [ID] [--from MS --to MS \| --scene N] [--lane N] [--tiles N] [--cols N] [--edit N]` | `offview_contact_sheet` | `media.sheet` | Agents can view frames; a stopped recording |
| `offview render [ID] [--edit N] [--fps 15\|30] [--sop false] [--wait]` | `offview_render` | `media.render` | Agents can export; the native bridge |
| `offview storyboard [ID] [--sheets N] [--from MS --to MS] [--cut walkthrough\|full]` | `offview_storyboard` | `media.storyboard` | Agent control; a stopped recording; sheets need Agents can view frames |
| `offview direct [ID] [--file DIRECTION.json] [--cut walkthrough\|full] [--zoom false] [--render false] [--dry-run] [--wait]` | `offview_direct` | `media.direct` | Agents can export (to render); Agents can edit (to save a direction). No bridge needed: see below |
| `offview direction-schema` | `offview_direction_schema` | `direction.schema` | Agent control |
| `offview job JOB_ID [--wait]` | `offview_media_job` | `media.job` | The caller that started the job |
| `offview cancel-job JOB_ID` | `offview_media_cancel` | `media.cancel` | The caller that started the job |
| `offview edit-schema` | `offview_edit_schema` | `edit.schema` | Agent control |
| `offview edit-save [ID] --file EDIT.json [--label TEXT] [--dry-run]` (MCP and SDK pass the edit as an object) | `offview_edit_save` | `edit.save` | Agents can edit |
| `offview edit-list [ID]` | `offview_edit_list` | `edit.list` | Agent control |
| `offview edit-get [ID] --version N` | `offview_edit_get` | `edit.get` | Agent control |
| `offview edit-delete [ID] --version N` | `offview_edit_delete` | `edit.delete` | Agents can edit; a version this caller saved |

### timeline

```json
{ "id": "…", "durationMs": 612000, "recording": false, "redacted": true, "scanned": true,
  "lanes":  [{ "lane": 1, "kind": "page", "site": "mail.example.com", "fromMs": 0, "toMs": 612000, "firstPageMs": 40, "steps": 41,
               "idle": false, "viewable": true, "inCut": true, "private": false, "blankMs": 0, "flags": [] }],
  "scenes": [{ "scene": 1, "lane": 1, "site": "mail.example.com", "fromMs": 0, "toMs": 18400, "steps": 6 }],
  "steps":  [{ "i": 0, "t": 1320, "lane": 1, "kind": "click", "text": "Clicked \"Compose\"" }],
  "notes":  [{ "t": 900, "lane": 1, "title": "Task", "text": "Reconcile the March invoices" }],
  "marks":  [{ "t": 15000, "lane": 1, "label": "agent: sending" }],
  "gaps":   [{ "lane": 2, "fromMs": 80000, "toMs": 95000, "reason": "Tab was discarded" }],
  "changing": [{ "lane": 1, "fromMs": 21000, "toMs": 34000 }],
  "edits":  [{ "version": 1, "label": "Short cut", "by": "claude-code", "at": 1765422000000, "description": "0:16 from 0:19 · 4 clips · 1 card" }],
  "stepsTotal": 212, "stepsTruncated": false }
```

`firstPageMs` is the first moment a lane has a page to draw (its first snapshot, which can be up to a second after
the tab's first step); a `frame` of that lane before it answers `omitted`, and a sheet never puts a tile there.
`changing` (a stopped recording only) lists where a lane's page changes without an action: a page loading, a list
filling in. Changes at most 1.5 s apart are one span. The walkthrough reads it: a wait where the page changes plays
fast-forward, a wait where nothing changes is cut (`waits: "auto"`, [DIRECTOR.md](DIRECTOR.md)).
Scenes are the cuts Offview's director makes at normal speed over the lanes of the default cut (`inCut`), with
nothing removed. Text and sites pass the same redaction as `show`. A lane with `"viewable": false` gives no
pictures: screen and app lanes, lanes whose page is verified blank (`blank`) and pages that failed to load
(`load_error`). Other flags: `no_activity`, `gaps`, and `styles_missing` (the recording lacks some of the page's
stylesheets, so its pictures may look plain). With `--edit N` the result also has `output`: the clips and
cards of that edit on the output clock. `timeline` also works while the recording is still running (lanes, steps,
notes and marks; `"scanned": false`); pictures, edits and renders need a stopped recording.

A recording with a conversation between the person and the agent (`say`, `chat.import`) has one more lane after
every tab lane, `"kind": "conversation"` (`viewable: false`: it has no page to draw), and a `conversation` list:
`[{ "t", "lane", "role": "person"|"agent", "kind": "instruction"|"plan"|"action"|"result", "inferred", "text" }]`,
redacted like notes. See [CONVERSATION.md](CONVERSATION.md).

An edit with `"conversation": "panel"` (the director's cut has it whenever the recording has a conversation) is
rendered with that conversation in a panel beside every page clip: the request in force on top, the latest turns
under it, as they stood at that moment. The page takes the room that is left, and blur boxes and zoom rectangles
keep to the same part of the page. The text is the timeline's, so it is redacted for the caller. The finished job
then has `"conversation": { "panel": true, "messages": N }`. Without the word, or without a conversation, the frame
is as before.

### frame and sheet

```json
{ "id": "…", "redacted": true, "renderer": "page-layout",
  "frames": [{ "t": 15000, "lane": 1, "site": "mail.example.com", "coverage": "page", "width": 1280, "height": 720,
               "mime": "image/jpeg", "bytes": 148211, "sha256": "…", "path": "/home/me/Offview exports/media/<id>/frames/t000015000-l1-w1280.jpg" }] }
```

- `coverage` is `page` (the page as the protected renderer draws it), `masked` (a site the person keeps private:
  a labelled card, no page text) or `omitted` (the page could not be drawn safely at that time: a labelled card).
- `renderer` says how the recording was drawn: `page-layout` (the page's real layout) or `text-rows` (verified text
  rows only, used where the page layout cannot run in this browser). One recording is drawn by one of them; frame,
  sheet and finished render results all carry it.
- Without `--lane`, the frame shows the lane the director shows at that time.
- A contact sheet is one 1280-wide image: tiles in reading order, each with its number, time and lane burned in. The
  JSON lists the same tiles (`n`, `t`, `lane`, `scene`, `coverage`), so the next call can ask for a full frame at a
  tile's time. Tiles are taken at scene starts and steps first, then spread evenly. A sheet is for orientation; read
  text from a full frame.
- Over MCP the images are returned as image content after one text block with the JSON. `"inline": false` returns
  paths only. From the agent page the result carries the image data and the page shows the pictures.

### render and job

`render` queues a job and answers within a few seconds: `{ "jobId": "…", "status": "queued", "position": 1 }`.
`job` reports `queued`, `rendering` (with `progress` 0 to 1), `delivering`, `done`, `failed` or `cancelled`;
`--wait` (CLI) or `"wait": true` (MCP) polls locally until it ends. A finished job:

```json
{ "jobId": "…", "status": "done", "id": "…", "edit": 3,
  "video":   { "path": "…/media/<id>/video-edit-3.mp4", "bytes": 8123456, "sha256": "…", "mime": "video/mp4",
               "durationMs": 94200, "frames": 1413, "fps": 15, "width": 1920, "height": 1080 },
  "sidecar": { "path": "…/media/<id>/video-edit-3.json", "bytes": 5310, "sha256": "…" },
  "sop":     { "path": "…/media/<id>/sop.md", "bytes": 2210, "sha256": "…" },
  "omittedMs": 0, "omitted": [], "renderMs": 41200, "renderer": "page-layout" }
```

The video file is put in place last, after the SOP and the sidecar, so a job that is cancelled, fails or runs out of
time leaves no video. `cancel-job` works until that last step begins; after it the job finishes as `done`. Jobs are kept in the worker's memory
for 30 minutes after they end; if the browser restarts the worker during a render, the job is gone (`job` answers
`not_found`) and the render has to be started again.

The sidecar is for agents that cut the MP4 themselves. Its times are exact: output frame `n` starts at
`n × 1000 / fps` ms. A step or caption whose time is shown more than once (an edit may repeat a range) is listed
once for each place it appears.

One tab can visit several sites. `clips` splits at the first output frame of each new site; this does not
change the edit or its frame count. During a short document load the video can repeat the outgoing verified
frame for up to 1.5 seconds, only when the destination also verifies. `held` lists these intervals by `lane`,
`outFromMs`, `outToMs` and the original frame's `srcMs`. A still requested during the load never substitutes an
earlier page. `omitted` lists output that could not be drawn, and `gaps` lists known recording interruptions
on the source clock.

```json
{ "format": "offview-video", "version": 1, "recording": "…", "edit": 3, "fps": 15, "frames": 1413, "durationMs": 94200,
  "clips":    [{ "outFromMs": 2500, "outToMs": 20900, "srcFromMs": 0, "srcToMs": 18400, "speed": 1, "lane": 1, "site": "mail.example.com" }],
  "cards":    [{ "outFromMs": 0, "outToMs": 2500, "title": "Reconcile March invoices" }],
  "steps":    [{ "outMs": 3820, "t": 1320, "lane": 1, "kind": "click", "text": "Clicked \"Compose\"" }],
  "captions": [{ "outFromMs": 3400, "outToMs": 5900, "text": "Open a new message" }],
  "omitted":  [] }
```

### storyboard and direct: the finished walkthrough

The director ([DIRECTOR.md](DIRECTOR.md)) turns a recording of several tabs into one story. `storyboard` is the
recording as an agent reads it: every lane with its role (`work`, `read`, `dead` with a reason), the beats (`b1`,
`b2`, … with what happened and the wait after), the conversation messages (`m1`, …), and the cut the director
proposes with one reason per clip. It stays under about 6,000 tokens; `--sheets N` adds up to 4 contact sheets with
one picture per beat of the cut.

For an owned browser walkthrough, `offview direct ID --presentation plain --wait` renders a new protected
MP4 and sidecar with no saved edit. Use the original task key. The report is on by default. The sidecar’s
`recordingMs` is the recording clock after trim, `durationMs` the video clock. Plain follows one page at a time.
`notes` and `messages` are external timing references, not cards: `outMs` is the corresponding video time or
`null` outside the film. See [Agent control](AGENT-CONTROL.md) for Stop and the browser-download option.

In Guided or with no presentation specified, `direct` without a direction uses the director's cut; with a direction
(`direction-schema` gives the format) the agent drops, restores, reorders or captions beats by id, and a direction
that breaks a rule is refused with the beat named. The cut is saved as an ordinary edit version (label
"Walkthrough", `by: "director"`, or the agent's name for a direction) with its reasons, so the person sees it in
Studio's History tab. `--dry-run` shows the clips and reasons and saves nothing. The same cut asked for again is
the version already saved. This cut is the recording's one walkthrough: `stop --export walkthrough`,
`video --cut walkthrough` and Studio's Length "Walkthrough" play the same clips and cards for the same number of
frames ("One walkthrough" in [DIRECTOR.md](DIRECTOR.md)).

```sh
offview stop
offview storyboard --sheets 1        # optional: read the beats and look at the sheet
offview direct --wait                # or: offview direct --file direction.json --wait
```

With the bridge the result has `video.path`, `sidecar.path` (the clip list, with `director.why` and
`director.dropped`) and `sop.path`. Without the bridge the call still ends with a file: the browser downloads the
video and the result says so.

```json
{ "status": "done", "delivery": "download", "video": { "name": "offview-RECORDING-edit-1.mp4", "bytes": 489395, "sha256": "…" },
  "bridge": { "connected": false, "code": "no_bridge", "message": "…", "hint": "…" }, "sop": { "markdown": "…" } }
```

`no_bridge` here is information, not an error. On the agent page one address does all of it and waits for the job:
`agent.html?cmd=direct&key=KEY` (short command words work there: `cmd=storyboard`, `cmd=direct`).

## Edit list

An edit is one JSON document that says what the output is. An agent sends the whole document each time
(`edit-save`); Offview validates it against the recording, stores it as the next version and never touches the
recording. Every time in it is on the recording clock, so cuts and reorders never invalidate captions, zooms or
blur boxes. `edit-schema` returns the JSON Schema, the limits and an example.

```json
{ "offviewEdit": 1,
  "title": { "text": "Reconcile March invoices", "subtitle": "Recorded by an agent", "ms": 2500 },
  "lanes": { "drop": [3] },
  "segments": [
    { "from": 0, "to": 18400, "lane": 1 },
    { "card": { "title": "Step 2: match the contacts", "ms": 2000 } },
    { "scene": 4, "speed": 2 }
  ],
  "cut": [{ "from": 9000, "to": 12000 }],
  "idle": { "after": 2500, "speed": 8 },
  "captions": { "notes": true, "items": [{ "at": 1500, "ms": 2500, "text": "Open a new message" }] },
  "zoom": [{ "from": 3000, "to": 6000, "rect": [0.1, 0.25, 0.5, 0.5] }],
  "blur": [{ "rect": [0.6, 0.2, 0.3, 0.1], "lane": 1 }],
  "fps": 15 }
```

| Field | Meaning |
|---|---|
| `title` | A title card before everything else (text, optional subtitle, 0.5 to 8 s) |
| `lanes` | `keep` or `drop` lane numbers. Dropped lanes never appear, whatever the segments say |
| `segments` | The output, in order. A clip is `from`/`to` (or `scene`) with an optional `lane` (otherwise the director chooses among kept lanes) and `speed` (0.25 to 16). A `card` is a chapter card. Without `segments` the output is the whole recording |
| `cut` | Ranges removed from every clip |
| `idle` | Stretches with no step for longer than `after` ms are played at `speed`, or removed with `"skip": true` |
| `speed` | Speed for clips that do not set their own |
| `captions` | `notes`: show the agent's notes as captions; `steps`: show step text; `items`: captions at a recording time. A caption lasts its `ms` of output whatever the clip's speed, and ends with its clip |
| `cards` | `{ "notes": true }` turns each titled note into a chapter card at its time |
| `zoom` | While the recording time is inside `from`..`to`, the page area shows `rect` enlarged (up to 4×) |
| `blur` | An opaque box over `rect`, always or within `from`..`to`, on one lane or all. An edit can add cover, never remove Offview's own |
| `fps` | 15 (default) or 30 |

`rect` is `[x, y, width, height]` as fractions (0 to 1) of the frame exactly as `frame` returns it without an edit.
Offview applies blur boxes first and zoom second, so a box stays on its content when zoomed.

In Studio, **Edit timeline** opens the Video and Zoom tracks for finished, indexed page recordings without canvas capture.
Press **S** to split, **Backspace** to remove a selected clip or range, or **Z** to zoom at the
playhead. Click a zoom to change its depth and duration in Style. **Save cut** opens a new version in **History**;
use **Export video** there for the edited movie. **Export original** still uses the original recording.

The **History** tab lists saved versions with who saved each and when. **Show**
lists what the edit outputs (clips and cards in order with their times; clicking a clip moves Studio to that moment
and lane) and **Preview pictures** draws a contact sheet of the edit with the same protected renderer. **Remove**
deletes only the edit and offers **Undo** until History is closed. The same tab holds the per-recording
**Share with agents** switch. `viewer.html?session=ID&edit=N` opens Studio on a version. For a cut the director
made, History also shows the reason under each clip and lets the person change the cut, save it as a new version
and export it as a video; see "Studio: changing the cut" in [DIRECTOR.md](DIRECTOR.md).

## Files

The bridge writes into one folder it owns: `OFFVIEW_MEDIA_DIR`, or `media` inside `OFFVIEW_EXPORT_DIR`, or
`~/Offview exports/media`. The folder and its files are for the current user only. A path is never taken from a
request. Per recording:

```
<media>/<recording id>/video.mp4  video.json            the recording without an edit
                       video-edit-3.mp4  video-edit-3.json
                       sop.md
                       frames/t000015000-l1-w1280.jpg
                       sheets/s-000000000-000612000-12.jpg
```

An owned automatic walkthrough with its report adds a job suffix to the video, timing JSON and guide so
re-exporting it does not overwrite a previous delivery. Use the returned paths. Other stable names can be
replaced by another render. The folder keeps at most 2 GB (`OFFVIEW_MEDIA_MAX_MB`);
the oldest files go first. Deleting a recording in Offview does not delete files already delivered.

## Deleting

A recording is kept in three internal stores: its own rows (recording database, screen video, crash-safe files),
the crash-safe journal's note, and the media store `abxMedia` (edits, scan cache, the **Share with agents** grant and
the edit version counter). Before the first row goes, the delete is written to `chrome.storage.local` (`abxPurges`)
as owed by all three; each store crosses itself off once its removal has committed (`extension/core/purges.js`).

- If the recording's own rows cannot be removed, the delete fails and stays owed.
- If a later store fails, the delete succeeds for the recording but answers `pending: ['media']` (or `'safe'`). The
  Library says some saved data is not cleared yet, and `storage` counts it in `pendingDeletes`.
- An owed delete is retried at every worker start, with the daily cleanup and 10 minutes after a failure, until
  every store has acknowledged it.
- While a delete is owed, no import takes that id (it gets a suffixed one), and the id is never treated as shared.
- A share grant counts only for the recording it was given to. A grant older than the import that put the
  current recording under its id is ignored, so a grant left behind by a deleted recording never opens a later
  one.

Files already delivered (above), downloads and the portable JSON are outside Offview and are not removed.

## Limits

| | Limit | When exceeded |
|---|---|---|
| Work at once | One frame, sheet or render job at a time for the whole browser; up to 8 waiting, 2 per caller | `conflict` with "try again" |
| Frames | 4 per call, 1280 px wide at most (320 at least), JPEG | `bad_request` |
| Contact sheet | 24 tiles, 6 columns | `bad_request` |
| Frame and sheet time | 20 s per call | `timeout`; nothing is left running |
| Render length | 30 minutes of output; 15 or 30 fps; 1920×1080 (a plain walkthrough: 1280×720) | `bad_request` naming the length, with a hint to cut or speed up |
| Render time | 30 minutes of work; a waiting job expires after 10 minutes | The job ends `failed` with `timeout` |
| Memory | Pages are read in two-minute windows per lane, at most two replayed pages are held, one canvas per replayed page, an encoder queue of 2 frames, video written to disk in pieces. The render document closes 30 s after the last job | |
| Busy machine | The renderer yields between frames, and pauses while the browser reports critical CPU pressure (up to 5 minutes in total per job) | The job's status says `paused` |
| Disk | A render needs twice its size free in the browser's storage | `conflict` before work starts |
| Edit list | 64 KB, 200 segments, 200 captions, 50 zooms, 50 blur boxes, 50 versions per recording. Version numbers are never reused | `bad_request`; `conflict` for the 51st version |
| File transfer | 256 KB pieces, each acknowledged by the bridge before the next is sent; 2 GB per file | The job ends `failed` |

## Privacy and ownership

- **Record canvas enabled.** For the task that made the recording, `stop --export walkthrough`
  and `direct` without a direction can deliver a page-and-chat video and guide without changing the stored
  capture. The video uses the offline handoff's allow-list before replay. Saved images, canvas drawings, screen
  footage and some styling are left out. The response and guide identify the omissions, and `saved: false`
  means there is no editable version. The original is still in Studio. This doesn't unlock individual frames,
  sheets, the stopped timeline, edits, `render`, or video export of someone else's recording.
- **Same protection as exports, and stricter.** Frames, sheets and renders are drawn by a protected renderer, never
  from the screen. The page layout comes from the background renderer's serialiser (`core/dom-snapshot.js`): text
  the privacy scanner marks is replaced by bars before the picture exists, a filled field is dots, embedded frames,
  video and canvas are empty boxes, saved images are omitted, and nothing in
  the picture can load a URL or run a script. On top of what a person's export does, agent pictures always scan for
  names, bar web addresses written in page text, leave out raster images the page carried inline, and
  turn a site set to "Blur all text" into a card without replaying it. Every picture is decoded with a random mark
  that is read back before it is used. A recording whose typed-text protection cannot be verified is refused. More
  than half of a render omitted means no file. There is no unblurred picture or video for agents, with or without
  the raw setting.
- **Prices and amounts follow the recording's blur choice on every agent surface**: frames,
  sheets, renders, `stop --export walkthrough`, the agent video and step text (`show`, `recording.get`) blur them as
  Studio's own export of that recording does. A recording takes Settings > Privacy > Advanced > Prices and amounts (on
  by default) when it starts; the owner can turn Amounts off for that recording in Studio's Blur menu. An amount the
  owner chose to blur keeps amount detection on, and agents never get Studio's per-item reveals. With Strict privacy
  amounts were replaced when the page was recorded. Agent pictures and videos also always scan for company names.
- **What is new in exposure.** A picture an agent looks at is sent to that agent's model provider, like the step
  text it already reads. Page text that the detectors do not flag is readable in frames. That is why "Agents can
  view frames" is its own switch.
- **Person-only switches** (Settings > Agent control, never settable by a command): **Agents can view frames**
  (`frame`, `sheet`), **Agents can edit** (`edit-save`, `edit-delete`), and the existing **Agents can export**
  (`render`). With Agent control off, only a separately consented [Edit with AI prompt](AGENT-CONTROL.md#edit-with-ai-in-studio)
  can read a storyboard and save a draft. Turning **Agents can export** off ends every render that is
  running, waiting or still being prepared, and no video is written for it unless its last step (putting the finished
  video in place) had already begun; pictures and timelines keep working.
- **Ownership.** A caller reaches its own recordings and the recordings the person made by hand, as in
  AGENT-CONTROL.md. Another task's recording answers `not_found`, unless the person turned on **Share with agents**
  for that recording in Studio (History > Share with agents). Sharing opens the media commands on this page
  (timeline, pictures, edits, render) to the agents the person allowed; it never opens `show`, `export` or
  `delete`. The flag is kept outside the recording and is removed with it.
- **Edits.** An edit can hide more (blur boxes, cuts), never less. Titles, captions and card text an agent writes
  pass the same text redaction as notes. Each version shows the agent's name; the caller key is kept with it only to
  decide who may delete the version and is never returned by any command.
- **Screen and app lanes** are never drawn for agents.
- **Audit.** Every command is in the local diagnostics log as `agent.cmd`. Each frame or sheet an agent is shown
  adds `agent.media.viewed` (frame or sheet, how many pictures, how many were omission cards, the agent's name and
  the transport), and each job adds `media.job` with the kind, duration, frame count and bytes. Never content.

## How it works

```mermaid
flowchart LR
  A["CLI / MCP / SDK"] -- "local socket" --> H["native host"]
  H -- "native messaging" --> SW["service worker: router + media queue"]
  P["agent.html"] -- "runtime message" --> SW
  SW -- "port" --> M["media.html (offscreen document)"]
  M -- "frames as base64, video in 256 KB pieces" --> SW
  SW -- "file channel" --> H
  H --> F["media folder"]
```

- `extension/media.html` is a small page with no Studio in it. The worker opens it as an offscreen document (no
  tab, no window, no focus change; this is what the `offscreen` permission is for) or, where `chrome.offscreen` is
  not available, as one inactive tab, and closes it 30 s after the last job or at once when Agent control is turned
  off.
- It reads the recording in two-minute windows. `extension/media/source.js` is the frame source
  (`open → frameAt(lane, t) → a verified picture`), with two implementations behind it:
  - `page-layout` (`media/snapshot-source.js`): the lane is replayed in a hidden, offline frame of the media page
    with Studio's replayer and mask rules, scanned by Studio's privacy scanner, serialised to one self-contained SVG
    by the background renderer's `createSnapshotter`, decoded in its sandboxed decoder page and verified. At most two replayed pages are
    held at once, and a page whose content did not change is not serialised or decoded again.
  - `text-rows` (the protected scene and layout modules that make the fallback agent video): used when the page
    layout cannot run at all, for example when the browser does not decode a serialised page into readable pixels.
- `extension/media/paint.js` draws the composition around that picture: header, pointer, blur boxes, zoom,
  captions and cards. It is laid out for 1280×720, the size of a frame and of a contact sheet; a video is the same
  composition drawn at 1920×1080.
- Video is encoded with WebCodecs H.264 into the existing fragmented MP4 spool on the browser's private disk, then
  sent to the host in acknowledged pieces. The host hashes while it writes and renames the file into place at the end.
- Cost of the page layout, measured on Linux with 4 cores on a synthetic 10-tab, 10-minute recording whose pages
  change every 400 ms: four frames in 0.43 s, a 24-tile sheet in 1.8 s, the whole recording rendered in 97 s
  (9,004 frames), largest browser process 0.6 GB at its peak. The text rows took 0.17 s, 0.3 s and 29 s and peaked
  at 0.7 GB. Each decoded page picture is a small document the browser frees only at its next full collection, so
  pictures are decoded in the background renderer's sandboxed decoder page (`decoder.html`, a process of its own,
  replaced every 32 pictures). Decoded in the media page itself, which is what happens where that page does not
  start, the same render took 52 s and peaked at 1.2 GB. Real sites cost more per changed page than this fixture.

## Other software used and not used

Licences were read from each project's LICENSE file on 11 December 2026.

| | Licence | Decision |
|---|---|---|
| OpenTimelineIO | Apache-2.0 | Its ideas are used: source ranges on the recording clock, order gives output position, speed per clip. No code |
| Editly, Shotstack schemas | MIT | The declarative clip vocabulary. No code |
| Playwright MCP, Chrome DevTools MCP | Apache-2.0 | Patterns: always write the file and return its path, attach the image only when small, one output folder with a size cap |
| agent-browser | Apache-2.0 | Contact sheet layout: labelled tiles, sampled at changes |
| mediabunny | MPL-2.0 | Not vendored. It would let Offview cut an existing MP4 without re-rendering; measured to work in an extension page (766 KB). Edits here render from the recording, which is exact and keeps privacy at the source, so it is not needed yet |
| mp4box.js | BSD-3-Clause | Not needed for the same reason |
| ffmpeg.wasm, libav.js, Etro | GPL or LGPL | Not usable |
| Remotion, Twick | Licence does not allow this use | Not usable |

No new vendored code. The MP4 writer is the one Offview already ships (`lib/afr-mp4.js`, MIT).

## Out of scope

- ChatGPT on the web, or any remote or tunnelled MCP: not local-only.
- Sending video into a model. No listed client accepts it.
- Unblurred pictures or video for agents, and pictures of screen or app lanes.
- Cutting an already rendered MP4 inside the extension (agents with a shell do that with their own tools).
- Audio, transitions between clips, picture-in-picture and 9:16 output for agent renders. Studio's own export keeps its formats.
- Changing or trimming the recording itself. Edits are separate saved versions.
