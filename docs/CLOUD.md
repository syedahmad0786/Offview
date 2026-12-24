# Offview Cloud on your own Cloudflare account

Offview runs **no cloud service and has no default endpoint**. Offview Cloud is a small Worker that you deploy on **your own Cloudflare account**, so storage and rendering are billed to you, under your control, and can be removed at any time. Recording, replay, export and local deletion never need it.

One command sets it up. It reads your Cloudflare API token and account ID **only from the environment**, never from the command line or a chat, and **never stores them**: not in the extension, not in the bridge folder, not in any file it writes.

| Mode | What you get | Cloudflare plan |
| --- | --- | --- |
| **Storage only** (default) | Upload finished MP4s from Studio, the CLI or MCP; private library; five-minute download and handoff links | Workers **Free** is enough. R2 must be enabled once in the dashboard. |
| **Storage + cloud rendering** (`--render`) | Everything above, plus **Render in cloud** in Studio and `offview cloud render` | Workers **Paid** ($5/month) for Containers, plus Docker and Wrangler 4 on the machine running setup |

In storage-only mode Studio does not show **Render in cloud**, the MCP render tools are not listed, and `offview cloud render` explains how to add rendering. Settings → Offview Cloud shows *storage only* next to the paired endpoint.

## 1. Create an API token

In the Cloudflare dashboard open **My Profile → API Tokens → Create Token → Create Custom Token**. Limit it to your one account (**Account Resources → Include → your account**) and add these **Account** permissions:

| Permission | Needed for |
| --- | --- |
| Workers Scripts · Edit | Deploy the Worker, its hourly cleanup, its workers.dev route and its signing secret |
| Workers R2 Storage · Edit | Create (and on teardown empty and delete) the private bucket |
| D1 · Edit | Create the index database, apply its schema and create pairing codes |
| Workers Containers · Edit | Only with `--render` and for teardown of a render install |

No zone, DNS, user or billing permission is needed. Your **account ID** is on the account home page (32 hex characters). Optionally set a short TTL on the token and revoke it after setup; it is only needed again to pair more computers, update or tear down.

Before setup, once per account:

- **Enable R2** under *R2 Object Storage* in the dashboard (Cloudflare asks for a payment method; use within the free allowance costs nothing).
- If you have never opened *Workers & Pages*, open it once to choose your **workers.dev subdomain**. Setup refuses to pick one for you.
- For rendering only: subscribe to **Workers Paid** (*Workers & Pages → Plans*). The API cannot subscribe for you.

## 2. Run setup

