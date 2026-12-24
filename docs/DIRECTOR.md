# <img src="../extension/icons/icon-48.png" width="32" alt=""> The director: one finished walkthrough from a multi-tab agent task

Design reference for the director, first written 11 December 2026 and kept current with the shipped behaviour.

An agent works in several tabs at once. A person watching the result wants one story: what was asked, what was done, in an order
they can follow. The director turns the recorded lanes into that story without a person editing anything, explains every
cut, and lets the agent that did the work (or the person, later) change the cut with one small document.

- [What exists and what changes](#what-exists-and-what-changes) · [The default director](#the-default-director) · [Storyboard](#storyboard) · [Direction](#direction) · [From within the task](#from-within-the-task) · [Automatic zoom](#automatic-zoom) · [Studio: changing the cut](#studio-changing-the-cut) · [Edit with AI](#edit-with-ai) · [Tests](#tests) · [Other software](#other-software-used-and-not-used) · [Decisions](#decisions)

## What exists and what changes

| Exists ([AGENT-MEDIA.md](AGENT-MEDIA.md)) | Used as is | Changed |
|---|---|---|
| `timeline`: lanes, scenes, steps, notes, marks, gaps | Lane numbers, steps, notes, redaction, ownership | Adds `loads` (navigation to first drawn page) and `busy` (spans with steps, scrolling or typing) per lane |
| Edit list (`offviewEdit: 1`), `compileEdit`, sidecar | The whole vocabulary: ordered clips with a lane, cards, title, captions, blur | Adds `camera: "auto" \| "off"` and `conversation: "panel" \| "off"`; a caption may name a `lane`; a saved version keeps `why` (one reason per clip) |
| `frame`, `sheet`, `render`, `job` | Protected renderer, file delivery through the bridge, limits | `render` draws the automatic camera and the conversation panel |
| Old director (`decideTab`: the lane with the highest activity score in a sliding window) | Studio's live stage and Studio's own export keep it for now | The walkthrough no longer uses it. `timeline.scenes` is unchanged for compatibility |
| Studio > Edits dialog | Version list, Show, Preview pictures, Remove with Undo, Share with agents | Gains: pick another tab for a clip, restore a dropped part, choose the part to export, export the edit |
| `stop&export=video,sop` (Studio render, browser download) | Unchanged | Adds `export=walkthrough`: default director, protected render, file path |

Why the old director cannot tell the story: it scores activity in a 3 s window and shows whichever lane scores highest
*at that recording time*. Two tabs working at once make it flip between them mid-action or ignore one of them, and it
has no notion of a wait, so it sits on a loading page while another tab works. It never goes back in time, so
simultaneous work is lost rather than shown in turn.

New code: `extension/core/story.js` (pure, no DOM, no chrome: the director, the storyboard, the direction compiler),
handlers in `extension/agent/media-router.js`, two commands in `extension/agent/media-protocol.js`, CLI/MCP/SDK entries,
`walkthrough` in `extension/agent/auto-export.js`, the camera in `extension/media/host.js`, the dialog in `extension/viewer-edits.js`.

## The default director

No model, no network, no randomness: the same recording gives the same cut. Input: the media timeline. Output: an
edit list, one reason per clip, and the list of dropped lanes with a reason each.

### Words

- **Beat**: one stretch of work in one lane. Every step (click, typing, key, choice, navigation the lane itself made) and every half-second with scrolling or typing gives a window from 0.7 s before to 1.5 s after it; windows of a lane closer than 4 s join, unless the lull between them is 2 s or longer and another lane starts working in it (then the cut can go there). A page load extends the beat to 1.5 s after the page is first drawn, so the viewer sees where a click led.
- **Wait**: the time between two beats of a lane. Its kind is `load` (a navigation was committed and the page is not drawn yet), `idle` (nothing recorded), `gap` (capture stopped) or `end`.
- **Shot**: one clip of the output: one lane, one source range.
- **Read lane**: a page the agent opened that loaded and is not blank, with no click, scroll or typing in it. Reading it is part of the work, so it is in the story.
- **Dead lane**: a lane that is left out. Reasons: `blank` (verified empty), `load_error`, `never_loaded` (no page was ever drawn, or the tab closed within half a second of it), `copy` (the same address is already shown in an earlier lane; restorable), `read_cap` (a read lane beyond the 15 s limit; restorable), `screen` (screen and app lanes are never drawn for agents).
- A lane is on screen from its first drawn page until its tab closes or the recording ends (`openToMs` in the timeline), not until its last recorded event.

### Rules, in the order they apply

1. **Sort the lanes.** Dead lanes are dropped. A read lane gets one 3 s shot where it falls in time, with the reason `read`; at most 15 s of the cut is read lanes, in the order they opened, and the rest are listed as dropped with `read_cap`. A read lane that a note or mark names is always kept. A direction or one click in Studio drops or restores any of them. A recording with no lane to draw has no walkthrough, and the answer says so.
2. **Build beats** for the kept lanes. A step on a page that failed to load is not work.
3. **Order the beats by when they start** (ties: lower lane number). A beat is never interrupted: once a lane's work is on screen it plays to its end. This one rule gives the three behaviours asked for:
   - *Stay where the work is.* Consecutive beats of the same lane become one run. The wait between them follows the walkthrough's one rule (`waits: "auto"`, the default, rule 8): it plays fast-forward when the page changes in it, and is cut when nothing changes.
   - *Cut away during a wait and come back.* If another lane's beat starts while this lane waits, it is next in the order: the cut goes there, and returns when this lane's next beat is the earliest one left.
   - *Simultaneous work, one after the other.* A beat that started before the previous shot ended is shown after it, from its own start. The first such shot of a stretch of parallel work is preceded by a short **Meanwhile** card that names the site (1.2 s); when more than two lanes overlap, one card says "Meanwhile, in 3 other tabs" and the following shots carry `meanwhile: true` in their reasons without a card each. The clock in the frame header always shows the recording time, so nothing is misrepresented.
4. **Minimum shot.** A shot shorter than 2 s is extended into its own lane's quiet time (after, then before), never into another beat.
5. **The conversation**, when the recording has one: it is drawn in a **panel beside every page clip** (`conversation: "panel"` in the edit list, the default). The page takes the room on the left; the panel on the right has the request in force on top (the person's latest message, else the agent's plan) and the latest three turns under it, as they stood at that moment of the recording, the same rule as Studio's panel. Around the clips, the person's first instruction opens the video as a card (after the title), a later message from the person is a card at its time, and the agent's result closes the video. Each card is held for reading time (1.5 s + 45 ms per character, 2 to 6 s). What the agent said in between is in the panel, so it is not also a caption. With `conversation: "off"` (a direction can say it) the page has the whole frame and those agent messages are captions over the work, never a cut.
   **No text is cut inside a word or a sentence.** A card's text that is longer than a card holds (400 characters) ends at the last whole sentence that fits, or, when that would keep less than half, after the last whole word with "…". The painter sets a long card smaller before it shortens anything, and wraps on whole words. The panel shows a long request in full while it has room (about 600 characters beside a short latest turn).
6. **Notes and marks.** A note titled Task (or, without one, the person's first message) is the title card. A note titled Result is the closing card. Other titled notes are chapter cards before the first shot that starts at or after them. Untitled notes and marks are captions on the lane they name.
7. **One thing at a time.** Every shot is one lane. No grid, no picture in picture, unless a direction asks (not offered in agent renders today).
8. **Length.** `waits: "auto"` (default; the walkthrough): the one rule for waiting time, `core/waits.js` `playWaits`, first written for Studio's export. A wait is time in which no lane works: between two beats of the lane on screen, or before a cut to another lane (or to a tab that was only read). Only its stretches in which a page of the cut visibly changes play (each change with 0.5 s before and 1 s after, changes under 2.5 s apart joined, whichever lanes they are on, so tabs that change at the same time make one stretch; at most about 12 s of video per wait, joined more coarsely past that), fast-forward, about 8x, in at least 2 s and at most 6 s of video each; a stretch plays on one lane: the one that changes for most of it, the lane on screen first when equal, and never a lane that was closed or worked in it (the clip's `why.changed` lists every lane that changed when there was more than one); still time between them is cut; all waits together play in at most 1:30. A change is a mutation the page draws: nodes added, removed or retyped outside `display: none`, `visibility: hidden`, `hidden`, scripts and styles, and attribute changes on drawn nodes. A tab that was only read is shown where its page first changes after it was drawn, else at its first page. An Aside task's transcript cards are 1.2 to 1.9 s glances (two of one moment are one card), with the conversation panel beside every page clip. Where the page changes comes from the timeline's `changing` spans (read from the recording's page changes when it is scanned; kept in the cached scan). Work in another lane during a wait is never waited through: the cut goes there (rule 2). Also `"cut"` (every wait is cut), `"fast"` (each wait on the shown lane plays in at most 1.5 s) and `"keep"` (waits play as recorded: nothing the shown lane recorded is left out). `cut: "walkthrough"` is `waits: "auto"`; `cut: "full"` is `waits: "keep"`.
9. **A recording longer than one video.** An edit holds at most 200 clips and cards and 30 minutes of output. When the default cut is over either limit, the walkthrough is the first beats that fit, the result carries `partial: { beats, of, toMs, next, last }` and a warning that names the range for the rest (`"range": { "from": "b181", "to": "b410" }`). Every beat keeps its id, so `storyboard` pages reach all of them. A direction that asks for more than the limits is refused with the limit named.
10. **No longer than the recording** (`core/cut-budget.js`; at least 45 s, so that the words of a short one can be read). Tabs worked in at the same time come one after the other, so without this rule twelve busy tabs make two minutes into 24. When the cut is longer than the recording, the work that overlapped is shown by its shots: of every tab the last state, the first look, and then its actions with their results, spread over the whole time, as many as fit. Typing is shown as what stands there after it. When not every tab fits, the tabs that were worked in come first and one card names the others. The answer's `warnings` say how many moments are shown and which lanes are not. In a task with a conversation, some messages in a row also share a card, only as many as needed; the requests, the answers and the longest keep their own, and no message is lost. `waits: "keep"` and a direction with a `sequence` are not shortened. The Task video shows the tabs together.
11. **Real video.** `offview export ID --as walkthrough` without blur shows the tabs' own video. The drawn film is made first; then Studio, hidden, plays the same cut with the real pictures, and its film takes the drawn one's place. Report and timing file belong to both, because clips and frames are the same. A clip in which the tab's video still stands on an old picture after its page has changed shows the rebuilt page, all of it (`core/film-video.js`), so that what a click did is seen and no clip changes between the two. The drawn film stays when Studio cannot make the other one, when the whole export would take more than four minutes or three times the drawn one (a short export always has two minutes; `agent/film-time.mjs` decides from the first pictures, after a minute at the latest), and with `--blurred`, `--presentation plain`, `--cut` or `--zoom`. The result says which one it is and how many shots are real.

### The reasons

Every clip has `why: { code, text }`, and a wait in which more than one tab changed also has `changed`, the lanes that did. Codes: `open` (first shot), `continue` (same lane, wait removed), `cutaway` (the lane before is waiting; says for what and how long), `return` (back to a lane that was waiting), `handoff` (the lane before has no work left), `meanwhile` (started while the shot before was running), `conversation`, `read` (a page that was opened and read), `meanwhile-card`, `chapter`, `closing`, `agent` (a direction asked for it), `person` (changed in Studio).
Example: `{ "code": "cutaway", "text": "Lane 1 (mail.example.com) waits for a page from 0:12 to 0:19. Lane 2 (sheets.example.com) starts working at 0:13." }`. Dropped lanes: `{ "lane": 5, "reason": "copy", "text": "The same address is already shown in lane 1.", "restorable": true }`.
The reasons are returned by `storyboard` and `direct`, stored with the saved edit version, shown in Studio's Edits dialog, and written to the sidecar as `director.why`.

## Storyboard

One call gives an agent the whole recording in a form sized for a context window.

`offview storyboard [ID] [--sheets N] [--from MS --to MS] [--waits auto|cut|fast|keep]` · MCP `offview_storyboard` · router `media.storyboard` · SDK `storyboard()` · agent page `agent.html?cmd=media.storyboard`. Needs Agent control; pictures need "Agents can view frames".

~~~json
{ "id": "…", "durationMs": 372000, "redacted": true,
  "task": "Reconcile the March invoices",
  "lanes": [{ "lane": 1, "site": "mail.example.com", "role": "work", "beats": 7, "workMs": 64000 },
            { "lane": 3, "site": "docs.example.com", "role": "read", "beats": 1, "workMs": 3000 }],
  "beats": [{ "id": "b1", "lane": 1, "fromMs": 0, "toMs": 18400, "steps": 6,
              "what": ["Clicked Compose", "Typed a value in Subject", "+4 more"],
              "then": { "wait": "load", "ms": 7100 }, "parallel": ["b2"] }],
  "conversation": [{ "t": 0, "lane": 4, "role": "person", "intent": "instruction", "text": "Reconcile the March invoices and email the summary" }],
  "notes": [{ "t": 900, "title": "Task", "text": "…" }],
  "cut": { "durationMs": 96000, "sequence": ["title", "b1", "meanwhile", "b2", "b3"],
           "why": [{ "at": "b2", "code": "meanwhile", "text": "…" }], "dropped": [{ "lane": 5, "reason": "copy", "text": "…", "restorable": true }] },
  "sheets": [{ "path": "…/sheets/s-….jpg", "tiles": [{ "n": 1, "t": 1000, "lane": 1, "beat": "b1" }] }],
  "truncated": false }
~~~

- **Size.** Target at most 6,000 tokens of text (Codex cuts text at 10,000 tokens; Claude Code allows 25,000 per result). `what` holds at most 3 step texts of 60 characters. Above 120 beats, neighbouring beats of a lane are merged in the storyboard (never in the cut) until it fits, and `truncated` says so; `--from/--to` reads a part in full.
- **Pictures on request.** `--sheets N` (0 to 4, default 0) adds contact sheets of the proposed cut, one tile per beat at its most telling moment (the last step of the beat), each tile labelled with its beat id. Full frames come from the existing `frame`.
- **Dead-tab candidates** are lanes with `role: "dead"`; `restore` in a direction brings one back.

## Direction

One call takes the agent's decisions and renders.

`offview direct [ID] [--file DIRECTION.json] [--cut walkthrough|full] [--zoom false] [--render false] [--wait]` · MCP `offview_direct` · router `media.direct` · SDK `direct()` · agent page. Needs "Agents can edit" to save a direction and "Agents can export" plus the bridge to render. Without a direction it applies the default director (needs only "Agents can export").

~~~json
{ "offviewDirection": 1,
  "title": { "text": "Reconcile March invoices", "subtitle": "Recorded by an agent" },
  "sequence": [ "b1", { "card": { "title": "Match the contacts" } }, "b4", { "beat": "b2", "caption": "The sheet updates while the mail sends" }, "b3" ],
  "drop": ["b6"], "restore": [3],
  "range": { "from": "b1", "to": "b4" },
  "closing": { "title": "Result", "text": "3 invoices matched, 1 flagged" },
  "waits": "auto", "camera": "auto", "conversation": "panel" }
~~~

- Without `sequence` the director's cut is the start, and `drop`, `restore`, `show`, `range`, `title`, `closing` change it. With `sequence` the agent gives the whole order: beat ids, cards, or raw clips `{ "from", "to", "lane" }` for anything the beats do not cover.
- **`conversation`**: `"panel"` (default) draws the conversation beside every page clip; `"off"` gives the page the whole frame. A recording with no conversation has no panel either way.
- **`show`** puts another tab on screen for the time of a beat: `"show": [{ "beat": "b3", "lane": 2 }]`. The beat keeps its place in the story; the picture is lane 2 from the beat's start to its end, and the reason has the code `show`. The lane must have a page for that whole time. It works with and without `sequence`.
- **Rules a direction must keep** (each violation is a `bad_request` that names the item and the fix): a lane's beats stay in their own order (an effect is never shown before its cause); a beat appears once; a dead lane appears only after `restore`; blank, failed and screen lanes cannot be restored; a cutaway is simply another lane's beat placed between two beats of a lane. A beat moved before a beat that ended earlier gets no marker; a beat placed after one it overlapped gets the Meanwhile card unless the direction puts its own card there.
- `direct` compiles the direction to an ordinary edit list, saves it as a version (label "Walkthrough", saved by the agent, with `why`), starts the render and answers like `render`: `{ version, description, why, dropped, jobId, status }`, and with `--wait` the finished `video.path`, `sidecar.path` and `sop.path`. `--render false` only saves. Text an agent writes passes the same redaction as notes.
- An agent that wants every knob still has `edit-save` and `render --edit N`: a direction is a shorter way to write an edit, not a second format in storage.
- The SOP follows the cut: steps of dropped lanes are left out and sections follow the order of the walkthrough.

## From within the task

The agent that did the work ends with one instruction. Two forms:

1. **No agent directing (one call):** `offview stop --export walkthrough` (agent page: `agent.html?cmd=stop&key=KEY&export=walkthrough`; MCP `offview_stop { "export": { "walkthrough": true } }`). The stop handler stops the recording, waits until it is sealed, runs `direct` with the default director and returns its result under `walkthrough` (the saved version, the reasons, the clips, the render job). The command line, the SDK (`offview.stop`), MCP and the agent page then wait for the job. Check `walkthrough.status` for `done`, `failed` or `cancelled`; a stopped recording alone does not mean a file was made. When no walkthrough could start, `walkthrough: { skipped, code, hint }` says why. Only a recording still being saved is retried, for up to 30 s.
2. **The agent directs (three calls):** `stop`, `storyboard`, `direct --wait`.

Keep the browser driver responsive while waiting: for example, use asynchronous `execFile` rather than `spawnSync` from a Playwright process. Blocking the driver can prevent the media page from starting. The native walkthrough Stop request allows 205 s (save retries, up to 25 s in the scan queue, 120 s for the scan and 30 s for stopping and returning the result). With a task key, the bridge returns the accepted media job without waiting for frames. The client then polls; for this Stop, longer requested waits such as `--timeout 3600` are capped at the existing 40-minute render wait.

**If the reply is lost**, do not repeat Stop or start another render. Check `offview status` with the same task key. For the latest stopped task, match `stopped.sessionId` and use `stopped.walkthrough.jobId` with `offview job JOB_ID --wait` and the same key. This receipt covers native media jobs, not a shared-screen browser download. It lasts only while the worker retains the job. An absent ID is not proof that no file will arrive: the job may still be starting, or its record may have expired. A second `direct` would ask for another render, not recover the first job.

See [End a task with a finished walkthrough](AGENT-CONTROL.md#end-a-task-with-a-finished-walkthrough). No storyboard or direction is needed for the original hand-back.

**With and without the bridge.** With the bridge a completed job carries `video.path`, `sidecar.path` (including `director.why` and `director.dropped`) and `sop.path` for the written guide. Without it the media page hands the finished video to the browser as a download, the way Studio's own export does (a link with a download name; no new permission), and the result is still `ok` with `status: "done"`:

```json
{ "delivery": "download", "video": { "name": "offview-<recording>-edit-1.mp4", "bytes": 489395, "sha256": "…" },
  "bridge": { "connected": false, "code": "no_bridge", "message": "… the browser downloaded the video. It is in the browser's download folder under video.name.", "hint": "…" },
  "sop": { "markdown": "…" }, "why": [ … ], "output": { "clips": [ … ] } }
```

**Which steps are included?** An agent's own automatic walkthrough reports recorded steps and supplied notes even when the cut lacks corresponding footage. Custom directions and shared recordings keep the cut-specific guide: only the selected tabs and their steps inside clips or the loads leading into them. `render` keeps its ordinary guide.

`no_bridge` is information in the result, never a failure. The guide comes back as text (up to 200,000 characters) because there is no folder to write it to; the reasons and the clip list are in the same result. The agent page waits for the job itself, so one address (`agent.html?cmd=direct&key=KEY`) ends with the download and the result. Nothing in this flow selects a tab or focuses a window (the media page is an offscreen document, or an inactive tab where `chrome.offscreen` is missing: measurements showed that agent exports must never switch the person's tab). `render` keeps its rule: it writes files and needs the bridge.

## Automatic zoom

The walkthrough uses the same camera as Studio's export zoom. `"camera": "auto"` in an edit makes the renderer (`extension/media/host.js`) plan one camera per clip with `cameraPlan` (core/director.js: the same zoom factor, lead, hold, idle and safe-area constants as Studio) from the clicks recorded in the lane and their regions of interest (`core/media-camera.js`), and the painter shows that part of the page each frame.

- Every clip starts on the whole page, so a cut never lands on a view caught halfway; the view eases to each click, holds, and returns after 3.5 s without one. Nothing is carried from one clip into the next.
- A `zoom` rectangle the edit gives wins while it is active.
- The camera only chooses which part of the already protected picture fills the page area. Covered text and blur boxes move with the page, so the camera shows nothing the whole page hides.
- `direct --zoom false` (the export thread's word) gives `"camera": "off"`. The default director sets `auto`; an edit without the field renders as before. `frame` and `sheet` are unchanged.
- Limits: the camera follows clicks, not typing (a typed field has no recorded position without the page layout; it is almost always clicked first). The page picture is drawn at the recorded page's size, so at 1.6x it is enlarged by about a quarter on a 1280-wide page.

## One walkthrough

One recording has one walkthrough. `stop` with `export=walkthrough`, an agent's `video` with `cut: "walkthrough"` and Studio's Length "Walkthrough" play the same cut: the same clips and cards, in the same order, for the same number of frames. A saved edit that someone changed is a different cut and is exported from Edits.

- **How.** The cut is made in one place, the worker (`directStory` in `core/story.js`, compiled by `compileEdit`). `stop` and `direct` render it with the protected renderer. Studio asks the worker for it (`{ cmd: "agent.media", op: "walkthrough", id, fps, speed, hidden, keep }`, the person's side: no agent switch applies) and gets the compiled cut as plain data (`core/walkthrough-plan.js` `storyForPlan`). `planFromStory` turns it into the scene plan Studio's renderers already play, so Studio's own compositor draws it. `scenePlanOf(model, job)` is the one place that chooses: the director's cut when the job carries a story, else `buildScenePlan`.
- **When Studio uses it.** Length Walkthrough, Director layout (one tab at a time), note cards on, pages that failed to load left out, no screen or app lane in the video. Full recording, a selection, the grid and a video with a screen lane are Studio's own cut, as before.
- **The Export tab's choices.** Frame rate and speed are part of what Studio asks for: at 2x and 4x every clip plays that much faster and cards keep their time. A person's ticks bind in both directions. A tab marked Hidden, a tab the person unticks and a lane removed from this Studio view are never shown. A tab the person ticks by hand (a change from the default ticks, made in this Export tab) is shown at least once: one the director left out that has a page (a second copy, a read tab past the 15 s of read tabs) gets its one 3 s shot. Tabs ticked by default follow the director; the length line says when it leaves one out ("tick it again to show it") and when it adds a tab that was only read. A ticked tab with no page to show (blank, failed to load) cannot be shown, and the line says so. "Short title card per scene" (Style tab) does not apply: with Length Walkthrough it is shown off and disabled with the line "The walkthrough places its own cards".
- **Card text.** The cut and every duration are computed once, from redacted text. An agent's video always draws that text. A person's Studio export draws it too, through Studio's own blur; with "Include unblurred content" it draws the person's own words (the note or message the card was made from, `ownCard`) in the same card for the same frames. A long card is set smaller before it is shortened.
- **The conversation.** The protected renderer draws the panel beside the page (`media/paint.js`); Studio's compositor draws its own conversation panel in the same place (`stage/chat-rail.js`). Both show the request and the latest turns; they are two painters, so the pixels differ.
- **What differs.** The pictures are drawn by two renderers (the protected canvas renderer; Studio's compositor), so two files are not equal byte for byte: clips, order, cards and frame counts are. Studio's caption bar, click marks and export options (format 9:16, 30 fps) are Studio's. The protected text renderer, the last fallback for an agent's `video` when no page surface can be drawn, draws no cards, so its file is shorter by the cards.
- **Lines that say the length.** The Export tab: `0:14 → 0:26 · Every action; 0:05 of waiting plays faster; 0:13 of title and note cards added`. An agent's `lengthNote` says the same in a sentence. The Edits dialog reads the same way: `1:29 → 0:28 · 0:14 of the recording shown · 5 clips · 3 cards`.
- **A recording too long for one directed walkthrough** (over 200 clips and cards, or 30 minutes of video). The three surfaces differ here; this is a known gap. `stop` with `export=walkthrough` and `direct` return the director's first part: the first beats that fit, with `partial` and a warning that names the `range` for the rest. Studio's Length Walkthrough and an agent's `video` with cut walkthrough (which Studio renders) give Studio's simple cut of the whole recording: every action, waits by the same rule, no director. Studio's length line then starts "This recording is too long for the directed walkthrough, so this is the simple cut: every action; …". When Offview cannot make the directed walkthrough for another reason (the recording cannot be drawn for agents, or the worker does not answer in 30 s) the line starts "The directed walkthrough could not be made for this recording, so this is the simple cut".

## Studio: changing the cut

Open the **History** tab in Studio's inspector, or choose Cmd/Ctrl+K > "Agent edits and sharing" (`extension/viewer-edits.js`). It is for the person: no agent switch applies to it.

- **Cut a walkthrough** runs the default director for the person and saves the cut as a version "saved by Offview, for you". Any stopped recording has it, also one the person made by hand.
- **Show** on a version lists its clips and cards in output order. Under each clip is the reason it is there, word for word as `direct` returns it, and the wait that was cut after it ("0:02 with nothing happening, cut"). Clicking a clip moves Studio to that moment and tab.
- On a cut the director made (the default, an agent's direction, or the person's own change), each clip has:
  - a **tab menu** with the tabs that had a page for the clip's whole time; choosing one shows that tab for that time, and the reason says so;
  - **Leave out** (the x), which moves the clip to **Left out**.
- **Left out** lists what the cut does not show, each with its reason: tabs the director dropped, clips left out, and clips outside the chosen part. **Put back** is there for everything that can be shown; a blank or failed page has none.
- **Export from … to …** chooses the part to export, by clip. The two menus also name the clips outside the part, so the part can move or grow; **Put back** on a clip outside the part grows the part to that clip and no further. The first part of a recording that is longer than one video is such a part: a later part is chosen the same way, and a part that is over the limits is refused with the limit named.
- A change is checked at once against the recording, with the rules a direction has, and the list shows the cut as it would be, marked **Not saved yet**. **Save as a new edit** stores it as a new version "saved by you"; the version it came from is unchanged. **Discard changes** goes back. Remove and Undo work as before.
- **Export video** renders the shown version and the browser downloads it as `offview-<id>-edit-<n>.mp4`, with the automatic zoom and the protection every agent render has. This is a browser download also when the bridge is connected. Progress and **Cancel** are beside the button. The guide is not written by this button; Studio's Copy SOP and Export do that.

What the dialog cannot change: a hand-written edit list (`edit.save`) and a cut whose direction no longer gives the same edit are shown and exported as they are. A cut with an agent's `sequence` can lose clips and change tabs, but what it left out cannot be put back by a click, because a sequence does not say where.

### How it is built

- A change is a direction. Every version the director makes keeps the direction that gives it again (`direction` on the edit row; `directionOf` in `core/story.js`): the default cut is `{ offviewDirection: 1, waits, camera }`, a first part of a long recording has its `range`. A part has the cards that lead into its own beats (a card is placed before the first beat that starts after it), so parts that follow each other show every card once and the same range always gives the same cut. The dialog changes that direction (`drop`, `restore`, `show`, `range`) and asks the worker what the cut is then.
- The worker side is the router's person side (`person` in `agent/media-router.js`, reached through `{ cmd: 'agent.media', op: 'describe' | 'sheet' | 'direct' | 'export' | 'job' | 'cancel' }`, accepted from Studio's own page only). It reads the recording with the same redaction agents get, so a version the person saves holds nothing an agent could not have written, and agents the recording is shared with read it like any other version (`by: "person"`).
- **The track shape.** `describe` and `direct` return `track` (`storyTrack` in `core/story.js`), which is what a track timeline needs as well:

  ```json
  { "durationMs": 27200,
    "items": [
      { "kind": "card", "outFromMs": 0, "outToMs": 2500, "title": "Order the parts", "why": { "code": "chapter", "text": "…" } },
      { "kind": "clip", "outFromMs": 2500, "outToMs": 7700, "srcFromMs": 300, "srcToMs": 5500, "speed": 1, "lane": 1, "site": "shop.example",
        "beat": "b1", "ownLane": 1, "steps": 3, "what": "Clicked Filter",
        "why": { "code": "open", "text": "The walkthrough starts where the work starts: lane 1 (shop.example) at 0:00." },
        "tabs": [{ "lane": 1, "site": "shop.example" }],
        "gapAfter": { "fromMs": 5500, "toMs": 8300, "wait": "idle", "cut": true } }
    ],
    "leftOut": {
      "lanes": [{ "lane": 5, "site": "shop.example", "reason": "copy", "text": "The same address is already shown in lane 1.", "restorable": true }],
      "beats": [{ "beat": "b4", "lane": 4, "site": "docs.example", "fromMs": 12001, "toMs": 15001 }] } }
  ```

  `items` are in output order with no hole between them (the title card is not a segment of the edit and has no `why`). A clip names its site and its first action (the label of a track clip), its reason, the tabs a menu can offer, and the wait after it with `cut: true` when the video does not show it (the hatched gap, "idle 0:42"). `leftOut` is what one click restores. Compiled edit items carry `seg`, the segment of the edit they come from, which is how reasons stay on their clips.

## Edit with AI

Shipped. Studio > History > **Edit with AI** and the agent commands that change a cut are described in [AGENT-CONTROL.md](AGENT-CONTROL.md#edit-with-ai-in-studio). The director only supplies the storyboard and accepts a direction; it never calls a model itself.

## Tests

- **Unit** (`tests/story.test.js`): synthetic timelines for parallel work, loads, dead tabs, blank and failed pages, one tab, ten tabs, a conversation lane, notes; determinism (same input twice, and with lanes' steps shuffled in input order); every clip has a reason; every direction rule; storyboard size on a 10-tab, 400-step recording.
- **Golden**: `threeTabs` in `tests/fixtures/story/timelines.mjs` (parallel work, a slow load, a read tab, a blank tab, a failed tab, a second copy) with its expected cut and reasons in `tests/story.test.js`; and the recording `storyFixture` in `tests/e2e/agent-media-lib.mjs`, whose cut is checked in Chromium against the rendered video. Either test fails on any change.
- **Chromium** (`tests/e2e/director.mjs`, run alone): a five-tab recording (two working at once, a slow load, a read tab, a failed tab, a second copy). `storyboard` and `direct` over the CLI and MCP: the golden cut, the video file, that every clip of the video shows its own site and no other, the clip list with reasons, the guide, a direction that changes the cut. Then with no bridge installed, on the agent page: one address ends with exactly one browser download and an `ok` result that names it, with the offscreen document and with the inactive-tab fallback, and no tab is selected.
- **One walkthrough** (`tests/walkthrough-plan.test.js`; in Chromium the live part of `tests/e2e/director.mjs`, `ONLY=live`): a real two-tab recording with a page that fills in for four seconds is stopped with `export=walkthrough`; an agent's `video` with cut walkthrough and Studio's Length Walkthrough are then made of the same recording. The three have the same clips and cards in the same order and the same number of frames; the wait plays fast in each; a Studio export with blur off has the person's own words in the same card for the same frames.

## Other software used and not used

Researched before building. No existing tool was found that orders concurrent browser tabs into one narrative video. Nothing is vendored and no code was copied; the director is about 500 lines of its own. Ideas taken:

| Source | Licence | What the director takes (idea only) |
|---|---|---|
| Cutcast `cutEngine.ts` | MIT | The offline shape "decide, merge, enforce a minimum shot" and one stated reason per cut. |
| Mindek et al. 2015 (ManyCams) | paper | Simultaneous work is a scheduling problem, not a camera choice: when the next beat started before the output time, say so ("rewind the time"). This is the Meanwhile card. |
| PostHog session-replay segmenter | MIT | Per-lane active and inactive stretches, and "loading is not idle": a load is its own kind of wait. |
| auto-editor margins | Unlicense | Asymmetric padding around activity (0.7 s before, 1.5 s after) and a minimum clip length. |
| Kinocut, CUTROOM, CutAgent | Apache-2.0 / MIT | The direction format: operations on scene ids, a validator that rejects unknown ids and names the fix, and a dry run. |
| OpenTimelineIO, Editly | Apache-2.0 / MIT | The edit list's ideas; no code. |

Not used: a dynamic-programming shot optimiser (Galvane 2015). The research measured it at 152 ms for 10 lanes over 10 minutes, so it is affordable, but it assigns one lane per moment and cannot reorder time, which is what Meanwhile needs. The rules above are deterministic and explainable; the optimiser stays an option if real recordings show flicker.

## Decisions

1. **Tabs that were only read are in the story.** One 3 s shot each where it falls in time, reason `read`, at most 15 s in total, the rest listed as candidates. Dropped without a shot: tabs that never loaded, blank or failed pages, and a second copy of an address already shown. A note that names a tab keeps it. The agent's direction and Studio can drop or restore any of them.
2. **Length uses the export dialog's words**: `cut: "walkthrough" | "full"` and `zoom: true | false`.
3. **No bridge is not skipped.** The one call falls back by itself to a browser download and names the file; `no_bridge` is information, never a failure.
