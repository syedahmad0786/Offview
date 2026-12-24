# What an agent's commands print

While a recording runs in the browser Offview opens for an agent, Offview can also save what that agent's commands
print, as it is printed and on the recording's clock. It is a lane like a tab: in Studio, in a clean export and in the
recording's file.

It is off until the person allows it. The installer asks a second question for it; from a script, use
`offview install --yes --terminal`. `--no-terminal` turns it off again, also for a recording that is already running.

- [What is saved](#what-is-saved) · [How it is read](#how-it-is-read) · [When it cannot](#when-it-cannot) · [Where it shows](#where-it-shows) · [The rows](#the-rows) · [Limits](#limits) · [Tests](#tests)

## What is saved

Each command, its output with colours, when it ran, its exit code when the agent says it, and which subagent ran it.
Only what is printed from Start to Stop counts. It stays on this computer with the recording.

- **Known keys are replaced by `[secret]` before anything is saved**, also when a key arrives in pieces or has colour
  codes inside it: the key shapes and labelled values Offview knows, private key blocks, passwords in addresses,
  authorization and cookie headers, secret-looking values from the agent's environment, and what would let someone into
  the running recording.
- So is a password after a question for one (`[sudo] password for …:`, `Enter passphrase for …:`), and one given to a
  well-known program in the command (`sshpass -p`, `mysql -p`, `curl -u`, `docker login -p`, `echo … | sudo -S`,
  `PGPASSWORD=…`). What such a command was given is hidden in later output too.
- **A password that a program prints without a label or a known shape is not recognised**, also when it stands on the line
  after the question. Look before you share.
- **What the person types is not saved.** A program that shows typed text prints it, and then it is output.
- Names, emails and amounts stay in the recording and are covered by the reversible blur in Studio and exports. So is the
  person's name in a folder path (`/home/…`, `/Users/…`, `C:\Users\…`).
- Link targets and window titles that a program sends to the terminal are not drawn and not saved.
- Strict privacy: live terminal output is not recorded.
- Hiding the conversation hides it too, and leaves it out of a file made with `export --as file`.

## How it is read

Offview only reads. It puts nothing in front of a command, changes no setting of the agent, makes no second name for a
file and answers no question. A command goes on when Offview ends.

| Agent | Source |
|---|---|
| Claude Code | The output file it keeps per command while the command runs (`tasks/<id>.output` in its temporary folder). The command, its result and its subagent come from its log |
| Grok Build, in a terminal | The output file it keeps per command (`sessions/…/terminal/call_<id>.log`). The same from `updates.jsonl` |
| Codex, interactive | Its own local server, which `codex` starts. Offview joins as a second listener. On Windows it goes through `codex app-server proxy` |

The agent is the one whose session ran `offview start`. These places belong to the agents and are not promised by them:
an update can move them. Offview looks for them at every start.

A command that ends before its file could be opened is taken from Claude Code's log. Codex sends the first line of a
command, and quick commands, only when they end. In both cases the text is whole and its times are marked as unknown.

The agent's chat log is a separate thing: when the chat is recorded, it can hold commands and results also while this is off.

## When it cannot

`start`, `status` and `stop` carry `terminal`:

```json
{ "agent": "codex", "name": "Codex", "state": "not_recorded", "reason": "no_server", "commands": 0,
  "note": "Live terminal output not recorded for Codex. This Codex session does not use its local server. codex exec does not." }
```

`state` is `recorded`, `starting` or `not_recorded`. Reasons: `permission`, `permission_off`, `strict`, `unknown_agent`,
`not_found`, `no_server`, `lost`, `limit`, `unsaved`, `early` (output that may be from before Start), `stopped` (the recorder ended before Stop), `cut` (see below). A recording with a gap says `recorded` with a `note`.

## Where it shows

- **Studio:** a tile per agent and subagent in Grid, **Commands beside** in Director, and a lane on the timeline. Jumping
  anywhere shows the output as it was then, and nothing from later.
- **Offview's own commands** (`start`, `status`, `say`, `stop`, `export`) are one folded line without their output, here and
  in exports. Click one in Studio to open it. A line that also runs something else is not folded. The recording keeps all
  of it.
- **Clean export:** `lane-NN-terminal.mp4` for each, after the tabs, listed in index.json.
- **`export --as file`:** always, unless the conversation is hidden.
- **Not yet:** the walkthrough video, guides, the HTML replay and `recording.get`.

Commands write to a file or a pipe, so the agent's commands see no terminal and Offview has no width or full-screen
programs to show. Lines wrap where the frame ends. Lines that are written over, like progress bars, are followed.

## The rows

Step rows of kind `term` with `tabId: 0`, like chat rows ([extension/core/terminal.js](../extension/core/terminal.js)):
`open`, `call`, `out`, `end` and `gap`. `out` holds up to a second or 64 KB of text, compressed. They are left out of
every step list and count. An Offview from before this shows them as steps without a name.

## Limits

- 32 MB of compressed output in one recording, or 64 million characters; then a gap with reason `limit`.
- Codex: of a command that already ran at Start, what it had printed when Offview began to listen is left out.
- A cut is made at the exact moment. Output whose times are unknown goes as a whole when the cut runs through its time,
  and leaves a gap with reason `cut`.
- Stop waits at most 3 seconds for the last output; what is not saved by then is given up, with reason `unsaved`.
- Only recordings in the browser Offview opens for an agent, not those in the person's own browser.
- Not `codex exec`, the Grok Build desktop app, Gemini CLI, Antigravity or Aside.

## Tests

`tests/terminal*.test.js` (cutting the output at every character, stand-ins for the three agents, any moment forwards
and backwards) and `tests/e2e/terminal-lane.mjs` (real commands, library, Studio, export, cut, hidden, a killed keeper).
