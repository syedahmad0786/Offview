# Offview Cloud · personal exports

Optional, single-owner storage, not a recording service. Offview ships with **no endpoint** and runs no cloud service: you deploy this Worker on **your own Cloudflare account** with `offview cloud setup` ([setup guide, token permissions, costs and teardown](../docs/CLOUD.md)). Storage works on Workers Free; cloud rendering needs Workers Paid. Recording, replay, Stop, export, backup and local deletion never send data to this Worker. Rendering happens locally unless you choose **Render in cloud** for one recording (below).

## Pair and use

1. Install the current native bridge and enable **Settings → Agent control**. `offview cloud setup` offers to pair the computer it runs on. For another computer, run `offview cloud pair` there, or `offview cloud invite` on yours (with your token in the environment) from a private interactive terminal. The one-time code expires in 10 minutes. Do not put it in a chat, a command line or a screen recording.
2. Open **Settings → Offview Cloud**. Enter your own Worker HTTPS origin and the code. Pairing stores a device credential in `cloud.json` in the owner-only bridge folder. The extension receives only the origin. The Worker keeps a digest, not the credential. This pairing applies to the local OS user and bridge directory, **including CLI and MCP clients** that can run as that user. Use a separate bridge directory for a different account. Restart MCP clients to refresh available tools.
3. Render a video in Studio. Choose **Upload to Offview Cloud** on the save receipt. Review the actual MP4, blur choice, screen-video warning, size and destination before confirming. The rendered pixels and audio are sent as-is, including anything left unblurred. Window video is excluded by default. To change the blur, export again. Studio includes frame count, frame rate and duration as JSON. Keep the tab open during upload. No source session, SOP, title, local path or recording ID is added to the upload.
4. **Open private library** in the same Settings dialog to list and download. Anyone with this private library URL can list and download for five minutes; do not share it. For handoff use a single-file link instead. Signed URLs are capabilities and may appear in browser history and the receiving client's chat or download history. Don't log them, post them publicly, or enable Worker request logs with query strings.
5. **Disconnect device** removes the local file and requests online revocation. Turning off Agent control alone does **not** revoke the CLI or MCP's access. If a device is lost or revocation fails, remove its digest from `devices` in D1 (identify by pairing time, Unix ms), or `DELETE FROM devices` to revoke all devices. Existing links expire within five minutes; rotate `SIGNING_KEY` to invalidate all immediately.

### Render in cloud (opt-in, per recording)

Studio's Export tab shows **Render in cloud** once this device is paired with a Worker that has the renderer (`offview cloud setup --render`). With a storage-only Worker it stays hidden. It is never automatic. The review states the size, length, destination, Walkthrough or Full and the frame rate, and says plainly that it uploads the **unblurred original of the included pages**: URLs, titles, assets, text and typing (password and card fields stay masked), actions, notes, timing, identifiers, visible conversation and code, blur choices and terms, private-page flags and, when needed for blur, typed-value tags and key. Hidden and unchecked pages and Studio-only rows stay local. Window and screen video lanes are not uploaded. Upload starts only after the person ticks the acknowledgement and confirms.

The reviewed gzip bundle goes to R2 under `bundles/` in 8 MiB parts. A per-render Durable Object starts one container (`standard-4` by default, no Internet access) with headless Chromium and the unpacked extension, streams the bundle in and deletes it from R2. The offline renderer uses Guided Director at 1920×1080 or 1080×1920 and 1×, 2× or 4×. It stores the verified MP4 and numeric timings as a normal cloud video. For other layouts, narration, separate clips, title cards or temporary privacy overrides, export locally. The container is destroyed when the render finishes, fails, is cancelled or reaches `RENDER_TIMEOUT_MS` (90 minutes by default). Failed cleanup is retried; the hourly job removes abandoned uploads after 24 hours. States: `uploading`, `queued`, `running`, `done`, `failed`, `cancelled`, with progress 0–100.

```sh
offview cloud render SESSION_ID [--mode walkthrough|full] [--fps 15|30]   # review only
offview cloud render SESSION_ID --mode full --confirm HASH_FROM_REVIEW    # asks for approval in Offview
offview cloud render-status RENDER_ID
offview cloud render-cancel RENDER_ID --confirm
```

MCP: `offview_cloud_render` (review, then `confirm`), `offview_cloud_render_status`, `offview_cloud_render_cancel` (`confirm: true`). The confirmation binds the recording ID and revision, mode, frame rate, destination and exact bundle bytes; any change needs a new review. The hash is not permission: the owner must approve each request in the Offview tab within 90 seconds. Set `OFFVIEW_SESSION_KEY` for keyed tasks.

