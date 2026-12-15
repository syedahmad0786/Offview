import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rm } from 'node:fs/promises';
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
  { sessionId: id, tabId: 31, kind: 'chat', ts: start + 1200, role: 'agent', src: 'aside', text: 'Synthetic update' },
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
  const verify = async (n) => {
    const file = await poll(() => ctx.downloads[n]?.file, 'MP4', 60000);
    const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=160:90', '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', '-'], { maxBuffer: 16 << 20 });
    const stride = 160 * 90 * 3;
    assert.equal(pixels.length / stride, 75);
    const scenes = [];
    let leaks = 0;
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
    }
    console.log({ video: n, scenes: scenes.join(''), leaks });
    assert.equal(leaks, 0);
    assert.match(scenes.join(''), /^S{15}P{23}S{7}A{15}S{15}$/);
  };
  await settings.activate();
  const { status } = await cliJob(env, id);
  assert.equal(status.status, 'done', JSON.stringify(status));
  assert.equal(status.surface, 'background');
  await verify(0);
  await studio.activate();
  await studio.evaluate(() => document.querySelector('#export').click());
  await poll(() => studio.evaluate(() => !!document.querySelector('#insExport [data-go]')), 'Export');
  assert.deepEqual(await studio.evaluate(() => [...document.querySelectorAll('[data-lane-kind=screen] [data-scene-tab]')].map(el => el.checked)), [true, false, true]);
  await studio.evaluate(() => {
    document.querySelector('[data-length=full]').click();
    document.querySelector('#insExport [data-go]').click();
  });
  await verify(1);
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
  await verify(2);
  assert.equal(direct.video.name, ctx.downloads[2].suggestedFilename);
  await ctx.page(pageUrl(`viewer.html?session=${id}&export=video`));
  await verify(3);
} finally {
  await browser.close();
  await rm(browser.dir, { recursive: true, force: true });
}
