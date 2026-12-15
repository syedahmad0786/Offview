import { chromium } from 'playwright';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// A throwaway unpacked extension, not the product. The action shortcut uses a
// real X11 key press; evaluating a click in an extension page isn't invocation.
const dir = await mkdtemp(path.join(os.tmpdir(), 'offview-capture-probe-'));
const ext = dir;
const write = (name, content) => writeFile(path.join(ext, name), content);
await write('manifest.json', JSON.stringify({
  manifest_version: 3, name: 'Export probe', version: '1',
  permissions: ['tabCapture', 'activeTab', 'debugger'],
  optional_permissions: ['storage'],
  action: {}, background: { service_worker: 'worker.js' },
  commands: { _execute_action: { suggested_key: { default: 'Alt+Shift+Y' } } },
}));
await write('worker.js', `chrome.action.onClicked.addListener(async tab => {
  try { const id = await chrome.tabCapture.getMediaStreamId({targetTabId:tab.id, consumerTabId:tab.id});
    globalThis.actionResult = {id, tab:tab.id}; } catch(e) {globalThis.actionResult = {error:e.message};}
});`);
await write('scene.html', `<canvas content="drawable" width="200" height="100"><div drawable style="width:200px;height:100px;background:#f00"><iframe style="border:0;width:100px;height:100px" src="tile.html" sandbox="allow-same-origin"></iframe></div></canvas>`);
await write('tile.html', `<body style="margin:0;background:rgb(0,255,0)"></body>`);
let ctx;
try {
  ctx = await chromium.launchPersistentContext('', { headless: false, channel: 'chromium', args: [
    '--disable-extensions-except=' + ext, '--load-extension=' + ext,
  ] });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const scene = await ctx.newPage();
  await scene.goto(new URL('scene.html', sw.url()).href);
  const results = { version: ctx.browser().version() };
  results.nativeCanvas = await scene.evaluate(async () => {
    const c = document.querySelector('canvas'), g = c.getContext('2d');
    if (typeof g.drawElementImage !== 'function') return 'unavailable';
    try {
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      g.drawElementImage(c.firstElementChild, 0, 0);
      const at = x => [...g.getImageData(x, 50, 1, 1).data];
      return { parent: at(150), replayIframe: at(50) };
    } catch (e) { return e.message; }
  });
  results.debugger = await scene.evaluate(async () => {
    const { id: tabId } = await chrome.tabs.getCurrent(), target = { tabId };
    let attached = false;
    try {
      const start = performance.now();
      await chrome.debugger.attach(target, '1.3'); attached = true;
      const { data } = await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', {
        clip: { x: 8, y: 8, width: 200, height: 100, scale: 1 }, format: 'png',
      });
      return { pngBytes: atob(data).length, ms: Math.round(performance.now() - start) };
    } catch (e) { return e.message; }
    finally { if (attached) await chrome.debugger.detach(target); }
  });
  if (process.argv.includes('--1080p')) {
    results.frameCosts = await scene.evaluate(async () => {
      const canvas = document.querySelector('canvas'), comp = canvas.firstElementChild;
      const tile = comp.querySelector('iframe'), g = canvas.getContext('2d');
      canvas.width = 1920; canvas.height = 1080;
      comp.style.width = '1920px'; comp.style.height = '1080px';
      tile.style.width = '1500px'; tile.style.height = '960px';
      const page = tile.contentDocument;
      for (let i = 0; i < 150; i++) {
        const item = page.createElement('p');
        item.textContent = `Synthetic task ${i}`; page.body.append(item);
      }
      const costs = async take => {
        const times = [];
        for (let i = 0; i < 14; i++) {
          const start = performance.now();
          comp.style.background = i % 2 ? '#ed4e1a' : '#fff';
          await take();
          if (i > 1) times.push(performance.now() - start);
        }
        times.sort((a, b) => a - b);
        return { n: times.length, medianMs: Math.round(times[Math.floor(times.length / 2)]), maxMs: Math.round(times.at(-1)) };
      };
      const native = await costs(async () => {
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        g.drawElementImage(comp, 0, 0, 1920, 1080);
        g.getImageData(1800, 1000, 1, 1);
      });
      const source = { tabId: (await chrome.tabs.getCurrent()).id };
      await chrome.debugger.attach(source, '1.3');
      try {
        const png = await costs(async () => {
          g.drawElementImage(comp, 0, 0, 1920, 1080);
          const { data } = await chrome.debugger.sendCommand(source, 'Page.captureScreenshot', {
            format: 'png', captureBeyondViewport: true, clip: { x: 8, y: 8, width: 1920, height: 1080, scale: 1 },
          });
          const bitmap = await createImageBitmap(new Blob([Uint8Array.fromBase64(data)], { type: 'image/png' }));
          if (bitmap.width !== 1920 || bitmap.height !== 1080) throw new Error('Wrong screenshot dimensions');
          bitmap.close();
        });
        return { native, debuggerPng: png };
      } finally { await chrome.debugger.detach(source); }
    });
  }
  results.withoutAction = await scene.evaluate(async () => {
    try { await chrome.tabCapture.getMediaStreamId({ targetTabId: (await chrome.tabs.getCurrent()).id }); return 'allowed'; }
    catch (e) { return e.message; }
  });
  execFileSync('python3', ['-c', `
from ctypes import *
x=CDLL("libX11.so.6"); t=CDLL("libXtst.so.6")
x.XOpenDisplay.restype=c_void_p; d=c_void_p(x.XOpenDisplay(None))
codes=[x.XKeysymToKeycode(d,x.XStringToKeysym(s)) for s in [b"Alt_L",b"Shift_L",b"y"]]
for k in codes: t.XTestFakeKeyEvent(d,k,1,0)
for k in reversed(codes): t.XTestFakeKeyEvent(d,k,0,0)
x.XSync(d,0)`]);
  let action;
  for (let i = 0; i < 30 && !action; i++) {
    await scene.waitForTimeout(100);
    action = await sw.evaluate(() => globalThis.actionResult);
  }
  results.action = action?.id ? await scene.evaluate(async id => {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio:false, video:{ mandatory: {chromeMediaSource:'tab', chromeMediaSourceId:id} } });
      const track = stream.getVideoTracks()[0];
      if (!track.restrictTo) return { track: track.constructor.name, restriction: 'unavailable' };
      await track.restrictTo(await RestrictionTarget.fromElement(document.querySelector('canvas')));
      return { track: track.constructor.name, restriction: 'confirmed' };
    } catch (e) { return e.message; }
    finally { stream?.getTracks().forEach(t => t.stop()); }
  }, action.id) : action?.error || 'shortcut did not invoke';
  const popup = await ctx.newPage();
  await popup.goto(new URL('scene.html', sw.url()).href);
  results.otherWindowAfterAction = await popup.evaluate(async () => {
    try { await chrome.tabCapture.getMediaStreamId({targetTabId:(await chrome.tabs.getCurrent()).id}); return 'allowed'; }
    catch (e) { return e.message; }
  });
  console.log(JSON.stringify(results, null, 2));
} finally {
  await ctx?.close();
  await rm(dir, { recursive: true, force: true });
}
