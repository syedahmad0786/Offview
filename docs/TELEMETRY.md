# <img src="../extension/icons/icon-48.png" width="32" alt=""> Usage data (optional, off by default)

Offview stores recordings locally by default. Page resource requests and [optional Cloud uploads](../cloud/README.md)
are separate from usage analytics. **Only if you turn analytics on** can Offview send small usage events to PostHog.
This page lists every event and every field that can be sent, and what is
never sent. The code that decides is [extension/core/telemetry.js](../extension/core/telemetry.js); a unit test checks
that its allow-list is exactly the list on this page.

- [Turning it on and off](#turning-it-on-and-off) · [What is sent](#what-is-sent) · [What is never sent](#what-is-never-sent) · [How it is sent](#how-it-is-sent) · [What PostHog sees anyway](#what-posthog-sees-anyway) · [Seeing what was sent](#seeing-what-was-sent) · [Why, and how we decided](#why-and-how-we-decided)

## Turning it on and off

There is one switch: **Settings > Usage data > "Share anonymous usage data to help improve Offview"**. It is off
in a new install and stays off until you turn it on. The same switch governs the extension, the `offview` command
and the MCP server. Only a person using that switch can opt in. A bridge connection and a caller's
`cli` label are not proof of consent.

```sh
offview telemetry status   # on or off, the random install id while on, where it sends
offview telemetry on       # refused; directs you to Settings > Usage data
offview telemetry off      # same as turning it off
offview telemetry show     # the last payloads that were sent, verbatim
```

Status, show and off need Agent control on (they reach the extension over the bridge). The MCP server and
agent page have no usage-data tool. A bridge request to opt out does not need a CLI label.

In the environment of the `offview` command or the MCP server, `DO_NOT_TRACK=1` (any value except `0` or
`false`) or `OFFVIEW_TELEMETRY=0` (`false`, `off`, `no`) forces it off there: `offview telemetry on` is
refused without asking the browser, `status` says `forcedOffHere`, and every command sent from that environment is
marked so that the extension counts nothing it causes while it runs. These variables cannot reach the browser, so the
browser's own events (recordings and exports you start in the panel or Studio, and a video export an agent asked for
that finishes later) follow the Settings switch.

Turning it **on** creates a random install id (a version 4 UUID, not derived from anything on your computer) and
sends one `analytics_enabled` event. Turning it **off** stops at once: events waiting to be sent are dropped, a
request in flight is aborted, the install id is deleted, and nothing more is sent. Turning it on again makes a new id.

## What is sent

Five events. Each carries the common fields, plus its own fields from the second table, and nothing else.

| Event | When | Its own fields |
|---|---|---|
| `analytics_enabled` | The switch was turned on (once per opt-in). `surface` is `panel` (Settings). | none |
| `recording_started` | A recording started: from the panel, Studio or the shortcut (`surface: panel`, with its tab count), or by an agent's `start` command (`surface: cli`, `mcp`, `agent_page` or `sdk`, no tab count: agents usually claim tabs later). | `tabs` (panel only) |
| `recording_stopped` | A recording stopped. `surface` is `panel` (you stopped it), `agent` (any agent caller stopped it) or `auto` (idle time, time limit, no tabs claimed, or an error). | `duration` |
| `export_finished` | An export ended: a video or SOP from Studio (`panel`), an agent's protected video (`agent`), an automatic video or SOP when an agent recording stopped (`auto`, counted once from its own final record (done, failed, skipped, or needs a person with no job left to resume); Studio's report of that video is not counted again, and an agent video that ends while an automatic one runs is not counted, since Studio runs one export at a time), or an agent's session file or SOP export (`cli`, `mcp`, `agent_page`, `sdk`; sent when it succeeded; a failure is an `agent_error`). | `export_kind`, `ok`, `error_code` (when it did not succeed), `duration` (when known) |
| `agent_error` | An agent command failed. At most once per caller kind and error code every 10 minutes. | `error_code` |

Common fields, on every event:

