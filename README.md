![Offview: background tabs and subagents feed one synchronized replay.](docs/launch/offview.png)

**Record what your browser agent does while you work in another tab.**

A screen recorder shows your notes, not the tabs your agent is checking. Offview replays clicks, scrolling, and page changes across the tabs assigned to one task, including those used by subagents.

[Install](#install) · [Demo](#try-the-demo) · [Replay and export](#review-and-export) · [Privacy](#privacy-and-limits)

> Record this: Find a Saturday hike under two hours. Check the shuttle and the forecast, then save a trail.

Did the agent check for rain before saving the trail? **Grid** shows both hikes, the shuttle, and the forecast on one clock. Both Studio screenshots come from a local recording of simulated pages.

![Grid replay with two trail guides, a shuttle map, and a forecast. The agent clicked Elevation on Cedar Ridge.](docs/launch/grid.png)

## Install

Use **Node.js 24** and a Chromium browser. No build or `npm install` is required.

```sh
git clone https://github.com/syedahmad0786/Offview.git
cd Offview
node agent/offview.mjs install
```

1. Enter only the clients you want: `aside`, `claude`, `codex`, or `cursor`. Press Enter to skip. The installer backs up any client files it changes.
2. Open the Extensions page shown in the terminal. Turn on **Developer mode**, click **Load unpacked**, and select the **printed extension folder**.
3. Enable **Settings → Agent control** in Offview only for trusted local agents. Restart the selected clients. To include task logs, opt in per client under **Record agent tasks**.

The public `npx offview` package only checks prerequisites. Use the installer’s **Check** and **Undo** commands to verify or remove the setup. [Installation details](docs/AGENT-CONTROL.md#install)

## Record a task

**With an agent:** In Aside, Claude Code, or Codex, start the parent task with **“Record this: …”**. Ask for the saved recording ID and any gaps. [Task setup and other clients](docs/AGENT-CONTROL.md#record-this)

**By hand:** Open the Offview toolbar panel. Select **Choose tabs**, tick the pages you want, and click **Record**. Click **Stop** to open the replay.

![The recording request branches into trail, shuttle, and forecast tabs. Review the steps in Studio, then export HTML, video, or a guide.](docs/launch/workflow.png)

## Review and export

Open **Studio → Recordings**, select a recording, and search **Steps**. Click a step to jump there in **Director**. Press **T** to compare tabs. Here, the agent checked **Rain chance** at 0:08 and saved Moss Lake at 0:10.

![Director shows the Save trail click on the 1 hour 20 minute Moss Lake loop, with the step log and four tab timelines.](docs/launch/director.png)

Choose **Export → HTML → Export HTML** for a replay that opens offline without Offview. It omits images, canvas drawings, and window video. You can also [export a video or a Markdown guide](extension/USAGE.md#share).

### Try the demo

To explore Studio without installing the extension, run this from the repository root with Python 3:

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Open `http://127.0.0.1:8000/extension/viewer.html?demo=/samples/sample-session.json` for the bundled sample. Press **G** for Grid or **D** for Director. Stop the server with **Ctrl+C**.

## Privacy and limits

- **Task scope.** Offview reconstructs pages from their structure and changes, not hidden video frames. Unclaimed tabs, other browser sessions, restricted pages, and some embedded content can be missing.
- **Window video is off by default.** On supported Windows systems, **Settings → Agent control → Record real window video** lets [the helper](extension/USAGE.md#record) film the whole chosen Aside window. The footage is **unblurred**, including the sidebar, typed text, and unrelated work in that window. It can freeze when covered or minimized.
- **Local storage.** Offview stores recordings locally without encryption and does not upload them. Password fields stay masked in page replay, but automatic blur can miss sensitive text. Review every export before sharing. [Privacy controls](extension/USAGE.md#privacy)
- **Network requests.** During capture, Offview can fetch styles, pictures, and fonts the page already loaded, without cookies. These options default to on under **Settings → Recording**. [Anonymous usage analytics](docs/TELEMETRY.md) default to off. Check your settings after updates, since earlier choices can persist.

[User guide](extension/USAGE.md) · [CLI and MCP](docs/AGENT-CONTROL.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)
