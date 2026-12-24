import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ffprobe, installExportWindowHook, lumaScan, root, unserialisableSubtree } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { CLOSING_HOLD_MS } from '../../extension/core/recording-end.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';
import { assertStarted, cliJson, mcpSession, settle } from './agent-video-jobs-lib.mjs';

const run = promisify(execFile);
const pageUrl = f => `chrome-extension://${EXTENSION_ID}/${f}`;
const script = f => path.join(root, 'agent', f);
const openMessage = 'Show the browser window containing Offview Studio; export will continue';
const clock = ms => `00:00:${String(Math.floor(ms / 1000)).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
const toastTime = ms => clock(ms).slice(4);
const tag = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const text = (id, textContent) => ({ type: 3, id, textContent });

function fixture(id, fromMs, timelineDurationMs) {
  const start = Date.now() - 10000;
  const sites = ['https://safe-workflow.example/visible', 'https://unverifiable-workflow.example/content'];
  const at = [start, start + fromMs];
  const tabId = 857;
  const endedAt = start + timelineDurationMs;
  const chunks = sites.map((url, i) => ({
    tabId, pageId: `document-${i}`, t0: at[i], t1: i ? endedAt : at[1] - 1,
    events: [
      { type: 4, timestamp: at[i], data: { href: url, width: 1024, height: 768 } },
      { type: 2, timestamp: at[i], data: { initialOffset: { top: 0, left: 0 },
        node: { type: 0, id: 1, childNodes: [tag(2, 'html', {}, [
          tag(3, 'head', {}, i ? [tag(4, 'link', {
            rel: 'stylesheet', href: 'https://unverifiable-workflow.example/missing.css',
          })] : []),
          tag(5, 'body', { style: 'margin:0' }, [
            tag(6, 'p', { style: `margin:0;padding:44px;font:bold 76px sans-serif;color:white;background:${i ? '#00fb00' : '#1859ec'}` },
              [text(7, i ? 'Must not render' : 'Recorded workflow validated')]),
            // The second page cannot be serialised, so the background renderer cannot verify any of it.
            ...(i ? [unserialisableSubtree(100)] : []),
          ]),
        ])] },
      } },
    ],
  }));
  const steps = sites.flatMap((url, i) => [
    { tabId, ts: at[i], kind: 'nav', url, verb: 'Opened workflow' },
    { tabId, ts: at[i] + 200, kind: 'click', url, verb: 'Validated workflow' },
  ]);
  steps.push({ tabId, ts: endedAt, kind: 'close', verb: 'Closed' });
  return { format: 'afr-session', version: 1, session: { id, name: id, startedAt: start, endedAt },
    tabs: [{ tabId, url: sites[1], title: 'Omission integration fixture' }], chunks, steps };
}

// Hidden Studio: the export answers with a job id at once; the job is then polled until it is done or waiting.
async function command(env, transport, id) {
  if (transport === 'cli') {
    // cut full: this suite counts omitted time against every recorded moment (the walkthrough is Offview's cut)
    const started = await cliJson(env, ['video', id, '--cut', 'full', '--timeout', '30']);
    assertStarted(started, id);
    return settle(() => cliJson(env, ['video-status', id, started.jobId]));
  }
  const session = mcpSession(env);
  try {
    assert.ok((await session.request('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo);
    const started = await session.tool('offview_export_video', { id, cut: 'full' });
    assertStarted(started, id);
    return await settle(() => session.tool('offview_export_video_status', { id, jobId: started.jobId }));
  } finally { assert.equal(await session.close(), 0); }
}

function verifyVideo(file, frames, card, splitFrame) {
  assert.deepEqual(lumaScan(file).blacks, []);
  assert.equal(ffprobe(file).nb_frames, frames);
  const width = 320, height = 180, stride = width * height * 3;
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${width}:${height}`,
    '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', '-'], { maxBuffer: 24 << 20 });
  assert.equal(buf.length, stride * frames);
  assert.ok(card?.dark.length > 16 && card?.light.length > 16, 'the omission title was painted with measurable contrast');
  const matchTitle = start => {
    const luma = i => (buf[start + i * 3] * 0.21 + buf[start + i * 3 + 1] * 0.72 + buf[start + i * 3 + 2] * 0.07);
    return card.dark.filter(i => luma(i) < 155).length / card.dark.length > 0.8 &&
      card.light.filter(i => luma(i) > 155).length / card.light.length > 0.8;
  };
  let safeFrames = 0, cardFrames = 0;
  for (let frame = 0; frame < frames; frame++) {
    const offset = frame * stride;
    let blue = 0, green = 0;
    for (let i = offset; i < offset + stride; i += 3) {
      const r = buf[i], g = buf[i + 1], b = buf[i + 2];
      if (b > 165 && g > 45 && g < 135 && r < 75) blue++;
      if (g > 175 && r < 80 && b < 80) green++;
    }
    assert.equal(green, 0, `unverifiable page pixels leaked in decoded frame ${frame}`);
    if (frame < splitFrame && blue > 1000) safeFrames++;
    if (frame >= splitFrame) {
      assert.ok(blue < 1000, `the prior eligible page should not remain under omission card ${frame}`);
      if (matchTitle(offset)) cardFrames++;
    }
  }
  assert.ok(safeFrames >= splitFrame * 0.75, `eligible body should be reproduced before omission; got ${safeFrames} blue frames`);
  assert.equal(cardFrames, frames - splitFrame, 'every decoded frame in the omitted range needs the labelled card');
  return { safeFrames, cardFrames };
}

