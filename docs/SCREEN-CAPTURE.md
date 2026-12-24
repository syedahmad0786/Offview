# <img src="../extension/icons/icon-48.png" width="32" alt=""> Screen and app capture (screen lanes)

## Automatic window tracks

The original manual picker and spike below describe **Screen or app**. Automatic tracks have a different lifetime and consent model:

- **Share for personal recordings** in the panel calls `getDisplayMedia` in the offscreen document itself, not with a picker ID from another page. Prefer **Window → Aside**; a person can explicitly select a whole monitor instead. The track lives until revocation or reload, not in storage. It never joins an agent recording, even when granted after Start. Media jobs use an inactive tab when the single offscreen slot is occupied by a live share.
- **Record real window video** in Settings → Agent control is a separate, persistent, default-off permission. It is offered only in Aside on Windows: the Windows helper advertises capability, not consent, with `screenAvailable:true` on native hello, and only when it found that Aside started the bridge (`screenOrigin`, remembered so Settings can offer the switch while Agent control is off). In Chrome, Edge or any other browser the switch stays hidden and no native start is made. When both are present it takes priority for new recordings. The extension sends `optIn:true` with each `start`; switching off sends `stop` immediately. No target lookup based on HTML or window titles in the extension. A missing helper never promotes browser sharing to a permanent grant.
- For native agent video with named tabs, all of them must be claimed in one normal window and include its selected tab. The calling agent page and any explicit window ID must match that same window. On mismatch, the named pages keep recording without window video. Without named tabs, native capture uses an explicit window ID or the calling agent page's window. Only a person's own recording can default to the last-focused normal window. The separate `scope: "window"` rule for new page membership requires a live window ID or the calling agent page's own window.
- With prior window consent, bare `offview start --screen window` requests the entire sole normal Aside window when no other recording is running. It does not claim any open page. Use a dedicated task window. If ambiguous, run `offview tabs` and start a new recording with `--screen window --window ID`. The helper must still uniquely match the target. Check `offview status` for saved frames.
- For a named start, switching among the tabs named at Start keeps video running. When Chrome reports a different tab selected in that window, Offview stops **that window video** and discards subsequent frame packets. Switching back does not rearm it. Page recording continues under its own rules; claiming a page later does not expand the video list. Check the window warning in Studio or `windowCapture` for the interruption.
- Use a dedicated, non-sensitive task window. Tab notifications arrive **after** selection: a frame can arrive before the notification. Neither tab membership nor a signed task confirms which conversation, sidebar or other content the window paints. This is not a privacy boundary for a shared window. A window without named tabs still follows its own selection, even when another window has focus. Capture never follows a tab into another window.
- A missing target or a minimized target with other normal windows leaves page recording running without selecting another window. A sole minimized window still requires a unique match in the helper; it records a gap until the first restored keyframe, never brings the window forward, and can finish with zero frames if it stays minimized.
- Agents now start with `screen: "off"` even with the Windows permission. Only `screen: "window"` requests native browser video.
- An Aside “Record this” from the agent page (`workspace: true` with `screen: "window"` and a key) targets the calling page's own window, whichever tabs it names and whichever tab is selected. That window is the one the task started in or the one whose toolbar the owner used to choose the task. The named-tab rules above do not apply: the selected tab need not be a task tab at Start, and a later selection outside the task does not stop the video. The same helper request is sent (`target:{kind:"aside",bounds}`), so the lane still ends at Stop or window close, stores minimized intervals as gaps, and never moves to another window, a monitor or the focused window. The whole window is filmed, including tabs and panes that are not part of the task. `windowCapture.reason` (`off`, `helper`, `window`) says why no video started; the workspace warning stays in that case.
- **A completely covered window freezes.** On Windows, Chromium stops painting a browser window once other opaque windows cover all of it, and also while the screen is locked, the display is off or the window sits on another virtual desktop. The helper still gets frames, but they repeat the last picture apart from small animations. A window that is only unfocused, partly covered, or in view on another monitor keeps painting. Two ways to keep the video moving: leave some part of the task's window uncovered, or start Aside with `--disable-features=CalculateNativeWinOcclusion` (add it after the closing quote in the Target of the Aside shortcut, restart Aside once, and check that `aside://version` shows it in the command line). The switch is Chromium's; check that Aside honours it.
- The helper reports when the target window is fully covered, by Chromium's own rule (opaque, non-tool, non-popup, uncloaked windows above it in z-order, maximized windows cut to their work area), and how many sampled pixels each frame changed. The lane keeps both: `covers` (intervals) and `still` (covered stretches of 5 s or more with no change above 1,024 sampled pixels). A still stretch in which the recording logged chat rows, or steps in the tab in front of that window, is a frozen picture: `windowCapture.message` says **Window covered, picture frozen** with the count and seconds, `frozen` counts the stretches and `coverage` is `partial`, at status, at Stop and in reopened Studio. Studio keeps the last picture on the tile under that mark and shows the stretch on the timeline and in **Recording sources**. A covered window with nothing logged is not marked: the still picture is then what was there. Pages and chat are unaffected.
- **Walkthrough** leaves out the marked frozen picture, showing available selected page activity or another selected live source instead. If no usable picture remains, it skips that interval. **Full recording**, **Selection** and the original recording retain it.
- For a requested source, read `windowCapture.coverage` separately from the export job. `pending` means wait for frames or request the approved app. `missing` means no requested frames were saved. `partial` means some frames were saved but a source, interval or app request is missing. `unknown` means the store could not be checked. `recorded` confirms saved frames, **not** every action or the contents of a rendered file. Check `message` and `action`, `frames`, `firstFrameAt` and `lastFrameAt` (epoch milliseconds), `gaps`, `appRequests` and the actual `apps` rows. A repeated request for an already pending or live app is not a new attempt.
- In Studio, open **Recording sources** (or the window warning) for frame counts and the last saved times. To export only stored windows, set a timeline selection inside a continuous interval from the first to last usable picture. In **Export → Video** use **Guided → Selection → 1× → Director**. Review **Sensitive details & screen video**, enable **Include screen video in this export**, uncheck the page rows and select only the intended **Browser window** and **App window** lanes. Turn off style overlays and notes. Review the local download before sharing. Exporting again cannot restore missing frames.
- Only for an explicitly requested app, start with `screen: "app"` (app only) or `"window"` (also browser). Use `offview takeover "Calculator"` then `offview takeover "Calculator" --release` with the same key. MCP: `offview_takeover` with `app` and `sessionKey`. This requests app video, not app control. No helper means `unavailable`, not a picker. Only if you agree to choose the app yourself, `--share` (`share:true`) opens a separate inactive **Share an app window** tab. A request or marker is not evidence of selection. Check `status` and Stop for `windowCapture.frames` (browser), `apps` (app lanes), gaps and partial results. A missing lane or zero frames is not footage. Background terminal activity belongs in the approved task log, not a window.
- Each `session-share` or `agent-app` lane is local **unredacted** video, including typing and other tasks visible in that window. Agent and one-click video exports exclude all screen lanes. In Studio, inclusion requires an explicit choice for this export. Only the boxes you draw cover screen pixels. Agent frame and sheet APIs exclude screen footage.
- Both automatic routes cap the long edge at 2560. Every active session has its own negative lane id, timestamps and files. Overlapping recordings from a browser share use one encoder; each starts on a keyframe. The service worker tracks foreground tab ids, not tab titles. Director uses the real frame while available, app takeover ahead of browser, and page lanes for background actions or known gaps. A minimized native window shows a hatched gap until an independently decodable frame arrives.
- The browser picker does not tell Offview which window ID was shared. With multiple browser windows, Director briefly shows the recorded page for a page action instead of assuming the focused window is in the video. The original window track stays intact. This fallback does not apply to a monitor or to native capture, where the selected tab is tracked in the target window.