Container cost (Workers Paid, $5/month minimum): 375 vCPU-minutes, 25 GiB-hours and 200 GB-hours of disk included each month, then $0.000020/vCPU-s (active CPU only), $0.0000025/GiB-s and $0.00000007/GB-s provisioned. See [Containers pricing](https://developers.cloudflare.com/containers/pricing/).

`node cloud/render-test.mjs short cancel` runs the render path against a local Worker (needs Docker with iptables support for Wrangler's container sidecar). With `OFFVIEW_CLOUD_ENDPOINT` and a paired `OFFVIEW_CLOUD_TOKEN` it runs against a deployed Worker; `long` renders the 27.5-minute synthetic fixture.

### CLI and agent handoff

Use a completed render's exact `.mp4` path with its same-stem Offview `.json` sidecar. Upload each 30-minute split separately. Only numeric frame/clip/step/card/caption timing data is taken from the sidecar, not its text. The first call is a **local preview**, not authorization. Review the file, including blur and any visible window pixels, before confirming. The confirmation binds the destination, local path, timings and MP4 bytes.

```sh
offview cloud upload /path/to/video.mp4
offview cloud upload /path/to/video.mp4 --confirm HASH_FROM_PREVIEW
offview cloud list                 # pass the returned next number for another page
offview cloud link CLOUD_ID        # private video and timing URLs, valid for five minutes
offview cloud get CLOUD_ID --out copy.mp4
offview cloud get CLOUD_ID --out copy.json --timing
offview cloud delete CLOUD_ID --confirm
```

After pairing, MCP exposes `offview_cloud_upload` (`video`, then `video` + `confirm` after explicit approval), `offview_cloud_list` (optional `page`), `offview_cloud_link` (`id`), `offview_cloud_get` (`id`, `out`, optional `timing`) and `offview_cloud_delete` (`id`, `confirm: true`). Use the **cloud ID**, never a session ID. MCP reads uploads under the Offview media folder only. Downloads refuse overwrites; the usual MCP export-folder restrictions apply. Deleting a local file never removes a cloud copy. Cloud delete removes only that cloud ID's MP4 and timing data, not local files.

## Provision a personal Worker

Use `offview cloud setup` as described in [docs/CLOUD.md](../docs/CLOUD.md): it creates the bucket, database, schema, signing secret, Worker and (with `--render`) the renderer container on your account, prints the endpoint, offers pairing, and `offview cloud teardown` shows a plan and code that `offview cloud teardown --confirm CODE` then removes.

### Manual install with Wrangler

The equivalent by hand, with Node 24, Bash and Wrangler 4 (tested with 4.176.0). No npm packages are deployed with the Worker. Check the intended account, existing names, **R2 subscription and shared free allowances first**. Stop before enabling a subscription or incurring charges. Never enable `r2.dev`, a public custom bucket domain, or public bucket access. For storage only, delete `durable_objects`, `migrations`, `containers` and `vars` from the private copy.

```sh
cd cloud
export WRANGLER_SEND_METRICS=false
wrangler whoami
wrangler r2 bucket create offview-videos --update-config=false
wrangler d1 create offview-index --update-config=false
cp wrangler.jsonc wrangler.private.jsonc
# Replace the all-zero database_id in the ignored private copy with the returned UUID.
wrangler d1 execute offview-index --config wrangler.private.jsonc --remote --file schema.sql
wrangler deploy --config wrangler.private.jsonc --dry-run
wrangler deploy --config wrangler.private.jsonc
node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" | wrangler secret put SIGNING_KEY --config wrangler.private.jsonc
node invite.mjs
```

Before the secret is set, all requests fail closed. Verify unauthenticated `/videos` returns 401, `/library/0` returns 403, then pair and upload a synthetic file. Never commit the private config or credentials. For updates, re-run `wrangler d1 execute … --remote --file schema.sql` (idempotent; it adds the `renders` table), then `wrangler deploy` with the existing private config; Docker must be running to build the renderer image. Secrets are kept across deploys; do not regenerate the signing secret unless rotating it intentionally.

### Limits and cost

Private R2 Standard stores each MP4 under a random cloud ID; D1 stores timings, size, date, device digests and upload state. Files use 8 MiB parts, up to 8 GiB per MP4 and 512 KB projected timings. Only completed uploads are listed. Retry a failed upload from the start; check the library first if the final acknowledgement was lost. The hourly job clears batches of abandoned uploads after 24 hours. Keep R2's default incomplete-multipart expiry.

[Workers Free](https://developers.cloudflare.com/workers/platform/limits/) allows 100,000 requests/day and 10 ms CPU/request. [D1 Free](https://developers.cloudflare.com/d1/platform/pricing/) includes 5 million rows read and 100,000 written per day. [R2 Standard](https://developers.cloudflare.com/r2/pricing/) includes 10 GB-month, 1 million Class A and 10 million Class B operations per month, with no Internet egress charge. Account-wide, **not a spending cap**. R2 overage is $0.015/GB-month in December 2026, rising to $0.0185 for new subscriptions January 1, 2027 and existing subscriptions March 15; operations above allowance $4.50/$0.36 per million respectively. Retained copies can incur recurring charges. Monitor usage and remove unwanted cloud copies.

### Local verification (Linux)

From repository root, with Node 24, ffmpeg/ffprobe and `wrangler` on PATH:

```sh
npm ci
npx playwright install chromium
npm test
cd cloud
npm test
npm run test:browser
```

The two cloud tests use a fresh loopback Wrangler Worker, D1 and R2 and generated ephemeral credentials. The browser test installs the native host only in a temporary Chromium profile and measures a synthetic two-tab offline export. Loopback HTTP is accepted for these tests; remote endpoints must be HTTPS.
