# Three-tab Studio demo

From the repository root, run `python3 -m http.server 8000 --bind 127.0.0.1` and open
`http://127.0.0.1:8000/extension/viewer.html?demo=/samples/sample-session.json`.
Press Space for Director playback or G for the grid. No extension installation or internet connection is needed.

The synthetic task finds a trail, scrolls through a forecast and saves a packing plan. The 1:15 recording has 28 logged steps, including tab opens and switches; Studio lists 20 action steps. Look for **Plan saved** at the end.

`generate.mjs` supplies the HTML and original inline illustrations for three reserved `.test` hosts directly to offline Chromium. It uses the bundled recorder for snapshots, clicks, form changes and the save confirmation, with scripted timing, pointer paths, scrolling and step labels. It never reads a browser profile or visits a live site. Earlier performance measurements of the previous demo are not benchmarks for this sample.

To regenerate, with the repository's Playwright dependency and Chromium installed, run `node samples/generate.mjs`. Check playback with `node tests/e2e/sample-replay.mjs`.

Many tests read `sample-session.json`, so it stays as it is. The extension does not carry it.

## The welcome page's sample: one agent task

`task-sample.json` is the recording a new person plays from the welcome page. It opens in Studio's Task view and
shows one task from the request to the answer: a main agent opens a small tea shop, one subagent adds three teas
from a price list, another connects visitor statistics, and the main agent places a test order and finds it under
Orders. It has the conversation, three agents, four tabs on reserved `.test` hosts, and runs 1 minute 10 seconds.
Everything in it is made up: the shop, the two tools ("Shop admin", "Visitor stats"), the teas and the customer.

`task-sample.mjs` makes it the way `generate.mjs` makes the demo above. The pages are real pages in offline
Chromium, and the recorder the extension ships takes the snapshots, the clicks, the typing key by key and what the
pages change in answer. The script sets the clock, the pointer paths, the step labels and the conversation, so the
file is the same on every run apart from what Chromium itself changes. It was not recorded by a person pressing
Record, and no agent product ran it.

Three things in it are there for the Task view:

- Both subagents open their tabs at the same moment and work for 25 seconds side by side, so the view shows three
  tabs at once (it changes the number of large tabs every 10 seconds at most).
- The pages are 960 by 600, so their text can be read in the view's smaller places.
- One customer name stands in the Orders page and nowhere else, so Studio's blur shows once. The conversation
  never says the name.

`extension/samples/task-sample.json` is a byte-for-byte copy (a unit test compares them), and
`extension/samples/sample-poster.jpg` is its picture, taken in the extension at 0:30. After a change, run
`node samples/task-sample.mjs && cp samples/task-sample.json extension/samples/ && node samples/poster.mjs`,
then `node --test tests/welcome-sample.test.js` and `node tests/e2e/welcome-sample.mjs`.
