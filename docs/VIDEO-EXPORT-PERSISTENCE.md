# <img src="../extension/icons/icon-48.png" width="32" alt=""> Local MP4 export and recovery

Where an export runs decides what interrupts it:

| Renderer | When | Survives closing Studio | Interrupted by |
|---|---|---|---|
| Background page (default) | Offline replay on and the browser encodes H.264 | Yes | Closing the browser; the panel and Library then offer **Retry** |
| Export window | The background page cannot render this export | Yes | Closing the export window or losing its renderer |
| Visible Studio tab | The export window cannot start or paint | No | Closing or reloading that Studio tab |

The toolbar panel and Library list background exports with **Cancel**, and **Retry** or dismiss once they end. To recover an eligible interrupted job, reopen the recording and export again with the same options.

- Offline, single-file WebCodecs exports from the export window or a Studio tab can resume, with or without blur. The checkpoint identity includes the recording content or immutable source revision, the tabs' real video, the video, blur and privacy settings, and the render plan. Background, private-site-revealed, online, separate-clip and MediaRecorder exports always start from scratch.
- A worker writes to origin-private storage, acknowledges one bounded write at a time, and commits the resume position only after the media bytes and fragment lengths are flushed. Recovery verifies every committed byte and fragment length against the authenticated checkpoint, rejects damaged output, and truncates only an uncommitted tail. MP4 fragments start with independent keyframes, normally every two seconds of changing footage; verified static footage may stretch a fragment to ten seconds. No full output-sized buffer is allocated.
- Learned blur terms are carried across the checkpoint in an authenticated encrypted capsule. A controlled capture or privacy failure or Cancel never publishes a partial file. Only **Stop and save** can request a deliberately shortened download of verified frames.
- An output may use up to 48 GiB of local spool storage and can fail sooner if the browser has insufficient space. To hand off a download, Offview streams the final MP4 or ZIP into a browser-managed Blob, then unlinks its OPFS output before requesting the download. This step can briefly need about one extra file's worth of disk space; it does not create an output-sized JS buffer. Re-export a shorter range or free local space if it fails.
- Delete removes the selected recording's owned OPFS directory, including unfinished output, and prevents an in-flight copy from publishing after deletion. It does not remove files already saved by the browser. Abandoned checkpoints are eligible for cleanup after 24 hours. Pre-schema staging that lacks recording ownership cannot resume and expires through the normal cleanup.

`node tests/e2e/export-resume.mjs` exercises renderer interruption and profile reopen in Chromium without and with blur, checks checkpoint privacy and recovery, then decodes the file with FFmpeg.
`node tests/e2e/export-resume-changes.mjs` checks in the extension that an export without blur goes on with the tab's real video, that another blur choice, hidden word, hidden site or a changed recording starts from the first frame, and that nothing is kept after the export ends, is cancelled or its recording is deleted.
`node tests/e2e/export-spool-storage.mjs` checks the unpacked extension's storage origin, interrupted-write truncation, concurrent-job exclusion, file expiry, queue limits, and 15 fps static-fragment output.
`node tests/e2e/export-delete.mjs` deletes an actively exporting recording, checks that staging disappears, and verifies that a prior download and another recording's staging are left alone.