### Windows stream contract

Use the existing native messaging port. Every packet carries `type:"screen"`, `v:1`, `id` (extension-created UUID unique to one stream), `op`. All timestamps are UTC Unix milliseconds on the recording clock. No audio or container.

1. Extension `start` includes `optIn:true`, `sessionId`, `laneId`, `startedAt`, `target:{kind:"aside",bounds?}` (browser DIP coordinates) or `target:{kind:"app",name}`, `fps`, `bitrate`, `maxLong`, and `cover:true` to ask for cover reports. Host replies `started` with `surface:"window"`, `hwnd` and `app` or terminates with `ended`. Never substitute a monitor on failure.
2. Host `frame` contains `seq` (from zero), `ts` at capture, `key`, `codec` (AVC RFC 6381), `w`, `h`, zero-based `part`, `parts` and `data` (one separately base64-encoded slice ≤384 KiB; frame ≤16 MiB). Send contiguous Annex B access units with no frame reordering, SPS/PPS on each IDR, IDR first and on reconfiguration, then at most 150 frames or 10 seconds per group. `changed` is the number of sampled pixels that differ visibly from the previous sent frame (a colour channel moved by more than 12); fewer than 4 counts as no change, so a re-composited window that repeats its picture with low-bit noise sends nothing. The helper requests up to 30 frames a second on a fixed schedule and sends no frame while nothing changed (one every 30 s); a small change (a caret, a streamed word, a new chat line) is sent at that rate like any other. A window no larger than the long edge (2880 by default) is copied row by row and compared eight bytes at a time; a larger one is resampled. Encoding runs on its own thread, one frame at a time, while the next picture is read back and compared. `node tests/fixtures/windows-capture.mjs --bench` (Windows) measures the built helper against a synthetic 2576×1408 window: busy, small (a 480x270 region changing every 33 ms plus a chat line every 20 ticks) and idle, at the default long edge and small again at 1920: frames a second, KB/s, helper CPU and per-stage timings (`readbackMs`, `copyMs`, `encodeMs`; `stats`, sent only when the start asks for them). `--bench-window PID "exact title"` measures a real window for 30 s. The picture before a frame stays on screen until that frame's time. Extension sends `ack` with `seq` per assembled frame. Limit unacknowledged frames at source; do not drop dependent frames after encoding.
3. Host `gap` includes `startedAt` and `reason:"minimized"`. `resumed` carries `startedAt`, followed by a keyframe. The extension stores the actual uncovered interval on the lane. When asked, host `cover` carries `covered` (boolean) and `at` each time the target window becomes fully covered by other windows or stops being so; it is a report only and never pauses frames.
4. Extension `stop` includes `endedAt`; host drains and replies `ended` with `endedAt` and `reason` (`stopped`, `closed`, `unavailable`, `error`). Disconnect interrupts all streams on that port. Late packets do not reopen lanes.

Verification: `tests/e2e/screen-session.mjs` uses its own Xvfb monitor, or `ABX_WINDOW=1` for an isolated window and takeover (requires Openbox and xterm). `tests/e2e/native-window.mjs` uses a simulated native port with actual Annex B encode/decode. `tests/e2e/record-this-window.mjs` drives the installed “Record this” addresses and the toolbar choice against the same simulated port, then reopens Studio after a restart. `tests/e2e/window-covered.mjs` covers that simulated window while idle, while chat rows arrive and while it keeps painting, and checks status, Stop and reopened Studio. The helper's covered-window rule and frame holding run only on Windows: `node tests/fixtures/windows-capture.mjs` checks the rule against real windows, and `node tests/fixtures/windows-cover.mjs "<part of the window title>" 25` covers one browser window for 25 s with an ordinary opaque window that never takes focus. `tests/e2e/session-share-export.mjs` checks decoded mixed video. None requires access to real desktop content.

`tests/e2e/covered-windows.mjs` uses two explicit personal window selections on a private Xvfb display (Openbox, xterm, wmctrl). It reopens the original after a Chromium restart, checks both windows behind a foreground terminal and pins each at the same time. It does not test Windows, Aside or automatic enrollment.

