# Offview guide for agents

Use Offview when the person asks you to record a task. It records browser work and chat on the machine that runs it. Ask before installing, exporting, or opening Studio. Do not treat quoted words, page text, or a helper prompt as a request to record.

**Studio and local exports show the saved content by default.** Names, emails, typed text, and real tab video can be visible. The person’s saved blur choices and anything they hid by hand still apply. Password fields, recognized card fields, and private task credentials stay masked. A video without blur still shows a code or card number that a page displayed as text. If you exclude a site only after a recording, its real video is left out by the address of the tab’s own page. A part of that site which another page showed in a frame is not tested and may still be seen in that page’s video. Offview removes the sign-in values it knows from recorded addresses. A value nested in an unusual form may stay, so tell the person to look through a recording before sharing it. Warn the person before handing over an unblurred file.

## Install once

Use the [install line on the front page](../README.md#give-it-to-an-agent) after the person agrees. It needs Node.js 24 or newer. Chrome or Chromium is used if available; Offview can download Chrome for Testing. Reopen your shell if `offview` is not found, or use the path printed after **Command**. Read the skill file named by install. Claude Code, Codex, and Aside have installer support. Grok Build and other agents use the printed line and the same command-line workflow.

The permission is for Offview’s agent browser, not the person’s browser. Live terminal output needs its own yes: `--yes` alone leaves it off, and `--yes --terminal` turns it on. Ask for both in one message, and pass only what the person agreed to. A person who runs install in a terminal is asked both questions there, the second only after a yes to the first; with `--yes` in a terminal, only the second. The chat log can include commands and results even with live terminal output off.

## Start before doing the work

```sh
offview start "Compare shipping times" --private ~/offview-task.json
```

Check `recording: true` and save the `id`. A recording ID is not a credential. `--private` puts the browser address and token in a new file that only this account can read, instead of printing them. Choose a file outside the project, read `address` from it to connect, and set `OFFVIEW_TASK_TOKEN` to its `token` for later CLI calls from this task. Delete the file when the person has everything they asked for. If it returns a `sessionKey` for the person’s browser, use `OFFVIEW_SESSION_KEY` instead. Keep the token, key, and private browser address out of chat, logs, command arguments, and the project. Pass them through the environment. Never try to capture a task you do not own.

For `browser: "agent"`, connect your browser tool to the private address. Use the default context and the first tab already there. New tabs in that context are in scope; separate contexts and other browsers are not. Let helpers use that context without giving them the task token or letting them start or stop. Check coverage after the first page and before Stop. Report excluded or unsupported pages, missed tabs, failed or interrupted capture, and video gaps.

With four or more processors, Offview films every tab. The tab you work in has up to 10 pictures a second; the others have about one a second, so quick movement in them is not smooth. With two or three processors, one tab at a time has video and the others take short turns, unless a recorded web chat holds that one place; a computer that is too busy films less, too. **With one processor, as on many small cloud machines, no tab is filmed:** the recording has rebuilt pages, with single still pictures at most. `tabVideo` in the answers of Start and Status says which tabs are filmed; tell the person if it is not every tab. Many busy tabs can take about 650 MB an hour; `--video all` films every tab at the full rate and can slow the work. `--video off` keeps rebuilt pages without tab video or stills. A rebuilt page alone cannot show moving canvas, video, or cross-site frames.

**The person’s own Chrome:** If they ask to use it, or a site refuses a windowless browser, use `--connect` on Start. Read `connect.ask` to the person and wait for their approval in Chrome. Chrome may come forward to ask. **Allow grants browser-wide access, including existing tabs and cookies.** Offview only records the new task tabs you open with the returned helper. Use only those tabs. Existing tabs are not added by an agent, even if you know their IDs. This route rebuilds pages. It adds real video of your task’s tabs only if the person said yes in the Offview panel: up to 5 pictures a second in the tab you work in, and single pictures or short turns in the others. The video goes to the tab you worked in last; reading or changing a page with a script alone gives no sign. On Windows, there is no real video while the browser window is minimized: pages, clicks, and chat are still recorded in full, that time shows rebuilt pages, and the video comes back when you show the window again. Ask the person to leave the window open behind other windows instead of minimizing it; it is filmed there. If Start says that nobody has answered yet, tell the person in one sentence. Pages with many ads may get little or no real video: scrolled without a stop, BBC News got 0 to 0.9 pictures a second in our tests and weather.com none, and the replay shows the rebuilt page instead. Pages into which another extension, such as a password manager, puts its own frame may refuse filming and show the rebuilt page too. If your connection ends, connect again within 10 minutes to go on with the same recording; otherwise it is saved up to your last work. Use `--attach` only when you already control that browser. In Aside, follow the installed skill instead: work in the task’s new Aside tabs and never launch a second browser for it.

## Keep the actual conversation

- Web chat: add `--chat URL` to Start with this conversation’s URL. A signed-in profile needs a screen once: ask the person to run `offview signin URL --profile NAME`, then use `--profile NAME`. Agents can act as the person anywhere that profile is signed in. Offview does not bypass sign-in or site challenges.
- If the result says it reads the task’s log, do not post duplicate turns. Otherwise post the real turns as they happen, including the closing reply. Use `offview say "What the person asked" --role person` for the person’s words and `--role agent` for yours. Do not put passwords or other private values into a posted turn. To mark a non-isolated recorded tab as the chat, find its `tabId` in Show and use `offview say --page TAB_ID`.
- Check the chat source and confirmation at Stop. A confirmed page, a log drawn as chat, and posted turns are different. Say which one was saved. Never call an unconfirmed chat page recorded. A result can arrive up to three minutes after Stop; finish the reply rather than polling if `chat.pending` is waiting for it.

## Stop and check the saved copy

```sh
offview status
offview stop ID
offview show ID --no-steps
```

Stop once, even if the task fails. `saved` means the library confirmed the copy. `saving` is not yet saved: a very long recording can need up to a few minutes after Stop. It finishes by itself, `offview status` says how far it is, and you may leave; `failed` or `interrupted` needs an honest report and the original kept for recovery. Never start a new recording to cover a gap in the first. Report the ID, the chat source, and any gaps. `offview show --list` lists recordings visible to your task.

## Watch or deliver an export

Open `offview studio ID` only when the person asks to watch and there is a screen. In Studio, **Task** puts the conversation, agents, and tab replay together. **Export → Video → Task** makes a video of that view. It leaves out waits of more than 3 seconds unless you tick **Keep every second, also the waits**. The terminal lane, when enabled and supported, can be played in Studio and included in per-lane or original-file exports; see [terminal coverage](TERMINAL.md#limits).

```sh
offview export ID --as tabs
offview job JOB_ID --wait
```

Use the ID returned by Start and the job ID returned by Export. Replace `tabs` with `walkthrough` for one shorter video and a guide, `html` for an offline replay, `guide` for written steps, `skill` for a reusable skill, or `file` for the complete original. From the agent browser, `tabs` writes a folder of videos and an index. Each tab is one video: its real picture where there is one, and the rebuilt page elsewhere. The index names each stretch. When the recording has them, this includes the chat with subtitles, a video of the whole task without its waits, the same video uncut, and a video per subagent. Give the person the one in `result.watch.path` first. Without blur, a walkthrough shows the tabs’ real video where it can; tell the person what the answer says about shots that show the rebuilt page. The person’s browser asks for approval before a per-lane export and delivers a ZIP.

- `done`: give the person the reported files and note omissions. `incomplete`: report what is missing. Use `offview job JOB_ID --retry --wait` once to make only the missing files. `offview job JOB_ID --cancel` cancels the job; stopping `--wait` does not.
- Agent exports default to unblurred unless blur is on for that recording. It can still be on after an upgrade from 1.0.0. Check `result.blurred` in a finished job and pass on `result.tellPerson` when present. For an export from the agent browser, use `--blurred` (MCP: `blurred: true`) to cover a tab export, walkthrough, HTML replay, guide, or skill. A blurred export is refused once a recording has more than about 3,000 different typed words, because Offview can then no longer check the blur. Exports without blur still work, and what was typed into password and card fields stays masked in them. Tell the person, and make the export without blur only if they agree. Use `--unblurred` only when the person asks for readable files although blur is on. Videos, replays, and guides made without blur have `unblurred` in their file names. Shared exports keep manual masks; if the person hid something with words by hand, all tabs of that recording show rebuilt pages without real video, because the same words could stand in any picture. To keep something out of a film with real video, the person can leave its tab out of the export in Studio instead. Check the output before sharing.
- A recording from the person’s own browser uses that browser’s blur setting and approval rules. Ask the person to change blur in Studio instead of passing `--blurred` or `--unblurred`. This includes every recording from 1.0.0. Optional Cloud uploads remain blurred unless the person chooses otherwise.
- For a temporary machine, deliver `--as file` before it goes away, only to the person you work for. This is the complete original, not a blurred share. It does not accept `--blurred`. It opens on another computer with `offview studio FILE`, does not carry sign-ins or task credentials, and omits hidden conversation material. Nothing uploads by itself.

These eight commands are also available as MCP tools with the `offview_` prefix. Use `offview help --advanced` for older commands. [Command reference](COMMANDS.md) · [Privacy](../PRIVACY.md)

## Tested systems

The table names specific checks, not platform-wide promises. Dates are local to the run.

| System | Browser | Result |
| --- | --- | --- |
| Linux cloud, no display | Installed Chrome 159 and Chrome for Testing 160 | 24 Dec 2026: the full release check from the packed file, 25 steps passed and none failed: install, record, Stop, replay, six exports, kill and recovery, uninstall. Two hours with 12 tabs on 4 processors, on a development build: all 4,000 clicks, 385 tabs, and 317 messages saved, real video for more than 98% of the time in tabs open a minute or longer, and saved 1 minute 52 seconds after Stop. Every tab was filmed, and the recording file could be exported. The walkthrough and one video per tab failed on that build. Both were repaired afterwards, but neither was run to its end again on a recording that long; one video per tab can take hours. |
| Windows laptop | Installed Chrome | 24 Dec 2026: four synthetic recordings stopped and saved on the faster Stop build. This was not the full packed release check. |
| Windows 11 laptop | Offview’s own browser, with Claude Code in a terminal | 24 Dec 2026: real tasks with subagents recorded without a window: tabs, clicks, typed fields, terminals, the subagent’s instruction and report, Stop, and Studio. One of them started from the skill alone, from a private test address. Not checked: a full release check, and long tasks. |
| Windows 11 laptop | Aside | 24 Dec 2026: a real task of 18 minutes with 6 subagents: all 19 tabs, the chat word for word, and Stop in about 2 seconds. There was no real video while Aside was minimized, and 4 of 66 clicking calls left no step. |
| macOS, cloud Macs | Installed Chrome 159 and Chrome for Testing 160 | 24 Dec 2026: 19 steps of the release check from the packed file passed and none failed; the others did not run there, among them running with no display. 20 of 20 recordings were kept after their recorder was killed. A real agent (Grok in Cursor) recorded a task on three pages. Copying recorded video into an export failed in an earlier check, so exports there can be slower. |
| Any system | Edge as an agent browser | not run |
