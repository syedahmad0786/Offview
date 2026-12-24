// Autopilot export end to end: an agent page starts a keyed recording with
// autopilot { exportVideo, exportSop }, works, stops, and then sends no further command. Once the recording is final the
// worker exports it by itself: exactly one protected MP4 download and a verified redacted SOP (on-demand delivery:
// autoExport.sop is done with the SHA-256 of what recording.sop returns). A second worker start (service worker stopped)
// does not export again, and a recording started without the option exports nothing.
// A start that never holds a tab ends as no_tabs at two minutes (not as idle at one) and exports nothing;
// a one-tab recording nobody acted in is held for 3 s of video.
// Usage: node tests/e2e/autopilot-export.mjs   (starts its own Xvfb + openbox)
import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ffprobe, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { holdIn } from './held-tabs.mjs';

if (process.platform === 'win32') process.exit(0);
const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-autopilot-'));
const extension = path.join(dir, 'extension');
const pageUrl = (f) => `chrome-extension://${EXTENSION_ID}/${f}`;
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Autopilot ${req.url}</title><body style="margin:0;font:28px sans-serif;background:#f4eee0">
    <h1 style="background:#3b139d;color:white;padding:20px">Task page ${req.url}</h1>
    <button id="go" style="font-size:28px" onclick="document.getElementById('out').textContent='Done ${req.url}'">Approve</button>
    <p id="out">Waiting</p><div style="height:300px;background:#ec5a09"></div>
    ${req.url.startsWith('/tick') ? '<script>let n = 0; setInterval(() => { document.getElementById("out").textContent = "Tide reading " + (++n); }, 400);</script>' : ''}</body>`);
});
let ctx;
const log = (...a) => console.log(...a);
try {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
  ctx = await nativeBrowser(path.join(dir, 'profile'), extension, dir, { allowLoopback: true });
  await poll(async () => (await ctx.targets()).some((t) => t.url === workerURL), 'extension service worker');
  let settings = await ctx.page(pageUrl('settings.html#agent'));
  await poll(() => settings.evaluate(() => !!document.querySelector('#agent-on')), 'agent consent toggle');
  await settings.evaluate(() => document.querySelector('label[for="agent-on"]').click());
  const consent = await poll(() => settings.evaluate(async () => { const c = await chrome.runtime.sendMessage({ cmd: 'agent.consent' }); return c?.enabled && c; }), 'Agent control on');
  assert.equal(consent.autoExportVideo, false, 'auto-export video is off by default');
  assert.equal(consent.autoExportSop, false, 'auto-export SOP is off by default');

  const tabId = (url) => poll(() => settings.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url), 'tab ' + url);
  const work = { a: await ctx.page(base + '/a'), b: await ctx.page(base + '/b') };
  for (const k of ['a', 'b']) await poll(() => work[k].evaluate(() => document.readyState === 'complete' && !!document.getElementById('go')), 'work page ' + k);
  const ids = { a: await tabId(base + '/a'), b: await tabId(base + '/b') };
  const agent = async (query) => {
    const page = await ctx.page(pageUrl('agent.html?' + query));
    const res = await poll(() => page.evaluate(() => ['ok', 'error'].includes(document.body.dataset.state) && window.offviewResult), 'agent ' + query, 30000);
    await page.cdp.send('Page.close').catch(() => {});
    return res;
  };
  // A start that never holds a tab, with a one-minute idle stop and both exports
  // asked for. It runs beside everything below on the real clocks and is read at the end.
  const startBare = await agent(`cmd=start&key=bare&agent=aside&autopilot=${encodeURIComponent(JSON.stringify({ idleMinutes: 1, exportVideo: true, exportSop: true }))}`);
  assert.equal(startBare.ok, true, JSON.stringify(startBare));
  const autopilot = encodeURIComponent(JSON.stringify({ exportVideo: true, exportSop: true }));
  const startA = await agent(`cmd=start&key=auto-a&agent=aside&autopilot=${autopilot}`);
  assert.equal(startA.ok, true, JSON.stringify(startA));
  await holdIn(ctx, 'auto-a', ids.a);
  const startB = await agent(`cmd=start&key=plain-b&agent=aside`);
  assert.equal(startB.ok, true, JSON.stringify(startB));
  await holdIn(ctx, 'plain-b', ids.b);
  const sid = { a: startA.result.sessionId, b: startB.result.sessionId };
  for (const k of ['a', 'b']) {
    await work[k].activate();
    await delay(1200);
    await poll(() => work[k].evaluate(() => !!document.getElementById('go')), 'work page ' + k);
    await work[k].evaluate(() => document.getElementById('go').click());
    await delay(1500);
  }
  assert.equal((await agent('cmd=mark&key=auto-a&agent=aside&label=agent%3A%20approved')).ok, true);
  const stopA = await agent('cmd=stop&key=auto-a&agent=aside');
  const stopB = await agent('cmd=stop&key=plain-b&agent=aside');
  assert.equal(stopA.ok && stopB.ok, true, JSON.stringify([stopA, stopB]));
  const stoppedAt = Date.now();
  log('stopped both recordings; no further command is sent');

  const record = (id) => settings.evaluate(async (sid) => {
    const { openDB, get } = await import(chrome.runtime.getURL('db.js'));
    const db = await openDB();
    try { const s = await get(db, 'sessions', sid); return s && { autopilot: s.autopilot || null, autoExport: s.autoExport || null, startedAt: s.startedAt, endedAt: s.endedAt, sourceRevision: !!s.sourceRevision, stopReason: s.stopReason || null, tabCount: s.tabCount }; } finally { db.close(); }
  }, id);
  const a = await poll(async () => { const r = await record(sid.a); return r?.autoExport?.video?.state === 'done' && r.autoExport.sop?.state === 'done' && r; }, 'autopilot exports done', 180000);
  log(`autopilot exports done ${Math.round((Date.now() - stoppedAt) / 1000)} s after stop`);
  const item = await poll(() => ctx.downloads[0], 'the video download', 20000);
  assert.equal(ctx.downloadStarts.length, 1, 'exactly one download');
  assert.match(item.suggestedFilename, /\.(mp4)$/i, item.suggestedFilename);
  assert.equal((await stat(item.file)).size, a.autoExport.video.bytes);
  assert.equal(ffprobe(item.file).nb_frames, a.autoExport.video.frames);
  assert.equal(a.autoExport.video.attempt, 1);
  assert.equal(a.autoExport.sop.delivery, 'recording.sop');
  const sop = await agent(`cmd=recording.sop&key=auto-a&agent=aside&id=${sid.a}`);
  assert.equal(sop.ok, true, JSON.stringify(sop));
  assert.equal(createHash('sha256').update(sop.result.markdown).digest('hex'), a.autoExport.sop.sha256, 'the verified SOP is what recording.sop returns');
  assert.match(sop.result.markdown, /agent: approved/);
  const got = await agent(`cmd=recording.get&key=auto-a&agent=aside&id=${sid.a}&steps=false`);
  assert.equal(got.result.recording.autoExport.video.state, 'done');
  assert.ok(!JSON.stringify(got).includes('jobId'));
  log(`video: ${item.suggestedFilename}, ${a.autoExport.video.frames} frames, ${a.autoExport.video.bytes} bytes; SOP sha256 ${a.autoExport.sop.sha256.slice(0, 12)}…`);

  const b = await record(sid.b);
  assert.equal(b.autoExport, null, 'a recording without the option exports nothing: ' + JSON.stringify(b));
  assert.ok(!b.autopilot?.exportVideo && !b.autopilot?.exportSop, JSON.stringify(b.autopilot));
  assert.ok(b.sourceRevision, 'the plain recording is final too (its finalization ran)');

  // a second worker start: stop the service worker (DevTools ServiceWorker.stopAllWorkers), wake it with a message,
  // let its start run resumeAutoExports, and wait past an alarm period
  const before = await ctx.target(workerURL);
  await before.evaluate(() => { globalThis.__abxFirstWorker = true; });
  before.cdp.close();
  await settings.cdp.send('ServiceWorker.enable');
  await settings.cdp.send('ServiceWorker.stopAllWorkers');
  await poll(async () => !(await ctx.targets()).some((t) => t.id === before.id), 'first worker stopped', 15000);
  await poll(() => settings.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' }))?.enabled === true), 'restarted service worker');
  const worker = await ctx.target(workerURL);
  assert.equal(await worker.evaluate(() => globalThis.__abxFirstWorker === true), false, 'a new worker instance started');
  await delay(75000);
  assert.equal(ctx.downloadStarts.length, 1, 'no second download after the worker restarted');
  const after = await record(sid.a);
  assert.deepEqual(after.autoExport, a.autoExport, 'the finished auto-export record is unchanged');
  assert.equal((await record(sid.b)).autoExport, null, 'the plain recording still exported nothing');
  log('worker restart: no second download, records unchanged; plain recording exported nothing');

  // Seen live: a one-tab recording nobody interacted with could not be exported at all (no tab counted as
  // acted, so the default cut was empty and the failure blamed Studio). Its captured page is the video.
  const quiet = await ctx.page(base + '/c');
  await poll(() => quiet.evaluate(() => document.readyState === 'complete' && !!document.getElementById('go')), 'quiet page');
  const quietId = await tabId(base + '/c');
  const startC = await agent(`cmd=start&key=quiet-c&agent=aside&autopilot=${encodeURIComponent(JSON.stringify({ exportVideo: true }))}`);
  assert.equal(startC.ok, true, JSON.stringify(startC));
  await holdIn(ctx, 'quiet-c', quietId);
  await delay(4000);
  const stopC = await agent('cmd=stop&key=quiet-c&agent=aside');
  assert.equal(stopC.ok, true, JSON.stringify(stopC));
  const c = await poll(async () => { const r = await record(startC.result.sessionId); return ['done', 'failed', 'needs_person', 'skipped'].includes(r?.autoExport?.video?.state) && r; }, 'the untouched recording\'s video', 180000);
  assert.equal(c.autoExport.video.state, 'done', 'a recording nobody interacted with still has a video: ' + JSON.stringify(c.autoExport.video));
  assert.ok(c.autoExport.video.frames > 0 && c.autoExport.video.bytes > 0, JSON.stringify(c.autoExport.video));
  const second = await poll(() => ctx.downloads[1], 'the second video download', 20000);
  assert.equal(ctx.downloadStarts.length, 2, 'one download for it');
  assert.equal(ffprobe(second.file).nb_frames, c.autoExport.video.frames);
  log(`untouched one-tab recording: video done, ${c.autoExport.video.frames} frames, ${c.autoExport.video.bytes} bytes`);

  // A one-tab recording of 12 s that nobody acted in (the page itself keeps changing, as a live page does).
  // Idle skipping kept only its first 1.5 s; the lane is now held for 3 s of video, and the other 9 s stay out.
  const read = await ctx.page(base + '/tick');
  await poll(() => read.evaluate(() => document.readyState === 'complete' && !!document.getElementById('go')), 'read page');
  const readId = await tabId(base + '/tick');
  const startD = await agent(`cmd=start&key=read-d&agent=aside&autopilot=${encodeURIComponent(JSON.stringify({ exportVideo: true }))}`);
  assert.equal(startD.ok, true, JSON.stringify(startD));
  await holdIn(ctx, 'read-d', readId);
  await delay(12000);
  assert.equal((await agent('cmd=stop&key=read-d&agent=aside')).ok, true);
  const d = await poll(async () => { const r = await record(startD.result.sessionId); return ['done', 'failed', 'needs_person', 'skipped'].includes(r?.autoExport?.video?.state) && r; }, 'the read-only recording\'s video', 180000);
  assert.equal(d.autoExport.video.state, 'done', JSON.stringify(d.autoExport.video));
  const third = await poll(() => ctx.downloads[2], 'the third video download', 20000);
  const probe = ffprobe(third.file);
  assert.equal(probe.nb_frames, d.autoExport.video.frames);
  assert.equal(d.autoExport.video.frames, 45, 'the lane is held for 3 s at 15 fps, not 1.5 s and not the 12 s it ran: ' + JSON.stringify(d.autoExport.video));
  assert.ok(Math.abs(d.autoExport.video.timelineDurationMs - 3000) < 100, JSON.stringify(d.autoExport.video));
  if (process.env.ABX_KEEP_VIDEO) await cp(third.file, process.env.ABX_KEEP_VIDEO);
  log(`read-only one-tab recording of ${Math.round((d.endedAt - d.startedAt) / 1000)} s: video ${d.autoExport.video.frames} frames, ${d.autoExport.video.timelineDurationMs} ms, ${d.autoExport.video.bytes} bytes`);

  // The start that never held a tab. It ended itself at two minutes for that reason (the one-minute idle
  // stop does not run before the first tab), and neither export was made.
  const bare = await poll(async () => { const r = await record(startBare.result.sessionId); return r?.endedAt && r.autoExport && ['sop', 'video'].every((k) => ['done', 'failed', 'needs_person', 'skipped'].includes(r.autoExport[k]?.state)) && r; }, 'the tabless recording to end', 200000);
  const ranMs = bare.endedAt - bare.startedAt;
  assert.equal(bare.stopReason, 'no_tabs', `ended after ${ranMs} ms: ` + JSON.stringify(bare));
  assert.ok(ranMs >= 119000 && ranMs < 140000, 'at two minutes, not at the idle minute: ' + ranMs);
  assert.equal(bare.tabCount, 0);
  assert.deepEqual([bare.autoExport.sop.state, bare.autoExport.sop.code, bare.autoExport.video.state, bare.autoExport.video.code], ['skipped', 'no_tabs', 'skipped', 'no_tabs'], JSON.stringify(bare.autoExport));
  assert.equal(bare.autoExport.sop.bytes, undefined, 'no SOP was built');
  const stBare = await agent('cmd=status&key=bare&agent=aside');
  assert.equal(stBare.result?.stopped?.reason, 'no_tabs', JSON.stringify(stBare));
  await delay(3000);
  assert.equal(ctx.downloadStarts.length, 3, 'no download for it: the three videos above are all there is');
  log(`tabless recording: ended after ${(ranMs / 1000).toFixed(1)} s with no_tabs; SOP and video skipped (no_tabs); no download`);
  log('autopilot export: all checks passed');
} finally {
  await ctx?.close();
  server.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
