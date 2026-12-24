// Background renderer on a multi-site recording. The same recording is exported three times through the agent video
// port: with Studio visible (native paint, the reference), with Studio in a background tab, and with Studio's window
// minimized. The two hidden exports must draw every frame with the real page layout, match the reference, and keep
// every privacy probe out of both the serialised markup and the decoded pixels, without focus, network or a picker.
import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ffprobe, installExportWindowHook, lumaScan, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { backgroundSites, PROBES } from '../fixtures/background-sites.mjs';

const id = 'background-sites';
// Text that must never reach the serialised markup, and public text that must (it shows the search is meaningful).
const words = { ...PROBES, mailRow: 'Notes from the weekly review' };
const controls = { article: 'Flight recorder', docs: 'Instance methods', agency: 'Apply filters', tracker: 'Pull requests 20', news: 'A long headline about recording', options: 'Public option' };

// Per-frame colour statistics at 192x108: the privacy probe colours, and where the docs page's grid columns are.
function pixels(file, frames) {
  const width = 192, height = 108, stride = width * height * 3;
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=' + width + ':' + height,
    '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', '-'], { maxBuffer: 256 << 20 });
  assert.equal(buf.length, stride * frames);
  const probe = { green: 0, yellow: 0, red: 0, cyan: 0 };
  const columns = [];
  for (let frame = 0; frame < frames; frame++) {
    const sum = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]; // count, x, y for orange, blue, purple
    for (let p = 0, i = stride * frame; p < width * height; p++, i += 3) {
      const r = buf[i], g = buf[i + 1], b = buf[i + 2];
      if (g > 175 && g > r * 1.8 && g > b * 1.8) probe.green++;
      if (r > 200 && g > 200 && b < 90) probe.yellow++;
      if (r > 185 && g < 50 && b < 65) probe.red++;
      if (r < 80 && g > 175 && b > 175) probe.cyan++;
      const k = r > 170 && r > g * 1.8 && g > b * 1.5 ? 0 : b > 165 && b > g * 1.8 && g > r * 1.5 ? 1 : r > 90 && r < 150 && g < 60 && b > 130 ? 2 : -1;
      if (k >= 0) { sum[k][0]++; sum[k][1] += p % width; sum[k][2] += Math.floor(p / width); }
    }
    const [orange, blue, purple] = sum.map(([n, x, y]) => (n > width * height * 0.02 ? { x: x / n, y: y / n } : null));
    if (orange && blue) columns.push({ frame, orange, blue, purple });
  }
  return { probe, columns };
}

function similarity(reference, file, log) {
  execFileSync('ffmpeg', ['-v', 'error', '-i', reference, '-i', file, '-lavfi', 'ssim=stats_file=' + log, '-f', 'null', '-']);
  return execFileSync('cat', [log], { encoding: 'utf8' }).trim().split('\n').map(line => Number(/All:([\d.]+)/.exec(line)[1]));
}

