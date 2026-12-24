import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { fixture } from './agent-media-lib.mjs';
import { root } from './export-lib.mjs';

const ext = process.env.ABX_EXT || join(root, 'extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, viewport: null,
  args: ['--load-extension=' + ext, '--disable-extensions-except=' + ext] });
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const other = await ctx.newPage(), studio = await ctx.newPage();
  await studio.addInitScript(() => { window.__abxExportInStudio = true; });
  await other.goto(origin + 'settings.html');
  const dump = fixture({ id: 'reviewed-grid', tabs: 1, seconds: 5 });
  const start = dump.session.startedAt;
  dump.tabs.length = dump.chunks.length = 1;
  const html = dump.chunks[0].events[1].data.node.childNodes.find(n => n.tagName === 'html');
  const body = html.childNodes.find(n => n.tagName === 'body');
  body.childNodes = body.childNodes.filter(n => n.tagName !== 'img');
  dump.steps = [{ tabId: 31, kind: 'click', ts: start + 1000, verb: 'Clicked' }, { tabId: 31, kind: 'close', ts: start + 5000 }];
  const id = await other.evaluate(async dump => {
    const store = await import('./db.js'), db = await store.openDB();
    const id = await store.importDump(db, dump);
    db.close();
    const { openScreenDB, putLane, putGop } = await import('./screen/store.js');
    const { packGop } = await import('./core/screen-lane.js');
    const screens = await openScreenDB();
    const start = dump.session.startedAt, w = 1280, h = 720, codec = 'avc1.42001f';
    const cv = new OffscreenCanvas(w, h), g = cv.getContext('2d');
    for (const [laneId, label, source, colors] of [
      [-1, 'Reviewed', 'extension', ['#00cc00', '#ffff00']], [-2, 'Other', 'session-share', ['#00ccff']],
    ]) {
      const chunks = [];
      let decoderConfig;
      const enc = new VideoEncoder({ output(chunk, meta) {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        chunks.push({ ts: chunk.timestamp / 1000, key: chunk.type === 'key', data });
        decoderConfig ||= meta.decoderConfig;
      }, error(e) { throw e; } });
      enc.configure({ width: w, height: h, codec, framerate: 15, bitrate: 1000000, avc: { format: 'avc' } });
      for (const [i, color] of colors.entries()) {
        g.fillStyle = color; g.fillRect(0, 0, w, h);
        g.fillStyle = '#ff00ff'; g.fillRect(280, 180, 120, 140);
        const frame = new VideoFrame(cv, { timestamp: (start + i * 2500) * 1000 });
        enc.encode(frame, { keyFrame: true }); frame.close();
      }
      await enc.flush(); enc.close();
      const meta = { sessionId: id, laneId, w, h, codec, decoderConfig };
      await putLane(screens, { ...meta, source, label, surface: 'window', state: 'ended', frames: chunks.length, gops: 1,
        startedAt: start, endedAt: start + 5000, firstFrameAt: start, lastFrameAt: chunks.at(-1).ts });
      await putGop(screens, packGop(chunks, meta));
    }
    screens.close();
    const boxes = [-1, -2].map(laneId => ({ id: `box${laneId}`, laneId, x: .2, y: .2, w: .15, h: .3, from: null, to: null }));
    const result = await chrome.runtime.sendMessage({ cmd: 'session.screenBlur', id, boxes });
    if (!result.ok || result.boxes.length !== 2) throw new Error('Could not save masks');
    return id;
  }, dump);
  const load = async () => {
    await studio.goto(origin + 'viewer.html?session=' + id);
    await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  };
  await load();
  for (const mode of ['default', 'unchecked', 'selected', 'transition', 'frozen']) {
    if (mode === 'frozen') {
      await other.evaluate(async ({ id, start }) => {
        const { openScreenDB, updateLane } = await import('./screen/store.js');
        const still = [{ from: start, to: start + 91000 }];
        await updateLane(await openScreenDB(), id, -2, () => ({
          endedAt: start + 92000, foreground: [{ ts: start, tabId: 31 }], covers: still, still,
        }));
      }, { id, start });
      await load();
    }
    await studio.bringToFront();
    await studio.evaluate(({ start, mode }) => window.__abx.tl.setSelection(mode === 'frozen' ? null :
      { from: start + 1000, to: start + 4000 }), { start, mode });
    await studio.click('#export');
    await studio.click('[data-layout=grid]');
    await studio.click(`[data-length=${mode === 'frozen' ? 'walkthrough' : 'sel'}]`);
    assert.equal(await studio.isChecked('#xdScreen'), false);
    if (mode !== 'default') await studio.evaluate(mode => {
      document.querySelector('#xdScreen').click();
      const index = window.__abx.model.tabs.findIndex(t => t.tabId === (mode === 'frozen' ? -2 : -1));
      const checkbox = () => document.querySelector(`[data-lane-kind=screen] [data-scene-tab="${index}"]`);
      checkbox().click();
      if (mode === 'unchecked') checkbox().click();
    }, mode);
    const transitioned = mode === 'transition';
    if (!transitioned) await other.bringToFront();
    const popup = transitioned && ctx.waitForEvent('page', { predicate: w => /export\.html/.test(w.url()) });
    const download = studio.waitForEvent('download', { timeout: 60000 });
    await studio.evaluate(() => document.querySelector('#insExport [data-go]').click());
    if (transitioned) {
      const p = await popup;
      await p.waitForFunction(() => window.__abxExportDiag?.verified);
      const cdp = await ctx.newCDPSession(p);
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: false });
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      await other.bringToFront();
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    }
    const file = await (await download).path();
    await studio.waitForFunction(() => window.__abxLastExport?.status, null, { polling: 100 });
    const info = await studio.evaluate(() => window.__abxLastExport);
    if (transitioned) assert.ok(info.diag.backgroundFrom > 0 && info.diag.backgroundFrom < 45);
    else assert.equal(info.diag.restrict, 'dom-serialised');
    const pixels = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-vf', 'scale=160:90', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 8 << 20 });
    const stride = 160 * 90 * 3;
    assert.equal(pixels.length, info.frames * stride);
    if (process.env.ABX_SHOTS) execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', '1', '-i', file, '-frames:v', '1',
      '-vf', 'scale=800:-2', join(process.env.ABX_SHOTS, `grid-${mode}.png`)]);
    let sequence = '', leaks = 0;
    for (let at = 0; at < pixels.length; at += stride) {
      let green = 0, yellow = 0, cyan = 0, page = 0;
      for (let i = at; i < at + stride; i += 3) {
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        if (r > 185 && g < 55 && b > 185) leaks++;
        if (r < 60 && g > 160 && b < 80) green++;
        if (r > 190 && g > 190 && b < 60) yellow++;
        if (r < 60 && g > 160 && b > 185) cyan++;
        if (r < 95 && g < 50 && b > 120) page++;
      }
      if (mode !== 'frozen') assert.equal(cyan, 0, 'unselected window visible');
      if (mode !== 'selected' && !transitioned) assert.equal(green + yellow, 0, 'manual window visible without opt-in');
      sequence += green > 200 ? 'G' : yellow > 200 ? 'Y' : cyan > 200 ? 'C' : page > 100 ? 'P' : '-';
    }
    console.log({ mode, sequence, leaks, backgroundFrom: info.diag.backgroundFrom });
    assert.equal(leaks, 0);
    if (mode === 'frozen') assert.match(sequence, /^C{15}P{10,60}C{15}$/);
    else if (mode === 'default' || mode === 'unchecked') assert.match(sequence, /^P{45}$/);
    else assert.match(sequence, /^G{23}Y{22}$/);
  }
} finally { await ctx.close(); }
