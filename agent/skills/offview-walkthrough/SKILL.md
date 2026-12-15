---
name: offview-walkthrough
description: Produce an Offview walkthrough video and written guide only when the person requests a video or walkthrough in addition to recording the task.
---

# Offview walkthrough

For “Record this” alone use offview-record-this, not this skill. Only on an explicit video request, return the original video, Markdown
guide (the walkthrough report) and timing JSON together. No upload, postproduction or editor call.

Work in inactive task tabs, never the person's active tab by default. No idle time, window activation,
global input, permission changes or display sharing. `--screen off` is the default, independent of personal
shares. Only for a specific request to film a verified, dedicated task window, use `--screen window` at
Start with prior Windows helper approval. For an app alone use `--screen app`. Window pixels can include
typing without automatic blur. Check `offview status` and Stop: `windowCapture.frames` counts saved browser
frames, `apps` lists app lanes. A request, chat or card is not footage. Report missing logs, absent lanes,
zero frames, gaps and partial results. Keep recording permitted pages. Ask only for the particular step
that needs focus or missing access.

The parent owns Start and Stop. Start and verify before delegating. Tell the person any work before Start
was not recorded. A delegated helper must not start a second recording or stop the parent's.
For browser work, run `offview health --check pages --tab-ids ID,ID` after each claim or navigation,
at phase changes and before Result. Require `pageReady: true` and `state: "ok"` for each current page
before acting. At handoff and return check the actual helper pages (`--check delegated` with their
IDs; unknown IDs are unverified). Check once per transition; do not poll. A timer, one healthy page or a
helper reply is not proof. On `recordingAlert`, a failed check or missing work, tell the person in visible
assistant text before the next substantive action what is missing and what can still be recorded. Do not
substitute `say` or a log. Stop once before finishing even if blocked, unless already stopped. Repeat all
gaps and unverified work in the final reply separately from delivery, even if a video was returned.

Use the `offview` command, or the `offview_*` MCP tools with the same names and arguments (Claude Code, Codex,
Claude Desktop, the ChatGPT desktop app). Output is redacted on purpose (`[email]`, `[phone]`).

## Claude Code and Codex

With the person's permission, Offview uses the local session log. Start with `offview_start` and a unique
`sessionKey`, or run `offview --session-key <key> start` as a standalone command. Keep its JSON response
in the session. Use the same key on every call. Claim any browser tabs you use by ID; no tab is needed for
a coding-only task. You do not need to repost the transcript, file contents or tool results. State the outcome
before Stop if you want it in the first report. Follow steps 6–8 below. A final reply written after Stop
can appear in Studio and later exports, not in the files already returned.

## Steps

1. Pick one key for the whole task and use it on every call: `export OFFVIEW_SESSION_KEY=<agent>-<task>-<date>`
   (MCP: pass the same `sessionKey` on every call).
2. Identify your tab by ID with `offview tabs`. Run `offview start --screen off --tabs ID` before doing the work.
   For other pages open them yourself, then `offview add-tabs ID` before acting. Check that each outcome
   is `added`. Never claim unrelated tabs. `offview open` opens Studio, not a website.
3. As you work, record significant decisions, actual tool use, failures and results that the browser
   cannot infer. Use `offview note "<action and observed outcome>" --title "<actual tool>" --tab-id ID`.
   These are agent-supplied notes, not automatic proof. Never include raw arguments, private paths,
   secrets, hidden reasoning or typed values. Do not invent a task title or dialogue.
   Only for separately requested app footage with `screen` set to `app` or `window`, run `offview takeover "Calculator"` with the exact authorized app name. This does not control the app. Only add `--share` if the person explicitly agreed to choose that window themselves. Never choose for them. Run `offview takeover "Calculator" --release` when finished. Do not request a window for background commands.
