# <img src="../extension/icons/icon-48.png" width="32" alt=""> The conversation lane

What the person asked and what the agent answered is part of the work. Offview keeps that conversation with the
recording, as its own lane, in the recording model and in the timeline agents read; Studio, the walkthrough video
and the SOP draw it from that model. Aside can supply it automatically. Any agent can also post turns (`say`) or
add a transcript after the fact (`chat.import`). All three paths stay on this computer.

- [The model](#the-model) · [Post each turn: say](#post-each-turn-say) · [A whole transcript: chat.import](#a-whole-transcript-chatimport) · [Where it shows](#where-it-shows) · [Privacy](#privacy) · [Which one to use](#which-one-to-use) · [What we looked at](#what-we-looked-at) · [Tests](#tests)

## The model

A message is `{ role, text, time, kind? }`:

| Field | Values |
|---|---|
| `role` | `person` (the person's own words: the request, a follow-up) or `agent` |
| `text` | up to 4,000 characters |
| time | when it was said. A message from before the recording started (the request usually is) is placed at the start; one from after the end at the end |
| `kind` | optional: `instruction`, `plan`, `action`, `result`. Without one, a person's message counts as an instruction and the agent's last message before the person speaks again (or the end) as its result |

Messages are stored as step rows of kind `chat` (`tabId: 0`, the recording as a whole) in the recording's own step
store, so they get everything the steps get: the crash-safe journal while recording, the sealed file and the backup
folder once stopped, Trim, Delete, and the session file. The replay model keeps them out of the step list (no camera
move or numbered SOP step is made from a message) and lists them as `model.chat`
([extension/core/conversation.js](../extension/core/conversation.js)).

In `timeline` (CLI, MCP `offview_timeline`) a recording with a conversation has one more lane, after every tab lane
(so lane numbers never shift), and a `conversation` list:

```json
"lanes": [ …, { "lane": 4, "kind": "conversation", "site": "Conversation", "viewable": false, "inCut": false, "messages": 6, … } ],
"conversation": [
  { "t": 0,     "lane": 4, "role": "person", "kind": "instruction", "inferred": true,  "text": "Send the March invoices to [email]" },
  { "t": 2100,  "lane": 4, "role": "agent",  "kind": "plan",        "inferred": false, "text": "Open Gmail, find the three invoices, send" },
  { "t": 95000, "lane": 4, "role": "agent",  "kind": "result",      "inferred": true,  "text": "Sent 3 invoices" }
]
```

`recording.get` (`offview show`) lists each message as a step `{ kind: "chat", role, intent?, text, t }`.

## Post each turn: say

One call per turn, cheap (one row written). It goes to the caller's live recording, else its latest one.

| Surface | Call |
|---|---|
| Agent page | `agent.html?cmd=say&key=KEY&agent=aside&text=<words>` with optional `&role=person`, `&kind=plan`, `&at=<ISO time or epoch ms>` |
| CLI | `offview say "Opening Gmail to find the invoices" [--role agent\|person] [--kind instruction\|plan\|action\|result] [--at ISO]` |
| MCP | `offview_say` `{ text, role?, kind?, at?, sessionKey? }` |
| SDK | `await offview.say('Opening Gmail', { kind: 'action' })`; `at` may be a `Date` or milliseconds |

Post the person's request first, with the time they asked: `say role=person kind=instruction at=<when asked>`. Then
the plan, the actions worth a human's attention, and the result. Result: `{ sessionId, ts, t, role, kind?, placedAtStart? }`.

**The plan is kept once.** A message an agent posts with `say` that has the same words as a plan the recording
already has (an agent message with `kind=plan`; only runs of white space are ignored) is not stored again. The
words are compared as the agent sent them, never as stored: a plan row keeps a mark of them, a keyed hash made
with the recording's own typed-text key (the key is never written to the sealed file and is deleted with the
recording, so the mark cannot be used to test guesses of a masked text). Two different messages that masking makes
look alike ("Mail [email]") are both kept, and the same plan is recognised even when a value typed in between masks
it differently. A recording without its key (imported, or restored from its sealed file) gets no mark, so nothing
in it is taken for a repeat. The call
still answers ok, with the stored plan's `ts` and `t`, `"already": true` and a `note` that says so. This is for a
task that posts its plan and then sends the same text as its reply. A person's message, any other repeated text and
`chat.import` are not touched by it.

## A whole transcript: chat.import

For an agent that could not post while it worked, or a chat app that keeps its own history:

```sh
offview chat-import [ID] --file transcript.jsonl [--replace]     # "-" reads standard input
```

MCP `offview_chat_import` and the agent page (`req={"cmd":"chat.import",…}`) take `messages` (up to 500
`{ role, text, at | t, kind? }`) or `transcript` (text). The SDK's `offview.importChat(textOrMessages)` parses locally
and sends any length in parts. Formats read:

- JSON: an array of `{ role, text | content, at | ts | timestamp | created_at | t }`, or `{ messages: [...] }`
  (OpenAI and Anthropic message lists: content parts of type text are kept; tool calls, tool results, images and
  thinking are not).
- JSON Lines: Claude Code session files (`type`, `message`, `timestamp`; `isMeta` and sub-agent lines left out).
- A ChatGPT export (`conversations.json`, `mapping` with `author.role` and `create_time` in seconds).
- Text: one message per line starting with a speaker, optionally after a time: `[2026-12-11 14:03:22] Person: …`
  (absolute) or `[00:01:05] Agent: …` (from the start of the recording). Other lines continue the message before.

Speakers `user`, `human` and `person` are the person; `assistant`, `agent`, `ai` and `model` are the agent.
System prompts and tool turns are not the conversation and are left out (`skipped` counts them). Works on a live or
a stopped recording; a stopped one is sealed again with the new messages. Importing the same messages again adds
nothing (`duplicates`); `replace` removes earlier imported messages first (stopped recordings only). Result:
`{ added, duplicates, removed, skipped, placedAtStart, placedAtEnd, untimed }`.

## Aside: automatic recording

Install the local [bridge](AGENT-CONTROL.md#install) with Node 22.13 or newer. When the bridge detects Aside's
local task file, the first personal recording offers **Allow** or **Not now**. Agent starts never open this prompt. Choose before Start in **Settings → Agent
control → Record agent tasks → Aside**. An earlier Allow for messages and tool names alone needs fresh approval
for the expanded recording. A previous Not now stays off. Panel recording does not require enabling control by agents.

Aside's files can hold thousands of tasks and gigabytes. The bridge reads them in a worker beside its other commands, one
read at a time, only for the task being recorded and its helpers and only from the end backwards. A read has a limit
(2 seconds while recording, 4 at Stop) and is stopped there; one that nobody waits for any more is not started. If Stop
cannot read the chat in time, the result says from when on it is missing, and Offview asks again for three minutes.
Nothing is read while nothing is recorded.

While recording, Offview checks the same read-only Bayside database as the importer about every 10 seconds, for the
linked task and the helpers it launched. It uses the account of Aside that has the task.
New messages enter the recording's normal crash-safe journal. Stop checks the whole recording window once
more, inclusive of both endpoints. A crash can lose the last interval before a journal write. A task orphaned
by a browser restart keeps its saved messages but does not read more chat while waiting for a tab claim.
The panel takes active tasks, excluding known helper sessions at Stop when Aside's session index is available.
A keyed `agent=aside` recording includes its own `asideTask` (from `aside.sessions.current()`) and
[helpers launched by that task](#helper-lanes).
Without that id, Offview waits for Stop to look for a unique matching command URL and exact key in a tool
result, since another task could still use the same key while recording.
No unique link means no automatic chat for that task. Like the recording key, this id is a routing label,
not proof of identity. An agent with access to the recording can read its redacted messages.
Because the chat is linked by finding the keyed command URL in tool results, the key itself appears in those
logs: use a fresh random key for every task ([session keys](AGENT-CONTROL.md#one-recording-per-task-session-keys)).

An explicit `asideTask` also includes the opening request and introduction of the turn active at Record,
not earlier turns. Panel and key-only matches never reach back. The lane reconstructs user and assistant
messages, visible reasoning, plans, questions, tool titles and terminal commands and output, not pixels from
Aside's sidebar. Studio also stores non-redacted reasoning and checklist entries as collapsed rows labelled
**hidden in Aside**. These are for local review, not the video, SOP or agent-facing transcript. The reader excludes
system context, signatures, redacted reasoning, raw REPL code, page dumps and arbitrary tool arguments. It keeps
the displayed title, skill name, error state, terminal text and the limited source facts below; it masks local paths and
recognizable secrets in terminal text before saving. Review before sharing: pattern matching cannot find
every sensitive value. Multiple calls have no individual clock: they are spaced between the parent
event and the next event, never beyond Stop. Linked helper launches use their parent message time so
parallel helpers can start together. A checkpoint saves the first call immediately and waits
for that next timestamp or Stop before placing the remaining calls. **Hide conversation text** still masks the lane. A picture or file
attached to a message is counted (`[1 image attached]`), not saved.

What is missing is named in the Stop result, `status` and Studio's **Recording sources**: a chat that could not be read,
helpers whose messages are not there, a helper still working at Stop, a closing reply, or the answer to a message sent before Stop, that did not come within three
minutes. A chat the bridge could not read at Stop is asked for again for up to three minutes.

For an automatic Aside walkthrough, finish the requested checks first. State the answer in the task
as ordinary assistant text starting with `Result:`, then use a separate `Stop Offview` REPL call.
This lets the first video and guide include the actual answer. The Stop tool stays in Trace rather
than becoming the closing message. Neither a tool title nor a helper's reply is the main answer.
An ordinary progress message stays in chat and is not treated as a result just because recording ended.
Permission to record task chat is still required. A manual stop always takes precedence.

When a linked Aside task stops its own recording, page recording ends immediately. Offview checks for the
rest of that same agent turn for up to three minutes, stopping at the turn boundary or a new request. A message the
person sent while the agent worked can get a turn of its own after that one. When it was sent before Stop, that turn is
read too, within the same three minutes: only a turn that Aside says was begun by that very message, and nothing more
once ten seconds pass without one. No other task, later turn or panel recording is followed. The video returned at Stop includes the messages
available then. The delayed reply is saved at its own time for Studio and new exports; the file already
returned is not overwritten. The Record this task's **As recorded** video follows chat and browser actions
in order, without a title, summary, automatic zoom or total fast-forward budget. Still waits are skipped;
changing waits play faster. Choose Walkthrough in Studio for the tighter edit.

The reader supports windows up to seven days, up to 50 panel tasks, 50,000 events, 1 Mi characters per event,
32 Mi characters scanned, 4,000 characters per message, 5,000 messages per recording and an 800 KiB bridge
message budget (newest first after reserving the opening, up to 20 introduction events / 50 messages / 128 KiB).
At the recording limit, later automatic messages replace the oldest automatic ones, keeping the linked request.
Posted and manually imported rows do not roll off. If they fill the recording, no more chat fits.
Unavailable bridge, incompatible schema or missing permission leaves the page recording intact.

## Watch live

In the panel, choose **Watch live** next to the timer or on a particular agent’s row.
Open the new background tab when you’re ready. It doesn’t select a tab, raise a window,
start recording, add a recorded tab or change where the agent works. Closing it leaves
the recording running.

Studio shows recorded messages, the open tabs with their newest pictures, and the same Trace
rules as replay. The tab at work stands large; every tab stands below it under the name of
the agent that has it. Choose a small one to keep it large, and **Follow the work** to go back. Activity shows the newest step first. Scroll back or select a moment on the
timeline, then use **Back to live** to follow again. **Stop** ends only this recording.
When recording ends here or elsewhere, this tab switches to the saved replay.

Visible Studio tabs check for updates about once a second. Posted messages and page actions
appear after the recorder saves them. Aside uses its existing ten-second checkpoints, with
a one-second settling window. A group of calls may need the next message to establish
their times. Tasks without a linked Aside ID wait for Stop. For coding tasks, Studio previews
complete lines of the matching, permitted session log without writing them to the recording.
The client can buffer that log. Stop still performs its own import. The pictures are the ones
the recorder keeps for the tab video ([Screen capture](SCREEN-CAPTURE.md#watch-live)); the view films nothing itself.
A tab without a picture shows its last action and says why.

## Claude Code and Codex

For an opted-in task started through the `offview` MCP entry or CLI, the installed local bridge reads
the main transcript and directly linked helper logs at Stop. **Watch live** previews only the main
transcript. Each client has its own permission under **Settings → Agent control**.
The command and [walkthrough example](AGENT-CONTROL.md#claude-code-and-codex-local-session-logs) need
neither a browser tab nor a vendor API.

| Client | macOS and Linux | Native Windows |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/<project>/<session>.jsonl` | `%USERPROFILE%\.claude\projects\<project>\<session>.jsonl` |
| Codex | `~/.codex/sessions/YYYY/MM/DD/rollout-<date-time>-<thread>.jsonl` | `%USERPROFILE%\.codex\sessions\YYYY\MM\DD\rollout-<date-time>-<thread>.jsonl` |

`CLAUDE_CONFIG_DIR` and `CODEX_HOME` override the corresponding home folder in the browser's native
host environment. The browser and client must see the same files. Offview looks for a canonical call
to start and its successful result, paired by tool-call ID. It checks the recording ID and start time,
any explicit session key, and digests of the client session and MCP call IDs where available. It does
not use the newest file, a quoted key, prompt history or time overlap to choose a session. The start may be part of a
longer command: a chain, a pipe, a script of several lines, `npx` or the full path to Node.

When the start's result is not in the log (it went to a file, was cut or came from a script), the session must be known
by its own ID, taken from the environment of the start command. Offview then also needs a shell command in that log that
was running when the recording began. A stale session ID has none, so its chat is not taken.

When a helper runs the start, the recording gets the chat of the session it works for, with that helper and the ones
launched in the same turn as lanes.

No unique match, a stale session ID, disabled persistence or an unavailable local
bridge means no automatic chat. Stop says so at once, and both sides can be posted with `say` for three minutes. Browser recording still works. Archived, compressed, remote and
unlinked logs are not followed.

**A computer that is too busy at Stop.** Stop waits five seconds for the log. When it could not be read by then, Stop
answers as always and says that the chat is not in the recording yet. Offview goes on reading it for 15 minutes and adds
it to the saved recording, up to the moment of Stop; the closing reply follows as usual. The
browser is closed meanwhile and the next recording can begin; one Offview process of about 90 MB stays until the chat is in.
`offview start --foreground` ends with its recording and leaves the reading to such a process. Where there is no log of this
recording, Offview looks for three minutes only. A video or guide made before
that lacks the chat: export again. If it is still missing afterwards, `offview show ID` reads the log once more, in
Offview's own browser only and from the task that made the recording.

Claude Code supplies user and assistant messages, tool uses and results. Codex supplies completed
user messages, assistant responses, calls, structured command classifications and selected skills.
Only explicit source fields become trace entries. A terminal command and its ordinary output are
scrubbed; file reads expose the short file name, not the contents. Offview omits raw argument objects,
page results, system records, skill bodies, signatures and encrypted reasoning. Only recorded statements
and available reasoning text or summaries can appear as reasons. Hidden reasoning stays in Studio.
As with any terminal recording, review the output before sharing; pattern matching is not infallible.

The opening request is placed at recording start. When Start comes right after a short answer to the agent's own question ("yes"
to "May I install Offview?"), the conversation begins with the request that question belongs to, then the question, then the
answer. That needs a sign that they belong together: the request names Offview or the recording's task, or it led to an Offview
command. Offview never goes back behind a recording that ran before, a cleared conversation or another request. Not for Aside. If the client waits for Stop before writing its final
reply, the bridge can append that reply for up to three minutes, stopping at a new request or turn end.
The first video and guide cover what was already written. Re-export to include a later answer.
**Hide conversation text** suppresses the trace and masks the messages in playback and exports.

### Helper lanes

During an opted-in task, start helpers as usual. Do not call Start separately in each helper. At Stop,
the bridge looks for a recorded launch and an exact link to the child. Time overlap, a matching title,
a wait or a pasted result never establishes a link. The same checks apply at every depth.

- **Claude Code:** `Agent` or `Task` → successful `tool_result` for that call → `toolUseResult.agentId`.
  Look in `<session>/subagents/agent-<id>.jsonl`, in the same project as the main transcript. Require
  matching session, agent and sidechain markers and, if present, the matching `.meta.json` tool use ID.
  A foreground call with no persisted result yet cannot be followed.
  In auto mode a helper ends with a `SubagentHandback` call; its `message` is that helper's closing reply.
  A helper with a `name` can be a **teammate** (agent teams): the result says `teammate_spawned`, the
  `.meta.json` has no tool use ID, so its `name` must match instead, and the lane is called "name: description".
  Its instruction and every later message to it are in its own log as `<teammate-message>`; one from another
  teammate reads "From NAME: …". Its `SendMessage` to `team-lead` is its report, to others "To NAME: …". The
  program's own notices (idle, shut down) are left out. In the main log such a message is no request of the
  person. A helper of an earlier task stays out until a `SendMessage` of this task reaches it: its log must show
  the same words, and only what it does from then on is taken. An ordinary helper continued this way is read alike;
  its log holds such a message as a row with `origin.kind: "coordinator"`. Not linked: a teammate with a log outside the session's `subagents` folder, one
  of an earlier task that another teammate or a message to everyone wakes.
- **Codex:** `spawn_agent` → completed `CollabAgentToolCall` for that call and sender → one receiver.
  Its own rollout must declare the same parent in `source.subagent.thread_spawn`. A fork also requires
  a history boundary; inherited turns before that boundary aren't helper work.
- **Aside:** a linked `subagent` spawn → `sessions.parent_id` and `trigger.toolCallId` in the sibling
  read-only `state.db` → the child's `bayside_events` rows. This is an undocumented format tested with
  synthetic databases; it may change. The panel and manual transcript imports don't infer relationships.

For Aside, helpers' messages are also saved about every 10 seconds while the task runs, including what a helper sends
to its task with Aside's own message tool.

**A recording that a helper starts** covers the whole task: the main task with the request that launched the helper, every
other helper, and all their tabs. Stop by that helper waits for the other helpers, at most 10 minutes, not for the main
task. Without Stop, the recording ends one minute after the main task and all its helpers are done. The closing words
saved after Stop are that helper's. While a task is recorded, neither it nor
any of its helpers can start a second recording of it.

For the other clients only work
recorded by Stop can appear. A missing, ambiguous or unflushed link can leave a launch
without its lane. Closing-reply checks follow only the main task, or the Aside helper that recorded. The tree shares the client's
existing limits, including 5,000 messages, 800 KiB of message data and the code-change budget. At most
50 agents including the root. Recording-local numbers and a digest of the launching call replace
client session and helper IDs. Raw tool results and Aside helper terminal output are omitted.

A helper launched in the same message as Start, or before it in the same turn, has its lane when it still works after
the recording began. Its launch is shown at the start.

**Each Aside agent as its own part.** For a linked Aside task the recording also keeps, for the main task and every
helper: the title, model, thinking level, state, turns, start and end, and what a helper was told (its first message is
its instruction). They are on the recording's own row (`session.agents`), not in the chat, so a guide or video never
takes a helper's instruction for the person's request. The same typed-text, Strict and blur rules apply, and **Hide
conversation text** hides the titles and instructions. A step keeps when its result came, whether it worked, counts
such as files read or lines changed, and the kind and name of pictures and files shown, not their content. Each tab
keeps which agent had it and when. What Aside does not store is named, not guessed. For Claude Code and Codex a
helper's name and what it was told are kept, in the same place. The name is the short description of its task in Claude Code, the nickname Codex gave it. Code reads all of this through
`extension/core/agent-parts.js`.

**Whose tab it is, for Claude Code and Codex.** Their agents share one browser, which does not say who opened a tab. At
Stop, a tab goes to the agent whose command names its page while that command runs: in the command itself, or in a script
that an agent of the task wrote and the command runs. A page that two agents name at that moment decides nothing. A tab
opened by a link goes with the tab of the link. The addresses are not stored. A tab that began while subagents worked and
that no command names has no agent, and the Task view shows it without a name.

Select a lane label or a helper under its starting step to focus both conversation and Trace.
**Map** shows the tree. Use the agent selector for **Sources**, **Tools & skills**, **Changes**,
**Problems** and **Time & tokens**. Page activity and whole-recording gaps are not assigned to an agent. Select **All agents**
to see them. The stage and walkthrough stay in source order with speaker labels even when reviewing one
agent. The video still paces cards for reading; output seconds are not the timestamps in the log.

### Code changes

Under **Settings → Agent control → Record agent tasks**, choose **Claude Code** or **Codex** separately.
An earlier Allow for chat alone needs one fresh approval for that client. An earlier decline stays off.
The bridge uses only linked logs. It never reads the repository, asks git, or infers edits
from shell commands. It pairs Claude Code `Edit` and `Write` with their successful structured results,
and Codex `apply_patch` with a completed `FileChange` for the same call. Both must be in the recording.
Unconfirmed, ambiguous, failed or declined calls do not produce a diff.

Open **Trace → Changes**, click a file in the conversation or select its marker in **Code changes**.
The replay pauses on that call. A patch touching multiple files has a separate entry for each at the
same time. The guide lists Trace step numbers and before/after blocks. The task walkthrough shows each
change at that point in the sequence. The offline HTML replay does not include these blocks.

Only changed lines with up to two context lines on each side are kept. A new file's added lines
count as changes. A delete without a diff is marked without copying the deleted file. Changes to
secret-looking files such as `.env`, keys and credentials are marked **Sensitive file**, without the
path or contents. Limits: 80 lines and 8 KiB per file edit, 64 file edits and 128 KiB per recording
(UTF-8 JSON). Over-limit data can be truncated or omitted. The usual typed-text, Strict and blur rules
apply. Review the result: detectors cannot identify every secret in source code.

**Hide code** in Settings starts new coding recordings with changes hidden, including at the first
automatic export. It does not disable capture. The separate client permission controls capture.
**Hide code** beside the conversation's eye button removes the code changes from this recording's replay,
guides, new videos and exports. **Show code** restores them on this device. **Hide conversation text**
also hides changes. Neither button erases already exported files or edits independent appearances of
the same words in a recorded page or screen. Hide code alone does not mask ordinary chat, terminal
output or file references from other tools.

## Studio: Trace

Open **Trace** in the inspector of a recording with a conversation. **Activity** puts the captured actions on
the recording clock. **Sources** groups page visits by site, file reads by their last folder, and searches
together. Click the item to seek its first use, or expand the other uses to jump to a specific step. **Tools &
skills** shows counts and first uses. Click a name to filter Activity. **Map** folds the sequence into groups
of at most twelve steps between requests and replies. A reply links back only to a recorded, matching page,
not to every URL in its text. Nothing opens an external page.

The trace is a local projection, not a model's explanation. A disclosed reason is the preceding agent message
or reasoning block for that task, not proof of motivation. Missing reasons stay blank. Hidden blocks remain
collapsed until expanded. Page activity has its own timestamps and does not establish which call controlled a
tab. The guide includes **Sources** and **Tools and skills**, with times on the recording clock. The trace
adds no frames or narration. **Hide conversation text** hides the trace and omits its guide sections.

### Time and tokens

Each step shows a timestamp and an elapsed time. **Tool** is the logged start-to-completion interval
or a matched call and result. Without that pair, **span** is the time to the next step or Stop, including
any wait. Simultaneous steps can have a zero span. Aside's **response** time covers a whole assistant
message; it is not the runtime of an individual tool.

Select **Time & tokens** at the bottom of Trace (**Time** without token counts). The breakdowns group
one recording clock by step group, tool and, when helpers are linked, agent. Click a row to seek to
its first step. Start, Stop and a later answer can each have their own token count. A reply after
Stop shows the delay separately: exporting or waiting for the reply does not lengthen the recording.

Overlapping steps count once, on the deepest helper and then the earlier step at the same depth.
A helper's final answer does not claim the wait for the next agent. The agent selector shows that
agent's share of the clock, not the sum of its tool durations. A parallel call can have a nonzero
duration but add no time. **All agents** also shows page activity and **Between steps** (lead-in and
gaps outside measured steps). Each agent's token counts come from its own log, not a launch receipt.

Only logged usage appears. A multi-call response is counted once, on its first recorded call. Claude
Code's text and tool blocks can repeat the same response; input, output, cache reads and cache writes
count once. Codex uses changes in cumulative tokens; cached input and reasoning are already included.
Aside may log a model and duration but only zero usage placeholders. These are not evidence of a free
task. Missing counters stay blank. The total is for the steps with counts, not an estimate of gaps.

Offview never looks up prices. It shows reported USD amounts only. A Claude Code session cost appears
only for a complete matching task whose per-model counters reconcile across the main log and all linked
helpers, never on one call, a single lane or a clip. To check a late answer, the bridge uses a temporary
digest of the helpers' per-model totals from Stop, without reopening their transcripts.
The guide summarizes the selected range. A guide written at Stop can precede the last counts; export
again after the reply to include them. The offline HTML replay keeps clock spans, not usage or prices.

### Problems

In **Trace → Problems**, select a row or an orange timeline marker to pause at that instant. **Next
problem** advances on the recording clock and wraps after the last one. Close markers can be packed
side by side, or grouped under a count on dense timelines. The list retains every match. **How flags
work** shows the fixed rules; they run locally, not through a model.

- **Tool error**: a recorded Error action or a matched tool failure, including a nonzero Codex command
  exit. Saying “error” in the conversation or printing it in terminal output does not qualify.
- **Retry**: the next action in the same task matches the failed one. New tool failures from Claude
  Code, Codex and Aside can name the failed call by its ID digest. For older Error rows without an ID, use
  the preceding action in that task. Bare tool names without a target do not establish a match.
- **Loop**: flag once at the third consecutive matching action. Compare the recorded name or command
  and any source, not raw arguments. A different action, terminal output, page activity, request or
  reply breaks the run. Three uninterrupted clicks on the same target in the same tab and page count too.
- **Long wait**: 30 seconds into a gap of at least 30 seconds between recorded steps or messages, up
  to Stop. A gap does not prove nothing happened. Waiting for the post-Stop reply does not count.
- **Question**: an explicit question step, a known ask-person tool or an agent sentence ending in `?`.
- **Refused**: an explicit tool denial or a short refusal such as “No” immediately answering a question.

These are review aids, not proof of a fault. Only the selected recording range is used. Hiding the
conversation hides the list and timeline flags too. No additional recording or account access is needed.

New automatic Aside recordings can attach a tool name and source facts to a chat row. A skill result is matched
to the call only by the same task and a digest of the exact call ID. A call without a visible chat row, such
as a file read, has a trace-only row under the same limits. The reader takes the final folder and basename
from `read_file.path`, a scrubbed query from `web_search` or `search_web`, and an HTTP(S) site and path from
`navigate`, `open_url`, `web_fetch` or `fetch_url`. It drops unsafe file names and omits URL credentials,
queries and fragments. Shortened destinations do not establish reply links. It never mines code or command
output for sources. This means a REPL operation without an accompanying captured page can have no source.
Older conversations can still show visits, actions and recorded tool and skill labels, not missing arguments.

New automatic recordings also link terminal commands and results by that same call digest, without
counting them as extra tool uses. Skill export keeps the protected command's line breaks. If an older
recording has overlapping commands and no usable link, a failure is flagged without guessing which
command to drop. No digest appears in the skill.

## Aside: import the task chat

As a fallback, the person can add an Aside task's chat to a recording after the fact:

- **Studio**: in the Conversation pane, the download button *Import the task chat from Aside…*.
- **Terminal**: `offview aside-import [recording id]` (default: the latest recording). The answer is counts and a
  status (`{"state":"done","added":5,"duplicates":1,"found":6}`), never the messages; exit 1 when nothing was imported.

Either way, Studio and the CLI only ask, and only for a stopped recording (one just stopped is sealed first, which
can take up to 15 seconds). The extension takes the recording from its own store, never from the caller, and sends
its name and its kept part (start and end, narrowed by a trim) to the native bridge, which then:

1. opens Aside's file, `~/.aside/u/0/bayside.sqlite` (Windows: `%USERPROFILE%\.aside\u\0\bayside.sqlite`),
   read-only, checks its layout, and lists the tasks that wrote during the recording from times and counts alone. No
   message is read at this point. More than 50 tasks, or two that would look the same in the list, and nothing is
   offered.
2. shows **its own window**, an operating-system window outside the browser, naming the recording and its kept part,
   saying on a line of its own that the task's request from just before the recording started is included too
   (not when the recording's start was trimmed away), and listing the tasks by time, the number of events Aside wrote
   (its own events such as tab changes included; the list reads no message) and the end of their id. Nothing is
   chosen at first: on Windows the focus is on *Cancel* and *Import* stays off until a task is picked; on macOS and
   Linux the list starts on an *Import nothing* row.
3. reads the picked task's rows only after *Import*, and only those written up to the moment the window opened,
   inside the kept part, plus that request when the window said so. Kept: the person's messages, the agent's replies, the
   names of the tools it used ("Used repl (4×), read_file"). Dropped: thinking, tool arguments and code, tool
   results, Aside's system messages (other tasks' summaries, memory, site skills, tab events) and every other task.

Cancel, closing the window, 60 seconds without an answer, a second import while one window is open, or a computer
where the window cannot be shown (Linux without `zenity`) all import nothing, and Studio or the terminal says why. The
messages are written like `say`'s (typed values replaced, Strict privacy applied, blurred when read), only if the
recording is still the one the window named: the import is bound to the stored recording's generation (a random id
minted when it is sealed, imported or edited, so a recording deleted and imported again under the same id is another
one) and its kept part, checked again inside the write's own database transaction. Changed, trimmed, deleted or
replaced meanwhile: nothing is written. Messages the agent already
posted with `say` are not added twice, and importing again adds nothing new.

What the window protects against: an agent using Offview's commands (CLI, MCP, the SDK, the agent page) cannot pick
a task, answer the window or read another task's chat through Offview; it can at most make the window appear, which
the person can cancel (one at a time, but again and again: a nuisance, never an import). What it does not protect against: a program or agent that controls this user's desktop can
click the window like a person, and one that can run programs as this user can read Aside's file itself. TopMost
and modal windows get attention, they do not authenticate.

Aside's file is internal to Aside and undocumented. The reader was written against Aside 2.26.1211.747 (CLI
2.26.1206.512); after an Aside update that changes the file, the import says so and adds nothing, and recordings are
not affected. The file is never written, copied or sent anywhere. The windows: Windows PowerShell from System32 with a
Windows Forms window, `/usr/bin/osascript` on macOS, `zenity` from `/usr/bin`, `/bin` or `/usr/local/bin` on Linux;
the recording's name and the task list reach them as data (environment or arguments), never as script, with control,
zero-width and bidirectional characters removed.

## Where it shows

- **Studio.** The *Conversation* pane on the left lists every message with an mm:ss chip that goes to that moment;
  the message in force at the playhead is highlighted and later ones are dimmed. The steps done under a message are
  folded under it ("3 steps"); open them to see each step and go to it. The pane collapses to a slim rail with `\`
  (remembered); a recording without messages starts collapsed and opens on a short note saying how the chat gets in.
  The timeline has a *Conversation* track above the tab lanes: a ring per message (the person's in the accent
  colour), the one in force filled; a click on a ring goes there.
- **The video.** An exported walkthrough shows the conversation in a panel the page makes room for, never over it:
  a column on the right in 16:9, a band under the page in 9:16. It holds the instruction in force, pinned, and the
  last few turns up to the moment on screen; the closing messages, after the last step, show from that step on, so the
  final answer is in the video even when idle time at the end is skipped. *Settings > Recording > Show the conversation in videos* (on by
  default) turns the panel off; the video then shows the pages only, laid out as before. A recording with no
  messages exports as before either way.
- **The walkthrough a task makes itself** (`stop --export walkthrough`, `direct`, `render`; the agent renderer,
  [DIRECTOR.md](DIRECTOR.md)) draws the same panel on its own canvas: a column on the right of every page clip with
  the request in force pinned on top and the latest three turns under it. `"conversation": "off"` in a direction or
  an edit list leaves it out. It does not read the Studio setting above: that one belongs to the person's export.
- **The SOP.** Steps are grouped under what was asked: each instruction is quoted before the steps done under it
  ("**Asked:**"), with the agent's plan after it ("**Plan:**") and its last answer before the next instruction
  ("**Result:**", the last one when there are several). Steps before the first message belong to the first instruction. SOP step pictures never carry the
  panel; the text already does.

## Privacy

- A message is stored as it was said, beside a copy in which `[typed]` stands for what was typed into a recorded page
  during this recording and may be a secret: what looks like a code, and all that was typed into a field whose words
  ask for one, such as "code" or "card" (the same keyed check the step labels get). Typed passwords are in neither.
  With Strict privacy only the copy is stored, with names, numbers and emails replaced too.
- `show` and blurred exports use the copy. An export without blur shows again, in messages, ordinary words from
  Offview's English word list, colours such as `#F26A1B` and names right after "@". Words stay `[typed]` near one that
  names a secret, such as "password", and when they may be a recovery phrase: several close together, eight or more in
  one message, or any in a recording whose messages speak of a recovery phrase, a wallet or a private key. A word that
  is not in the list stays `[typed]`. A dictionary word given as a secret answer can become readable when nothing near
  it says so, and so can a recovery phrase told over several messages when none of them names it.
- When read (Studio, exports, `show`, `timeline`, the SOP), the text passes the same automatic blur as every other
  step text: emails, phone numbers, card and account numbers, names Offview recognises, your blur terms. Names are
  best effort: a name right beside an email address or phone number is blurred with it ("Contact Dana Finch at
  dana@…" reads "Contact [name] at [email]"), as is a common given name followed by a surname ("Maria Okafor"), a
  name after a person label ("Assignee: Okafor", "Created by Chidi Eze") and a company with a legal suffix. A name
  with an uncommon given name and no label, and names in non-Latin scripts, are not.
  Prices and amounts follow the recording's blur choice (Settings > Privacy > Advanced > Prices and amounts, on by
  default, or Amounts in Studio's Blur menu for that recording); Strict privacy replaces them. The exact number classes are in extension/USAGE.md, Privacy.
- **Hide the conversation text** (Studio, Conversation pane, eye button) is the choice for a conversation that is
  sensitive throughout. It is saved on the recording as `chatHidden: true` (core/conversation.js `maskChat`), and
  every reader gets `[hidden]` for each message's text: Studio's pane and track, the video panel, the SOP quotes,
  the media timeline, and agents' `recording.get`, redacted and raw `recording.export`. Role, time and kind stay.
  Edits follow the same rule, whoever wrote them. While the text is hidden, any title, card or caption in an edit that
  repeats a message's words (a run of three words in order, or a whole shorter message, ignoring case and
  punctuation), as sent or as the default blur shows it ("Contact [name] at [email]"), reads `[hidden]`, and so do a
  version's name and the title, cards, captions and closing card of the direction it keeps; Studio's Edits dialog
  lists versions by number only. Notes and marks that restate a message read `[hidden]` in the media timeline and in
  what is compiled from it (the cards and captions an edit makes from them with `cards.notes` and `captions.notes`,
  and the story's title); other readers of a note, such as `recording.get` and the SOP, show it as written. This
  applies: when an agent or Studio saves a version, and when any version is described, read by an agent (`edit.get`)
  or rendered (agent/media-router.js, core/conversation.js `hideConversationIn`). A message card Offview made is
  hidden by its saved reason as well (`maskEdit`). When the messages cannot be read to compare, nothing of the edit is
  shown, saved or rendered. A paraphrase, or a single word of a message, is not caught. After Show again: a version
  saved before the text was hidden has its words back, since it was never rewritten; a version saved while it was
  hidden keeps `[hidden]`, since the words were never stored in it. A video already downloaded is not recalled. The
  messages are not rewritten either; Library > Export JSON, the person's unblurred copy, keeps them.
- Nothing is sent anywhere: the messages come from the agent, a file you name or Aside's file on this computer, and
  are stored in the browser.

## Which one to use

| You want | Use |
|---|---|
| The walkthrough to show what was asked and answered, readable at any size, blurred, searchable, in the SOP | The conversation lane (`say`, `chat.import`) |
| The chat window exactly as it looked (its layout, images, what the person saw) | A screen lane: in the Offview panel, Add screen or app, pick the chat window (one picker click). Screen video is stored as recorded and is not blurred automatically ([SCREEN-CAPTURE.md](SCREEN-CAPTURE.md)) |

Both can be on at once.

## What we looked at

No code was adopted; the formats were. Studied for the transcript shapes Offview reads: Simon Willison's
[claude-code-transcripts](https://github.com/simonw/claude-code-transcripts) (Apache-2.0) and the Claude Code JSONL
layout, the OpenAI chat and Anthropic Messages content-part formats, and the ChatGPT `conversations.json` export.
[playchat](https://github.com/doum1004/playchat) (MIT) renders chat as video bubbles with ffmpeg; Offview draws its
panel in the same DOM composition it already exports, so no renderer was added. The parser is ~150 lines of plain
JavaScript with no dependency, shared by the extension and the CLI.

## Tests

- `node --test tests/aside-chat.test.js`: the Aside import on a synthetic Aside file (`tests/aside-fixture.mjs`) with
  a stand-in window: tasks listed without reading a message, more than 50 refused, no message read before the pick and
  none after a cancel, a timeout or an error, one window at a time, rows written after the window opened not read,
  nothing of the other task, thinking, tool results or system messages, the recording changed or deleted meanwhile
  writes nothing, each platform's window command (default no, fixed paths, data as data), the helper killed at the
  deadline, the real window on the test computer never answering by itself, Studio-only requests, counts only for the
  CLI, and no import, list or answer in the router, the agent page, MCP or the SDK.
- `node tests/e2e/aside-import.mjs` (Chromium, the native bridge with the stand-in window from
  `tests/aside-host.mjs`, which is never installed): cancel and timeout import nothing; a pick adds task A's chat
  once, the `say` turn not repeated; Studio's button and `offview aside-import`; other pages and agent commands
  refused; Aside's file unchanged; diagnostics and the bridge log with counts only; no request leaving the machine.

- `node --test tests/conversation.test.js`: parsing of every format, placement, intents, the model split, the
  timeline lane, redaction in `show`/session files, `say` and `chat.import` through the router, the CLI and MCP.
- `node tests/e2e/conversation.mjs` (Chromium, the agent page): say during a recording, a typed value never stored,
  every turn back after the browser is killed and its database deleted, import after the fact and again without
  effect, the sealed file holding the imported turns (a second loss), redacted `show` and `timeline`, and no
  request leaving the machine.
- `node tests/e2e/conversation-studio.mjs` (Chromium, Studio and its exports): the Conversation pane and track, the
  folded steps, `\` and seek on click; the SOP's Asked/Plan/Result and pictures without the panel; the 16:9 video's
  panel following the replay beside the page (checked by pixel: the page moves over, the backdrop shows between
  them), none with the setting off, and the 9:16 band; an email and phone number in the request never readable.
