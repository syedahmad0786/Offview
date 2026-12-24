# Third-party notices

Offview's own code is covered by the [Functional Source License, FSL-1.1-MIT](LICENSE). Public 1.0.0 stays MIT. The components below retain their original licenses and copyright notices. Include this file and the referenced license files when redistributing Offview.

| Component | License | Distributed in |
| --- | --- | --- |
| Capture and replay 1.1.3, including tslib helpers | MIT; Microsoft helper notices retained in source | `extension/lib/afr-capture.js`, `extension/lib/afr-replay.js`, `extension/lib/afr-replay.css` |
| mp4-muxer 5.2.2 | MIT | `extension/lib/afr-mp4.js` |
| smol-toml 1.9.1 (installer only) | BSD-3-Clause; full notice retained in file | `agent/vendor/smol-toml.mjs` |
| ws 8.23.4 (agent connection only) | MIT; full notice retained in file | `agent/vendor/ws.cjs` |
| Instrument Sans 5.3.1 (Latin, variable weight), Inter 4.1 and JetBrains Mono 2.304 | SIL OFL 1.1 | `extension/ui/fonts/` with the three OFL files |
| Lucide 1.89.0 and Feather-derived icons | ISC and MIT | `extension/ui/icons.js` |
| SCOWL 2020.12.07 | Permissive, including source-list terms | `extension/shared/words.js` and `extension/shared/words-SCOWL-Copyright.txt` |
| US Census Bureau name lists (1990 first names, 2010 surnames) | Public domain (US federal government work) | `extension/shared/given-names.js` |
| Wikidata given names (Latin script) | CC0 1.0 | `extension/shared/given-names.js` |
| Natural Earth place names | Public domain | `extension/shared/place-names.js` |
| OpenCut ruler and PostHog tick layout | MIT and MIT Expat | `extension/core/ruler.js`, `extension/core/tick-pack.js` |

The test runner (Playwright) is a development dependency, not bundled in the extension. The benchmark video is a generated test pattern (see `perf/pages/media/README.md` in the source tree). Upstream package and file hashes for the vendored files are in `docs/PROVENANCE.md` in the source tree. The project license does not convey rights to third-party pages, text, imagery or trademarks shown in recordings or benchmark screenshots.

Each offline HTML export carries `extension/handoff/NOTICE.txt` for the Offview player, Lucide/Feather icons and, when a page lane is present, the local replay library below. The player uses system fonts.