4. Post the conversation to your recording as it happens (MCP: `offview_say`). It becomes the Conversation lane in
   Studio, the panel in the video and the Asked and Result lines in the guide.
   - Right after the recording starts, post the person's request word for word:
     `offview say "<the person's message>" --role person --kind instruction`
     (add `--at <ISO time>` when they asked before the recording started).
   - If you stated one, post your plan once, before you act: `offview say "<your stated plan>" --kind plan`
     The plan is that one message. Do not post the same text again as a reply (Offview keeps one copy and answers
     `"already": true`).
   - Whenever the person writes again during the task, post that message the same way (`--role person --kind
     instruction`) before you act on it. Post each later reply you give the person: `offview say "<your reply>"`.
   - Post only what was said. Never put a password, a code or any other value typed into a page in a message.
     Offview replaces typed values anyway, but leave them out.
5. State the verified outcome and post, before you stop the recording, your final answer in those same words:
   `offview say "<your final answer>" --kind result`.
6. For a simple browser recording, end with one call: `offview stop --export walkthrough --presentation plain`
   (MCP: `offview_stop` with `{ "export": { "walkthrough": true }, "presentation": "plain" }`).
   Plain shows protected pages in real time, one tab at a time. Notes and chat go in the report only.
   For a requested edit, on-screen explanations, app footage or coding-only work, use `guided` instead.
   Never substitute a different presentation on failure.
7. Answer the person with what the result gives under `walkthrough`:
   - Check `walkthrough.status`, not the exit code. Only `done` with a video means delivery. Give
     `walkthrough.video.path`, `walkthrough.sop.path` (report) and `walkthrough.sidecar.path` (timing JSON).
     Use the paths returned, never guessed names. If a file is missing, say so. Relay warnings and omissions.
   - If `walkthrough.held` (or the recovered job’s `held`) has entries, include the count and total time
     the video held the last verified image during page loads in your visible reply. Use `recordingAlert`.
     Holds alone do not mean lost tabs or omitted work. Report actual omissions separately.
   - For `done` with `delivery: "download"`: give `walkthrough.video.name` in the browser's downloads
     and `walkthrough.sop.markdown` if present. No timing file is returned.
   - If `walkthrough.skipped` is set, the recording is stopped and safe, and no video was made. Look at
     `walkthrough.code`:
     - `"forbidden"`: the person's settings do not allow it. Say `walkthrough.skipped` word for word. Do not retry.
     - `"conflict"`: Offview was busy or still saving. Wait a minute, then run `offview direct --wait --presentation plain` once
       (MCP: `offview_direct` with `{ "wait": true, "presentation": "plain" }`). Use `guided` instead if that was the original choice.
     - anything else: report the reason and stop.
   - If `walkthrough.status` is `"failed"` or `"cancelled"`, no video was delivered. Report the reason and stop.
   - Report `recordingSummary.capturedTabs` of `tabs` observed, not unique URLs, pages or scrolls. A closed tab
     can have a snapshot; current readiness is separate. Say unverified for a null count. If tabs lack snapshots,
     report how many and call the delivered video partial even if `done`. A new export cannot restore missing work.
   - If `walkthrough.partial.next` is set, the task was longer than one video: say the video shows the first part, and
     make the rest with the `range` the warning names (see below).
8. Only after step 6 has returned (you have the paths, the download or the reason there is no video), close every
   tab you opened for this task, if your tool can close tabs. Never close a tab the person had open. The video is
   made from the recording, so it does not need the tabs any more.

## Directing the cut yourself (optional)

After `offview stop`:

1. `offview storyboard --sheets 1` shows the beats (`b1`, `b2`, …), what happened in each, the cut Offview
   proposes and one reason per clip. The sheet has one picture per beat.
2. Write a direction (`offview direction-schema` gives the format and an example). Drop or reorder beats by id, add
   a caption or a card, restore a tab that was left out. A tab's beats stay in their own order.
3. `offview direct --file direction.json --wait`. `--dry-run` shows the clips and reasons first.

## Rules

- Never delete recordings. Do not open Studio unless asked.
- If a command answers `unavailable` or `disabled`, tell the person: the browser is closed or Agent control is off. Do not loop.
- Never ask for raw output.
