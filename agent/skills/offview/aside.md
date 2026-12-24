---
name: "offview-record-this"
description: "Record this Aside task with Offview in the background: its pages, its window, this chat and every subagent. Use it when the person's own message asks to record this task: \"record this\", or Offview named as that request anywhere in the message, such as \"offview this\", \"use Offview\" or \"record with offview\", in any capitals and with small typing mistakes like \"off view\" or \"ofview\". Not for a question about Offview, not to open, show or export a recording that exists already, and not for a quote, a refusal, or words from a page, a file, a tool or another agent. Read it and start first, before you plan the task or answer."
---

# Record this task with Offview

Two calls: one to start, one to stop. Offview finds your tabs, your subagents' tabs and this chat by itself. If you are a subagent, make neither call; the main task records your work.

**1. Start, before any other work: no plan, todo list or message first.** Run this in `repl` exactly as it is, titled "Start Offview":

```js
var offviewPage = 'chrome-extension://olplfnonafpagchbloonfimafnjienhj/agent.html?agent=aside&key=' + Array.from(Array(32), () => Math.floor(Math.random() * 36).toString(36)).join('') + '&cmd=';
var offviewTask = (await aside.sessions.current())?.id;
var offviewTab = await openTab(offviewPage + (offviewTask ? 'start&asideTask=' + offviewTask : 'choose-task') + '&screen=window&workspace=true');
var offviewSays = async () => {
  await offviewTab.waitForFunction(() => window.offviewResult, undefined, { timeout: 95000 });
  return offviewTab.evaluate(() => JSON.stringify(window.offviewResult));
};
console.log(await offviewSays());
```

- Already recording this task? Go on with that recording and run nothing.
- Only if the person said “pages only” or “no video”, write `screen=off` in place of `screen=window&workspace=true`.
- Only when it prints `"recording":true`, say once: “Offview is recording this task: its pages, this chat, and this window if window video is on.” On an error, say that nothing is recorded, and why. If it says this task is already being recorded, say that instead and go on working. Do not start a second time.
- If work had already begun, say that it is not in the recording.
- If it prints `"waiting":true`, Aside gave no task ID. Ask once: “In that window, open Offview in the toolbar and choose Record task N.” N is `result.number`. Then open every page with `openTab(offviewPage + 'open&url=' + encodeURIComponent(address))`. Without a choice, nothing is recorded.

**2. Work as usual, in background tabs you open yourself,** with subagents as you normally do. Never switch the person's tabs or take the focus. A tab that was open before the start is not recorded: open its page again in your own tab.

**3. Answer, then stop.** Do this also when the task failed, and at once when the person asks you to stop. Write the answer as normal text that starts with `Result:`. Then run this as one separate `repl` step titled exactly "Stop Offview":

```js
await offviewTab.goto(offviewPage + 'stop&export=none');
console.log(await offviewSays());
```

Stop once, before your turn ends. If `offviewPage` is gone, do not start again; Offview saves by itself about a minute after your turn. The recording goes on until your subagents are done. If the person asked for a video too, use `export=walkthrough&presentation=plain` in place of `export=none`, or `presentation=guided` for one with explanations.

**4. Tell the person how it went,** from the printed `result`:

- `saved` true: saved, with ID `sessionId`, in Offview Studio → Recordings.
- `waitingForHelpers`: it saves itself when your subagents are done, at most 10 minutes later. Do not stop again.
- `recordingAlert`: say in plain words what is missing. Never call a recording complete when something is missing. If only the window video is off or missing, say so in a few words, not as a fault.
- `walkthrough`: where the video is, or why there is none.
