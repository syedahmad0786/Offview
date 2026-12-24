# Offview Cloud

No third-party code is bundled with the Worker, browser UI or bridge cloud client. They use platform APIs. Local development and deployment use the external Cloudflare [Wrangler](https://github.com/cloudflare/workers-sdk/tree/main/packages/wrangler) CLI (MIT OR Apache-2.0), which includes [Miniflare](https://github.com/cloudflare/workers-sdk/tree/main/packages/miniflare) (MIT) and runs [workerd](https://github.com/cloudflare/workerd) (Apache-2.0). These tools are not redistributed. The Chromium test uses the repository's existing Playwright development setup.

## Cloud renderer image (`cloud/render/`)

Offview publishes no prebuilt image. If you redistribute an image you built, you distribute Node.js, Debian packages, Chromium and the fonts below under their own licences (see Chromium's `about:credits` and the Debian copyright files in the image); this repository's Functional Source License does not cover them, so check those terms first.

Built by Wrangler from `cloud/render/Dockerfile` and pushed to your own account's Cloudflare registry; nothing from it ships in the extension or the npm package. It is an aggregate of separately licensed programs, none linked into Offview code:

- [Node.js](https://github.com/nodejs/node) 24.12.0 (MIT) on the official `node:24.12.0-bookworm-slim` image (Debian bookworm packages under their own free licences).
- [playwright-core](https://github.com/microsoft/playwright) 1.66.0 (Apache-2.0), pinned in `cloud/render/package-lock.json`, and the Chromium build it pins (Chrome for Testing, BSD-3-Clause and the third-party licences listed in its `about:credits`), installed with its Debian runtime libraries by `playwright-core install --with-deps chromium`.
- Noto Color Emoji (OFL-1.1) from Debian, so emoji in recorded pages render.
- The unpacked `extension/` from this repository (FSL-1.1-MIT), copied as-is. Video is encoded by Chromium's WebCodecs in the existing offline renderer; the image needs no ffmpeg.