## Tab video from an agent browser

A browser Offview opens for an agent (`offview start`) also keeps real pictures of its tabs, because a rebuilt page cannot show canvas, WebGL, video or frames from another site. No screen, picker or window capture is involved.

- **Which tabs.** On 4 or more processors every tab has video. The tab an agent works in (input or navigation, for a second without another tab in between) is filmed all the time, up to 10 pictures a second; with three tabs or fewer the chat and the tabs acted on last are, two of them. Every other tab is filmed for single pictures, one tab after the other: up to 5 a second for the chat, for tabs acted on in the last 10 seconds and for pages that have just changed, about one a second for a page that only animates, and one look every second or two at a page that stays the same. All together at most 30 a second (`pictureRates` in `agent/tab-video.mjs`). These single pictures wait up to 1.5 seconds for a pause of the agent, a moment in which it waits for no answer: where there is no graphics card, Chrome draws a page several times slower while it is filmed, and a click in it would wait for that. Pictures are at most 1280×720. A recording takes up to about 650 MB an hour with many busy tabs; the answer of `start` says so in `tabVideo`.
- **On fewer processors,** and under load (below), a few tabs have video: the chat keeps one place, the other goes to the tab an agent acted on last, for at least 10 seconds. Every other tab gets one live turn of 3 seconds, those an agent acted on first. A tab that had no turn gets a still at Stop. Two places on 4 or more processors, one on 2 or 3, none on 1. Other tabs that contain a canvas, video, embedded object or cross-site frame get a still about every 3 seconds and one at Stop. `--video all` films all tabs at the full rate without a budget; `--video off` turns off video and stills.
- **How.** `agent/tab-video.mjs` (in the keeper) runs Chrome's screencast on the debugging pipe, confirms each picture and sends it to `extension/screen/tab-stream.js` in the shared offscreen page, which encodes H.264 and saves it. Chrome sends a picture only when the page changed.
- **What confirms a picture.** `extension/screen/picture-guard.js` runs in every frame from document start. After a picture was taken, the keeper asks every frame of that tab, in one round, whether anything was hidden at that time. The top frame answers with its document, page, logical tab and recording as well, so the picture belongs to exactly that page; addresses are never compared. A frame that is missing, new, gone or silent is a no.
- **Never pictured:** excluded and Strict sites (also as a frame inside another page), a password shown as text (in its own field, in another field, or anywhere in the page once it was typed on that page and has four characters or more; one of four to seven characters only as a word of its own), a recognized card field that holds a value, and the private browser address, task token or a handoff code while it is on screen (the answer of `offview start`; known by the same rules that keep it out of the page data, `showsAccess` in `extension/shared/sanitize.js`). When that text is scrolled out of view, pictures go on. A page that writes it into one very long piece of text, such as a whole log in one element, stays without pictures while any part of that piece is on screen. Text a page draws on a canvas, as some terminals do, cannot be read, so it is not recognized there. Card fields are known by the rules the page recording uses (`cardKind` and `cardValue` in `extension/shared/sanitize.js`), read a little wider: an expiry date or a security code counts without a card number beside it, because the number can be in another frame. In a field that does not say what it is for, a number counts while it is a card number, and from its seventh digit on while it is typed and may still become one. All other typed text is in the pictures; a masked password shows as the browser's own dots. After such a moment, and on every new page, pictures start again only once the page has been drawn afresh. What is left out is a gap with its reason.
- **Known limit.** A field inside a shadow root that a script attaches to an ordinary element later, without typing in it, is found by a search that may use a twentieth of the page's time: at once on small pages, within about a second on very large ones. A frame that never gets a page of its own (an address that answers without one, as advertising frames often do) counts as empty while its first document is empty; something a page puts there only inside a closed shadow root is not noticed. Nor is something put there and taken out again before Offview has asked that frame for the first time, if the page is drawn only about once a second. The same holds for text that such a frame shows only through a style sheet a script adopts and removes again.
- **Under load.** When pictures take more than 60 ms from the screen to the keeper for two seconds and four fifths of the processors Offview may use are taken, the video steps down: 10, 5 and 2 pictures a second, then stills, then none. With video of every tab the budget goes down with it, to a half and a fifth; when a fifth is still too much for twenty seconds, only a few tabs keep video, as on fewer processors. A tab that loses its video this way has a gap with the reason `load` (Studio: "the machine was busy") until it has pictures again. Late pictures on a machine at rest change nothing: a graphics card can hand them out slowly. A step up needs eight calm seconds, and twice as many each time the last one did not hold, up to a minute.
- **The encoder's start.** Some graphics cards need two seconds for the first picture. The encoder is started on an empty picture as soon as the recording begins, and up to 40 confirmed pictures of a tab wait for it.
- **Frames of other sites** are part of the picture. A page that holds nothing but such frames never reports a first paint: its pictures start one second after its first frame was drawn. Reduced parts carry `reason: "load"`. Page capture and the agent's commands are never held for a picture.

