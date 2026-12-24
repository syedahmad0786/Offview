// Note cards in an agent video rendered while Studio is hidden. A two-tab recording with a tab note and a
// whole-recording note is exported three times through the agent video port: Studio visible (native paint, the
// reference), Studio in a background tab, and Studio's window minimized. Each hidden export must cut both note cards in
// where the scene plan puts them, carry the note title and the redacted text in the serialised card markup, and keep
// the raw email address and phone number out of everything the probe can read, without focus, network or a picker.
import { workerURL } from './worker-url.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ffprobe, installExportWindowHook, lumaScan, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';

const id = 'background-notes';
const out = process.argv[2] || '';
const NOTES = {
  tab: { title: 'Shipping check', text: 'Confirm the label with dana.whitfield@example.invalid or +1 415 555 0134 before noon.' },
  all: { title: 'Run summary', text: 'Orders were reconciled for the weekly review.' },
};
// Must never be readable: the raw address and number, and pieces a reader would put back together.
const RAW = { email: 'dana.whitfield@example.invalid', user: 'dana.whitfield', phone: '415 555 0134', tail: '555 0134' };
// Must be in the card markup: titles, the public text around the redacted values, and the redaction markers.
const SHOWN = { tabTitle: NOTES.tab.title, allTitle: NOTES.all.title, before: 'Confirm the label with', after: 'before noon', allText: 'Orders were reconciled', email: '[email]', phone: '[phone]' };

function fixture() {
  const start = Date.now() - 60000;
  const tabs = [], chunks = [], steps = [];
  let next = 2;
  const el = (tagName, attributes = {}, childNodes = []) => ({ type: 2, id: next++, tagName, attributes, childNodes: childNodes.map(c => (typeof c === 'string' ? { type: 3, id: next++, textContent: c } : c)) });
  const add = (tabId, url, title, at, colour, heading, clicks) => {
    next = 2;
    const button = el('button', {}, ['Continue']);
    const node = { type: 0, id: 1, childNodes: [{ type: 1, id: next++, name: 'html', publicId: '', systemId: '' }, el('html', {}, [
      el('head', {}, [el('style', {}, ['html,body{margin:0;height:100%;background:' + colour + ';color:#fff;font:600 40px/1.4 sans-serif}h1{margin:0;padding:80px}button{margin:0 80px;font:inherit}'])]),
      el('body', {}, [el('h1', {}, [heading]), button]),
    ])] };
    tabs.push({ sessionId: id, tabId, url, title });
    chunks.push({ sessionId: id, tabId, events: [
      { type: 4, timestamp: at, data: { href: url, width: 1280, height: 800 } },
      { type: 2, timestamp: at + 1, data: { node, initialOffset: { top: 0, left: 0 } } },
      ...clicks.flatMap(ts => [
        { type: 3, timestamp: ts - 300, data: { source: 1, positions: [{ x: 160, y: 200, id: button.id, timeOffset: 0 }] } },
        { type: 3, timestamp: ts, data: { source: 2, type: 2, id: button.id, x: 160, y: 200 } },
      ]),
    ] });
    steps.push({ sessionId: id, tabId, ts: at + 2, kind: 'nav', url, verb: 'Opened ' + new URL(url).host });
    for (const ts of clicks) steps.push({ sessionId: id, tabId, ts, kind: 'click', url, verb: 'Clicked Continue' });
  };
  add(1, 'https://orders.example/dashboard', 'Orders', start, '#ec5a09', 'Orders dashboard', [start + 1000, start + 3000, start + 5000]);
  add(2, 'https://shipping.example/desk', 'Shipping', start + 6000, '#1159e0', 'Shipping desk', [start + 7000, start + 9000, start + 11000]);
  steps.push({ sessionId: id, tabId: 0, ts: start + 2000, kind: 'note', ...NOTES.all });
  steps.push({ sessionId: id, tabId: 2, ts: start + 8000, kind: 'note', ...NOTES.tab });
  const endedAt = start + 12500;
  steps.sort((a, b) => a.ts - b.ts);
  for (const t of tabs) steps.push({ sessionId: id, tabId: t.tabId, ts: endedAt, kind: 'close', verb: 'Closed' });
  return { format: 'afr-session', version: 1, session: { id, name: 'Background notes fixture', startedAt: start, endedAt }, tabs, chunks, steps };
}