## rrweb 1.1.3 (MIT)
Files: `extension/lib/afr-capture.js`, `extension/lib/afr-replay.js`, `extension/lib/afr-replay.css` (renamed copies of the upstream minified record and replay builds; source-map comments removed so that no loaded URL contains the upstream name, which some ad blockers block).
Local capture patches: blocked frames do not load into the recording, and neither do frames for which the caller's `record.skipFrame(iframe)` says so. Each frame document gets one set of observers across snapshots, and late frame loads cannot attach after Stop. An explicit option lets the recorder start on an already populated document while parsing is still pending. Shadow roots: a mutation that adds a shadow host also writes the nodes already inside its root; a root is watched once (no second observer when it is met again); `record.syncShadow(host)` writes the content of a root that was attached to an element the recording already has (a web component defined later); a node added inside a shadow root is written with its host as parent. The option `sampling.scrollPanels` hands the choice of when a scrolled element is written to the caller, so one limit no longer drops the last position of all but one element. A link to a place in its own page (`href="#part"`) is written as the page has it, not as a full address, so the page's style rules for such links still apply.
Local replay patches: the deferred first snapshot skips a detached iframe; the replay frame's sandbox never gets `allow-scripts`, so it stays `allow-same-origin` only also when canvas replay is on (the canvas is drawn by the replayer from the page that hosts it, which needs no script in the frame); the option is renamed from `UNSAFE_replayCanvas` to `replayCanvas` accordingly, and the old name does nothing. A node added to a shadow root is inserted into the live root, not a detached fragment, and adds and removes under a shadow host are resolved through the pending-fragment map first, so content put into a shadow root after the first snapshot paints at once. While seeking, the sibling a new node goes before (or after) is looked up as the node itself, not as the fragment that holds its children for the moment, so the new node keeps its place instead of going to the end of its parent. At the end of a seek a text change is written again only if the node does not already have that text: writing the same text into a `<style>` again would reset its stylesheet and drop the rules a script inserted after the change. When a seek ends, a node whose children were held apart is looked up under its number again only if that number still stands for it: a node that was removed and written again inside a moved parent keeps its new copy, so later changes and scroll positions reach the page. The first recorded window size is applied late only while no page has been built, so a size set by a seek stays. The document of a frame that is captured a second time carries its own number as its root; that is no longer taken for a document that has not arrived yet, so the frame is filled instead of staying empty.
Source: the rrweb project by the rrweb-io organisation on GitHub. The contributors URL in the copyright line is paraphrased because this repository may not contain any URL with the upstream name (see `tests/no-blocked-names.test.js`).

    MIT License

    Copyright (c) 2018 Contributors (the upstream repository's GitHub contributors page) and SmartX Inc.

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

The bundled rrweb builds include tslib (Copyright Microsoft Corporation, 0BSD-style licence text retained in the files).

## mp4-muxer 5.2.2 (MIT)
File: `extension/lib/afr-mp4.js` (the upstream ESM browser build, unmodified apart from a one-line header, renamed to a neutral afr-* name). Used by the video export to write H.264 frames and optional AAC or Opus narration from WebCodecs into an MP4 file. Source: the mp4-muxer package by Vanilagy (npm).

    MIT License

    Copyright (c) 2023 Vanilagy

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

## ws 8.23.4 (MIT)

Source: the ws package, npm `ws@8.23.4`. Used only by the agent connection, not by the extension. The complete licence is in `agent/vendor/ws.cjs`.

## smol-toml 1.9.1 (BSD-3-Clause)

Source: [smol-toml](https://github.com/squirrelchat/smol-toml), npm `smol-toml@1.9.1`, Copyright (c) Squirrel Chat et al. The installer bundles only `dist/parse.js` and its imports, with an optional `onStatement(start, end, header)` callback for editing source ranges. Bundled with esbuild 0.27.3 (`--bundle --format=esm --legal-comments=eof`). The complete license is in `agent/vendor/smol-toml.mjs`. Not loaded by the extension.

## Instrument Sans 5.3.1 (SIL Open Font License 1.1)
File: `extension/ui/fonts/InstrumentSans-Variable.woff2` (the Latin, variable-weight file from npm `@fontsource-variable/instrument-sans@5.3.1`, unmodified, renamed). Copyright 2022 The Instrument Sans Project Authors. Full licence: `extension/ui/fonts/InstrumentSans-OFL.txt`. The interface font.

## Inter 4.1 (SIL Open Font License 1.1)
File: `extension/ui/fonts/InterVariable.woff2`. Copyright (c) 2016 The Inter Project Authors. Full licence: `extension/ui/fonts/Inter-OFL.txt`.

## JetBrains Mono 2.304 (SIL Open Font License 1.1)
Files: `extension/ui/fonts/JetBrainsMono-Regular.woff2`, `extension/ui/fonts/JetBrainsMono-Medium.woff2`. Copyright 2020 The JetBrains Mono Project Authors. Full licence: `extension/ui/fonts/JetBrainsMono-OFL.txt`.

## Lucide icons 1.89.0 (ISC)
File: `extension/ui/icons.js` (inline SVG path data, generated by `scripts/gen-icons.mjs`).

    ISC License

    Copyright (c) 2026 Lucide Icons and Contributors

    Permission to use, copy, modify, and/or distribute this software for any
    purpose with or without fee is hereby granted, provided that the above
    copyright notice and this permission notice appear in all copies.

    THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
    WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
    MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
    ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
    WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
    ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
    OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

### Feather-derived icons (MIT)

Lucide's distribution identifies the following icons used by Offview as derived from Feather:

arrow-left, arrow-right, check, chevron-down, chevron-left, chevron-right, chevron-up, circle, clock, corner-down-left, crosshair, database, download, external-link, info, link, maximize, minimize, minus, monitor, moon, move, navigation, plus, power, radio, search, smartphone, square, trash-2, upload, x, zoom-in, zoom-out.

    Copyright (c) 2013-present Cole Bemis

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

## US Census Bureau name lists (public domain)
File: `extension/shared/given-names.js`, generated by `scripts/gen-given-names.mjs` (in the source tree) from the 1990 Census first-name lists (`dist.male.first`, `dist.female.first`) and the top 1,000 surnames of the 2010 Census (`Names_2010Census.csv`), https://www2.census.gov/topics/genealogy/. Works of the United States federal government are not subject to copyright in the United States (17 U.S.C. § 105). Offview adds a short list of common given names the 1990 lists lack. It also adds the Latin-script native labels of Wikidata given-name items (male, female and unisex given names with at least three sitelinks, queried from https://query.wikidata.org on 19 December 2026); Wikidata's structured data is released under CC0 1.0 (https://creativecommons.org/publicdomain/zero/1.0/).

## Natural Earth place names (public domain)
File: `extension/shared/place-names.js`, generated by `scripts/gen-place-names.mjs` (in the source tree) from Natural Earth's countries, populated places and states and provinces, https://www.naturalearthdata.com/, by way of https://github.com/nvkelso/natural-earth-vector. All versions of Natural Earth data are in the public domain. Made with Natural Earth. Offview adds a short list of regions and other spellings.

## SCOWL 2020.12.07 word lists (MIT-like permissive licence)
File: `extension/shared/words.js` (the lower-case words of SCOWL's `english-words.10`, `english-words.20`, `american-words.10` and `american-words.20`, plus a few web and product words added by Offview), used so that common words are never blurred on their own. Source: http://wordlist.aspell.net/ (SCOWL, Spell Checker Oriented Word Lists). The full copyright file, including the notices of the lists SCOWL is built from (Moby Words II, Brian Kelk's UK English wordlist, 12Dicts, WordNet 1.6 for inflections), is in `extension/shared/words-SCOWL-Copyright.txt`.

    Copyright 2000-2018 by Kevin Atkinson

    Permission to use, copy, modify, distribute and sell these word
    lists, the associated scripts, the output created from the scripts,
    and its documentation for any purpose is hereby granted without fee,
    provided that the above copyright notice appears in all copies and
    that both that copyright notice and this permission notice appear in
    supporting documentation. Kevin Atkinson makes no representations
    about the suitability of this array for any purpose. It is provided
    "as is" without express or implied warranty.

## OpenCut ruler-utils.ts, commit cf5e79e919 (MIT)
File: `extension/core/ruler.js` (a plain-JS port of `apps/web/src/timeline/ruler-utils.ts`: the timeline ruler's label and tick intervals by zoom level, without the per-frame branch, which is replaced by sub-second intervals in ms). Source: https://github.com/OpenCut-app/OpenCut/blob/cf5e79e919/apps/web/src/timeline/ruler-utils.ts (OpenCut contributors).

    MIT License

    Copyright 2025-2026 OpenCut

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.

## PostHog seekbarTickOffsets.ts, commit 91bf421c39 (MIT Expat)
File: `extension/core/tick-pack.js` (a plain-JS port of `resolveOverlappingGlyphs` from `frontend/src/scenes/session-recordings/player/controller/seekbarTickOffsets.ts`, which packs the timeline's step-marker glyphs so they never overlap). Source: https://github.com/PostHog/posthog/blob/91bf421c39/frontend/src/scenes/session-recordings/player/controller/seekbarTickOffsets.ts. The file is outside PostHog's `ee/` directory, so it is under the repository's MIT Expat licence.

    Copyright (c) 2020-2026 PostHog Inc.

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE.