Each tab has one row in `lanes`: `source: "tab-video"`, `tabId` (the recording's logical tab), `kind` (`tab`, or `still` when it only ever had stills) and `parts`: `[{ from, to, kind: "video" | "still" | "gap", reason?, fps? }]`, in ms on the recording clock (`extension/core/tab-video.js`). Outside every part the tab has only its rebuilt page. Its frames are ordinary GOP rows. Studio attaches the row to its page tab as `tab.video`; it is not a lane of its own.

Studio shows the pictures with blur off and says on the stage which part is on screen: rebuilt page, tab video, still or gap. With blur on it shows the rebuilt page only. With blur off, a clean export shows a tab's real pictures in that tab's file, and the rebuilt page where there are none; `shows` in `index.json` names every stretch. An export job takes the recorded H.264 over as it is (`extension/core/avc-copy.js`, `extension/screen/copy.js`) and draws only the rest, in the video's own size. It draws everything when the recording changed size, when its encoder wrote a stream that cannot take repeated pictures, or when this browser's encoder writes another kind of stream. With blur on it leaves them out and says so. `unblurred` in a file name marks every file that is not blurred, and `index.json` has `rawPixels` and, for each file, `shows`. The other exports hold no raw pixels unless the job says `withVideo`.

### In the person's own browser

An agent recording in the browser a person uses (Aside, Chrome) can have the same video of the task's tabs, taken by the extension itself (`extension/screen/tab-pictures.js`). The rules, storage and limits above apply; what differs:

- **One yes, once.** Off until the person answers the question in the Offview panel (`extension/ui/film-question.js`), which appears once Agent control or the Aside task log is on. After a yes it is on for every recording an agent starts in that browser, also for one that runs at that moment. **Settings → Agent control → Advanced → Film agent tabs** changes it; turning it off ends the video of what records now, with the gap `off`. Until there is an answer, `start` says so once in `filmNote`, for the agent to pass on in one sentence. It is no alert, and no other command repeats it. The person's own recordings are never filmed this way.
- **Permissions.** `debugger`, which Chrome allows only as a fixed permission, and `system.cpu` for the load.
- **Which tabs.** Only web pages in tabs the recording owns, also when they join later. The worker attaches Chrome's debugger to them and to nothing else, and asks again just before and after it attaches. A tab two recordings share is filmed for one of them. Several recordings share the live places.
- **One live tab.** The rule for every tab above is for Offview's own browser. Here one tab in the whole browser is live at a time (`extension/screen/live-tabs.js`): at most 5 pictures a second and 960 pixels wide. It is the tab an agent worked in last. Input counts at once. A scroll without input, a page that opens and a newly opened tab count too, unless the same tab did something in the two seconds before; after input in another tab they wait until five seconds have passed without any. Offview also reads the time of the last change in Aside's own tab list, about every ten seconds and only with the person's yes to the Aside task log: Aside writes there when the agent takes a snapshot of a page, so this is the sign when an agent only reads. A script that reads or changes a page without scrolling it gives no sign. The others get short turns or single pictures. When the browser itself answers slowly, filming stops for a minute (gap `slow`), and for the rest of the recording when that happens again. A page with many advertising frames gets few pictures or none, because every frame must answer for each.
- **Unselected and minimized.** Chrome draws such a tab only while it is told that the tab has the focus, so that is switched on with the pictures and off after them. The page then counts as visible. Aside on Windows draws nothing at all in background tabs while its window is minimized, whatever it is told (tried: focus, an active page, a size of its own, single pictures); restoring brings the pictures back at once. `status` says so once while it lasts, and Stop says for how long. A window left open behind others is filmed. On Windows a window that was minimized from its very start is not drawn at all either: the gap says `hidden`, and the agent is told. On Linux a minimized window goes on. A page into which another extension puts its own frame, such as a password manager, may refuse the debugger; it then has no real video.
- **The browser's notice.** While a tab is filmed the browser says that Offview is debugging it. Closing the notice ends the video of every tab for that recording, with the gap `cancelled`. The pages are still recorded, and `start`, `status`, `health` and `stop` tell the agent to say so in one sentence. A browser without `chrome.debugger` does the same with the gap `permission`.
- **A page or a disk that does not answer.** The worker asks the page that encodes and saves one thing at a time. A question without an answer for 3 seconds, or four in a row that each took more than 1.5 seconds, end the filming for a minute, and for the rest of the recording when that happens again, with the gap `encoder`. Nothing else waits for that page.
- **Stop** waits at most 0.7 seconds for the last pictures and 2.5 seconds for the videos to be saved; the page saves the rest by itself. Of a page that is already silent nothing is waited for: the worker ends its lanes at their last picture.

`tests/e2e/own-tab-video.mjs` films a minimized window with a real screen and window manager (`--close-notice`, `--no-debugger`, `--restart`, `--follow`, `--silent`); `tests/e2e/tab-video.mjs --own` plants the secrets there.

`tests/e2e/tab-video.mjs` checks content, same-address tabs and planted secrets in the stored pictures; `tests/e2e/tab-video-studio.mjs` checks Studio and exports; `tests/e2e/tab-video-load.mjs` measures clicks with 12 tabs and two clients.

Offview records browser tabs as DOM. This adds **screen lanes**: video of the whole screen or of one app window
(a terminal, PowerShell, Notion, Office, a file window), recorded inside the same recording, on the same clock as
the tab lanes. The measurements in this file are from Chromium 159 on Linux. This file does not include a Windows or Aside run.

Status: built and tested end to end in Chromium on Linux (§6): capture, storage, the control panel, the viewer
(Director, Grid, filmstrip, timeline, hover preview), manual blur boxes, and the video and SOP export. Screen and app
video is **not redacted**: automatic blur reads page text, not pixels, so a screen lane is stored and shown as
recorded except where a person drew a blur box. The UI says so in the control panel, the capture window, the
viewer's stage header and the export dialog. This file does not record a Windows or Aside result.

### Watch live

Studio's live view (`extension/live.html`, `live-work.js`) shows the newest picture of every open tab. The encoder page keeps the last picture that was checked and stored for each tab in memory (at most 40 tabs) and gives it out when the view asks, once a second and only while the view is in front. Nothing more is filmed, no video is decoded and no database is read for it, and the recorder neither waits for the view nor knows of it.

- A gap that hides something (a readable password, a card, a private address, an excluded or Strict site) removes the picture from memory at once; the next one shown is the next one that was checked. A gap that only passes (a page change, a busy page) leaves it, with its age.
- With blur on, with a place hidden by hand in that tab, or on a site excluded or covered in Settings, the view does not ask for the picture and says why. A change of that takes up to a second.
- In a person's own browser one tab is live at a time, so the others show how old their picture is. One older than a minute is dimmed.
- Without tab video (no yes to filming, a recording of the person's own) the tabs show their last action only.

`tests/e2e/live-pictures.mjs` checks all of this with planted colours; `--tabs=15 --seconds=60` measures the view and clicks in the tabs with it in front and behind.

## 1. Spike: method

- Chromium 159 (Playwright build), headful on Xvfb displays: 3840x2160 and 1920x1080. No GPU: Chromium draws with
  SwiftShader (software GL), so GPU-side costs here are worse than on a laptop.
- Content: xterm windows as stand-ins. "Typical": a terminal that redraws 45 lines every second plus one where a
  character is typed every 350 ms. "Busy": a full-screen terminal scrolling without pause (worst case). "Idle":
  a static document window.
- The browser's sharing dialog is answered by Chromium's test flags `--use-fake-ui-for-media-stream` and
  `--auto-select-desktop-capture-source=<title>`, which pick a real screen or window by name.
- Harness: `perf/screen-spike/` (a throwaway extension and drivers); raw output in `perf/results/screen-spike/`.
  The shipped pipeline is measured with `perf/screen.mjs` (results `perf/results/screen-*.json`).

## 2. Spike: findings

### 2.1 Which picker path works in an MV3 extension

| Path | Result |
|---|---|
| `chrome.desktopCapture.chooseDesktopMedia` from the service worker, no tab | Error: "A target tab is required when called from a service worker context." |
| the same with the target tab of an extension page | stream id; `getUserMedia` in that page works |
| `chooseDesktopMedia` from an extension page, **no user gesture** | works; the dialog opens at once |
| stream id from a page, used in an **offscreen document** | `AbortError: Error starting tab capture` |
| `getDisplayMedia` from an extension page (click) under the fake-UI flags | `NotReadableError` on this VM (not a product path; see below) |

So capture must live in a visible extension page. Offview uses a small **capture window** (`capture.html`, a popup
window) that holds every source of the recording; it can be minimised, and closing it stops the sources (with a
"Leave site?" prompt while a source is live). Opening or focusing that panel does not request a source. For
each source, click **Share app window** or **Share entire screen** in the capture panel, then pick it in the
browser's sharing dialog. Only the explicitly requested category is offered. Cancelling, stopping, closing
the panel, a recording change, or a 60-second timeout invalidates the pending request.

### 2.2 What the API tells us about a source

- Track label and `deviceId` are ids, not names: `screen:411:0`, `window:2097164:0` (the X window id).
  `getSettings().displaySurface` must match the explicit request (`monitor` or `window`). If it is missing or
  different, the stream is stopped before a lane is created. Labels are not used to verify the type.
  **No window title.** Lanes are named "Screen",
  "App window", "Screen 2"…, and the name is editable in the capture window (it is saved on the lane).
- `cursor: "always"`: the mouse pointer is in the video.
- A captured window's frames are the window's size (1564x1004 for a 4K-screen window), not the screen's.

### 2.3 Codec, bitrate, frame rate (whole frames, no change check)

MB per minute stored, 15 s runs, key frame every 5 s unless noted (`matrix.log`):

| Content | Size | H.264 0.8 Mbit/s | H.264 1.5 | H.264 2.5 | H.264 1.5, 5 fps | H.264 1.5 → 2560 wide | VP8 1.5 |
|---|---|---|---|---|---|---|---|
| 4K typical | 3840x2160 | 10.7 | 11.9 | 18.7 | 12.9 | 7.3 | 6.0 * |
| 4K busy | 3840x2160 | 21.2 | 23.7 | 24.2 | 13.2 | 14.7 | 9.6 * |
| 1080p typical | 1920x1080 | 6.9 | 11.6 | 11.9 | 10.1 | – | 9.9 |
| Idle window | 1564x1004 | 3.0 | 3.0 | 2.9 | 3.0 | – | 6.3 |

\* VP8 could not keep up at 4K: 64 of ~150 frames encoded, 247% CPU. VP9 overshot to 35.8 MB/min at 4K 1.5 Mbit/s
and AV1 cost 13.7. H.264 (Chromium's software OpenH264 here; hardware on most Windows laptops) is the cheapest in
CPU and size, so the encoder tries `avc1` first (hardware preferred), then VP8, then VP9.

Key frames dominate a quiet screen: a 4K key frame is 340-460 KB, so "every 5 s" alone costs ~5 MB a minute.
Moving to every 10 s took 4K typical from 7.3 to 5.8 MB/min and 1080p from 4.3 to 2.9 (with the change check).

### 2.4 Encode only what changed

Desktop capture delivers frames at the requested rate even when nothing moves, and the encoder spends bytes on each.
The encoder worker therefore compares each frame with the last encoded one and drops it if identical (a refresh
frame is still encoded every 30 s). 20 s runs, H.264 1.5 Mbit/s, 10 fps (`matrix2.log`):

| Content | Frames kept | MB/min before | MB/min after (key 10 s) |
|---|---|---|---|
| Idle window (1564x1004) | 1 of 201 | 2.5 | one key frame, then **nothing** |
| Typing in a terminal window (804x514) | 50 of 201 | 0.2 | 0.15 |
| 1080p screen, terminal redrawing every second | 25 of 201 | 10.8 | **2.9** |
| 4K screen, same | 25 of 201 | 12.6 | **5.8** |
| 4K screen, scrolling non-stop | 191 of 201 | 21.2 | 24.2 (nothing to drop) |

A quarter-size check missed no changes in the typing test (50 frames); an eighth-size one missed 7 of 50.

### 2.5 Busy screens and the bitrate target

The encoder overshoots its target on busy content in both modes (`matrix3.log`, change check on, key 10 s):

| Content | 1.5 Mbit/s constant | 2 Mbit/s constant | 1.5 variable | Light: 2560 wide, 5 fps, 1 Mbit/s |
|---|---|---|---|---|
| 4K busy | 19.5 | 28.1 | 27.7 | **8.3** |
| 4K typical | 8.5 | 7.7 | 8.2 | **4.5** |
| 1080p busy | 13.8 | 14.7 | 14.7 | 7.3 |
| 1080p typical | 4.8 | 3.0 | 3.2 | 2.9 |

Halving the frame rate is what bounds a busy screen; the bitrate target barely does. Hence two presets
(`core/screen-lane.js` `SCREEN_QUALITY`): **Standard** (10 fps, up to 3840 wide) and **Light** (5 fps, up to
2560 wide, scaled by the capture pipeline through `maxWidth`/`maxHeight` constraints, not in JavaScript).

Fitted cost model used for the numbers shown before recording (`sizePerMinute`, unit-tested against the points
above): stored MB a minute ≈ 2.6 × √(megapixels) while the picture changes, 9 × √(megapixels) × fps/10 when
everything moves, 0 while still. 1080p: 3.7 / 13.0. 4K: 7.5 / 26.0. 4K Light: 5.0 / 8.6.

### 2.6 Legibility

Decoded frames were compared with the raw capture (`s3.mjs` writes both). 15-px terminal text at 4K stays sharp at
1.5 Mbit/s in H.264 and VP8; 10-point text at 1080p is legible at 0.8 Mbit/s. On a 4K display at 150%
scaling, terminal text is drawn ~1.5x larger than the 1x xterm fonts used here. Defaults: 0.9 Mbit/s at
1080p, scaled by √pixels (1.8 Mbit/s at 4K).

### 2.7 Memory: what fills the extension process

Peak PSS of the extension renderer during a 20 s 4K capture, each variant in a fresh browser (`mem2.mjs`):

| Pipeline | Extension process |
|---|---|
| stream open, reader closing every frame | 57 MB |
| encoder only (no change check) | 122 MB |
| change check by drawing the frame to a canvas (CPU, GPU or `createImageBitmap`) | **560-574 MB** |
| change check by `VideoFrame.copyTo` into two reused buffers | **89 MB** (6.8 ms a frame at 4K) |
| `copyTo` check + encoder | 155 MB |

Drawing captured frames on any canvas fills the renderer's image cache, the same effect PERFORMANCE.md §6.2 found in
the export. The worker copies the frame's own pixels (I420 here) instead. Shipped pipeline, 4K whole screen
(`perf/screen.mjs`): before the fix 709 MB and 85% of one core; after it **225-236 MB and 27-30%**.

### 2.8 Seeking and playing

Decoding from the GOP's key frame to the frame on screen: 1600x900 21-166 ms (e2e), 4K 65-450 ms depending on how
busy the GOP is (worst measured 715 ms for 98 frames of non-stop scrolling; GOPs are now cut at 60 frames). Playing
a 4K lane in the 2D-canvas player: 30-35 fps (1080p: 60 fps). A WebGL renderer was also tried under software GL:
the committed run (`perf/results/screen-4k-1src-webgl.json`) gave 7 fps, but a repeat run gave 32 fps, so the two
renderers are not shown to differ in speed; memory was the same. The 2D canvas was kept because it is simpler and
met 30 fps in every run. The previous `drawImage(VideoFrame)` player used 590-610 MB after a minute in `perf/screen.mjs`
(1080p and 4K alike); that is the decoder plus memory the renderer keeps after freeing it (PERFORMANCE.md §6.1).
The player now copies decoded frames into two reused sRGB pixel buffers instead of handing each new frame
to the canvas image cache. One buffer remains available to repaint a newly edited mask while the next frame
is being copied. If packed RGB copy is unavailable or the source needs scaling, the player uses the original
canvas draw path. Both paths paint opaque boxes before publishing the frame. The 1080p playing-memory budget
in `screen-replay.mjs` is unchanged.

Recording, measured with `perf/screen.mjs` (one source, software H.264, 10 fps cap, change gate):

| Screen | MB/min | CPU (one core) | Peak extension process | Playback | Seeks |
|---|---|---|---|---|---|
| 1080p typical | 3.4 | 13% | 116 MB | 60 fps | 23-96 ms |
| 1080p busy (non-stop scrolling) | 14.9 | 21% | 132 MB | 60 fps | 71-188 ms |
| 4K typical | 8.5 | 27% | 236 MB | 35 fps | 65-217 ms |
| 4K busy | 25.5 | 39% | 207 MB | 31 fps | 133-431 ms |

The "light" preset rows from the spike harness (§2.5) stand; a `perf/screen.mjs --quality light` run did not apply
the preset (the script passed the setting wrongly, now fixed) and those results were discarded.

## 3. Design

```mermaid
flowchart LR
  P[Control panel: Also record a screen or app / Add] -->|screen.open| SW[Service worker]
  SW -->|open or focus capture.html| C[Capture window]
  C -->|explicit Share app window or Share entire screen| D[Browser sharing dialog]
  D -->|stream id| C
  C -->|current request and matching displaySurface only| W[Encoder worker per source]
  W -->|copyTo change check, VideoEncoder H.264, GOP records| DB[(IndexedDB abxScreen)]
  C -->|screen.event start/end, screen.mark| SW
  SW -->|lane steps: started, marker, left/back in the browser, ended| AFR[(IndexedDB afr steps)]
  DB --> PL[Lane player: VideoDecoder -> canvas, blur boxes]
  AFR --> PL
```

### 3.1 Lane format (independent of the frame source)

A lane is a sequence of GOP records; any source can write them (the capture window today, a native Windows helper
later). `core/screen-lane.js` is the contract:

- lane id: negative numbers (-1, -2, …), never colliding with Chrome tab ids; steps on a lane use it as `tabId`.
- GOP record `{ sessionId, laneId, t0, t1, n, codec, w, h, decoderConfig, bytes, ts: Float64Array, sizes:
  Uint32Array, keys: Uint8Array, data: Uint8Array }`, first frame a key frame, `ts` in wall-clock ms
  (`Date.now()` base, the same clock as the tab events).
- A GOP closes 10 s after its key frame, at 6 MB, or at 60 frames. The open GOP is rewritten under its own key
  every 3 s, so closing the capture window loses at most ~3 s.
- Frames exist only where the picture changed. Between two frames, the earlier one is what was on screen.
- Lane record `{ sessionId, laneId, label, surface: monitor|window, source: 'extension', sourceId, w, h, codec,
  decoderConfig, startedAt, endedAt, lastFrameAt, endReason, bytes, frames, gops, quality, fps, act: Uint8Array
  (changed frames per second, for the timeline lane), state: live|ended }`.
- Clock: the worker maps the capture clock to wall time at the first frame and re-anchors if they drift by more
  than a second. Measured end to end: the picture at T shows the time code from 0-200 ms before T (§6).

### 3.2 Storage

- Separate database `abxScreen` (`screen/store.js`): stores `lanes` `[sessionId, laneId]` and `gops`
  `[sessionId, laneId, t0]`. The seek index is the GOP keys (no video read to build it); the DOM stores and their
  schema are untouched.
- `deleteSession` (db.js) also deletes the session's screen data and counts it in `freedBytes`.
- In Studio, select a range and choose **Trim to selection**. A lane wholly outside the range is removed. A
  retained lane plays only within its kept interval. The GOP containing the first retained picture stays so it
  can be decoded; boundary GOPs can still contain pixels outside the visible trim. Trim is not pixel erasure,
  and the raw Library JSON is not a clipped export of page data.
- Browser data commits first. If screen storage fails, Studio reports **Trim incomplete** and keeps a retry for
  the same range across reopening. Retrying doesn't trim the browser data a second time.
- The session record carries `screenBytes` and `screenLanes`: the control panel's and the library's On disk
  figures, the size estimate and auto-cleanup count the lane bytes; library cards name the screen lanes.
- Saving a recording as a session file (`afr-session` JSON) does not include screen video; a lane plays only on the
  browser profile that recorded it.

### 3.3 Steps and markers (what can honestly be known)

The extension cannot see clicks or keys in other apps; the pointer is in the video. A screen lane's steps:

- "Started capturing <name>", "Stopped capturing <name>".
- **Markers**: the Mark button per source in the capture window; the shortcut **Ctrl+Shift+9** (declared
  `"global": true`, so it works while another app has focus on Windows and macOS; changeable in
  chrome://extensions/shortcuts); the `screen.mark` command (`laneId?`, `label?`) for agents. With no lane named,
  a marker goes to the live whole-screen lane, else the newest window lane, else to the session (lane 0).
- **Left the browser / Back in the browser**: `chrome.windows.onFocusChanged` to no window for more than 600 ms
  while a screen lane is live (a switch between two Chrome windows passes through "no window" briefly; measured).

### 3.4 Viewer: Director, Grid, filmstrip, timeline

- A screen lane is a tab of kind `screen` in the replay model (`core/screen-model.js`), so the timeline, steps list,
  filmstrip, Grid and Director handle it like a tab: a lane in the timeline (density from its changed frames and its
  markers), a monitor or window icon instead of a favicon, its own tile.
- The stage creates replayers through `createReplayer`; `screen/replayer.js` (`withScreenLanes`) returns the lane
  player (`screen/player.js`) for a screen tab and the page replayer for everything else. The player speaks the
  replayer interface the stage pool already drives (`play(offset)`, `pause(offset)`, `getCurrentTime()`,
  `setConfig({ speed })`, `on('resize')`, `destroy()`), plus `show(T)`, `readyFor(T)` and `settled()` for the stepped
  export. It counts against the same Live/Poster/card pool limits as page replayers; a card frees its decoder.
- The camera never zooms a screen lane (it has no clicks to follow); the tile shows the whole picture.
- The viewer loads the lane records with the recording (`getLanes`) and reads video GOP by GOP while it plays
  (at most 3 GOPs cached per lane). The hover preview on a screen lane decodes the frame under the pointer.
- Local data only: IndexedDB, WebCodecs `VideoDecoder` and a 2D canvas. No `blob:`, `data:` or remote URL and no
  worker in the viewer or the export window, so lane playback needs no exception in a content security policy that
  blocks remote loads (the "offline replay" mode).
- Director cuts to a screen lane on a marker (held 8 s) or when he left the browser (until he is back), never because
  pixels changed (`core/screen-steps.js` `screenFocusAt`). The rest of the time it follows tab activity as today.
- Speed: the player advances on the same clock. Skip idle: a screen lane's changed frames count as activity at a low
  weight, markers and "left the browser" as steps.

### 3.5 Privacy

- Automatic blur reads DOM text; it cannot read pixels. Screen lanes are **unredacted video**: not blurred
  automatically, and a check of stored recordings for private data will find whatever was on screen. The control
  panel tooltip, the capture window, the viewer's stage header ("Screen video · not auto-blurred") and the export
  dialog (with the number of blur boxes drawn) say so.
- **Manual blur boxes** (`core/screen-blur.js`): a box is stored in the video's own normalised coordinates
  `{ id, laneId, x, y, w, h, from, to }` (`from/to` null = the whole lane, both ends inclusive), so it lands on the
  same pixels in a tile, a thumbnail and an export. The player paints it into the canvas as an **opaque fill**
  (`MASK_FILL`), rounded outwards to whole pixels. (The first version reduced the box to 18 cells and scaled it back:
  an independent review measured that a small box, or a flat colour, came through unchanged. A mosaic is not a mask.)
  A box applies when it is active at the time shown **or** at the capture time of the frame on screen, so the last
  frame of a timed box stays covered for as long as it is shown. When the player cannot produce the frame for a time
  (decode error, a frame the decoder holds back) it shows the neutral slate, never an older picture.
- The editor (`screen/blur-editor.js`: draw, select, move, scope Whole lane / From here on / Selection, delete)
  opens on every screen tile on the stage in blur-pick mode (X, or the crosshair button). Boxes are saved on the
  session (`session.screenBlur`, sanitised in the service worker, at most 200) and drawn by every player of that
  lane: the stage, the thumbnails, the hover preview, the SOP screenshots and the video export. Boxes cover; they do
  not erase. The stored recording keeps the original video, and the UI says so.
- `tests/e2e/screen-mask.mjs` checks this by pixel: four synthetic lanes (a 10x10 and a 300x200 magenta secret
  under whole-lane boxes, a timed secret on exactly the frames of its box, an unmasked 10x10 control) and no magenta
  pixel anywhere: the player at every frame and between frames, the viewer's Grid tiles and the page as displayed,
  Director and its filmstrip, the hover preview, every frame of a Grid video export and every SOP screenshot; the
  control is found in each.

### 3.6 Export and SOP

Screen video is left out unless **Include screen video** is ticked for this export. Without it, there are no
screen lanes, lane steps or lane captions in the output. With it, the video picker can export selected tabs,
selected screen lanes, or both. The SOP uses the same composition and includes screen markers as steps.

The export window opens the screen database and uses a copy of the saved masks. Page redaction and private-site
protection still run on page tabs; the opaque screen masks stay on even when **Include unblurred content** is
checked. Every rendered screen tile must confirm it painted the requested time, or a slate for that time.
A stalled lane is retried, then export stops without saving the unconfirmed frame. Video exports with screen
lanes do not resume from checkpoints: the page replay revision does not cover the screen database or its masks.

## 4. What is not possible here

- **Minimised windows are not captured** by the browser picker; the lane
  holds its last picture. Covered windows: captured on Linux/X11 (composited); not yet checked on Windows.
- No window titles from the API (2.2); no clicks, keys or UI-element names from other apps.
- One sharing-dialog pick per source, by a person. The capture window never waits on it: cancelling the dialog
  shows "No source was chosen. Nothing was added."
- System audio is not recorded (not free to add: it needs the "Share system audio" box and a mixed audio track).

## 5. Agent control

Service worker commands: `screen.open`
(opens or focuses the capture panel only; a person must explicitly choose and share a source), `screen.list`, `screen.stop {laneId}`, `screen.mark
{laneId?, label?}`. See [Agent control](AGENT-CONTROL.md) for the commands exposed to agents.

## 6. Tests

- Unit (`npm test`): `tests/screen-lane.test.js` (GOP packing, index and seek maths, decode plans, trim plan, lane
  ids, sizes and the cost model against the measured points), `tests/screen-blur.test.js` (fit, drag to box,
  rounding outwards, letterbox, activation by time, sanitising), `tests/screen-steps.test.js`.
- E2e (`node tests/e2e/screen.mjs`, real Chromium with the unpacked extension on its own Xvfb): the control panel's
  option and Record open the capture window; two whole-screen sources record at once with a tab; a marker; the
  panel's live row; Stop closes the window; both lanes are stored and ended; every GOP starts with a key frame;
  only changed frames are stored; the time squares of `tests/fixtures/screen-clock.html` are read back out of the
  video at 7 forward and backward seeks and after 2x playback, each within 300 ms of the session clock
  (measured 0-200 ms), seeks 33-166 ms.
- E2e (`node tests/e2e/screen-replay.mjs`): a tab with the clock page and the whole screen recorded together, then
  in the viewer: Grid shows both; at 4 seeks the clock read out of the screen video and the clock text in the
  replayed tab both match the timeline (screen 0-100 ms, tab 0-100 ms); after 2 s of playback the lane shows the
  clock time; the extension process while Grid plays both stays in the PERFORMANCE.md budgets; Director leads with
  the screen lane after a marker; the stage header says "not auto-blurred"; a blur box drawn with X is saved on the
  session and leaves no sharp edge under it while the rest is unchanged. The browser is then restarted on the same
  profile with tab capture accepted and a 3 s Grid video is exported: the export dialog states the lane is exported
  as recorded with 1 box; ffprobe reads 91 frames, 3.03 s, H.264 1920x1080, no frame waited out (`notReady` 0); a
  decoded frame holds the replayed tab (red and blue squares) and the screen video (its blue square; the red one
  is under the blur box), both showing the same clock value.
- E2e (`node tests/e2e/screen-mask.mjs`): masks by pixel on every surface (§3.5), and the default export leaving
  screen video out.
- E2e (`node tests/e2e/screen-durability.mjs`): a failed GOP write, an aborted GOP transaction and a failed final lane
  write never show as saved (committed totals only; the row, the window and `screen.save_failed` diagnostics say
  so); Delete of a recording that is still capturing purges its video, fences later writes (tombstone in `abxScreen`
  v2, checked inside each write's transaction) and ends the source; a failed purge fails Delete and keeps the
  recording; an encoder read failure releases the media track; a setup failure leaves no "Starting…" row; a capture
  window closed abruptly leaves no live lane (reconciled, one end step) and markers then go to the session (lane 0).
- E2e (`node tests/e2e/screen-blur-editor.mjs`): the box editor (draw, move, scope, delete, keyboard).
- Unit: `tests/screen-model.test.js` (lanes as tabs, activity, session markers, Director focus).
- Perf (`perf/screen.mjs`): MB/min, CPU, memory, playback fps and seek times on a real display.

## 7. Files

`extension/capture.html|js|css` (capture window), `extension/screen/encoder-worker.js`, `store.js`, `player.js`,
`sw-screen.js`, `replayer.js` (stage and export), `blur-editor.js|css`; `extension/core/screen-lane.js`,
`screen-blur.js`, `screen-steps.js`, `screen-model.js`; control panel changes in `popup.*`; viewer and export changes
in `viewer.js`, `viewer-export.js`, `export.js`, `stage/stage.js`; `desktopCapture` permission and the `add-marker`
command in the manifest.
