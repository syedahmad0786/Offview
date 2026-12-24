# Provenance of vendored files

Where each third-party file that Offview ships came from, so a reviewer can compare it with its upstream release. Licences and copyright notices are in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md). `tests/provenance.test.js` recomputes the shipped hashes below, so a vendored file cannot change without this page.

Upstream packages are identified by their npm registry integrity (the SHA-512 of the published tarball). Upstream file hashes are SHA-256 of the file inside that tarball.

| Shipped file | Shipped SHA-256 | Upstream package and integrity | Upstream file, SHA-256 | Changes |
|---|---|---|---|---|
| `extension/lib/afr-capture.js` | `8c63b105db621ae24f6e89bae13f46646ee53dc2e6421a4a81bd8f0459abbeb5` | capture/replay library 1.1.3, `sha512-F2qp8LteJLyycsv+lCVJqtVpery63L3U+/ogqMA0da8R7Jx57o6gT+HpjrzdeeGMIBZR7kKNaKyJwDupTTu5KA==` | `dist/record/<name>-record.min.js`, `0dcba70e5917460a4184204a4dd91bec51cefeda69c6e7225eaeea0f836dd907` | Renamed, source-map comment removed, capture patches listed in the notices |
| `extension/lib/afr-replay.js` | `a1e6c0592a3640dda8e1a464f82197b0226ac94a97a47470c39739f7c1e075a7` | same package | `dist/replay/<name>-replay.min.js`, `227c07190e4aacd4dd47f4c884ad788f422e55588d83003814adb684a187de4f` | Renamed, source-map comment removed, replay patches listed in the notices |
| `extension/lib/afr-replay.css` | `a2c1bd30254a578c3f7b6434f5dedc5d7d507967e3bc71bbb2a16a03406c5531` | same package | `dist/replay/<name>-replay.min.css`, `ebe67e58c7e5780eb000f03284ac9b73a49052abcf06baba41c43097630d532b` | Renamed and locally modified |
| `extension/lib/afr-mp4.js` | `9832832c526b16259bd8a1480b08e6c3f7d9dd8da655210fdb18b1a30f52fe66` | mp4-muxer 5.2.2, `sha512-dhozjTywI0h2qFzeShagt8YYw811fh1XlwiDCE2f6Aeqf6xG2CyuShoSa5E0AZDO8pPF0JOZ3wOmWBNWIGdSpQ==` | `build/mp4-muxer.mjs`, `d2c4c782f180c86ed30b1f5d9487a34a0d370bf9b4535285734ea187d38f9bb5` | One licence comment line added; the rest is byte-identical |
| `agent/vendor/smol-toml.mjs` | `b9a58c80129494a64af88da3f9b2dfb4dc761bc422096e011aa0ea51176c51ab` | smol-toml 1.9.1, `sha512-j7WyPdf0CJoutMzMoPLF/bVXHtKZIT9Rb4eGeEbWw8X2t5oirjPgpL+OpaENZrILYaXqYwnVH+qgUwVbl+pUJQ==` | `dist/*.js`, bundled into one module | Bundled, BSD-3-Clause notice retained in the file |
| `agent/vendor/ws.cjs` | `9883df9878d317a901ed54bc05a6178549d11c4cd084993011a33246d3ba89f5` | ws 8.23.4, `sha512-fCvBW950sCPQdxt9hnxMvBNfEuoVX+yoX47AfFV1lrNkH2UVa51ek9M44MbNYqJ8yL6akB3JNdzSYGjeDv3DMw==` | `lib/websocket-server.js` and imports | esbuild 0.28.2, `--bundle --platform=node --format=cjs --define:process.env.WS_NO_UTF_8_VALIDATE=true --define:process.env.WS_NO_BUFFER_UTIL=true --minify`, banner with full MIT license in file (mailbox written with `[at]`) |

`<name>` stands for the capture library's package name, which this repository does not spell in paths (some ad blockers block it; see `tests/no-blocked-names.test.js`). For the same reason its copyright line in the notices paraphrases the upstream contributors link; the upstream LICENSE in the npm tarball above has the exact text.

To compare: `npm pack <package>@<version>`, check the tarball's integrity, extract it and diff the upstream file with the shipped one. The minified builds were patched by hand; the notices describe each patch.

Fonts, icons, word lists and name lists are listed with their sources and licences in the notices. Offview publishes no prebuilt Cloud renderer image: see `cloud/THIRD_PARTY_NOTICES.md` for what an image you build contains.
