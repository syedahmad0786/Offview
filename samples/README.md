# Three-tab Studio demo

From the repository root, run `python3 -m http.server 8000 --bind 127.0.0.1` and open
`http://127.0.0.1:8000/extension/viewer.html?demo=/samples/sample-session.json`.
Press Space for Director playback or G for the grid. No extension installation or internet connection is needed.

The synthetic task finds a trail, scrolls through a forecast and saves a packing plan. The 1:15 recording has 28 logged steps, including tab opens and switches; Studio lists 20 action steps. Look for **Plan saved** at the end.

`generate.mjs` supplies the HTML and original inline illustrations for three reserved `.test` hosts directly to offline Chromium. It uses the bundled recorder for snapshots, clicks, form changes and the save confirmation, with scripted timing, pointer paths, scrolling and step labels. It never reads a browser profile or visits a live site. Earlier performance measurements of the previous demo are not benchmarks for this sample.

To regenerate, with the repository's Playwright dependency and Chromium installed, run `node samples/generate.mjs`. Check playback with `node tests/e2e/sample-replay.mjs`.
