import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliJob } from './agent-video-jobs-lib.mjs';

const id = 'session-share-export';
const dump = fixture({ id, tabs: 1, seconds: 5 });
const start = dump.session.startedAt;
dump.tabs.length = dump.chunks.length = 1;
const body = dump.chunks[0].events[1].data.node.childNodes.find(n => n.tagName === 'html').childNodes.find(n => n.tagName === 'body');
body.childNodes = body.childNodes.filter(n => n.tagName !== 'img');
dump.steps = [
  { sessionId: id, tabId: 31, kind: 'click', ts: start + 1000, verb: 'Clicked' },
  { sessionId: id, tabId: 31, kind: 'chat', ts: start + 1200, role: 'agent', src: 'aside', intent: 'action', text: 'Synthetic update' },
  { sessionId: id, tabId: 31, kind: 'close', ts: start + 5000 },
];
const browser = await mediaBrowser({ name: id, dumps: [dump] });
const { ctx, settings, env } = browser;
try {
  await settings.evaluate(async ({ id, start }) => {
    const { openScreenDB, putLane, putGop } = await import('./screen/store.js');
    const { packGop } = await import('./core/screen-lane.js');
    const db = await openScreenDB();
    const w = 640, h = 360, codec = 'avc1.42001f';
    for (const [laneId, source, from, to, color] of [
      [-1, 'session-share', 0, 5000, '#00cc00'], [-2, 'agent-app', 3000, 4000, '#00ccff'], [-3, 'extension', 0, 5000, '#ff00ff'],
    ]) {
      const cv = new OffscreenCanvas(w, h), g = cv.getContext('2d');
      g.fillStyle = color; g.fillRect(0, 0, w, h);
      g.fillStyle = '#ff00ff'; g.fillRect(135, 85, 80, 80);
      const ts = start + from;
      let chunk, decoderConfig;
      const enc = new VideoEncoder({ output(c, meta) {
        const data = new Uint8Array(c.byteLength);
        c.copyTo(data);
        chunk = { ts, key: true, data };
        decoderConfig = meta.decoderConfig;
      }, error(e) { throw e; } });
      enc.configure({ width: w, height: h, codec, framerate: 10, bitrate: 1000000, avc: { format: 'avc' } });
      const frame = new VideoFrame(cv, { timestamp: ts * 1000 });
      enc.encode(frame, { keyFrame: true });
      frame.close();
      await enc.flush();
      enc.close();
      const meta = { sessionId: id, laneId, codec, w, h, decoderConfig };
      await putLane(db, { ...meta, source, surface: 'window', state: 'ended', frames: 1, gops: 1,
        startedAt: ts, firstFrameAt: ts, lastFrameAt: ts, endedAt: start + to, foreground: [{ ts, tabId: 88 }] });
      await putGop(db, packGop([chunk], meta));
    }
    const boxes = [-1, -2].map(laneId => ({ id: `box${laneId}`, laneId, x: .2, y: .2, w: .15, h: .3, from: null, to: null }));
    const result = await chrome.runtime.sendMessage({ cmd: 'session.screenBlur', id, boxes });
    if (!result.ok || result.boxes.length !== 2) throw new Error('Could not save masks');
  }, { id, start });
  const studio = await ctx.page(pageUrl(`viewer.html?session=${id}`));
  await poll(() => studio.evaluate(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs')), 'Studio');
  const lanes = await studio.evaluate(start => {
    const { stage } = window.__abx;
    return [100, 1500, 2700, 3400, 4800].map(t => {
      stage.frame(start + t);
      return stage.mainId;
    });
  }, start);
  assert.deepEqual(lanes, [-1, 31, -1, -2, -1]);
  // the window keeps its last picture for as long as the end is held
  const held = Math.ceil((await studio.evaluate(() => window.__abx.model.end) - start - 5000) * 15 / 1000);
  assert.ok(held > 0);
  // A person's export goes to the bridge's folder while the bridge is connected; an agent's is a browser download.
  const personVideo = n => poll(async () => {
    const { abxExportJobs = [] } = await settings.evaluate(() => chrome.storage.local.get('abxExportJobs'));
    const job = abxExportJobs[n];
    if (!job || ['queued', 'running', 'delivering'].includes(job.status)) return null;
    assert.equal(job.status, 'done', JSON.stringify(job));
    assert.equal(job.delivery, 'bridge-verified');
    return job.where;
  }, 'person MP4', 60000);
  const agentVideo = n => poll(() => ctx.downloads[n]?.file, 'agent MP4', 60000);
  const verify = async (n, file, reviewed = false) => {
    if (process.env.ABX_SHOTS) execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '1.5', '-i', file, '-frames:v', '1', '-vf', 'scale=800:-2', join(process.env.ABX_SHOTS, `export-${n}.png`)]);
    const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=160:90', '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', '-'], { maxBuffer: 16 << 20 });
    const stride = 160 * 90 * 3;
    assert.ok(pixels.length >= stride && pixels.length % stride === 0);
    const scenes = [], windows = [];
    let leaks = 0, raw = 0;
    for (let at = 0; at < pixels.length; at += stride) {
      let screen = 0, app = 0, page = 0;
      for (let i = at; i < at + stride; i += 3) {
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        if (r > 180 && g < 60 && b > 180) leaks++;
        if (g > 160 && r < 60 && b < 80) screen++;
        if (g > 160 && r < 60 && b > 180) app++;
        if (r < 95 && g < 50 && b > 120) page++;
      }
      scenes.push(screen > 13000 ? 'S' : app > 13000 ? 'A' : page > 100 ? 'P' : '?');
      windows.push(screen > 300 ? 'S' : '-');
      raw += screen + app;
    }
    console.log({ video: n, scenes: scenes.join(''), leaks, raw });
    assert.equal(leaks, 0);
    if (reviewed === 'covered') {
      assert.match(windows.join(''), /^S{15}-{10,60}S{15}$/);
      assert.ok(scenes.slice(15, -15).includes('P'));
    } else if (reviewed) assert.match(scenes.join(''), new RegExp('^S{15}P{23}S{7}A{15}S{' + (15 + held) + '}$'));
    else {
      assert.equal(raw, 0);
      assert.ok(scenes.includes('P'));
      assert.doesNotMatch(scenes.join(''), /S|A/);
    }
  };
  await settings.activate();
  const { status } = await cliJob(env, id);
  assert.equal(status.status, 'done', JSON.stringify(status));
  assert.equal(status.surface, 'background');
  await verify(0, await agentVideo(0));
  await studio.activate();
  await studio.evaluate(() => document.querySelector('#export').click());
  await poll(() => studio.evaluate(() => !!document.querySelector('#insExport [data-go]')), 'Export');
  const screenChoices = () => studio.evaluate(() => [...document.querySelectorAll('[data-lane-kind=screen] [data-scene-tab]')].map(el => [el.checked, el.disabled]));
  assert.deepEqual(await screenChoices(), [[false, true], [false, true], [false, true]]);
  assert.match(await studio.evaluate(() => document.querySelector('#xdScreenWarning').textContent), /not blurred automatically.*Mail, banking/);
  if (process.env.ABX_SHOTS) {
    await studio.evaluate(() => {
      document.querySelector('#xdScreenWarning').closest('details').open = true;
      document.querySelector('#xdScreen').scrollIntoView({ block: 'center' });
    });
    const { data } = await studio.cdp.send('Page.captureScreenshot');
    await writeFile(join(process.env.ABX_SHOTS, 'window-export.png'), Buffer.from(data, 'base64'));
  }
  await studio.evaluate(() => document.querySelector('#insExport [data-go]').click());
  await verify(1, await personVideo(0));
  const quick = await ctx.page(pageUrl(`viewer.html?session=${id}&export=video`));
  await verify(2, await personVideo(1));
  await quick.cdp.send('Page.close');
  await studio.activate();
  await studio.evaluate(() => document.querySelector('#export').click());
  await poll(() => studio.evaluate(() => !!document.querySelector('#xdScreen')), 'screen warning');
  await studio.evaluate(() => document.querySelector('#xdScreen').click());
  assert.deepEqual(await screenChoices(), [[false, false], [false, false], [false, false]]);
  await studio.evaluate(() => {
    document.querySelector('[data-lane-kind=screen] [data-scene-tab]').click();
    document.querySelector('#insExport [data-kind=sop]').click();
  });
  assert.equal(await studio.evaluate(() => document.querySelector('#xdScreen').checked), false);
  await studio.evaluate(() => document.querySelector('#insExport [data-kind=video]').click());
  assert.deepEqual(await screenChoices(), [[false, true], [false, true], [false, true]]);
  await studio.evaluate(() => {
    document.querySelector('#xdScreen').click();
    const screens = () => document.querySelectorAll('[data-lane-kind=screen] [data-scene-tab]');
    screens()[0].click();
    screens()[2].click();
    document.querySelector('[data-length=full]').click();
    document.querySelector('#insExport [data-go]').click();
  });
  await verify(3, await personVideo(2), true);
  await settings.activate();
  await settings.evaluate(async id => {
    const { openDB, get, put } = await import('./db.js');
    const db = await openDB();
    const s = await get(db, 'sessions', id);
    await put(db, 'sessions', { ...s, startedBy: { agent: 'media-e2e', via: 'native', callerKey: 'task-a' } });
  }, id);
  const direct = await browser.cli('direct', id, '--session-key', 'task-a', '--wait');
  assert.equal(direct.status, 'done', JSON.stringify(direct));
  assert.equal(direct.delivery, 'download');
  assert.ok(direct.sop?.markdown);
  assert.equal(direct.video?.path, undefined);
  await verify(4, await agentVideo(1));
  assert.equal(direct.video.name, ctx.downloads[1].suggestedFilename);
  await settings.evaluate(async ({ id, start }) => {
    const { openScreenDB, updateLane } = await import('./screen/store.js');
    const still = [{ from: start, to: start + 91000 }];
    await updateLane(await openScreenDB(), id, -1, () => ({
      endedAt: start + 92000, foreground: [{ ts: start, tabId: 31 }], covers: still, still,
    }));
  }, { id, start });
  const replay = await ctx.page(pageUrl(`viewer.html?session=${id}`));
  await poll(() => replay.evaluate(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs')), 'covered recording');
  for (const [n, layout] of [[5, 'director'], [6, 'grid']]) {
    await replay.activate();
    await replay.evaluate(() => document.querySelector('#export').click());
    await poll(() => replay.evaluate(() => !!document.querySelector('#xdScreen')), 'covered export');
    const lengths = await replay.evaluate(layout => {
      document.querySelector('#xdScreen').click();
      document.querySelector('[data-lane-kind=screen] [data-scene-tab]').click();
      document.querySelector('[data-length=walkthrough]').click();
      document.querySelector(`[data-layout=${layout}]`).click();
      const lengths = ['full', 'walkthrough'].map(c => Number(document.querySelector(`[data-length=${c}]`).dataset.ms));
      document.querySelector('#insExport [data-go]').click();
      return lengths;
    }, layout);
    assert.equal(lengths[0], 92000);
    assert.ok(lengths[1] > 2000 && lengths[1] <= 6000, JSON.stringify(lengths));
    await verify(n, await personVideo(n - 2), 'covered');
  }
} finally {
  await browser.close();
  await rm(browser.dir, { recursive: true, force: true });
}