// Each decoded frame at 192x108: a page frame is mostly the tab's own colour (orange or blue); a note card is the
// plain stage colour with a little text and none of either page colour.
function classify(file, frames) {
  const width = 192, height = 108, stride = width * height * 3, n = width * height;
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=' + width + ':' + height,
    '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', '-'], { maxBuffer: 256 << 20 });
  assert.equal(buf.length, stride * frames);
  const kinds = [];
  for (let frame = 0; frame < frames; frame++) {
    const o = stride * frame;
    const bg = [buf[o], buf[o + 1], buf[o + 2]];
    let orange = 0, blue = 0, flat = 0, ink = 0;
    for (let p = 0, i = o; p < n; p++, i += 3) {
      const r = buf[i], g = buf[i + 1], b = buf[i + 2];
      if (r > 170 && r > g * 1.8 && g > b * 1.5) orange++;
      else if (b > 165 && b > g * 1.8 && g > r * 1.5) blue++;
      const d = Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]);
      if (d < 24) flat++; else if (d > 90) ink++;
    }
    kinds.push(orange > n * 0.3 ? 'orange' : blue > n * 0.3 ? 'blue'
      : orange + blue < n * 0.02 && flat > n * 0.85 && ink > n * 0.002 ? 'card' : 'other');
  }
  return kinds;
}

