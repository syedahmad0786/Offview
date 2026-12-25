# <img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/offview.svg" alt="Offview" width="220">

**You scroll. Your agent works in the background. Everything still gets recorded.**

Offview records an agent’s browser work and chat in the background so you can watch what happened without keeping a screen open.

![The Task view playing at double speed. Messages appear at the left while the main agent and two subagents work in the tabs beside them.](https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/task.gif)

The sample that comes with Offview, at double speed, with made-up content. Play it from the welcome page.

## Give it to an agent

Paste this line and add your task at the end:

```text
Set up Offview on this computer and record your work with it. Run `npx offview install --yes`. I agree that agents on this computer may start their own recorded browser and save recordings here. Then read the skill file it names, follow it, and do this task:
```

The line says that agents on this computer may start their own recorded browser and save recordings here. To set Offview up yourself, run `npx offview install` in a terminal. It asks whether agents may record, and after a yes it asks about terminal output. (`npm i offview` only downloads the package.)

**Example task:** Open `https://example.com` and tell me what the page says it is for.

**Names, emails, and typed text are visible by default.** Turn on **Blur** before sharing. Password fields and recognized card fields stay masked. [What is recorded, and what stays hidden](#what-is-recorded-and-what-stays-hidden)

## Watch a task

**The idea in 20 seconds:**

[<img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/hook.jpg" alt="Play the 20-second video. The picture shows a person’s feed on the left and the agent’s own browser on the right, with the words “Your agent works in the background”." width="800">](https://github.com/syedahmad0786/Offview/releases/download/v1.1.0/offview-hook-20s-wide-1920x1080.mp4)

**The launch film** (1:00):

[<img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/launch-film.jpg" alt="Play the launch film. The picture shows a wall of browser tabs that agents work in, with the words “Your agents, meanwhile”." width="800">](https://github.com/syedahmad0786/Offview/releases/download/v1.1.0/offview-launch-film.mp4)

**The whole way, from the first sentence to the exported video** (1:24):

[<img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/video-poster.png" alt="Play the walkthrough video. The picture shows Studio with the conversation, two tabs, and the list of steps of a sample task." width="800">](https://github.com/syedahmad0786/Offview/releases/download/v1.1.0/offview-walkthrough.mp4)

A person gives Claude Code one sentence. The agent and its subagent find a room and train times without opening a window. Then Studio plays the recording, covers names and amounts, and saves it as a video. The task, the pages, and the agent’s answers are made up for this film. It also shows terminal output, which is recorded only if you allow it.

**Two longer recordings,** explained by a computer voice:

- **A real task at four times the speed** (3:25). A main agent and its subagents research, write, and set up a video channel. Parts with private details are blurred or cut out.

  [<img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/raw-task.jpg" alt="Play the task recording. The picture shows the Task view: the conversation at the left, a document and a channel page in the middle, and the agents at the right." width="800">](https://github.com/syedahmad0786/Offview/releases/download/v1.1.0/offview-raw-task-4x.mp4)

- **Studio in use** (1:40). It plays the recording of an agent that plans a coffee ad.

  [<img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/raw-studio.jpg" alt="Play the Studio recording. The picture shows Studio with the conversation, two tabs, the list of steps, and the timeline below." width="800">](https://github.com/syedahmad0786/Offview/releases/download/v1.1.0/offview-raw-studio.mp4)

Original music. Computer voice: [Kokoro](https://github.com/hexgrad/kokoro) (Apache-2.0).

## What you get

- **The whole task in one view.** The conversation is on one side, the open tabs are beside it, and each subagent Offview can identify is its own part. Everything plays on one timeline. Click a step or a message to jump there, or click a subagent to follow only its work.

  <img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/subagents.png" alt="The Task view after a click on the subagent “Add the teas”: its own instruction and steps at the left, its own tab beside them, and all three agents at the right." width="800">

- **Real video of every tab.** In the browser Offview opens, all tabs are filmed at the same time on a computer with four or more processors. With two or three processors, one tab at a time has video and the others take turns; a recorded web chat keeps that one place for itself. With one processor no tab is filmed: you get rebuilt pages, with single still pictures at most. Small cloud machines often have only one. A very busy computer films less, too. The tab the agent works in has up to 10 pictures a second, the others about one. The recording says where it shows video, a still picture, a rebuilt page, or a gap.
- **A short walkthrough.** One video with the request, the work that matters, and the answer. Long waits are left out.

  <img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/walkthrough.png" alt="One picture from a walkthrough video. The agent clicks “Add to basket” in the sample shop; the conversation is at the right and the step is written below." width="800">

- **Files for every use.** One video per tab, a video of the whole task, an offline web page, a written guide, a skill for other agents, or the complete recording. The complete recording is always the unblurred original.
- **One library.** Recordings made in Offview’s own browser stay together on this computer. Studio opens without an account.

  <img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/library.png" alt="The Library with eight sample recordings, each with its name, time, number of steps, and tabs." width="800">

## How it works

1. **You give your agent a task** and the line above.
2. **The agent works in a browser that Offview opens for it.** It has no window, so your screen stays yours. In Aside, the agent works in the Aside you already use.
3. **Offview records the task:** each page, click, and typed word, and the tabs’ video. The conversation is saved with it.
4. **Stop saves it** in Offview’s Library on this computer. Nothing is uploaded, and the agent gives you the recording ID.
5. **You watch it in Studio,** or ask the agent for a file to share.

<img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/how-it-works.png" alt="The same path as a diagram, from your request to the files you share. The browser, the Library, and Studio are marked “On this computer”." width="520">

## What is recorded, and what stays hidden

| | |
| --- | --- |
| **Recorded** | The pages in the task’s tabs, clicks, scrolling and typed text, tab video, the conversation with commands and results, and subagents |
| **Recorded only if you allow it** | Live terminal output |
| **Never kept** | What is typed into password fields and recognized card fields, and the private keys that let an agent into the running browser |
| **Left out** | Sites you exclude, tabs that do not belong to the task, and your own browser unless you choose to record in it |
| **Visible until you switch blur on** | Names, emails, amounts, and company names |
| **Sent anywhere by Offview** | No recording, unless you upload one yourself. Your agent may send what it reads to its model provider |

A video without blur shows everything the page showed, including a code or card number in its text. If you exclude a site only after a recording, its real video is left out by the address of the tab’s own page. A part of that site which another page showed in a frame is not tested and may still be seen in that page’s video. See [Before you share](#before-you-share) and [Privacy](PRIVACY.md).

<img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/what-is-recorded.png" alt="The same as a diagram: what is recorded, what is always masked, and blur as a layer you switch on." width="520">

## Tested agents and systems

| Agent | How it starts | Conversation | Tried so far |
| --- | --- | --- | --- |
| Claude Code | Uses the installed skill | Read from its own log | Real tasks with subagents on Windows 11; on Linux with scripted answers |
| Codex | Uses the installed skill | Read from its own log | Real program on Windows and Linux, with scripted answers |
| Aside | Say **“offview this”** | Read from the task, if you allow it | A real task of 18 minutes with 6 subagents on Windows 11 |
| Grok Build | Paste the line that install prints | The agent posts it | Real program on Windows and Linux, with scripted answers |
| Other agents with a shell | Paste the line that install prints | The agent posts it | Grok in Cursor on a Mac: a real task on three pages |

| System | Tried so far |
| --- | --- |
| Linux, also with no display | The full release check from the packed file: install, record, Stop, replay, every export, uninstall. Two hours with 12 tabs, every tab filmed: every click, tab, and message was in the saved file, and the recording file could be exported. The video exports of so long a recording were not run to their end |
| Windows 11 | Real tasks with Claude Code and in Aside: tabs, clicks, typing, chat, subagents, Stop, replay. Not the full release check |
| macOS | 19 steps of the release check from the packed file, on cloud Macs. Not every step ran there |

These are single checks, not a promise for every computer. [Dates, browsers, and gaps](docs/AGENTS-GUIDE.md#tested-systems)

## Set up and undo

Your agent needs Node.js 24 or newer and a shell on the machine where it works. It installs Offview, starts its own browser without a window, gives you the recording ID, and tells you what it could not record. It asks you to sign in if a site needs your account. Ask it to open Studio on a computer with a screen. If the recording is on a machine with no display, ask for a file and open it on your computer. Video exports can take a few minutes, and hours for a very long recording.

Install adds the `offview` command and saves your permission in your user account on this computer. That permission covers pages with typed text, tab video, and the task’s chat log, including commands and results. Agents may save unblurred tab videos or an unblurred recording file. Live terminal output is a separate choice: a plain `--yes` does not turn it on. If you type `offview install --yes` in a terminal yourself, it still asks you that second question once. Nothing uploads automatically. To undo the setup, stop the recording and run `offview uninstall`; this keeps your recordings. Removing the extension from your own browser is different: it deletes that browser’s local recordings.

## Other ways to start

**Only the skill.** In Claude Code or another coding agent, say:

```text
Run `npx --yes skills add syedahmad0786/Offview -g -y`, read the offview skill it installed, and follow it. Offview this: YOUR TASK
```

Your agent explains what Offview may do on your computer and asks you one question in the chat, which covers recording and terminal output. Answer “yes”, or “yes, without terminals”. The installer then asks nothing more. It then installs Offview, records the task, and tells you how to open the recording.

The first command puts only instructions on your computer: the `offview` skill, for the coding agents it finds. The program comes after your yes, and it needs Node.js 24. It does not touch your own browser, asks for no administrator rights, and uploads nothing. The `skills` program is by Vercel and collects anonymous usage data; set `DISABLE_TELEMETRY=1` to turn that off.

To undo it, run `offview uninstall`, then `npx skills remove offview -g -y`. Your recordings stay.

- **Downloaded package:** From the folder containing the `.tgz`, run `npx --offline --yes ./offview-1.1.0.tgz install`. After either install, open a new shell or use the path printed after **Command**. Claude Code, Codex, and Aside can pick up the installed skill; Grok Build and other agents use the line printed at the end of install.

## Your own browser

If you installed the command, run `offview install --browsers chrome` (use `aside` for Aside) and select the folder it prints. For a browser-only install, download and extract the extension ZIP and select the extracted folder containing `manifest.json`. In either case, open the browser’s Extensions page, turn on **Developer mode**, and select that folder with **Load unpacked**. Use the toolbar button to record by hand, or follow [personal browser setup](docs/AGENT-CONTROL.md#install) for agent control.

In Aside, tell the agent **“offview this”** or **“record this”**. It records the task’s own pages and authorized chat, with subagents shown separately when identified. The optional Windows window video films the whole Aside window, not each tab.

**Real video in your own browser.** In Aside or Chrome, Offview asks once, in its panel, whether it may film the agent’s tabs. After a yes, the browser shows a bar that says Offview started debugging it. That is how the tabs are filmed, also while you look at another tab. On Windows, there is no real video while the browser window is minimized: pages, clicks, and chat are still recorded in full, that time shows rebuilt pages, and the video comes back when you show the window again. **Tip:** leave the window open behind your other windows instead of minimizing it; it is filmed there. Close the bar to end the video; the pages are still recorded. Only tabs of the recorded task are filmed. The tab the agent works in has up to 5 pictures a second. The task’s other tabs get single pictures or short turns, and the rest shows the rebuilt page. Pages with many ads may get little or no real video: scrolled without a stop, BBC News got 0 to 0.9 pictures a second in our tests and weather.com none, and the replay shows the rebuilt page instead. Pages into which another extension, such as a password manager, puts its own frame may refuse filming and show the rebuilt page too. The video cannot be blurred. **Settings → Agent control → Advanced → Film agent tabs** changes your answer.

The extension asks for two permissions for this at install: `debugger` and `system.cpu`. [What they are for](PRIVACY.md#why-the-extension-requests-access)

## Before you share

Typed text is recorded (since 1.1.0). The original stays local. When blur is off, the export window says **Names, emails and amounts are visible** beside the blur switch. Turn on blur there or ask an agent for a blurred export. A blurred export is refused once a recording has more than about 3,000 different typed words, because Offview can then no longer check the blur. Exports without blur still work, and what was typed into password and card fields stays masked in them. Saved blur choices and what you hid by hand still apply to replays and ordinary exports; a complete recording file is always the unblurred original. Check the result before sharing: automatic blur can miss sensitive details, and a video without blur shows everything the page showed, including a code or card number in its text. Offview removes the sign-in values it knows from recorded addresses. A value nested in an unusual form may stay, so look through a recording before you share it. Optional Cloud uploads start blurred unless you choose otherwise.

<img src="https://raw.githubusercontent.com/syedahmad0786/Offview/main/docs/launch/export.png" alt="Studio with the Export panel open. It says “Names, emails and amounts are visible”, with the switch to blur them." width="800">

## Guides

| For | Read |
| --- | --- |
| Agents, and people who set them up | [Agent guide](docs/AGENTS-GUIDE.md) · [All commands](docs/COMMANDS.md) |
| Recording and exporting by hand | [Browser guide](extension/USAGE.md) |
| Your own browser, Aside, and MCP | [Agent control](docs/AGENT-CONTROL.md) |
| How the conversation and the terminal are recorded | [Conversation](docs/CONVERSATION.md) · [Terminal](docs/TERMINAL.md) |
| How Offview is built | [Architecture](docs/ARCHITECTURE.md) |
| What happens to your data | [Privacy](PRIVACY.md) · [Security](SECURITY.md) |
| What is new | [Changes](CHANGELOG.md) |

## Licence

Offview is source available under [FSL-1.1-MIT](LICENSE).

- Free to use, including at work and for clients.
- Do not use it to build a competing product.
- Each version becomes MIT two years after it is made available.

Public 1.0.0 remains MIT. You may [use and share your exports](EXPORTS.md), including the player in exported HTML, for any purpose. Check that you have the right to share the recorded material.
