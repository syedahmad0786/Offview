// Agent video cuts from the agent page with Studio hidden, on a six-minute, three-tab agent task with
// background tabs, long waits and few actions (the shape of a real 6:20 task that exported 75 s):
//   - video.export&cut=full&zoom=false gives a six-minute file (within one frame) and says nothing was left out;
//   - video.export with no cut gives the walkthrough (Offview's cut): the waits while the pages load play
//     faster, under half a minute is left out (all but the last two minutes of the longest wait), and the result
//     says so and how to get every moment in real time.
// Usage: node tests/e2e/agent-video-cuts.mjs   (starts its own Xvfb + openbox, like the other agent video suites)
import { workerURL } from './worker-url.mjs';
import { CLOSING_HOLD_MS } from '../../extension/core/recording-end.js';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ffprobe, lumaScan, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { makeAgentTask } from '../fixtures/agent-task.mjs';
import { fmtTime } from '../../extension/core/format.js';

if (process.platform === 'win32') process.exit(0);
const id = 'agent-video-cuts';
const seconds = Number(process.env.ABX_CUT_SECONDS || 360);
const fps = 15;
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-video-cuts-'));
const extension = path.join(dir, 'extension');
const pageUrl = (f) => `chrome-extension://${EXTENSION_ID}/${f}`;
const wait = (page, fn, label, arg, ms) => poll(() => page.evaluate(fn, arg), label, ms);
let ctx;
try {
  await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
  ctx = await nativeBrowser(path.join(dir, 'profile'), extension, dir);
  await poll(async () => (await ctx.targets()).some((t) => t.url === workerURL), 'extension service worker');
  const settings = await ctx.page(pageUrl('settings.html#agent'));
  await wait(settings, () => !!document.querySelector('#agent-on'), 'agent consent toggle');
  await settings.evaluate(async (dump) => {
    const { importDump, openDB } = await import(chrome.runtime.getURL('db.js'));
    await importDump(await openDB(), dump);
    document.querySelector('label[for="agent-on"]').click();
  }, makeAgentTask({ seconds, id, start: Date.now() - seconds * 1000 - 60000 }));
  await wait(settings, async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' }))?.enabled === true, 'Agent control on');
  const work = await ctx.page('data:text/html,<title>Work</title>Work');
  await work.activate();

  const exportVideo = async (query) => {
    const downloads = ctx.downloads.length;
    const agent = await ctx.page(pageUrl(`agent.html?cmd=video.export&id=${id}&agent=aside${query}`));
    const res = await wait(agent, () => ['ok', 'error'].includes(document.body.dataset.state) && window.offviewResult, 'agent page result', undefined, 120000);
    assert.equal(res.ok, true, JSON.stringify(res));
    let r = res.result;
    const t0 = Date.now();
    while (r.status === 'rendering') {
      await new Promise((done) => setTimeout(done, 2000));
      const s = await agent.evaluate((args) => window.offview.call('video.status', args, 'aside'), { id, jobId: res.result.jobId });
      assert.equal(s.ok, true, JSON.stringify(s));
      r = s.result;
    }
    assert.equal(r.status, 'done', JSON.stringify(r));
    const item = await poll(() => ctx.downloads.length > downloads && ctx.downloads.at(-1), 'video download', 30000);
    assert.equal((await stat(item.file)).size, r.bytes);
    const f = ffprobe(item.file);
    assert.equal(f.nb_frames, r.frames);
    assert.deepEqual(lumaScan(item.file).blacks, []);
    await agent.close?.();
    return { r, f, ms: Date.now() - t0 };
  };

  const full = await exportVideo('&cut=full&zoom=false');
  assert.equal(full.r.cut, 'full', JSON.stringify(full.r));
  assert.equal(full.r.recordingMs, seconds * 1000);
  assert.equal(full.r.leftOutMs, 0);
  // the video goes on for the moment its last picture is held; the recording is no longer for it
  const played = seconds + CLOSING_HOLD_MS / 1000;
  assert.ok(Math.abs(full.f.nb_frames - played * fps) <= 1, `${full.f.nb_frames} frames for ${seconds} s`);
  assert.ok(Math.abs(full.f.duration * 1000 - played * 1000) <= 1000 / fps, `${full.f.duration} s for ${seconds} s`);
  assert.equal(full.r.videoMs, Math.round(full.r.frames * 1000 / fps));
  assert.match(full.r.lengthNote, /^Full recording: \d+:\d\d of video from \d+:\d\d of recording\. Nothing was left out\.$/);
  console.log(`agent full cut: ${full.f.nb_frames} frames, ${full.f.duration.toFixed(3)} s for a ${seconds} s recording (surface ${full.r.surface}, ${(full.ms / 1000).toFixed(0)} s to render); "${full.r.lengthNote}"`);

  const walk = await exportVideo('');
  assert.equal(walk.r.cut, 'walkthrough', JSON.stringify(walk.r));
  // the pages change through every wait: the waits play faster, and all that is left out is what a wait of over two
  // minutes has before its last two minutes and the seconds after the last action
  assert.ok(walk.r.leftOutMs < 40000 && walk.r.shortenedMs > 4.5 * 60000 && walk.r.videoMs < walk.r.recordingMs / 4, JSON.stringify(walk.r));
  assert.ok(Math.abs(walk.f.duration * 1000 - walk.r.videoMs) <= 1000 / fps, `${walk.f.duration} s vs videoMs ${walk.r.videoMs}`);
  assert.match(walk.r.lengthNote, /of waiting while pages changed plays faster, in \d+:\d\d\. 0:\d\d was left out by the walkthrough \(waiting where no page changed, all but the last two minutes of a longer wait, [^)]+\)\. Export again with cut "full" for every recorded moment in real time\.$/);
  // the note reads the lengths as Studio's length line does (whole seconds, rounded down)
  for (const r of [full.r, walk.r]) assert.ok(r.lengthNote.includes(`${fmtTime(r.videoMs)} of video from ${fmtTime(r.recordingMs)} of recording`), r.lengthNote);
  console.log(`agent walkthrough (default): ${walk.f.duration.toFixed(3)} s, recordingMs ${walk.r.recordingMs}, leftOutMs ${walk.r.leftOutMs}, shortenedMs ${walk.r.shortenedMs}; "${walk.r.lengthNote}"`);
  console.log('agent video cuts: OK');
} finally {
  await ctx?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