async function backgroundNotes() {
  if (process.platform === 'win32') return;
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-background-notes-'));
  const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile');
  const pageUrl = f => 'chrome-extension://' + EXTENSION_ID + '/' + f;
  let ctx;
  try {
    await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
    await mkdir(profile);
    installExportWindowHook(extension, studio => {
      const p = studio?.__notesProbe;
      if (!p) return;
      const background = new URLSearchParams(location.search).get('surface') === 'background';
      p[background ? 'backgroundMounts' : 'mounts']++;
      navigator.mediaDevices.getDisplayMedia = () => {
        p.pickers++;
        throw new Error('An agent export must not use display capture');
      };
      if (!background) return;
      const look = (where, s) => {
        const plain = s.replace(/<[^>]*>/g, '');
        for (const [name, word] of Object.entries(p.raw)) if (s.includes(word) || plain.includes(word)) { p.leaked[name] = (p.leaked[name] || 0) + 1; p.leakedIn.push(where); }
        return plain;
      };
      // Every picture leaves this frame as one message to its decoder. Read every string of it, and the export
      // frame's own card at the same moment.
      const post = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function (message, ...rest) {
        if (Array.isArray(message?.parts)) {
          p.sources++;
          const strings = message.parts.filter(x => typeof x === 'string').concat((message.store || []).map(([, value]) => value));
          for (const s of strings) {
            const plain = look('markup', s);
            for (const [name, word] of Object.entries(p.shown)) if (s.includes(word) || plain.includes(word)) p.found[name] = (p.found[name] || 0) + 1;
          }
          // A card picture is one that carries a note's text (only a card shows it): it must hold that note's
          // title and the text as redacted, in the same picture.
          const all = strings.join(' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
          if (all.includes(p.shown.after)) p.cards.tab.push([p.shown.tabTitle, p.shown.before, p.shown.email, p.shown.phone, p.shown.after].every(w => all.includes(w)));
          if (all.includes(p.shown.allText)) p.cards.all.push(all.includes(p.shown.allTitle));
          const dom = document.querySelector('.xp-title-card');
          if (dom) look('card element', dom.outerHTML + ' ' + dom.textContent);
          look('document', document.documentElement.textContent || '');
        }
        return post.call(this, message, ...rest);
      };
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
    }, fixture());
    const studio = await ctx.page(pageUrl('viewer.html?session=' + id));
    await studio.activate();
    await poll(() => studio.evaluate(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs')), 'ready Studio', 30000);
    const network = new Set(), blocked = new Set();
    await studio.cdp.send('Network.enable');
    studio.cdp.on('Network.requestWillBeSent', ({ requestId, request }) => { if (/^https?:/.test(request.url)) network.add(requestId); });
    studio.cdp.on('Network.loadingFailed', ({ requestId, blockedReason }) => { if (blockedReason === 'csp') blocked.add(requestId); });
    const owner = await studio.evaluate(async () => {
      const t = await chrome.tabs.getCurrent();
      return { tab: t.id, win: t.windowId };
    });
    await studio.evaluate(({ RAW, SHOWN }) => {
      const p = window.__notesProbe = { raw: RAW, shown: SHOWN, leaked: {}, leakedIn: [], found: {}, mounts: 0, backgroundMounts: 0, pickers: 0, sources: 0, cards: { tab: [], all: [] },
        animationFrames: 0, visibility: [], focused: 0, activated: [], created: 0, windows: 0, focusChanges: [] };
      document.addEventListener('visibilitychange', () => p.visibility.push(document.visibilityState));
      window.addEventListener('focus', () => { p.focused++; });
      chrome.tabs.onActivated.addListener(e => p.activated.push(e.tabId));
      chrome.tabs.onCreated.addListener(() => { p.created++; });
      chrome.windows.onCreated.addListener(() => { p.windows++; });
      chrome.windows.onFocusChanged.addListener(win => p.focusChanges.push(win));
    }, { RAW, SHOWN });
    // The plan the agent job renders: Export's defaults (director, 15 fps, notes on, failed pages out) with cut
    // walkthrough, which is Offview's walkthrough: the cut the worker hands Studio.
    const plan = await studio.evaluate(async () => {
      const x = await import(chrome.runtime.getURL('core/export-scenes.js'));
      const { withoutScreens } = await import(chrome.runtime.getURL('core/screen-model.js'));
      const state = window.__abx, model = x.excludeVideoLanes(state.model, state.removedLanes);
      const pages = withoutScreens(model), activity = x.videoActivity(pages);
      const tabIds = x.actedTabIds(pages, [], activity);
      const range = { from: x.videoRangeStart(pages, new Set(tabIds), activity), to: pages.end };
      const { scenePlanOf, withStory } = await import(chrome.runtime.getURL('core/walkthrough-plan.js'));
      const got = await chrome.runtime.sendMessage({ cmd: 'agent.media', op: 'walkthrough', id: state.sessionId, fps: 15, speed: 1, hidden: [] });
      const job = withStory({ range, tabIds, fps: 15, speed: 1, skip: true, layout: 'director', titleCard: false, notes: true, includeFailed: false }, got?.ok ? got.story : null);
      const p = scenePlanOf(state.model, job);
      const cards = [];
      for (const s of p.scenes) {
        let at = s.outputFrame;
        for (const n of s.notes || []) { cards.push({ title: n.title, from: at, frames: n.frames }); at += n.frames; }
      }
      return { frames: p.frames, tabIds, story: !!p.story, cardFrames: p.scenes.reduce((sum, s) => sum + (s.notes ? s.cardFrames : 0), 0), cards,
        steps: state.model.steps.filter(s => s.kind === 'note').map(s => s.tabId) };
    });
    assert.equal(plan.story, true, 'the plan is Offview\'s walkthrough');
    assert.equal(plan.steps.length, 2, 'both notes are in the recording: ' + JSON.stringify(plan.steps));
    assert.deepEqual(plan.cards.map(c => c.title), [NOTES.all.title, NOTES.tab.title], 'the plan cuts in both note cards: ' + JSON.stringify(plan.cards));
    assert.equal(plan.cardFrames, plan.cards.reduce((sum, c) => sum + c.frames, 0));
    const planned = new Set(plan.cards.flatMap(c => Array.from({ length: c.frames }, (_, i) => c.from + i)));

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
      const { file } = await poll(() => ctx.downloads[downloads], name + ' download', 60000);
      await new Promise(resolve => setTimeout(resolve, 1500));
      assert.equal(ctx.downloadStarts.length, starts + 1, name + ': exactly one download');
      assert.equal(ctx.downloads.length, downloads + 1, name + ': exactly one download');
      assert.equal((await stat(file)).size, r.bytes);
      const probe = ffprobe(file);
      assert.equal(probe.nb_frames, r.frames);
      assert.equal(r.frames, plan.frames, name + ': decoded frames equal the plan');
      assert.deepEqual([probe.width, probe.height], [1920, 1080]);
      assert.deepEqual(lumaScan(file).blacks, [], name + ': no blank frames');
      const last = await studio.evaluate(() => window.__abxLastExport);
      // The cards: every frame the plan gives a note is a card, and no other frame is.
      const kinds = classify(file, r.frames);
      const cards = kinds.flatMap((k, i) => (k === 'card' ? [i] : []));
      const missing = [...planned].filter(i => kinds[i] !== 'card'), extra = cards.filter(i => !planned.has(i));
      assert.deepEqual([missing, extra], [[], []], name + ': card frames differ from the plan: ' + JSON.stringify({ missing, extra, kinds: kinds.join(',') }));
      assert.ok(kinds.includes('orange') && kinds.includes('blue'), name + ': both tabs are in the video');
      const leaks = Object.values(RAW).filter(w => JSON.stringify(r).includes(w) || JSON.stringify(last).includes(w));
      assert.deepEqual(leaks, [], name + ': raw note text in the export result');
      return { r, file, last, cards: cards.length, ms: Date.now() - t0 };
    };
    const trace = () => studio.evaluate(() => structuredClone(window.__notesProbe));

    // 1. Visible Studio: native paint. The reference.
    await studio.activate();
    await poll(() => studio.evaluate(() => !document.hidden), 'visible Studio');
    const visible = await exportVideo('visible');
    assert.equal(visible.last?.diag?.source, 'dom-paint', JSON.stringify(visible.last?.diag));
    let t = await trace();
    assert.deepEqual([t.mounts, t.backgroundMounts, t.sources], [1, 0, 0], 'a visible Studio never starts the background renderer');
    console.log('visible: ' + visible.r.frames + ' frames, ' + visible.cards + ' card frames (plan ' + plan.cardFrames + ': ' +
      plan.cards.map(c => '"' + c.title + '" ' + c.frames + ' at ' + c.from).join(', ') + ')');

    const hiddenExport = async (name, mounts) => {
      assert.equal(await studio.evaluate(() => document.hidden), true);
      const before = await trace();
      const result = await exportVideo(name);
      const after = await trace();
      for (const k of ['mounts', 'pickers', 'visibility', 'focused', 'activated', 'created', 'windows', 'focusChanges']) {
        assert.deepEqual(after[k], before[k], name + ': ' + k + ' changed during a background export');
      }
      assert.equal(await studio.evaluate(() => document.hidden), true, name + ': Studio stayed hidden');
      assert.equal(after.backgroundMounts, mounts);
      assert.equal(after.animationFrames, before.animationFrames, name + ': an animation frame ran, so the export frame was not really hidden');
      const { r, last } = result;
      assert.deepEqual([r.omittedScenes, r.omittedDurationMs], [[], 0], JSON.stringify(r));
      assert.equal(r.frames, visible.r.frames, name + ': the same timeline as the visible export');
      assert.equal(result.cards, visible.cards, name + ': as many card frames as the visible export');
      assert.deepEqual([last.diag.window, last.diag.renderer, last.diag.source], ['background', 'dom-serialised', 'dom-snapshot']);
      assert.equal(after.sources - before.sources, last.diag.snapshot.frames - last.diag.snapshot.same, 'every decoded frame was read by the probe');
      const cards = k => after.cards[k].slice(before.cards[k].length);
      for (const k of ['all', 'tab']) {
        assert.ok(cards(k).length > 0, name + ': no serialised picture carries the ' + k + ' note card');
        assert.ok(cards(k).every(Boolean), name + ': a ' + k + ' note card picture lacks its title or redacted text');
      }
      const found = k => (after.found[k] || 0) - (before.found[k] || 0);
      for (const k of Object.keys(SHOWN)) assert.ok(found(k) > 0, name + ': "' + SHOWN[k] + '" is missing from the serialised card markup');
      assert.deepEqual(after.leaked, {}, name + ': raw note text was readable in ' + [...new Set(after.leakedIn)].join(', '));
      console.log(name + ': ' + r.frames + ' frames (= plan = visible), ' + result.cards + ' card frames where the plan puts them, ' +
        (cards('all').length + cards('tab').length) + ' card pictures serialised with titles and redacted text, 0 raw email/phone, ' + result.ms + ' ms, no focus, picker or network');
      return result;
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
    await hiddenExport('minimized', 2);

    assert.deepEqual([...network].filter(x => !blocked.has(x)), [], 'no network');
    assert.ok(![...ctx.pageTargets.values()].some(urls => [...urls].some(u => u.startsWith(pageUrl('export.html')))), 'no export page opened in a tab or window');
    t = await trace();
    assert.deepEqual([t.mounts, t.backgroundMounts, t.pickers], [1, 2, 0]);
    if (out) {
      await mkdir(out, { recursive: true });
      for (const [i, c] of plan.cards.entries()) {
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', hidden.file, '-vf', 'select=eq(n\\,' + (c.from + Math.floor(c.frames / 2)) + ')', '-frames:v', '1',
          path.join(out, 'background-note-card-' + (i + 1) + '.png')]);
      }
    }
    console.log('background notes: both note cards render in hidden and minimized agent exports, redacted' + (out ? ', frames in ' + out : ''));
  } finally {
    try { await ctx?.close(); }
    finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
  }
}

await backgroundNotes();