Use **Node.js 24**. Install the Offview bridge first with the install command on the [front page](../README.md#give-it-to-an-agent). Then, in a private terminal, run the commands from either place:

- **Source checkout:** `node agent/offview.mjs cloud setup` in the cloned folder.
- **Installed bridge:** `offview cloud setup`, or the printed **Local CLI** command with `cloud setup` in place of `status` where there is no short command. The bridge's runtime copy includes the Cloud Worker, schema and renderer files, so it needs no checkout.

Below, `offview` stands for either. Add `--dir DIR` to any `cloud` command to use a bridge folder other than the default (the same `--dir` you gave install). Setup checks that every Cloud file it needs is present before it contacts Cloudflare, and stops without changing anything if one is missing.

Bash or zsh (macOS, Linux, WSL):

```sh
read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN     # paste, Enter (not echoed or kept in history)
export CLOUDFLARE_ACCOUNT_ID=<32-character account ID>
node agent/offview.mjs cloud setup            # storage only
node agent/offview.mjs cloud setup --render   # storage + cloud rendering (Workers Paid, Docker running, wrangler on PATH)
```

PowerShell 7.1 or later:

```powershell
$env:CLOUDFLARE_API_TOKEN = Read-Host -MaskInput 'API token'
$env:CLOUDFLARE_ACCOUNT_ID = '<32-character account ID>'
node agent/offview.mjs cloud setup
```

Windows PowerShell 5.1 has no `-MaskInput`; read the token as a secure string instead:

```powershell
$secure = Read-Host -AsSecureString 'API token'
$env:CLOUDFLARE_API_TOKEN = [Net.NetworkCredential]::new('', $secure).Password
$env:CLOUDFLARE_ACCOUNT_ID = '<32-character account ID>'
node agent/offview.mjs cloud setup
```

On Windows, `--render` runs Wrangler's JavaScript entry (`npm install -g wrangler`) directly with Node, never through `cmd.exe`.

Setup creates, or reuses only when they are verifiably its own, these resources under `offview-` names:

| Resource | Name |
| --- | --- |
| R2 bucket (private: no r2.dev, no public domain) | `offview-videos` |
| D1 database and schema | `offview-index` |
| Worker on your workers.dev subdomain, with an hourly cleanup | `offview-cloud` |
| Signing secret (random, generated on your machine, sent once to the Worker) | `SIGNING_KEY` |
| Renderer container application (`--render` only) | `offview-cloud-RenderJob` |

Each install gets an **installation ID**, recorded in three places: an `install` row in the database (with your account ID), an empty `.offview-install/<ID>` object in the bucket, and the Worker's `OFFVIEW_INSTALL` variable. Setup and teardown check that they agree. A same-named Worker, bucket or database that does not carry the marker is refused, not reused or replaced: a Worker with other bindings, a bucket that already holds objects, a database with tables Offview does not use, or a database recorded for another account. An install made before markers existed (the Worker bound to exactly this bucket and database) is recognised and gets the marker on the next setup. An empty bucket or empty database is claimed.

It prints the endpoint (`https://offview-cloud.<your-subdomain>.workers.dev`) and offers to **pair this computer** right away. Pairing creates a single-use code in your database and redeems it from this machine; the device credential goes to `cloud.json` in the owner-only bridge folder, as with pairing in Settings. Use `--pair` or `--no-pair` in scripts.

If an existing `offview-videos` bucket has r2.dev access or a custom domain enabled, setup stops until you turn that off: videos and unblurred render bundles must be reachable only through the Worker.

If this computer is already paired with the endpoint, setup checks the pairing with the Worker and reports one of: **valid**; **revoked** (the device was removed or the Worker was recreated: run `offview cloud pair --replace` to pair again; nothing is replaced without that flag); **offline** (the Worker could not be reached, so the pairing is kept unverified); or **unverified** (an older Worker that cannot answer; run setup to update it). Settings → Offview Cloud shows the same states.

Setup is **idempotent**: run it again to update the Worker after upgrading Offview. Existing buckets, databases, videos, devices and the signing secret are kept. Running `--render` later upgrades a storage-only install. The computer that ran it starts showing **Render in cloud** at once; other paired computers pick it up the next time **Settings → Offview Cloud** is opened or `offview cloud pair` is run there. Plain `offview cloud setup` never removes rendering from an install that has it.

Check without touching any account: `offview cloud setup --dry-run` (or `--render --dry-run`, which also builds the renderer image) runs `wrangler deploy --dry-run` on the generated config.

### Pair more computers

- On the new computer, with the same environment variables: `offview cloud pair`.
- Or without giving that computer your token: run `offview cloud invite` on yours. It shows the endpoint and a single-use code (10 minutes) once, then clears it. Enter both in **Settings → Offview Cloud** on the other computer. Don't paste the code in a chat or a screen recording.

Then use it as described in [Pair and use](../cloud/README.md#pair-and-use).

## 3. What it costs

All usage is billed by Cloudflare to your account; Offview never sees it. Allowances are account-wide and **are not spending caps**. Prices as of December 2026; check [R2](https://developers.cloudflare.com/r2/pricing/), [D1](https://developers.cloudflare.com/d1/platform/pricing/), [Workers](https://developers.cloudflare.com/workers/platform/pricing/) and [Containers](https://developers.cloudflare.com/containers/pricing/) pricing.

| Use | Typical monthly cost |
| --- | --- |
| Storage only, within R2's free 10 GB-month and D1/Workers free limits | **$0** |
| Storage above 10 GB | $0.015 per GB-month (new subscriptions $0.0185 from 1 January 2027); no egress fee |
| Cloud rendering: Workers Paid base | **$5/month**, which includes 375 vCPU-minutes, 25 GiB-hours of memory and 200 GB-hours of disk for containers |
| 20-second walkthrough render (measured: 191 frames, 13.5 s on `standard-4`) | ≈ $0.0006 each, inside the included allowance |
| **27.5-minute Full render** (measured: 6 tabs, 24,759 frames, 370 s, 528 vCPU-s) | **≈ $0.022 each** at list rates |
| About **20 long renders a month** | **Within the $5 plan** (memory is the limit: each uses about 1.24 GiB-hours of the 25) |
| 30 long renders a month | About $5.11 in total |

Measured on Cloudflare with the synthetic 27.5-minute recording (`cloud/render-test.mjs long`). Containers bill CPU only while active and memory and disk while provisioned; the renderer is destroyed as soon as each render ends. Retained videos keep costing storage until you delete them.

## 4. Remove it

```sh
offview cloud teardown                    # shows the plan and a confirmation code; deletes nothing
offview cloud teardown --confirm <code>   # deletes exactly that plan
```

The plan names the account, the installation ID, and each resource that carries this installation's marker (the database with its ID). Resources it cannot verify are listed under `kept` and are never touched. The code is bound to that plan: if the account, a resource or the installation changes before you confirm, teardown stops and asks you to review again.

With `--confirm <code>` it deletes the renderer container application, the `offview-cloud` Worker (and its Durable Objects), **every object in** `offview-videos` and the bucket, the `offview-index` database, and this computer's pairing. Local recordings and exports are untouched. It is safe to run again. Afterwards:

- Renderer images stay in your account's container registry: `wrangler containers images list`, then `wrangler containers images delete`.
- Revoke the API token under *My Profile → API Tokens*.
- Cancel Workers Paid if you subscribed only for Offview.
- Other computers that were paired show errors until you choose **Disconnect device** in their Settings.

To keep the install but cut off every device, see [Pair and use](../cloud/README.md#pair-and-use) (revocation and `SIGNING_KEY` rotation).

## Troubleshooting

| Message | Fix |
| --- | --- |
| *Set CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID…* | Export both in this shell. Arguments that look like credentials are refused. |
| *Cloudflare refused … (403)* | The token lacks one of the permissions above, or is limited to another account. |
| *Enable R2 once…* | Enable R2 in the dashboard, then run setup again. |
| *no workers.dev subdomain yet* | Open *Workers & Pages* once and choose one. |
| *already runs Offview Cloud with rendering* | Use `offview cloud setup --render` to update it. |
| *Wrangler 4 is needed…* | `npm install -g wrangler` and start Docker (rendering only). |
| *Pairing did not finish* | New workers.dev routes can take a minute; run `offview cloud pair`. |
| *Refusing to set up Offview Cloud here: …* | A resource with an `offview-` name exists that this installation did not create. Rename or remove it in the dashboard, or use another account. |
| *…pairing was revoked or the Worker was recreated* | `offview cloud pair --replace`, or **Disconnect device** in Settings and pair again. |
| *This Offview copy is missing …* | Run setup from a source checkout, or reinstall the bridge from a current one. |
| *That confirmation does not match the current plan* | Run `offview cloud teardown` again and confirm the new code. |

**Limits.** A cloud render uploads at most 256 MB of compressed recording (500 MB uncompressed); larger recordings are refused before upload. Export them locally instead. A video's timing JSON is limited to 512 KB of numeric timings; the Worker stores only those fields, whatever a client sends.

**Uninstalling the bridge.** `offview uninstall` asks (in a terminal) whether to revoke this computer on your Worker and remove `cloud.json`; `--cloud revoke` or `--cloud keep` decides in scripts, and without a terminal it keeps the pairing and says so. It reports whether the Worker confirmed the revocation; if not (offline or already revoked), delete the device from the `devices` table of `offview-index`. Cloud videos are never deleted by uninstall.
