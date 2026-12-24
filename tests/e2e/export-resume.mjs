import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { serve, openViewer, startExport, exportWindow, ffprobe } from './export-lib.mjs';
import { CLOSING_HOLD_MS } from '../../extension/core/recording-end.js';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-export-resume-'));
const json = path.join(work, 'session.json');
const start = 1765000000000;
const url = 'https://example.test/';
const sessionId = 'resume-fixture';
const colors = ['#eb2020', '#20eb20', '#2020eb'];
const nodes = {
  type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
    { type: 2, id: 3, tagName: 'body', attributes: { style: `background:${colors[0]}` }, childNodes: [
      { type: 2, id: 4, tagName: 'span', attributes: { 'data-name': '', style: 'position:absolute;left:0;top:0' },
        childNodes: [{ type: 3, id: 5, textContent: 'Neralza Nolan' }] },
      { type: 2, id: 6, tagName: 'span', attributes: { style: 'position:absolute;left:0;top:0;height:1px;background:white' }, childNodes: [] },
    ] },
  ] }],
};
const events = [
  { type: 4, timestamp: start, data: { href: url, width: 1280, height: 720 } },
  { type: 2, timestamp: start + 1, data: { node: nodes, initialOffset: { left: 0, top: 0 } } },
  ...colors.slice(1).map((color, i) => ({
    type: 3, timestamp: start + (i + 1) * 2050,
    data: { source: 0, texts: [], adds: [], removes: [], attributes: [{ id: 3, attributes: { style: `background:${color}` } }] },
  })),
  ...Array.from({ length: 194 }, (_, i) => ({
    type: 3, timestamp: start + 1 + Math.floor((i + 1) * 1000 / 30),
    data: { source: 0, texts: [], adds: [], removes: [], attributes: [
      { id: 6, attributes: { style: `position:absolute;left:0;top:0;height:1px;width:${i % 2 + 1}px;background:white` } },
    ] },
  })),
  { type: 3, timestamp: start + 6500, data: { source: 0, texts: [], adds: [], removes: [], attributes: [] } },
].sort((a, b) => a.timestamp - b.timestamp);
const dump = {
  format: 'afr-session', version: 2, session: { id: sessionId, name: 'Resume fixture', startedAt: start, endedAt: start + 6500 },
  tabs: [{ tabId: 1, url }], chunks: [{ tabId: 1, pageId: 'p1', t0: start, t1: start + 6500, events }],
  steps: [{ tabId: 1, ts: start + 500, kind: 'click', text: 'Fixture' }],
};
fs.writeFileSync(json, JSON.stringify(dump));
const { server, base } = await serve(json);
const launch = (profile) => chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, acceptDownloads: true, viewport: null,
  args: ['--auto-accept-this-tab-capture', '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'],
});
const options = { kind: 'video', speed: 1, fps: 30, skip: false, captions: false, trail: false, camera: false };
async function checkpoint(page) {
  return page.evaluate(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('video-exports-v1');
      for await (const [name, handle] of dir) {
        if (!name.endsWith('.json')) continue;
        const file = await handle.getFile();
        if (!file.size) continue;
        return JSON.parse(await file.text());
      }
    } catch (e) { if (e.name !== 'NotFoundError') throw e; }
    return null;
  });
}