async function scenario({ timelineDurationMs = 4800, name, transport, fromMs, midRender = false, fails = false }) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-omission-'));
  const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile'), id = `omission-${name}`;
  const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_AGENT: 'omission-e2e' };
  const wait = (page, fn, label, arg) => poll(() => page.evaluate(fn, arg), label);
  let ctx;
  try {
    await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
    await mkdir(profile);
    await run(process.execPath, [script('install.mjs'), '--profile-dir', profile], { env });
    installExportWindowHook(extension, studio => {
      const p = studio?.__omissionProbe;
      if (!p) return;
      const background = new URLSearchParams(location.search).get('surface') === 'background';
      if (background) p.backgroundMounts++;
      else p.mounts++;
      navigator.mediaDevices.getDisplayMedia = () => {
        p.pickers++;
        throw new Error('Unexpected picker in agent omission test');
      };
      if (background) {
        // The background renderer draws its omission card on the 1920x1080 output canvas of this frame. The probe
        // keeps every label and, for the title, which cells of a 320x180 grid are dark and which are light.
        const proto = CanvasRenderingContext2D.prototype, fillText = proto.fillText;
        const W = 1920, H = 1080, cell = 6;
        proto.fillText = function (...args) {
          fillText.apply(this, args);
          const [word, x, y] = args;
          if (this.canvas.width !== W || this.canvas.height !== H) return;
          const omission = String(word).startsWith('Scene omitted');
          if (!omission && !p.card) return;
          if (!p.labels.includes(word)) p.labels.push(word);
          if (p.card || !omission) return;
          const m = this.measureText(word);
          const x0 = Math.max(0, Math.floor((x - m.actualBoundingBoxLeft) / cell) * cell - 2 * cell);
          const y0 = Math.max(0, Math.floor((y - m.actualBoundingBoxAscent) / cell) * cell - 2 * cell);
          const w = Math.min(W - x0, Math.ceil((x + m.actualBoundingBoxRight + 2 * cell - x0) / cell) * cell);
          const h = Math.min(H - y0, Math.ceil((y + m.actualBoundingBoxDescent + 2 * cell - y0) / cell) * cell);
          const rgba = this.getImageData(x0, y0, w, h).data;
          const dark = [], light = [];
          for (let py = 0; py < h; py += cell) for (let px = 0; px < w; px += cell) {
            let luma = 0;
            for (let dy = 0; dy < cell; dy++) for (let dx = 0; dx < cell; dx++) {
              const k = ((py + dy) * w + px + dx) * 4;
              luma += (rgba[k] * 0.21 + rgba[k + 1] * 0.72 + rgba[k + 2] * 0.07) / (cell * cell);
            }
            const sample = (y0 + py) / cell * 320 + (x0 + px) / cell;
            if (luma < 140) dark.push(sample);
            if (luma > 180) light.push(sample);
          }
          p.card = { dark, light };
        };
      }
      const host = studio.__abx.exportHost;
      if (!host || !p.midRender) return;
      const original = host.progress;
      host.progress = progress => {
        original(progress);
        if (progress.frames < 5 || !Number.isFinite(progress.frames) || p.coverRequested) return;
        p.coverRequested = { frames: progress.frames, visible: !studio.document.hidden };
        void studio.chrome.windows.update(p.cover, { focused: true })
          .then(() => studio.chrome.tabs.update(p.other, { active: true }))
          .catch(e => { p.coverError = e.message; });
      };
    });
    ctx = await nativeBrowser(profile, extension, dir);
    const settings = await ctx.page(pageUrl('settings.html#agent'));
    await wait(settings, () => !!document.querySelector('#agent-on'), 'agent settings');
    await settings.evaluate(async dump => {
      const { importDump, openDB } = await import(chrome.runtime.getURL('db.js'));
      await importDump(await openDB(), dump);
      document.querySelector('label[for="agent-on"]').click();
    }, fixture(id, fromMs, timelineDurationMs));
    await wait(settings, async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected',
      'native host connection');
    const studio = await ctx.page(pageUrl(`viewer.html?session=${id}`));
    await studio.activate();
    await wait(studio, () => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'), 'Studio ready');
    const other = await ctx.page('data:text/html,Omission-sibling');
    const cover = await ctx.page('data:text/html,Omission-cover', { newWindow: true });
    const owner = await wait(studio, async () => {
      const owner = await chrome.tabs.getCurrent(), tabs = await chrome.tabs.query({});
      const other = tabs.find(t => t.url === 'data:text/html,Omission-sibling' && t.windowId === owner.windowId);
      const cover = tabs.find(t => t.url === 'data:text/html,Omission-cover' && t.windowId !== owner.windowId);
      if (other && cover) return { tab: owner.id, win: owner.windowId, other: other.id, cover: cover.windowId };
    }, 'owner and sibling/cover');
    await settings.evaluate(win => chrome.windows.update(win, { state: 'maximized' }), owner.cover);
    const isCovered = () => studio.evaluate(async o => {
      const [tab, win, cover, other] = await Promise.all([
        chrome.tabs.get(o.tab), chrome.windows.get(o.win), chrome.windows.get(o.cover), chrome.tabs.get(o.other),
      ]);
      return document.hidden && !tab.active && other.active && !win.focused && cover.focused && win.state !== 'minimized' &&
        cover.left <= win.left && cover.top <= win.top &&
        cover.left + cover.width >= win.left + win.width && cover.top + cover.height >= win.top + win.height;
    }, owner);
    if (midRender) {
      await studio.activate();
      await wait(studio, () => !document.hidden && document.hasFocus(), 'foreground Studio before native rendering');
    } else {
      await other.activate();
      await cover.activate();
      await poll(isCovered, 'covered Studio before the agent command');
    }
    await studio.evaluate(({ owner, midRender }) => {
      const p = window.__omissionProbe = { ...owner, midRender, mounts: 0, backgroundMounts: 0, pickers: 0, toasts: [], labels: [], requests: [],
        activated: 0, hidden: 0, refocused: 0, created: 0, coverFocused: !midRender };
      chrome.tabs.onActivated.addListener(e => { if (e.tabId === owner.tab) p.activated++; });
      chrome.tabs.onCreated.addListener(() => { p.created++; });
      chrome.windows.onCreated.addListener(() => { p.created++; });
      chrome.windows.onFocusChanged.addListener(id => {
        if (p.coverFocused && id === owner.win) p.refocused++;
        if (id === owner.cover) p.coverFocused = true;
      });
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) p.hidden++;
        else p.refocused++;
      });
      const tabs = chrome.tabs.update.bind(chrome.tabs), windows = chrome.windows.update.bind(chrome.windows);
      chrome.tabs.update = (id, options) => {
        if (id === owner.tab && options.active) p.requests.push('activate tab');
        return tabs(id, options);
      };
      chrome.windows.update = (id, options) => {
        if (id === owner.win && (options.focused || options.state === 'normal')) p.requests.push('restore window');
        return windows(id, options);
      };
      new MutationObserver(records => {
        for (const r of records) for (const node of r.addedNodes) if (node.nodeType === 1 && node.classList.contains('toast')) {
          p.toasts.push({
            text: node.querySelector(':scope > span')?.firstChild?.textContent,
            count: node.querySelector('summary')?.textContent,
            ranges: node.querySelector('pre')?.textContent,
          });
        }
      }).observe(document.querySelector('#toasts'), { childList: true });
    }, { owner, midRender });
    const start = Date.now();
    const r = await command(env, transport, id);
    const trace = await studio.evaluate(() => window.__omissionProbe);
    if (midRender) {
      assert.ok(trace.coverRequested?.frames >= 5 && trace.coverRequested.visible, JSON.stringify(trace));
      assert.equal(trace.mounts, 1);
      assert.equal(trace.hidden, 1);
      assert.equal(trace.coverError, undefined);
    }
    assert.equal(trace.backgroundMounts, 1, 'the background renderer ran once, in its hidden frame');
    assert.deepEqual(trace.requests, [], 'the application did not request owner activation');
    assert.equal(trace.activated, 0);
    assert.equal(trace.refocused, 0);
    assert.equal(trace.pickers, 0);
    assert.equal(trace.created, 0, 'no extra browser tab or window was created');
    assert.equal(await isCovered(), true, 'the original owner stayed behind the cover');
    const data = { timelineDurationMs, omittedDurationMs: timelineDurationMs - fromMs,
      omittedScenes: [{ tab: 1, fromMs, toMs: timelineDurationMs, durationMs: timelineDurationMs - fromMs }] };
    const summary = ({ timelineDurationMs, omittedDurationMs, omittedScenes }) => ({ timelineDurationMs, omittedDurationMs, omittedScenes });
    if (fails) {
      assert.equal(r.status, 'waiting_for_visibility', JSON.stringify(r));
      assert.equal(r.message, openMessage);
      assert.match(r.jobId, /^[a-z0-9_-]{16,128}$/i);
      assert.deepEqual(Object.keys(r).sort(),
        ['id', 'jobId', 'message', 'omittedDurationMs', 'omittedScenes', 'status', 'timelineDurationMs']);
      assert.equal(ctx.downloadStarts.length, 0);
      assert.equal(r.bytes, undefined);
    } else {
      assert.equal(r.status, 'done', JSON.stringify(r));
      assert.equal(r.id, id);
      // the last click of the second page is seen for two seconds: the file can go on after the recording has ended
      assert.equal(r.frames, Math.round(Math.max(timelineDurationMs, fromMs + 200 + CLOSING_HOLD_MS) * 15 / 1000));
      assert.equal(r.delivery, 'viewer-requested');
      assert.match(r.mime, /^video\/mp4/);
      const { file } = await poll(() => ctx.downloads[0], 'completed omission video');
      assert.equal(ctx.downloadStarts.length, 1);
      assert.ok(trace.labels.some(s => /^Scene omitted: .+/.test(s)), JSON.stringify(trace.labels));
      assert.ok(trace.labels.some(s => s.includes(`tab 1, ${clock(fromMs)}–${clock(timelineDurationMs)}`)),
        JSON.stringify(trace.labels));
      assert.ok(trace.labels.every(s => !/Must not render|unverifiable-workflow|missing\.css/.test(s)),
        'the omission card must not name unverified site content');
      const frames = verifyVideo(file, r.frames, trace.card, Math.round(fromMs * 15 / 1000));
      console.log(`${transport} ${name}: ${frames.safeFrames} eligible body frames and ${frames.cardFrames} decoded labelled cards`);
    }
    assert.deepEqual(summary(r), data);
    assert.deepEqual(summary(await studio.evaluate(() => window.__abxLastExport)), data);
    const diag = await wait(studio, async ({ start, type }) => {
      const { entries } = await chrome.runtime.sendMessage({ cmd: 'diag.export' });
      return entries?.find(e => e.t >= start && e.src === 'viewer' && e.type === type && e.via === 'agent-background');
    }, 'background agent omission diagnostics', { start, type: fails ? 'export.failed' : 'export.done' });
    assert.deepEqual(summary(diag), data);
    assert.equal(diag.reason, fails ? 'omitted-majority' : undefined);
    const toasts = trace.toasts.filter(t => t.count);
    assert.equal(toasts.length, 1, JSON.stringify(toasts));
    const [toast] = toasts;
    const summaryText = `${toastTime(data.omittedDurationMs)} of ${toastTime(timelineDurationMs)} omitted. `;
    if (fails) assert.ok(toast.text.startsWith(`${summaryText}More than half of the video could not be rendered in the background.`), toast.text);
    else assert.equal(toast.text, `${summaryText}Video download requested.`);
    assert.equal(toast.count, 'Omitted scenes (1)');
    assert.equal(toast.ranges, `Tab 1 · ${toastTime(fromMs)}–${toastTime(timelineDurationMs)} (${toastTime(data.omittedDurationMs)})`);
    if (fails) console.log(`${transport} ${name}: queued for ${data.omittedDurationMs}/${timelineDurationMs} ms omitted, no download`);
  } finally {
    try { await ctx?.close(); }
    finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  }
}

if (process.platform !== 'win32') {
  for (const config of [
    { name: 'partial', transport: 'cli', fromMs: 3000, midRender: true },
    { name: 'half', transport: 'mcp', fromMs: 2400 },
    // less than half of the recording is omitted, and the held picture after it does not count
    { name: 'held', transport: 'cli', fromMs: 2133, timelineDurationMs: 4000 },
    { name: 'excess', transport: 'cli', fromMs: 1800, fails: true },
  ]) {
    if (!process.env.ABX_VIDEO_OMISSION_CASE || process.env.ABX_VIDEO_OMISSION_CASE === config.name) await scenario(config);
  }
}
