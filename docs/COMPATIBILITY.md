# Offview compatibility

Use `offview` for new commands and `offview_*` for MCP tools. Some identifiers are part of existing installations and recordings, not product labels. Do not rename these files, registrations or database entries by hand. The fixed extension key preserves the extension ID `olplfnonafpagchbloonfimafnjienhj` and access to data in the same browser profile.

## Installed bridge

The bridge, launcher and clients must find the same token, install record and `recording-backups` folder. The defaults remain the same on new and existing installations:

| Platform | Agent folder | Native messaging registration |
| --- | --- | --- |
| Windows | `%LOCALAPPDATA%\Blackbox\agent` | Under `HKCU\Software`, the browser's `Google\Chrome`, `Chromium` or `Microsoft\Edge` key followed by `NativeMessagingHosts\com.blackbox.agent` |
| macOS | `~/Library/Application Support/Blackbox/agent` | `NativeMessagingHosts/com.blackbox.agent.json` in the browser's Application Support folder |
| Linux | `$XDG_CONFIG_HOME/blackbox/agent`, normally `~/.config/blackbox/agent` | `NativeMessagingHosts/com.blackbox.agent.json` under the browser configuration directory |

The registered host is `com.blackbox.agent`. The source installer still recognizes `blackbox-host.cmd` when cleaning up old Windows launchers. Previously installed launchers, aliases and package links may invoke `agent/blackbox.mjs`; that executable forwards to the current CLI. It is not a second package command.

`OFFVIEW_AGENT_DIR` overrides `BLACKBOX_AGENT_DIR`. The installer respects either when creating launchers. A legacy `BLACKBOX_TELEMETRY=0` opt-out still disables analytics, even if the newer variable is enabled.

## Socket protocol

- Windows: `\\.\pipe\blackbox-agent-<hash>` where the hash is the first 16 hex digits of SHA-256 of the lower-cased absolute agent folder path.
- Unix: `agent.sock` in the agent folder. For long paths, `blackbox-<hash>.sock` in a private runtime directory or a private `blackbox-<uid>` directory under the system temporary directory. Here the hash uses the case-sensitive absolute path.
- [Handshake](AGENT-CONTROL.md#other-languages-the-socket-protocol): the exact labels are `blackbox-client` and `blackbox-host`. Changing them would prevent an installed host and an updated client from authenticating each other.

## Recordings and edits

- The Library accepts `.blackbox.json` as well as `.offview.json`. It checks the session format, not the filename.
- Saved versions can contain `blackboxEdit` and `blackboxDirection`. Offview reads these as `offviewEdit` and `offviewDirection` without rewriting the original records.
- IndexedDB `blackbox-video-spool` holds the encryption key for export checkpoints. A different database would not have that key.

The stable values live in [the bridge](../agent/legacy.mjs) and [the extension](../extension/core/legacy.js). The compatibility tests use the installed spellings independently so accidental changes fail the tests.