for (const blur of [false, true]) {
  const profile = path.join(work, blur ? 'blur' : 'no-blur');
  let ctx;
  try {
    ctx = await launch(profile);
    let p = await openViewer(ctx, base);
    await startExport(p, { ...options, blur });
    const popup = await exportWindow(p);
    assert(popup, 'Expected a dedicated capture window');
    await popup.waitForFunction(() => document.body.textContent.includes('frame 60 of'), null, { timeout: 45000 });
    assert.equal(!!await p.evaluate(() => window.__abx.exportHost.job.unblurred), !blur);
    const saved = await checkpoint(p);
    assert.equal(saved?.next, 60, 'frame 60 must have been committed to OPFS before it was reported');
    assert(saved.bytes > 0);
    assert(!JSON.stringify(saved).includes('Neralza'), 'Learned identifying terms must not be stored in plaintext');
    assert(await p.evaluate(async (x) => {
      const { openPrivacyState } = await import('/extension/core/video-spool-privacy.js');
      const key = x.name.slice(0, 64);
      const identity = JSON.stringify([x.version, key, x.name, x.next, x.sequence, x.bytes, x.signature, x.digest]);
      return (await openPrivacyState(x.privacy, identity)).names.includes('Neralza Nolan');
    }, saved), 'Learned privacy state must survive the checkpoint');
    assert.equal(p.__abxDownload, null, 'An incomplete MP4 cannot have been offered for download');

    const cdp = await ctx.newCDPSession(popup);
    await Promise.race([popup.waitForEvent('crash'), cdp.send('Page.crash').catch(() => {})]);
    await ctx.close();
    ctx = await launch(profile);
    p = await openViewer(ctx, base);
    assert.deepEqual(await checkpoint(p), saved, 'The checkpoint must survive the interrupted renderer and browser relaunch');
    await startExport(p, { ...options, blur });
    const resumed = await exportWindow(p);
    await resumed.waitForFunction((frame) => window.__abxExportDiag?.resumedFrames === frame, saved.next, { timeout: 30000 });
    const detachedDownload = resumed.waitForEvent('download', { timeout: 120000 });
    detachedDownload.catch(() => {});
    await p.close();
    const download = await detachedDownload;
    await resumed.waitForFunction(() => document.getElementById('xwStatus')?.textContent.includes('The download was requested.'));
    const output = path.join(work, download.suggestedFilename());
    await download.saveAs(output);
    assert.equal(await checkpoint(resumed), null, 'Completing the file must retire its checkpoint');
    const media = ffprobe(output);
    assert.equal(media.codec, 'h264');
    assert.equal(media.nb_frames, await resumed.evaluate(() => window.__abxExportDiag.frames));
    const played = 6.5 + CLOSING_HOLD_MS / 1000; // the last change is held after the end
    assert.equal(media.nb_frames, played * 30);
    assert(Math.abs(media.duration - played) < 0.04, JSON.stringify(media));
    const sample = (s) => [...execFileSync('ffmpeg', [
      '-v', 'error', '-ss', String(s), '-i', output, '-frames:v', '1', '-vf', 'crop=2:2:960:540,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
    ])];
    for (const [i, s] of [1, 3, 5].entries()) {
      const rgb = sample(s);
      assert(rgb[i] > 170 && rgb.every((v, j) => i === j || v < 80), `${s}: wrong replay pixels ${rgb}`);
    }
    await resumed.close();
    p = await openViewer(ctx, base);
    await startExport(p, { ...options, blur });
    const failed = await exportWindow(p);
    await failed.waitForFunction(() => document.body.textContent.includes('frame 60 of'), null, { timeout: 45000 });
    assert.equal((await checkpoint(p))?.next, 60);
    await p.evaluate(() => window.__abx.exportHost.abort('source-track', 'The capture source stopped unexpectedly.'));
    await p.waitForFunction(() => window.__abxLastExport?.status === 'failed');
    assert.equal(p.__abxDownload, null, 'A capture failure after a checkpoint must not publish a partial file');
    assert.equal(await checkpoint(p), null, 'A controlled capture failure must discard its checkpoint');

    await startExport(p, { ...options, blur });
    const damaged = await exportWindow(p);
    await damaged.waitForFunction(() => window.__abxExportDiag?.checkpointFrame > 0, null, { polling: 50, timeout: 45000 });
    await damaged.close();
    await p.waitForFunction(() => window.__abxLastExport?.reason === 'window');
    const original = await checkpoint(p);
    assert(original?.digest);
    const sameLength = await p.evaluate(async (x) => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('video-exports-v1');
      const handle = await dir.getFileHandle(x.name);
      const original = await handle.getFile();
      const offset = x.bytes - 1;
      const byte = new Uint8Array(await original.slice(offset, offset + 1).arrayBuffer())[0];
      const stream = await handle.createWritable({ keepExistingData: true });
      await stream.write({ type: 'write', position: offset, data: Uint8Array.of(byte ^ 1) });
      await stream.close();
      return (await handle.getFile()).size === original.size;
    }, original);
    assert(sameLength);
    assert.deepEqual(await checkpoint(p), original, 'corrupt the actual clip without touching its valid checkpoint metadata');
    await startExport(p, { ...options, blur });
    await p.waitForFunction(() => window.__abxLastExport?.status, null, { timeout: 45000 });
    const rejected = await p.evaluate(() => ({ status: window.__abxLastExport.status, message: window.__abxLastExport.message }));
    assert.equal(rejected.status, 'failed', JSON.stringify(rejected));
    assert.match(rejected.message, /checkpoint is damaged/);
    assert.equal(p.__abxDownload, null, 'same-length corruption must not be downloaded');
    assert.equal(await checkpoint(p), null, 'corrupt committed fragments must be discarded');
    console.log(JSON.stringify({ blur, resumedFrames: saved.next, committedBytes: saved.bytes, viewerClosed: true, captureFailureDiscarded: true,
      sameLengthCorruptionRejected: true, ...media }));
  } finally {
    await ctx?.close();
  }
}
server.close();
fs.rmSync(work, { recursive: true, force: true });