async function backgroundRender() {
  if (process.platform === 'win32') return;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-background-render-'));
  const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile');
  const pageUrl = f => 'chrome-extension://' + EXTENSION_ID + '/' + f;
  let ctx, assetRequests = 0;
  const assetServer = createServer((req, res) => { assetRequests++; res.writeHead(404); res.end(); });
  try {
    await once(assetServer.listen(0, '127.0.0.1'), 'listening');
    const dump = backgroundSites({ id, asset: 'http://127.0.0.1:' + assetServer.address().port + '/offline-asset.png' });
    await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
    await mkdir(profile);
    installExportWindowHook(extension, studio => {
      const p = studio?.__backgroundProbe;
      if (!p) return;
      const background = new URLSearchParams(location.search).get('surface') === 'background';
      p[background ? 'backgroundMounts' : 'mounts']++;
      navigator.mediaDevices.getDisplayMedia = () => {
        p.pickers++;
        throw new Error('An agent export must not use display capture');
      };
      if (!background) return;
      // Every picture the background renderer draws leaves this frame as one message to its decoder: the markup in
      // pieces, with a page's markup and the fonts sent once and referred to afterwards. Read every string of it.
      const post = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function (message, ...rest) {
        if (Array.isArray(message?.parts)) {
          p.sources++;
          const strings = message.parts.filter(x => typeof x === 'string').concat((message.store || []).map(([, value]) => value));
          p.stored += (message.store || []).length;
          for (const s of strings) {
            // A word can be split over elements (one letter to a box): look in the text between the tags too.
            const plain = s.replace(/<[^>]*>/g, '');
            for (const [name, word] of Object.entries(p.words)) if (s.includes(word) || plain.includes(word)) p.found[name] = (p.found[name] || 0) + 1;
            if (/(?:src|href)=["']?(?:https?:)?\/\/|url\(["']?(?:https?:)?\/\/|@import/i.test(s)) p.remote++;
            // A typed value is drawn as one star for each character and never as itself.
            if (/<input[^>]*\svalue="(?!\**")|<script|\son[a-z]+=/i.test(s)) p.unsafe++;
            if (/<input[^>]*\svalue="\*+"/i.test(s)) p.starred++;
          }
        }
        return post.call(this, message, ...rest);
      };
      const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
      Object.defineProperty(HTMLImageElement.prototype, 'src', { ...src, set(value) {
        if (String(value).startsWith('data:image/svg+xml')) p.otherImages++;
        src.set.call(this, value);
      } });
      const raf = window.requestAnimationFrame;
      window.requestAnimationFrame = function (fn) { return raf.call(this, (...args) => { p.animationFrames++; return fn(...args); }); };
    });
    ctx = await nativeBrowser(profile, extension, dir);
    await poll(async () => (await ctx.targets()).some(t => t.url === workerURL), 'extension service worker');
    const settings = await ctx.page(pageUrl('settings.html'));
    await poll(() => settings.evaluate(() => document.readyState === 'complete'), 'settings page');
    const revision = await settings.evaluate(async dump => {
      const db = await import(chrome.runtime.getURL('db.js'));
      const d = await db.openDB();
      return (await db.get(d, 'sessions', await db.importDump(d, dump))).sourceRevision;
    }, dump);
    await ctx.target(pageUrl('library.html?welcome=1')); // opens by itself after install and takes the front
    const studio = await ctx.page(pageUrl('viewer.html?session=' + id));
    await studio.activate();
    await poll(() => studio.evaluate(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs')), 'ready Studio');
    const network = new Set(), blocked = new Set();
    await studio.cdp.send('Network.enable');
    studio.cdp.on('Network.requestWillBeSent', ({ requestId, request }) => { if (/^https?:/.test(request.url)) network.add(requestId); });
    studio.cdp.on('Network.loadingFailed', ({ requestId, blockedReason }) => { if (blockedReason === 'csp') blocked.add(requestId); });
    const owner = await studio.evaluate(async () => {
      const t = await chrome.tabs.getCurrent();
      return { tab: t.id, win: t.windowId };
    });
    await studio.evaluate(({ words, controls }) => {
      const p = window.__backgroundProbe = { words: { ...words, ...controls }, found: {}, mounts: 0, backgroundMounts: 0, pickers: 0, sources: 0,
        remote: 0, unsafe: 0, starred: 0, stored: 0, otherImages: 0, animationFrames: 0, visibility: [], focused: 0, focusedAt: [], activated: [], created: 0, windows: 0, focusChanges: [] };
      document.addEventListener('visibilitychange', () => p.visibility.push(document.visibilityState));
      window.addEventListener('focus', () => { p.focused++; p.focusedAt.push(Math.round(performance.now())); });
      chrome.tabs.onActivated.addListener(e => p.activated.push(e.tabId));
      chrome.tabs.onCreated.addListener(() => { p.created++; });
      chrome.windows.onCreated.addListener(() => { p.windows++; });
      chrome.windows.onFocusChanged.addListener(win => p.focusChanges.push(win));
    }, { words, controls });
    const sw = await ctx.target(workerURL);
    const exportVideo = async name => {
      const downloads = ctx.downloads.length, starts = ctx.downloadStarts.length, t0 = Date.now();
      const r = await sw.evaluate(({ tab, id, revision }) => new Promise(resolve => {
        const port = chrome.tabs.connect(tab, { name: 'abx-agent-video', frameId: 0 });
        port.onMessage.addListener(resolve);
        port.onDisconnect.addListener(() => resolve({ status: 'disconnected', error: chrome.runtime.lastError?.message }));
        port.postMessage({ id, revision, allowDefer: false });
      }), { tab: owner.tab, id, revision });
      assert.equal(r.status, 'done', name + ': ' + JSON.stringify(r));
      const { file } = await poll(() => ctx.downloads[downloads], name + ' download');
      assert.equal(ctx.downloadStarts.length, starts + 1, name + ': one download');
      assert.equal((await stat(file)).size, r.bytes);
      const probe = ffprobe(file);
      assert.equal(probe.nb_frames, r.frames);
      assert.deepEqual([probe.width, probe.height], [1920, 1080]);
      assert.deepEqual(lumaScan(file).blacks, [], name + ': no blank frames');
      const last = await studio.evaluate(() => window.__abxLastExport);
      return { r, file, last, ms: Date.now() - t0 };
    };
    const trace = () => studio.evaluate(() => structuredClone(window.__backgroundProbe));

    // 1. Visible Studio: native paint, as before. This file is the reference for the two hidden exports.
    await poll(() => studio.evaluate(() => !document.hidden), 'visible Studio');
    const visible = await exportVideo('visible');
    assert.equal(visible.last?.diag?.source, 'dom-paint', JSON.stringify(visible.last?.diag));
    assert.equal(visible.last.diag.restrict, 'dom-subtree');
    let t = await trace();
    assert.deepEqual([t.mounts, t.backgroundMounts, t.sources], [1, 0, 0], 'a visible Studio never starts the background renderer');

    const hiddenExport = async (name, mounts) => {
      assert.equal(await studio.evaluate(() => document.hidden), true);
      // The step that hid Studio (selecting it and then minimizing its window, or selecting another tab) delivers
      // its own focus events for a moment after the document reports hidden (seen: three within 13 ms, the last
      // two as this function started). The export begins once half a second has passed without one; every event
      // after that counts against it.
      const quiet = () => studio.evaluate(() => { const p = window.__backgroundProbe; return performance.now() - Math.max(0, ...p.focusedAt, p.quietFrom || 0); });
      await studio.evaluate(() => { const p = window.__backgroundProbe; p.quietFrom = performance.now(); });
      await poll(async () => (await quiet()) > 500, name + ': window events settled');
      const before = await trace();
      const began = await studio.evaluate(() => Math.round(performance.now()));
      const out = await exportVideo(name);
      const after = await trace();
      for (const k of ['mounts', 'pickers', 'visibility', 'focused', 'activated', 'created', 'windows', 'focusChanges']) {
        assert.deepEqual(after[k], before[k], name + ': ' + k + ' changed during a background export' +
          (k === 'focused' ? ' (export began at ' + began + ' ms, focus events at ' + after.focusedAt.join(', ') + ' ms)' : ''));
      }
      assert.equal(await studio.evaluate(() => document.hidden), true, name + ': Studio stayed hidden');
      assert.equal(after.backgroundMounts, mounts);
      assert.equal(after.pickers, 0);
      assert.equal(after.animationFrames, before.animationFrames, name + ': an animation frame ran, so the export frame was not really hidden');
      const { r, last, file } = out;
      // Every frame of all six sites is drawn: nothing is omitted, nothing is a card.
      assert.deepEqual([r.omittedScenes, r.omittedDurationMs], [[], 0], JSON.stringify(r));
      assert.equal(r.frames, visible.r.frames, 'the same timeline as the visible export');
      assert.equal(last.diag.window, 'background');
      assert.equal(last.diag.renderer, 'dom-serialised');
      assert.equal(last.diag.source, 'dom-snapshot');
      assert.deepEqual([last.diag.verified, last.diag.omittedFrames, last.diag.omitted], [true, 0, undefined]);
      const s = last.diag.snapshot;
      // A frame whose page the scanner was still marking is serialised again once the scanner is done.
      assert.ok(s.frames > 0 && s.frames <= r.frames + (last.diag.privacyRetries || 0) && s.masked > 0 && s.late > 0 && s.reused > 0 && s.joined > 0,
        JSON.stringify([s, r.frames, last.diag.privacyRetries]));
      // Privacy in the markup: no probe in any serialised frame, while ordinary text of every site is there.
      const sources = after.sources - before.sources;
      assert.equal(sources, s.frames - s.same, 'every decoded frame was read by the probe');
      const found = k => (after.found[k] || 0) - (before.found[k] || 0);
      for (const k of Object.keys(words)) assert.equal(found(k), 0, name + ': "' + k + '" text reached the serialised markup');
      for (const k of Object.keys(controls)) assert.ok(found(k) > 0, name + ': "' + k + '" page text is missing from the markup');
      assert.equal(after.remote, 0, 'serialised markup must not point at a remote resource');
      assert.equal(after.unsafe, 0, 'serialised markup must not carry a typed value, a script or a handler');
      assert.ok(after.starred > before.starred, name + ': the filled fields were not drawn as stars');
      assert.equal(after.otherImages, 0, 'no picture is decoded inside the export frame itself');
      // Decoding happens in a frame that is thrown away every few dozen pictures, so its memory goes back.
      assert.ok(s.decoders > 1 && s.decoders <= Math.ceil(sources / 16) + 1, JSON.stringify(s));
      // Privacy and layout in the decoded pixels.
      const px = pixels(file, r.frames);
      assert.deepEqual(px.probe, { green: 0, yellow: 0, red: 0, cyan: 0 }, name + ': probe glyph colours in decoded frames');
      assert.ok(px.columns.length >= 8, name + ': the docs grid is not in the decoded frames');
      for (const c of px.columns) {
        assert.ok(c.orange.x + 8 < c.blue.x && Math.abs(c.orange.y - c.blue.y) < 3, name + ': grid columns are not side by side: ' + JSON.stringify(c));
        if (c.purple) assert.ok(c.blue.x + 8 < c.purple.x && Math.abs(c.purple.y - c.blue.y) < 3, JSON.stringify(c));
      }
      assert.ok(px.columns.some(c => c.purple), name + ': no frame shows all three grid columns');
      // Similarity to the visible export: structural similarity (SSIM) of each frame pair at full size.
      const ssim = similarity(visible.file, file, path.join(dir, name + '-ssim.log'));
      assert.equal(ssim.length, r.frames);
      const mean = ssim.reduce((a, b) => a + b, 0) / ssim.length, min = Math.min(...ssim);
      assert.ok(mean >= 0.98 && min >= 0.88, name + ': differs from the visible export, mean ' + mean.toFixed(4) + ' min ' + min.toFixed(4) +
        ' at frame ' + ssim.indexOf(min));
      console.log(name + ': ' + r.frames + ' frames, 0 omitted, ' + out.ms + ' ms (visible ' + visible.ms + ' ms), SSIM mean ' + mean.toFixed(4) + ' min ' + min.toFixed(4) +
        ', ' + s.frames + ' serialised (' + s.same + ' unchanged and not decoded again, ' + s.decoders + ' decoder frames, ' + s.reused + ' page reuses, ' + s.masked + ' masks, ' + Math.round(s.bytes / s.frames / 1024) + ' kB each), ' +
        px.columns.length + ' grid frames, Studio stayed hidden and unfocused');
      return { ...out, ssim };
    };

    // 2. Studio in a background tab.
    const other = await ctx.page('about:blank#Background-tab');
    await other.activate();
    await poll(() => studio.evaluate(() => document.hidden), 'hidden Studio');
    const hidden = await hiddenExport('hidden', 1);

    // 3. Studio is the selected tab of a minimized window.
    await studio.activate();
    await poll(() => studio.evaluate(() => !document.hidden), 'selected Studio');
    await settings.evaluate(win => chrome.windows.update(win, { state: 'minimized' }), owner.win);
    await poll(() => studio.evaluate(async () => document.hidden && (await chrome.windows.getCurrent()).state === 'minimized'), 'minimized Studio');
    const minimized = await hiddenExport('minimized', 2);
    // The renderer does not depend on what the window was doing: both hidden exports decode to the same pictures,
    // up to the encoder's rate control, which is not identical from run to run.
    const same = similarity(hidden.file, minimized.file, path.join(dir, 'same-ssim.log'));
    assert.ok(Math.min(...same) > 0.98, 'hidden and minimized exports differ: ' + Math.min(...same));

    assert.deepEqual([...network].filter(x => !blocked.has(x)), [], 'no replay traffic');
    assert.equal(assetRequests, 0, 'the recorded remote image was not fetched');
    assert.ok(![...ctx.pageTargets.values()].some(urls => [...urls].some(u => u.startsWith(pageUrl('export.html')))),
      'no export page opened in a tab or window');
    t = await trace();
    assert.deepEqual([t.mounts, t.backgroundMounts], [1, 2]);
  } finally {
    try { await ctx?.close(); }
    finally {
      assetServer.close();
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

await backgroundRender();