| Field | Values |
|---|---|
| `app_version` | The Offview version, e.g. `1.0.0` |
| `browser_family` | `chrome`, `edge`, `brave`, `opera`, `chromium` (also Aside and other Chromium builds that do not name themselves), `other` |
| `os_family` | `windows`, `macos`, `linux`, `chromeos`, `other` |
| `surface` | `panel` (you, in the popup, Studio, the library, the shortcut or Settings), `cli` (the `offview` command), `mcp` (the MCP server), `agent_page` (Offview's agent page), `sdk` (another program using the Node SDK), `agent` (some agent, caller kind unknown), `auto` (Offview itself) |
| `$process_person_profile` | always `false`: PostHog makes no person profile |
| `$geoip_disable` | always `true`: PostHog does not look up a location from the address the request came from |

Event fields:

| Field | Values |
|---|---|
| `tabs` | `0`, `1`, `2-3`, `4-6`, `7-10`, `11-20`, `21+` |
| `duration` | `<10s`, `10s-1m`, `1-5m`, `5-15m`, `15-60m`, `1-4h`, `4h+` |
| `export_kind` | `video`, `sop`, `session` |
| `ok` | `true` or `false` |
| `error_code` | one fixed word: the agent error codes `bad_request`, `unknown_command`, `disabled`, `not_found`, `conflict`, `forbidden`, `needs_person`, `not_yours`, `unavailable`, `timeout`, `cancelled`, `export_failed`, `internal`; the export outcomes `user` (you cancelled), `window`, `window_hidden`, `window_paint_timeout`, `window_load_timeout`, `window_open_failed`, `expired`, `permission`, `source`, `no_tabs`, `privacy_checksum`, `error`, `skipped`; anything else is sent as `other` |

Each event also has the event name and `distinct_id` (the random install id). The request body has PostHog's
public project key (`api_key`), which can only add events to the Offview project, never read them. No timestamp is
sent; PostHog records when the request arrived.

A historical request body from a check against PostHog on 11 Dec 2026, before CLI opt-in was removed
(`app_version` 0.0.0 marks it as a test):

```json
{"api_key":"phc_uNnnCNS6CZwiycvAfeyR5hhyNJH7zSsUGVmcSTuCfdtT","batch":[
 {"event":"analytics_enabled","distinct_id":"25d480c4-7a87-4095-9749-ed4b6630a65f","properties":{"app_version":"0.0.0","browser_family":"chromium","os_family":"linux","surface":"cli","$process_person_profile":false,"$geoip_disable":true}},
 {"event":"recording_stopped","distinct_id":"25d480c4-7a87-4095-9749-ed4b6630a65f","properties":{"app_version":"0.0.0","browser_family":"chromium","os_family":"linux","surface":"panel","duration":"10s-1m","$process_person_profile":false,"$geoip_disable":true}}]}
```

## What is never sent

Page content, page addresses (URLs), site names or hosts, tab titles, anything typed (recordings keep ordinary typed
text on this computer, but no event ever carries it), notes and markers, recording names and ids, file paths and file names, frames, screenshots and video,
tab ids, agent names and session keys, your user name, your computer's name, settings values, and error messages or
stack traces.

This is enforced by construction, not by filtering: events are built only from fixed words and coarse buckets
(`fromDiag` never copies a string from its input), and every event is checked against the allow-list above before it
is queued and again before the request is made. A field that is not listed, or a value that is not one of the listed
words or buckets, makes the event invalid and it is not sent. The unit tests feed entries stuffed with URLs, titles,
typed text, ids and paths through the code and check that none of it comes out.

There is no PostHog SDK in Offview: no autocapture, no session replay, no heatmaps, no feature flags, no cookies,
no person profiles, no identify calls.

## How it is sent

- From the extension's service worker only, with the browser's `fetch`: `POST https://us.i.posthog.com/batch/`,
  `Content-Type: application/json`, no cookies (`credentials: 'omit'`), no referrer, redirects refused.
- Batched: events wait in memory for up to 5 seconds (or until there are 20) and go in one request. Nothing is
  written to disk before sending; if the service worker stops first, those events are lost.
- A 5-second timeout and no retry. A failure is logged in "What was sent" and dropped. Sending never blocks or fails a
  recording, an export or a command.
- The `offview` command and the MCP server send nothing themselves. Their commands reach the extension over the
  bridge, and the extension's sender counts them. So with the browser closed, nothing is sent from your terminal.
- While the switch is off, the sender makes no request and no DNS lookup, keeps no queue, schedules no timer and holds
  no install id. A Chromium test (`tests/e2e/telemetry.mjs`) records, stops and exports with the switch off through a
  logging proxy and checks that no request went to any host; the unit tests run under a guard
  (`tests/no-network.mjs`) that fails the suite on any connection or lookup to another host.
- With the switch off since install, nothing about usage data is stored except the switch state, if you changed it.

## What PostHog sees anyway

Any HTTPS request shows the receiving server some things the body does not contain:

- **Your IP address.** PostHog receives it with every request. Offview asks PostHog not to geolocate it
  (`$geoip_disable: true`). Whether PostHog stores it with the event is a project setting ("Discard client IP data",
  Settings > Project > IP data capture); see [the project settings note](#project-settings) below.
- **The time** the request arrived.
- **Request headers the browser adds:** its User-Agent string (browser and OS versions), `Accept-Language`, and an
  `Origin` of `chrome-extension://<Offview's id>` (the same id for every copy of Offview installed from this
  repository). Offview does not send these in the event and does not ask PostHog to store them.
- **PostHog's own processing.** PostHog adds its own fields to stored events (for example ingestion time and library
  markers). Its handling is covered by [PostHog's privacy documentation](https://posthog.com/docs/privacy).

### The project key is public

`TOKEN` in [extension/core/telemetry.js](../extension/core/telemetry.js) is PostHog's public, write-only project key for
the Offview project. It is not a secret: every copy of the extension carries it, and it cannot read, change or delete
data. Anyone who has it can send events to that project, as with any client-side analytics key, so the project's
numbers are treated as approximate.

**Forks and self-built copies** keep sending to the Offview project when a person turns usage data on, because there
is no build step to swap the key. To send to your own PostHog project, change `TOKEN` (and `HOST` for PostHog EU or a
self-hosted instance) in that one file; to make analytics impossible in your copy, set `TOKEN` to `''`. With an empty
key the switch still works but nothing is ever sent, and Settings says so (a unit test checks this).

### Project settings

Project 805415 (PostHog US) receives these events. These are settings in PostHog, not in Offview's code:

- **19 Dec 2026:** “Discard client IP data” was **off** (`anonymize_ips: false`). We turned it **on** and
  verified `anonymize_ips: true` by reading the project back. This applies to new events; it does not
  remove previously stored addresses. On 11 Dec the stored test events included `$ip` but no location
  fields. GeoIP suppression is separate from [IP discard](https://posthog.com/docs/privacy/data-storage).
- No transformation should re-enable GeoIP.

## Seeing what was sent

Settings > Usage data > **What was sent** lists the last 20 request bodies, verbatim, newest first, with the time and
the HTTP status (or `timeout`, `network error`, `cancelled (switched off)`). `offview telemetry show` prints the
same list. The list stays on your computer, in the extension's storage; it is kept after you turn sharing off so you
can still check what left.

## Why, and how we decided

Usage data helps identify which features people use and where exports fail. Sharing it is optional and is not required to record or replay.

What we adopted from established public tools:

- **Opt-in, off by default, with a preview of the data** (Syncthing's usage reporting: off until accepted, and a
  "Preview" link that shows the exact report). Offview shows the exact bodies already sent.
- **A list of what is collected and an explicit list of what is not** (Next.js telemetry: "we do not collect ... file
  paths, contents of files, logs, or serialized JavaScript errors"), and a command to change it
  (`next telemetry enable|disable|status`; `brew analytics on|off|state`).
- **The payload has no IP field and no history per user** (Homebrew analytics), and environment variables that force it
  off (`HOMEBREW_NO_ANALYTICS`, `NEXT_TELEMETRY_DISABLED`; Offview honours the cross-tool `DO_NOT_TRACK`).
- **PostHog's capture API without an SDK**: `POST /batch/` with the project key, `$process_person_profile: false` for
  personless events and `$geoip_disable: true` to skip GeoIP (PostHog docs: Capture and batch API endpoints; Controlling
  data collection > IP data capture).

Not built, proposed: opt-in error reports with stack traces or logs. They would need their own switch, a redaction
pass for paths and messages, and a review of each report before it leaves; usage data never carries them.
