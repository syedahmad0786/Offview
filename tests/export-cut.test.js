import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSession } from '../extension/core/session.js';
import { actedTabIds, buildScenePlan, videoActivity, videoRangeStart } from '../extension/core/export-scenes.js';
import { checkCutSummary, cutFromPrefs, cutNote, cutRange, cutSummary, videoChoices, withCut } from '../extension/core/export-cut.js';
import { normalizeAutopilot } from '../extension/core/active-sessions.js';
import { BY_NAME, coerceArgs, validateRequest } from '../extension/agent/protocol.js';
import { makeAgentTask } from './fixtures/agent-task.mjs';

// The default video job as Studio and the agent export build it (viewer-export.js defaultVideoJob/startAgentVideo).
function planFor(model, { cut, fps = 15, speed = 1, layout = 'director', hidden = [] }) {
  const activity = videoActivity(model);
  const tabIds = actedTabIds(model, hidden, activity);
  const range = cutRange(model, cut, videoRangeStart(model, new Set(tabIds), activity));
  const job = withCut({ range, tabIds, fps, speed, layout, notes: true, titleCard: false, includeFailed: false }, cut);
  const plan = buildScenePlan(model, job);
  return { plan, range, tabIds, summary: cutSummary(plan, range, { cut, fps, speed }) };
}

test('reproduction: a six-minute three-tab agent task; the walkthrough keeps the waits while pages load, faster, and the full cut keeps all six minutes', () => {
  const model = buildSession(makeAgentTask());
  assert.equal(model.end - model.start, 360000);
  const walk = planFor(model, { cut: 'walkthrough' });
  // before: about 2.2 s around each of the 6 actions and every wait dropped (20.6 s). Now the background tabs keep
  // changing through the waits, so every wait is kept, fast-forward, and nothing is left out.
  assert.ok(walk.summary.videoMs > 45000 && walk.summary.videoMs < 60000, `walkthrough is ${walk.summary.videoMs} ms`);
  assert.equal(walk.summary.leftOutMs, 0);
  assert.ok(walk.summary.shortenedMs > 5 * 60000, JSON.stringify(walk.summary));
  const spans = walk.plan.scenes.flatMap((s) => s.spans);
  // each frame shows its time and the step after it: the next span starts where the last frame's step ends
  const until = (x) => x.from + x.frames * walk.plan.dt * (x.rate || 1);
  for (let i = 1; i < spans.length; i++) assert.ok(Math.abs(spans[i].from - until(spans[i - 1])) < 1e-6, 'the walkthrough covers its range with no gap at ' + i);
  for (const s of spans.filter((x) => x.rate)) {
    const out = s.frames * walk.plan.dt;
    assert.ok(out >= 2000 - walk.plan.dt && out <= 6000 + walk.plan.dt, 'each wait plays in 2 to 6 s: ' + out);
    assert.ok(Math.abs(s.from + s.frames * walk.plan.dt * s.rate - s.to) <= walk.plan.dt * s.rate, 'a fast span\'s frames step its rate');
  }
  assert.match(cutNote(walk.summary), /^Walkthrough: 0:5\d of video from 5:52 of recording\. 5:32 of waiting while pages changed plays faster, in 0:3\d\. Nothing was left out\. Export again with cut "full"/);
  const full = planFor(model, { cut: 'full' });
  assert.deepEqual(full.range, { from: model.start, to: model.end });
  assert.equal(full.summary.videoMs, 360000);
  assert.equal(full.summary.leftOutMs, 0);
  assert.equal(cutNote(full.summary), 'Full recording: 6:00 of video from 6:00 of recording. Nothing was left out.');
});

test('full recording of an N-second recording yields N seconds within one frame, with hidden tabs and long idle spans', () => {
  for (const seconds of [37, 360, 600]) {
    const plan = { 1: { start: 0, clicks: [3], every: 7 }, 2: { start: 5, clicks: [Math.floor(seconds / 2)], every: 2 }, 3: { start: 9, clicks: [seconds - 4], every: 11 } };
    const model = buildSession(makeAgentTask({ seconds, plan }));
    for (const fps of [15, 30]) for (const layout of ['director', 'grid']) for (const hidden of [[], [3]]) {
      const { plan: p, tabIds, summary } = planFor(model, { cut: 'full', fps, layout, hidden });
      assert.deepEqual(tabIds, hidden.length ? [1, 2] : [1, 2, 3]);
      const outMs = p.frames * 1000 / fps;
      assert.ok(Math.abs(outMs - seconds * 1000) <= 1000 / fps, `${seconds} s, ${fps} fps, ${layout}, hidden ${hidden}: ${outMs} ms`);
      assert.equal(summary.leftOutMs, 0);
      // every recorded moment, in order, with no gap: the spans tile the recording
      const spans = p.scenes.flatMap((s) => s.spans);
      assert.equal(spans[0].from, model.start);
      for (let i = 1; i < spans.length; i++) assert.ok(Math.abs(spans[i].from - spans[i - 1].to) < 1e-6, 'spans are contiguous');
    }
  }
});

