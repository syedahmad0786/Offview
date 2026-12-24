import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { startExport, exportWindow, finishExport, ffprobe, installExportWindowHook } from './export-lib.mjs';

const work = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-delete-export-'));
const extension = path.join(work, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), extension, { recursive: true });
installExportWindowHook(extension, owner => owner?.__abxTestPatch?.(window));
const start = 1765000000000;
const url = 'https://example.test/';
const end = start + 12_000;
const fixture = {
  format: 'afr-session', version: 2,
  session: { id: 'test-delete-owner', name: 'Download Fixture', startedAt: start, endedAt: end },
  tabs: [{ tabId: 1, url }],
  chunks: [{ tabId: 1, pageId: 'p1', t0: start, t1: end, events: [
    { type: 4, timestamp: start, data: { href: url, width: 1280, height: 720 } },
    { type: 2, timestamp: start + 1, data: { initialOffset: { top: 0, left: 0 }, node: { type: 0, id: 1, childNodes: [
      { type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
        { type: 2, id: 3, tagName: 'body', attributes: { style: 'background:#ab7559' }, childNodes: [
          { type: 2, id: 4, tagName: 'div', attributes: { style: 'width:100px;height:200px;background:#377aba' }, childNodes: [] },
        ] },
      ] },
    ] } } },
    ...Array.from({ length: 360 }, (_, i) => ({
      type: 3, timestamp: start + Math.round((i + 1) * 1000 / 30),
      data: { source: 0, texts: [], adds: [], removes: [], attributes: [
        { id: 4, attributes: { style: `width:${100 + i % 30}px;height:200px;background:#377aba` } },
      ] },
    })),
  ] }],
  steps: [{ tabId: 1, ts: start + 400, kind: 'click', target: 'Fixture', url }],
};
const options = { kind: 'video', fps: 30, speed: 1, skip: false, captions: false, trail: false, camera: false };
const ctx = await chromium.launchPersistentContext(path.join(work, 'profile'), {
  channel: 'chromium', headless: true, acceptDownloads: true, viewport: null,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
    '--auto-accept-this-tab-capture', '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'],
});
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const control = await ctx.newPage();
  await ctx.addInitScript(() => { window.__abxExportInStudio = true; });
  await control.goto(origin + 'settings.html');
  const [id, otherId] = await control.evaluate(async (dump) => {
    const { importDump, openDB } = await import('/db.js');
    const db = await openDB();
    try {
      return [await importDump(db, dump), await importDump(db, { ...dump, session: { ...dump.session, id: 'unrelated-fixture' } })];
    } finally { db.close(); }
  }, fixture);
  const files = (target) => control.evaluate(async (id) => {
    const { videoSpoolOwner, videoSpoolDirectory } = await import('/core/video-spool-files.js');
    const owner = await videoSpoolOwner(id);
    let dir;
    try { dir = await videoSpoolDirectory(owner); }
    catch (e) { if (e.name === 'NotFoundError') return { owner: owner.dir, entries: null }; throw e; }
    const entries = [];
    for await (const [name] of dir) entries.push(name);
    return { owner: owner.dir, entries: entries.sort() };
  }, target);
  const previousOwner = await control.evaluate(async (id) => {
    const { get, openDB } = await import('/db.js');
    const { videoSpoolOwner } = await import('/core/video-spool-files.js');
    const db = await openDB();
    try { return await videoSpoolOwner(id, await get(db, 'sessions', id)); }
    finally { db.close(); }
  }, id);
  await control.evaluate(async (id) => {
    const { openVideoSpool } = await import('/core/video-spool.js');
    const { videoSpoolOwner } = await import('/core/video-spool-files.js');
    const spool = await openVideoSpool(null, 100, { owner: await videoSpoolOwner(id) });
    await spool.append(Uint8Array.of(5).buffer);
    spool.close();
  }, otherId);
  const other = await files(otherId);

  const viewer = await ctx.newPage();
  await viewer.goto(origin + 'viewer.html?session=' + encodeURIComponent(id));
  await viewer.waitForFunction(() => window.__abx?.stage);
  const doneStart = await startExport(viewer, { ...options, speed: 4, range: { from: 0, to: 0.5 } });
  const downloaded = await finishExport(viewer, work, doneStart, { timeoutMs: 45000 });
  assert.equal(downloaded.info?.status, 'done', JSON.stringify(downloaded.info));
  assert(downloaded.file);
  const decoded = ffprobe(downloaded.file);
  assert(decoded.nb_frames > 0);
  const published = await files(id);
  assert.match(published.owner, /^recording-[a-f0-9]{64}$/);
  assert(!published.owner.includes(id));
  assert.deepEqual(published.entries, [], 'the MP4 download must already be independent of all OPFS staging');
  assert(Number.isFinite(downloaded.info.diag.detachMs));

  const zipStart = await startExport(viewer, { ...options, speed: 4, range: { from: 0, to: 0.5 }, separate: true });
  const archive = await finishExport(viewer, work, zipStart, { timeoutMs: 45000 });
  assert.equal(archive.info?.status, 'done', JSON.stringify(archive.info));
  assert.equal(archive.info.clips, 1);
  assert(archive.file.endsWith('.zip'));
  assert.deepEqual((await files(id)).entries, [], 'the ZIP download must not retain its backing clip in OPFS');

  await startExport(viewer, options);
  const active = await exportWindow(viewer);
  await active.waitForFunction(() => window.__abxExportDiag?.checkpointFrame > 0, null, { polling: 50, timeout: 45000 });
  const staged = await files(id);
  assert(staged.entries.some((name) => name.endsWith('.json')), 'expected a real active checkpoint before Delete');
  assert(staged.entries.some((name) => name.endsWith('.lengths')), 'expected a real digest ledger before Delete');
  assert.equal(viewer.__abxDownload, null);
  const unexpected = [];
  active.on('download', (download) => unexpected.push(download.suggestedFilename()));
  const deletion = await control.evaluate((sessionId) => chrome.runtime.sendMessage({ cmd: 'session.delete', id: sessionId }), id);
  assert.equal(deletion.error, undefined, JSON.stringify(deletion));
  await viewer.waitForFunction(() => window.__abxLastExport?.status === 'failed', null, { timeout: 30000 });
  assert.equal(viewer.__abxDownload, null);
  assert.deepEqual(unexpected, []);
  assert.equal((await files(id)).entries, null, 'Delete must remove the entire owner directory');
  assert.deepEqual(await files(otherId), other, 'Delete must not purge a different recording');
  assert.deepEqual(ffprobe(downloaded.file), decoded, 'Delete must not alter Chrome’s user-facing download');
  const zipClip = path.join(work, 'unzipped.mp4');
  await fs.writeFile(zipClip, execFileSync('unzip', ['-p', archive.file, 'scene-001.mp4']));
  const zipDecoded = ffprobe(zipClip);
  assert.equal(zipDecoded.nb_frames, decoded.nb_frames, 'a saved scene ZIP must still decode after the owner directory is purged');
  const stale = await control.evaluate(async (id) => {
    const { openVideoSpool } = await import('/core/video-spool.js');
    const { videoSpoolOwner } = await import('/core/video-spool-files.js');
    const owner = await videoSpoolOwner(id);
    return openVideoSpool(null, 100, { owner }).then(() => null, (e) => e.name);
  }, id);
  assert.equal(stale, 'NotFoundError', 'a queued or stale exporter cannot recreate staging for a deleted source');
  const replaced = await control.evaluate(async ({ owner, dump }) => {
    const { importDump, openDB } = await import('/db.js');
    const { openVideoSpool } = await import('/core/video-spool.js');
    const db = await openDB();
    let id;
    try { id = await importDump(db, dump); } finally { db.close(); }
    const result = await openVideoSpool(null, 100, { owner }).then(() => null, (e) => e.name);
    return { id, result };
  }, { owner: previousOwner, dump: fixture });
  assert.equal(replaced.id, id, 'fixture must exercise exact ID reuse');
  assert.equal(replaced.result, 'NotFoundError', 'a replacement with the same recording ID must not authorize an old export');
  const pausedViewer = await ctx.newPage();
  await pausedViewer.goto(origin + 'viewer.html?session=' + encodeURIComponent(id));
  await pausedViewer.waitForFunction(() => window.__abx?.stage);
  await pausedViewer.evaluate(() => {
    window.__abxTestPatch = (popup) => {
      const original = popup.Response.prototype.blob;
      popup.Response.prototype.blob = async function () {
        const detached = await original.call(this);
        if (this.headers.get('content-type') === 'video/mp4') {
          await new Promise((resolve) => { popup.__continueCopy = resolve; });
        }
        return detached;
      };
    };
  });
  await startExport(pausedViewer, { ...options, speed: 4, range: { from: 0, to: 0.5 } });
  const copying = await exportWindow(pausedViewer);
  await copying.waitForFunction(() => typeof window.__continueCopy === 'function', null, { timeout: 30000 });
  const copyingFiles = (await files(id)).entries;
  assert(copyingFiles.some((file) => file.endsWith('.video')) && !copyingFiles.some((file) => file.endsWith('.json')),
    'Delete race must occur after MP4 finalization and detachment but before publication');
  assert.equal(pausedViewer.__abxDownload, null);
  const duringCopy = await control.evaluate((sessionId) => chrome.runtime.sendMessage({ cmd: 'session.delete', id: sessionId }), id);
  assert.equal(duringCopy.error, undefined, JSON.stringify(duringCopy));
  assert.equal((await files(id)).entries, null);
  await copying.evaluate(() => window.__continueCopy());
  await pausedViewer.waitForFunction(() => window.__abxLastExport?.status === 'failed', null, { timeout: 30000 });
  assert.equal(pausedViewer.__abxDownload, null, 'Delete before handing off the detached output must win');
  assert.match(await pausedViewer.evaluate(() => window.__abxLastExport.message), /recording changed or was deleted/);
  console.log(JSON.stringify({ activeDeletePurgedStaging: true, copyDeleteBlockedDownload: true, publishedDownloadsPreserved: true,
    otherRecordingPreserved: true, staleWriterRejected: stale, sameIdReplacementRejected: replaced.result, decoded, zipDecoded }));
} finally {
  await ctx.close();
  await fs.rm(work, { recursive: true, force: true });
}