test('pages that failed to load are counted once, as failed, in both cuts', () => {
  const model = buildSession(makeAgentTask({ seconds: 60, plan: { 1: { start: 0, clicks: [5, 50], every: 2 } } }));
  model.tabs[0].failed = [{ t0: model.start + 20000, t1: model.start + 30000 }];
  for (const cut of ['full', 'walkthrough']) {
    const { summary } = planFor(model, { cut });
    assert.equal(summary.leftOutMs, summary.skippedMs + summary.failedMs);
    assert.ok(summary.leftOutMs <= summary.sourceMs);
    // full: the failed 10 s is the only time left out, said as failed (the walkthrough skips that wait anyway)
    if (cut === 'full') assert.ok(summary.skippedMs === 0 && Math.abs(summary.failedMs - 10000) <= 1000 / 15, JSON.stringify(summary));
  }
});

test('the walkthrough leaves out a wait where no page changes, and says so', () => {
  // tab 1 only, its page goes still from 20 s to 140 s (no change at all), then one more click
  const model = buildSession(makeAgentTask({ seconds: 150, plan: { 1: { start: 0, clicks: [5, 145], every: 200 } } }));
  const { summary, plan } = planFor(model, { cut: 'walkthrough' });
  assert.equal(summary.shortenedMs, 0);
  assert.ok(summary.skippedMs > 130000, JSON.stringify(summary));
  assert.equal(plan.scenes.flatMap((s) => s.spans).some((s) => s.rate), false);
  assert.match(cutNote(summary), /of waiting was left out by the walkthrough cut \(time where no page changed, all but the last two minutes of a longer wait, and waits past the walkthrough's 1:30 of fast-forward\)\. Export again with cut "full"/);
});

test('a wait longer than two minutes keeps its last two minutes at 20x; the rest is left out and said', () => {
  const model = buildSession(makeAgentTask({ seconds: 1800, plan: { 1: { start: 0, clicks: [5, 1790], every: 4 } } }));
  const { summary, plan } = planFor(model, { cut: 'walkthrough' });
  const fast = plan.scenes.flatMap((s) => s.spans).filter((s) => s.rate);
  assert.ok(fast.length >= 1 && fast.every((s) => s.rate <= 20), JSON.stringify(fast.map((s) => s.rate)));
  assert.ok(summary.shortenedMs >= 120000 && summary.shortenedMs < 140000, JSON.stringify(summary));
  assert.ok(summary.skippedMs > 1000000 && summary.leftOutMs === summary.skippedMs, JSON.stringify(summary));
  assert.ok(summary.videoMs < 20000, JSON.stringify(summary));
  assert.match(cutNote(summary), /2:\d\d of waiting while pages changed plays faster, in 0:0\d\. \d+:\d\d of waiting was left out by the walkthrough cut \(/);
});

test('all waits share 1:30 of fast-forward: a long recording with a wait every minute stays a walkthrough', () => {
  // an hour, one click a minute, the page changing all the time: 59 waits of a minute, each 6 s on its own (5:54)
  const clicks = Array.from({ length: 60 }, (_, k) => 5 + k * 60);
  const model = buildSession(makeAgentTask({ seconds: 3600, plan: { 1: { start: 0, clicks, every: 4 } } }));
  const { summary, plan } = planFor(model, { cut: 'walkthrough' });
  const fast = plan.scenes.flatMap((s) => s.spans).filter((s) => s.rate);
  assert.ok(fast.length >= 55, 'the waits are kept: ' + fast.length);
  assert.ok(summary.shortenedToMs <= 90000 + 2 * fast.length * plan.dt, JSON.stringify(summary));
  assert.ok(fast.every((s) => s.rate <= 20 && s.frames * plan.dt >= 1000 - plan.dt), 'each kept wait plays at most 20x, for at least 1 s');
  assert.ok(summary.videoMs < 5 * 60000, JSON.stringify(summary));
  // two hours of the same: 1.5 s waits would be under 1 s each, so they are left out, as before, and said
  const long = buildSession(makeAgentTask({ seconds: 7200, plan: { 1: { start: 0, clicks: Array.from({ length: 120 }, (_, k) => 5 + k * 60), every: 4 } } }));
  const l = planFor(long, { cut: 'walkthrough' });
  assert.equal(l.summary.shortenedMs, 0);
  assert.ok(l.summary.skippedMs > 6000000, JSON.stringify(l.summary));
  assert.match(cutNote(l.summary), /waits past the walkthrough's 1:30 of fast-forward/);
});

test('title and note cards: the video is longer than the recording by their length, and both the line and the note say so', async () => {
  const { lengthLine } = await import('../extension/core/export-length.js');
  const model = buildSession(makeAgentTask());
  const activity = videoActivity(model);
  const tabIds = actedTabIds(model, [], activity);
  const range = cutRange(model, 'full', 0);
  const job = withCut({ range, tabIds, fps: 15, speed: 1, layout: 'director', notes: false, titleCard: true, includeFailed: false }, 'full');
  const plan = buildScenePlan(model, job);
  const summary = cutSummary(plan, range, { cut: 'full', fps: 15, speed: 1 });
  const cards = plan.scenes.reduce((n, sc) => n + sc.cardFrames, 0);
  assert.ok(cards > 0 && summary.cardsMs === Math.round(cards * 1000 / 15), JSON.stringify(summary));
  assert.ok(Math.abs(summary.videoMs - (summary.sourceMs + summary.cardsMs)) <= 1000 / 15, 'the extra video is the cards: ' + JSON.stringify(summary));
  const s = { cut: 'full', sourceMs: 126900, videoMs: 130330, leftOutMs: 0, skippedMs: 0, failedMs: 0, shortenedMs: 0, shortenedToMs: 0, cardsMs: 3430, speed: 1 };
  assert.deepEqual(lengthLine(s, 'full'), { arrow: '2:06 → 2:10', detail: 'Every recorded moment, start to end; 0:03 of title and note cards added' });
  assert.equal(cutNote(s), 'Full recording: 2:10 of video from 2:06 of recording. Nothing was left out. The video adds 0:03 of title and note cards.');
});

test('Studio\'s length line and the agent note read one export the same (whole seconds, rounded down)', async () => {
  const { lengthLine } = await import('../extension/core/export-length.js');
  const s = { cut: 'walkthrough', sourceMs: 126900, videoMs: 18900, leftOutMs: 111492, skippedMs: 111492, failedMs: 0, shortenedMs: 0, shortenedToMs: 0, cardsMs: 0, speed: 1 };
  assert.equal(lengthLine(s, 'walkthrough').arrow, '2:06 → 0:18');
  assert.match(cutNote(s), /^Walkthrough: 0:18 of video from 2:06 of recording\. 1:51 of waiting was left out/);
});

test('a speed other than 1x applies to both cuts and is said', () => {
  const model = buildSession(makeAgentTask());
  const { summary } = planFor(model, { cut: 'full', speed: 2 });
  assert.ok(Math.abs(summary.videoMs - 180000) <= 1000 / 15);
  assert.match(cutNote(summary), /Played at 2x\./);
});

test('cut helpers: old preferences, job fields, and values that cross a message boundary', () => {
  assert.equal(cutFromPrefs(undefined), 'walkthrough');
  assert.equal(cutFromPrefs({ skip: true }), 'walkthrough');
  assert.equal(cutFromPrefs({ skip: false }), 'full', '"Skip idle" off from before cuts asked for every moment');
  assert.equal(cutFromPrefs({ cut: 'full', skip: true }), 'full');
  assert.deepEqual(withCut({ speed: 2, skip: true }, 'full'), { speed: 2, skip: false, cut: 'full' });
  assert.deepEqual(withCut({ skip: false }, 'bogus'), { skip: true, cut: 'walkthrough' });
  assert.deepEqual(videoChoices({ cut: 'full', zoom: false, extra: 1 }), { cut: 'full', zoom: false });
  assert.deepEqual(videoChoices({ cut: 'everything', zoom: 'no' }), {});
  assert.deepEqual(videoChoices(null), {});
  const ok = { cut: 'walkthrough', sourceMs: 1000, videoMs: 400, leftOutMs: 600, skippedMs: 500, failedMs: 100, shortenedMs: 300, shortenedToMs: 50, cardsMs: 0, speed: 1 };
  assert.deepEqual(checkCutSummary(ok), ok);
  for (const bad of [{ ...ok, cut: 'x' }, { ...ok, shortenedToMs: 500 }, { ...ok, cardsMs: 500 }, { ...ok, cardsMs: undefined }, { ...ok, shortenedMs: undefined }, { ...ok, leftOutMs: 2000 }, { ...ok, skippedMs: 1 }, { ...ok, videoMs: -1 }, { ...ok, speed: 3 }, null]) assert.equal(checkCutSummary(bad), null);
});

test('agents choose the cut and zoom on video.export and stop, from the agent page query, the CLI and MCP', () => {
  const req = (cmd, args) => ({ v: 1, id: '1', cmd, args });
  for (const cmd of ['video.export', 'stop']) {
    assert.deepEqual(BY_NAME.get(cmd).args.properties.cut.enum, ['walkthrough', 'full']);
    assert.equal(BY_NAME.get(cmd).args.properties.zoom.type, 'boolean');
  }
  const page = coerceArgs('stop', { key: 'task-1', export: 'video', cut: 'full', zoom: 'false' });
  assert.deepEqual(page, { key: 'task-1', export: { video: true, sop: false }, cut: 'full', zoom: false });
  assert.equal(validateRequest(req('stop', { sessionKey: 'task-1', export: { video: true, sop: false }, cut: 'full', zoom: false })).ok, true);
  assert.equal(validateRequest(req('video.export', coerceArgs('video.export', { id: 's1', cut: 'walkthrough', zoom: 'true' }))).ok, true);
  assert.equal(validateRequest(req('video.export', { id: 's1', cut: 'everything' })).ok, false);
  assert.equal(validateRequest(req('video.export', { id: 's1', zoom: 'off' })).ok, false);
});

test('a stop that asks for a cut keeps it on the autopilot record for the auto-export', () => {
  assert.deepEqual(normalizeAutopilot({ exportVideo: true, videoCut: 'full', videoZoom: false }).videoCut, 'full');
  assert.equal(normalizeAutopilot({ exportVideo: true, videoCut: 'full', videoZoom: false }).videoZoom, false);
  const plain = normalizeAutopilot({ exportVideo: true });
  assert.equal('videoCut' in plain || 'videoZoom' in plain, false);
  assert.equal('videoCut' in normalizeAutopilot({ videoCut: 'everything' }), false);
});

test('the CLI takes --cut and --zoom on video and stop', async () => {
  const { toRequest } = await import('../agent/offview.mjs');
  const video = toRequest(['video', 's1', '--cut', 'full', '--zoom', 'false']);
  assert.deepEqual([video.cmd, video.args], ['video.export', { id: 's1', cut: 'full', zoom: false }]);
  assert.deepEqual(toRequest(['stop', '--export', 'video', '--cut', 'full']).args, { export: { video: true, sop: false }, cut: 'full' });
});

test('presentation survives agent command parsing, the JS client and the persisted auto-export choice', async () => {
  const { toRequest } = await import('../agent/offview.mjs');
  const { Offview } = await import('../agent/client.mjs');
  for (const [cli, cmd] of [['stop', 'stop'], ['video', 'video.export'], ['direct', 'media.direct']]) {
    assert.deepEqual(BY_NAME.get(cmd).args.properties.presentation.enum, ['plain', 'guided']);
    for (const presentation of ['plain', 'guided']) {
      const args = toRequest([cli, ...(cli === 'stop' ? ['--export', 'walkthrough'] : []), '--presentation', presentation]).args;
      assert.equal(args.presentation, presentation);
      assert.equal(validateRequest({ v: 1, id: '1', cmd, args }).ok, true);
      assert.equal(validateRequest({ v: 1, id: '1', cmd, args: { ...args, presentation: 'raw' } }).ok, false);
      assert.equal(coerceArgs(cmd, { presentation }).presentation, presentation);
      const saved = normalizeAutopilot({ exportVideo: true, presentation });
      assert.equal(normalizeAutopilot(saved).videoPresentation, presentation);
    }
  }
  const client = new Offview();
  client.call = (cmd, args) => ({ cmd, args });
  const a = { sessionKey: 'key', presentation: 'plain' };
  assert.deepEqual(client.video('s1', a), { cmd: 'video.export', args: { ...a, id: 's1' } });
  assert.deepEqual(await client.direct('s1', a), { cmd: 'media.direct', args: { ...a, id: 's1' } });
  const stop = { ...a, export: { video: true } };
  assert.deepEqual(await client.stop(stop), { cmd: 'stop', args: stop });
});

test('the Length choice: Walkthrough, Full recording or the selection, and the job each makes', async () => {
  const { chooseLength, jobCut, lengthChoice, lengthEstimator, lengthLine, videoJob } = await import('../extension/core/export-length.js');
  const model = buildSession(makeAgentTask());
  const activity = videoActivity(model);
  const selected = new Set(actedTabIds(model, [], activity));
  const sel = { from: model.start + 10000, to: model.start + 40000 };
  let p = { cut: 'walkthrough', range: 'all', fps: 15, speed: 1, notes: true };
  assert.equal(lengthChoice(p, sel), 'walkthrough');
  p = chooseLength(p, 'sel');
  assert.deepEqual([lengthChoice(p, sel), lengthChoice(p, null), jobCut(p, sel), p.cut], ['sel', 'walkthrough', 'full', 'walkthrough'], 'the cut is kept under a selection; no selection, no selection choice');
  p = chooseLength(p, 'full');
  assert.deepEqual([p.range, p.cut], ['all', 'full']);
  assert.equal(chooseLength(p, 'everything'), p);
  const estimate = lengthEstimator(model);
  const ctx = { sel, selected, activity };
  const full = estimate(videoJob(model, chooseLength(p, 'full'), ctx));
  const walk = estimate(videoJob(model, chooseLength(p, 'walkthrough'), ctx));
  const part = estimate(videoJob(model, chooseLength(p, 'sel'), ctx));
  assert.deepEqual([full.videoMs, part.videoMs, part.leftOutMs], [360000, 30000, 0]);
  assert.ok(walk.videoMs < full.videoMs);
  assert.equal(estimate(videoJob(model, chooseLength(p, 'full'), ctx)), full, 'the same choices are planned once');
  assert.equal(estimate(videoJob(model, p, { ...ctx, selected: new Set() })), null, 'no tab, no length');
  assert.deepEqual(lengthLine(full, 'full'), { arrow: '6:00 → 6:00', detail: 'Every recorded moment, start to end' });
  assert.deepEqual(lengthLine(part, 'sel'), { arrow: '0:30 → 0:30', detail: 'The selection, every moment' });
  assert.match(lengthLine(walk, 'walkthrough').arrow, /^5:52 → 0:\d\d$/);
  assert.match(lengthLine(walk, 'walkthrough').detail, /^Every action; 5:\d\d of waiting plays faster$/);
  assert.equal(lengthLine({ ...walk, shortenedMs: 0, skippedMs: 90000 }, 'walkthrough').detail, 'Every action; 1:30 left out');
  assert.equal(lengthLine({ ...walk, shortenedMs: 60000, skippedMs: 90000, speed: 2 }, 'walkthrough').detail, 'Every action; 1:00 of waiting plays faster, 1:30 left out, at 2x');
  assert.equal(videoJob(model, p, ctx, { director: false }).layout, 'grid');
});

test('an automatic export keeps every length field of the video result', async () => {
  const { doneFields } = await import('../extension/agent/auto-export.js');
  const r = { status: 'done', delivery: 'viewer-requested', bytes: 1, frames: 15, mime: 'video/mp4', cut: 'full', recordingMs: 126900, videoMs: 130330, leftOutMs: 0, shortenedMs: 0, cardsMs: 3430, lengthNote: 'Full recording: 2:10 of video from 2:06 of recording.' };
  const kept = doneFields(r);
  for (const k of ['cut', 'recordingMs', 'videoMs', 'leftOutMs', 'shortenedMs', 'cardsMs', 'lengthNote']) assert.equal(kept[k], r[k], k);
});

test('the length of the recording does not include the last picture held after it, the length of the video does', () => {
  const plan = { frames: 105, skippedMs: 0, failedMs: 0, scenes: [] }, range = { from: 1000, to: 8000 };
  const held = cutSummary(plan, range, { cut: 'full', fps: 15, recordedTo: 6000 });
  assert.deepEqual([held.sourceMs, held.videoMs, held.leftOutMs], [5000, 7000, 0]);
  assert.match(cutNote(held), /^Full recording: 0:07 of video from 0:05 of recording\. Nothing was left out\.$/);
  assert.ok(checkCutSummary(held));
  assert.equal(cutSummary(plan, range, { cut: 'full', fps: 15 }).sourceMs, 7000);
  assert.equal(cutSummary(plan, { from: 1000, to: 4000 }, { cut: 'full', fps: 15, recordedTo: 6000 }).sourceMs, 3000, 'a selection that ends before');
});
