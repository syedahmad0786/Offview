// End-to-end: manual blur boxes on screen lanes are exact masks. No source pixel inside a box may survive anywhere a
// lane is drawn: the lane player, the viewer (Grid tiles, Director and its filmstrip, the hover preview), the video
// export and the SOP screenshots.
// Setup: the sample DOM session is imported, then four synthetic 1280x720 screen lanes are encoded in the page
// (H.264, a frame every 500 ms, the frame index as 5 black/white squares top left) and stored in abxScreen:
//   -1 small: a 10x10 magenta "secret" on every frame, under a whole-lane box exactly its size
//   -2 large: a 300x200 magenta secret on every frame, under a whole-lane box
//   -3 timed: a 60x60 magenta secret only on the frames from F to E (frames exactly at F and E), under a box from F to E
//   -4 control: a 10x10 yellow square and no box (proves a 10 px patch is visible where it is drawn)
// Each lane also has a purple patch; the DOM snapshots have a green patch. These distinguish page output, screen
// output, and the yellow control in mixed, page-only, and screen-only MP4s.
// Every check counts magenta pixels (R>170, B>170, G<90) in what is drawn: it must be 0. Yellow must be found.
// Then the export fails closed on a lane that stalls (its GOP reads never answer in the export window): a short stall
// is retried and every lane is still in the SOP; a lane that never draws stops the export with a clear message.
// Run: node tests/e2e/screen-mask.mjs   (ABX_SHOTS=dir keeps screenshots)
import { chromium } from 'playwright';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installExportWindowHook } from './export-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + detail : '')); };
const outDir = process.env.ABX_SHOTS || '';
if (outDir) fs.mkdirSync(outDir, { recursive: true });

let xvfb = null, display = process.env.DISPLAY || '';
const haveXvfb = (() => { try { execFileSync('which', ['Xvfb']); return true; } catch (e) { return false; } })();
if (haveXvfb && !process.env.ABX_USE_DISPLAY) {
  const n = 80 + Math.floor(Math.random() * 40);
  xvfb = spawn('Xvfb', [':' + n, '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  display = ':' + n;
  await sleep(800);
}
if (!display) { console.log('SKIP screen mask e2e: no X display and no Xvfb'); process.exit(0); }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-mask-'));
const profile = path.join(tmp, 'profile');
const ext = path.join(tmp, 'extension');
fs.cpSync(process.env.ABX_EXT || path.join(root, 'extension'), ext, { recursive: true });
installExportWindowHook(ext, owner => owner?.__abxTestPatch?.(window));
const errors = [];
const watch = (p, tag) => {
  p.on('pageerror', (e) => errors.push(tag + ': ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|favicon|Content Security Policy|net::ERR/.test(m.text())) errors.push(tag + ' console: ' + m.text()); });
};
const isMagenta = (r, g, b) => r > 170 && b > 170 && g < 90;
const isYellow = (r, g, b) => r > 170 && g > 170 && b < 90;
// counts over a raw RGB(A) buffer
const countRaw = (buf, step) => { let m = 0, y = 0; for (let i = 0; i + 2 < buf.length; i += step) { const r = buf[i], g = buf[i + 1], b = buf[i + 2]; if (isMagenta(r, g, b)) m++; else if (isYellow(r, g, b)) y++; } return { m, y }; };
const pngRaw = (file) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 28 });
const pngCounts = (file) => countRaw(pngRaw(file), 3);
// pixels of the synthetic lanes' flat #808080 background: a lane on screen fills tens of thousands of them
const laneGrey = (file) => { const b = pngRaw(file); let n = 0; for (let i = 0; i + 2 < b.length; i += 3) { const r = b[i], g = b[i + 1], bb = b[i + 2]; if (r >= 118 && r <= 138 && Math.abs(r - g) < 5 && Math.abs(r - bb) < 5) n++; } return n; };
const videoPixels = async (file) => {
  const { streams: [video], format } = JSON.parse(execFileSync('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=format_name', '-of', 'json', file,
  ], { encoding: 'utf8' }));
  const stats = { mp4: /\.mp4$/i.test(file) && format.format_name.split(',').includes('mp4'), frames: 0, magenta: 0, leakFrames: [], yellow: 0, page: 0, screen: 0 };
  // Stream one frame at a time: the full 10 s video decodes to ~1.9 GB of RGB.
  const frame = Buffer.alloc(video.width * video.height * 3);
  const ff = spawn('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
  await new Promise((resolve, reject) => {
    let off = 0, stderr = '';
    ff.stderr.on('data', (d) => { stderr += d; });
    ff.stdout.on('data', (d) => {
      for (let i = 0; i < d.length;) {
        const n = d.copy(frame, off, i, i + Math.min(d.length - i, frame.length - off));
        i += n; off += n;
        if (off !== frame.length) continue;
        let m = 0, y = 0, page = 0, screen = 0;
        for (let j = 0; j < frame.length; j += 3) {
          const r = frame[j], g = frame[j + 1], b = frame[j + 2];
          if (isMagenta(r, g, b)) m++;
          else if (isYellow(r, g, b)) y++;
          else if (g > 210 && r < 50 && b < 50) page++;
          else if (r >= 70 && r <= 135 && g < 70 && b >= 205) screen++;
        }
        if (m && stats.leakFrames.length < 8) stats.leakFrames.push(stats.frames);
        stats.frames++; stats.magenta += m;
        if (y) stats.yellow++;
        if (page > 1000) stats.page++;
        if (screen > 500) stats.screen++;
        off = 0;
      }
    });
    ff.on('error', reject);
    ff.on('close', (code) => code === 0 && off === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code} with ${off} partial frame bytes: ${stderr}`)));
  });
  return stats;
};

const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: false, viewport: null, acceptDownloads: true, env: Object.assign({}, process.env, { DISPLAY: display }),
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--auto-accept-this-tab-capture', '--window-position=0,0', '--window-size=1600,1000', '--no-first-run'],
});
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const E = (p) => 'chrome-extension://' + sw.url().split('/')[2] + '/' + p;
  const lib = ctx.pages()[0] || await ctx.newPage();
  watch(lib, 'library');
  await lib.goto(E('library.html'));
  const dump = JSON.parse(fs.readFileSync(path.join(root, 'samples/sample-session.json'), 'utf8'));
  const addPageControl = (node) => {
    if (node.tagName === 'body') {
      node.childNodes.push({ type: 2, id: 1_000_000_000, tagName: 'div', attributes: {
        style: 'position:fixed;left:36%;top:30%;width:25vw;height:24vh;background:#00ff00;z-index:2147483647;pointer-events:none',
      }, childNodes: [] });
      return true;
    }
    return node.childNodes?.some(addPageControl);
  };
  for (const chunk of dump.chunks) for (const e of chunk.events) if (e.type === 2 && !addPageControl(e.data.node)) throw new Error('Sample snapshot has no body for the page control');
  // ---------- setup: session + four encoded lanes ----------
  const setup = await lib.evaluate(async (dump) => {
    const db = await import('./db.js');
    const { openScreenDB, putLane, putGop } = await import('./screen/store.js');
    const { packGop } = await import('./core/screen-lane.js');
    const afr = await db.openDB();
    const id = await db.importDump(afr, dump);
    const s = await db.get(afr, 'sessions', id);
    const L0 = s.startedAt + 5000, N = 21, STEP = 500, F = L0 + 2000, END = L0 + 6000;
    const W = 1280, H = 720;
    const lanes = [
      { laneId: -1, label: 'Small box', secret: { x: 200, y: 200, w: 10, h: 10 } },
      { laneId: -2, label: 'Large box', secret: { x: 500, y: 300, w: 300, h: 200 } },
      { laneId: -3, label: 'Timed box', secret: { x: 100, y: 500, w: 60, h: 60 }, from: F, to: END },
      { laneId: -4, label: 'Control', control: { x: 200, y: 200, w: 10, h: 10 } },
    ];
    const sdb = await openScreenDB();
    const cv = new OffscreenCanvas(W, H), g = cv.getContext('2d');
    for (const L of lanes) {
      const chunks = [];
      let decoderConfig = null;
      const enc = new VideoEncoder({ output: (c, meta) => { const d = new Uint8Array(c.byteLength); c.copyTo(d); if (meta && meta.decoderConfig) decoderConfig = { codec: meta.decoderConfig.codec, codedWidth: W, codedHeight: H, description: meta.decoderConfig.description ? new Uint8Array(meta.decoderConfig.description) : undefined }; chunks.push({ ts: c.timestamp / 1000, key: c.type === 'key', data: d }); }, error: (e) => { throw e; } });
      enc.configure({ codec: 'avc1.42001f', width: W, height: H, bitrate: 3_000_000, framerate: 2, avc: { format: 'avc' } });
      for (let i = 0; i < N; i++) {
        const ts = L0 + i * STEP;
        g.fillStyle = '#808080'; g.fillRect(0, 0, W, H);
        for (let b = 0; b < 5; b++) { g.fillStyle = (i >> (4 - b)) & 1 ? '#000' : '#fff'; g.fillRect(20 + b * 40, 20, 40, 40); }
        const on = L.secret && (L.from == null || (ts >= L.from && ts <= L.to));
        g.fillStyle = '#6622ee'; g.fillRect(1010, 530, 160, 120);
        if (on) { g.fillStyle = '#ff00ff'; const r = L.secret; g.fillRect(r.x, r.y, r.w, r.h); }
        if (L.control) { g.fillStyle = '#ffff00'; const r = L.control; g.fillRect(r.x, r.y, r.w, r.h); }
        const f = new VideoFrame(cv, { timestamp: Math.round(ts * 1000) });
        enc.encode(f, { keyFrame: i % 10 === 0 });
        f.close();
      }
      await enc.flush(); enc.close();
      const lane = { sessionId: id, laneId: L.laneId, label: L.label, surface: 'window', source: 'extension', w: W, h: H, codec: 'avc1.42001f', decoderConfig,
        startedAt: L0, endedAt: L0 + (N - 1) * STEP, lastFrameAt: L0 + (N - 1) * STEP, state: 'ended', endReason: 'stopped', bytes: 0, frames: N, gops: 0, act: new Uint8Array(12).fill(5) };
      await putLane(sdb, lane);
      let gop = [];
      const flush = async () => { if (!gop.length) return; await putGop(sdb, packGop(gop, { sessionId: id, laneId: L.laneId, codec: 'avc1.42001f', w: W, h: H, decoderConfig }), (cur) => ({ bytes: ((cur && cur.bytes) || 0) + gop.reduce((a, x) => a + x.data.byteLength, 0), gops: ((cur && cur.gops) || 0) + 1 })); gop = []; };
      for (const c of chunks) { if (c.key) await flush(); gop.push(c); }
      await flush();
    }
    // boxes exactly over the secrets (normalised), and a marker on each lane for the SOP
    const boxes = lanes.filter((L) => L.secret).map((L, k) => ({ id: 'b' + k, laneId: L.laneId, x: L.secret.x / W, y: L.secret.y / H, w: L.secret.w / W, h: L.secret.h / H, from: L.from ?? null, to: L.to ?? null }));
    const saved = await chrome.runtime.sendMessage({ cmd: 'session.screenBlur', id, boxes });
    const tx = afr.transaction('steps', 'readwrite');
    for (const L of lanes) tx.objectStore('steps').add({ sessionId: id, tabId: L.laneId, ts: L.laneId === -3 ? END : L0 + 3000 + (-L.laneId) * 700, kind: 'marker', label: 'Look at ' + L.label });
    await new Promise((r) => { tx.oncomplete = r; });
    return { id, L0, F, END, N, STEP, saved: saved && saved.ok, boxes: (saved && saved.boxes || []).length };
  }, dump);
  check('setup: session imported, 4 lanes encoded and stored, 3 boxes saved', setup.saved && setup.boxes === 3, JSON.stringify(setup));
  const { id, L0, F, END, N, STEP } = setup;
  const limit = await lib.evaluate(async id => {
    const { openDB, get } = await import('./db.js');
    const { MAX_SCREEN_MASKS } = await import('./core/screen-blur.js');
    const db = await openDB();
    const save = boxes => chrome.runtime.sendMessage({ cmd: 'session.screenBlur', id, boxes });
    const original = (await get(db, 'sessions', id)).screenBlur;
    try {
      const full = Array.from({ length: MAX_SCREEN_MASKS }, (_, n) => ({ ...original[n % original.length], id: `mask-${n}` }));
      const accepted = await save(full);
      const refused = await save([...full.slice().reverse(), { ...full[0], id: 'overflow' }]);
      const persisted = (await get(db, 'sessions', id)).screenBlur;
      return accepted?.ok && !!refused?.error && persisted.length === MAX_SCREEN_MASKS &&
        persisted.every((box, i) => box.id === full[i].id);
    } finally { await save(original); db.close(); }
  }, id);
  check('a 201st screen mask is rejected without truncating or replacing stored protection', limit);
  const times = [];
  for (let i = 0; i < N; i++) times.push(L0 + i * STEP, L0 + i * STEP + 250);
  times.push(L0 + (N - 1) * STEP + 1, F, END, END + 1, END + 499);

  // ---------- 1. the lane player ----------
  const player = await lib.evaluate(async ({ id, times, F, END, L0, STEP }) => {
    const { ScreenLanePlayer } = await import('./screen/player.js');
    const { openScreenDB, getLanes } = await import('./screen/store.js');
    const sdb = await openScreenDB();
    const lanes = await getLanes(sdb, id);
    const boxes = await new Promise((res) => { const q = indexedDB.open('afr'); q.onsuccess = () => { const g = q.result.transaction('sessions').objectStore('sessions').get(id); g.onsuccess = () => res(g.result.screenBlur || []); }; });
    const out = {};
    for (const lane of lanes) {
      const p = new ScreenLanePlayer({ db: sdb, sessionId: id, lane, root: document.body, boxes: () => boxes, start: lane.startedAt });
      await p.ready;
      const box = boxes.find((b) => b.laneId === lane.laneId);
      const { width: W, height: H } = p.canvas;
      const rect = box && { x: Math.round(box.x * W), y: Math.round(box.y * H), w: Math.round(box.w * W), h: Math.round(box.h * H) };
      let m = 0, y = 0, covered = 0, uncovered = 0;
      const leaks = [], wrongMask = [];
      for (const T of times) {
        p.show(T);
        const t0 = performance.now();
        while (!(p.settled ? p.settled() : p.readyFor(T)) && performance.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 5));
        const d = p.ctx.getImageData(0, 0, p.canvas.width, p.canvas.height).data;
        let mm = 0;
        for (let i = 0; i < d.length; i += 4) { if (d[i] > 170 && d[i + 2] > 170 && d[i + 1] < 90) mm++; else if (d[i] > 170 && d[i + 1] > 170 && d[i + 2] < 90) y++; }
        if (mm) leaks.push(Math.round(T - lane.startedAt) + 'ms:' + mm);
        m += mm;
        if (rect) {
          const filled = (x, y) => { const i = (y * W + x) * 4; return d[i] === 216 && d[i + 1] === 209 && d[i + 2] === 196 && d[i + 3] === 255; };
          const grey = (x, y) => { const i = (y * W + x) * 4; return [d[i], d[i + 1], d[i + 2]].every((v) => v >= 118 && v <= 138); };
          const { x, y, w, h } = rect;
          const frameT = L0 + Math.floor((T - L0) / STEP) * STEP;
          const active = lane.laneId !== -3 || (frameT >= F && frameT <= END);
          let exact = p.settled() && p.drawnT === frameT && grey(x - 12, y) && grey(x + w + 12, y) && grey(x, y - 12) && grey(x, y + h + 12);
          if (active) {
            covered++;
            for (let cy = y; exact && cy < y + h; cy++) for (let cx = x; exact && cx < x + w; cx++) exact = filled(cx, cy);
          } else {
            uncovered++;
            exact &&= grey(x + Math.floor(w / 2), y + Math.floor(h / 2));
          }
          if (!exact) wrongMask.push(T - L0);
        }
      }
      // the stage's past-the-end offset (dur + 1) through the replayer interface
      p.pause(lane.endedAt - lane.startedAt + 1);
      const t0 = performance.now();
      while (!p.settled() && performance.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 5));
      const d = p.ctx.getImageData(0, 0, p.canvas.width, p.canvas.height).data;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 170 && d[i + 2] > 170 && d[i + 1] < 90) { m++; leaks.push('end+1'); break; }
      out[lane.laneId] = { magenta: m, yellow: y, leaks: leaks.slice(0, 6), covered, uncovered, wrongMask: wrongMask.slice(0, 6) };
      p.destroy();
    }
    return out;
  }, { id, times, F, END, L0, STEP });
  check('player: no masked pixel survives on the small (10x10) box lane, at any frame', player[-1] && player[-1].magenta === 0, JSON.stringify(player[-1]));
  check('player: no masked pixel survives on the large box lane', player[-2] && player[-2].magenta === 0, JSON.stringify(player[-2]));
  check('player: the timed box covers its first and last frame and the time that last frame stays on screen', player[-3] && player[-3].magenta === 0, JSON.stringify(player[-3]));
  check('player: a 10x10 patch with no box is visible (control)', player[-4] && player[-4].yellow > 0, JSON.stringify(player[-4]));
  check('player: every pixel of each active box is the exact opaque fill, with nearby source pixels and inactive timed frames intact',
    [-1, -2, -3].every((lane) => player[lane].covered > 0 && player[lane].wrongMask.length === 0) && player[-3].uncovered > 0, JSON.stringify(player));

  const copyPaths = await lib.evaluate(async ({ id, L0, STEP }) => {
    const { ScreenLanePlayer } = await import('./screen/player.js');
    const { openScreenDB, getLanes } = await import('./screen/store.js');
    const db = await openScreenDB();
    const lane = (await getLanes(db, id)).find(l => l.laneId === -1);
    let boxes = [];
    const p = new ScreenLanePlayer({ db, sessionId: id, lane, root: document.body, boxes: () => boxes });
    const sample = () => [...p.readPixel(205, 205)].join(',');
    const mask = '216,209,196,255';
    const waitFor = async fn => {
      const until = performance.now() + 3000;
      while (!fn()) {
        if (performance.now() >= until) throw new Error('Timed out waiting for the screen frame');
        await new Promise(r => setTimeout(r, 5));
      }
    };
    const original = VideoFrame.prototype.copyTo;
    let finish, copied = false, race = false;
    const pending = new Promise(r => { finish = r; });
    try {
      const buffers = new Set();
      for (const T of [L0, L0 + STEP, L0 + 2 * STEP, L0 + 3 * STEP]) {
        p.show(T);
        await waitFor(() => p.readyFor(T));
        buffers.add(p.pixels);
      }
      const unmasked = sample();
      const staleT = L0 + 4 * STEP;
      VideoFrame.prototype.copyTo = async function (...args) {
        const result = await original.apply(this, args);
        if (this.timestamp === staleT * 1000) { copied = true; await pending; }
        return result;
      };
      p.on('draw', T => { race ||= T === staleT; });
      p.show(staleT);
      await waitFor(() => copied);
      boxes = [{ id: 'test', laneId: lane.laneId, x: 200 / lane.w, y: 200 / lane.h, w: 10 / lane.w, h: 10 / lane.h }];
      p.redraw();
      const immediate = sample() === mask;
      p.show(L0);
      p.retry();
      await waitFor(() => p.readyFor(L0));
      finish();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterRewind = p.readyFor(L0) && p.drawnT === L0 && sample() === mask && !race;
      VideoFrame.prototype.copyTo = () => Promise.reject(new Error('Test: packed copy unavailable'));
      p.show(L0 + STEP);
      await waitFor(() => p.readyFor(L0 + STEP));
      const fallback = !p.pixels && p.drawnT === L0 + STEP && sample() === mask;
      return { buffers: buffers.size, copied: !buffers.has(null), unmasked, immediate, afterRewind, fallback };
    } finally {
      finish();
      VideoFrame.prototype.copyTo = original;
      p.destroy();
      db.close();
    }
  }, { id, L0, STEP });
  check('player reuses two pixel buffers and keeps edited masks visible through rewind and packed copy failure',
    copyPaths.buffers === 2 && copyPaths.copied && copyPaths.unmasked !== '216,209,196,255' &&
    copyPaths.immediate && copyPaths.afterRewind && copyPaths.fallback, JSON.stringify(copyPaths));

  // ---------- 2. the viewer ----------
  const v = await ctx.newPage();
  await v.addInitScript(() => { window.__abxExportInStudio = true; });
  watch(v, 'viewer');
  await v.setViewportSize({ width: 1500, height: 920 });
  await v.goto(E('viewer.html?session=' + encodeURIComponent(id)));
  await v.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 30000 });
  // reads every screen tile's canvas at T: magenta count, frame index (5 squares), and whether it answered T
  const tilesAt = (T) => v.evaluate(async (T) => {
    const s = window.__abx;
    s.T = T; s.stage.seek(T);
    const t0 = performance.now();
    const screens = () => [...s.stage.tiles.values()].filter((t) => t.tab.kind === 'screen' && t.visible && t.r && t.tier !== 'card');
    while (performance.now() - t0 < 4000) { await new Promise((r) => requestAnimationFrame(r)); if (screens().every((t) => t.r.settled() && Math.abs(t.r.drawnFor - T) < 2)) break; }
    return screens().map((t) => {
      const d = t.r.ctx.getImageData(0, 0, t.r.canvas.width, t.r.canvas.height).data, W = t.r.canvas.width;
      let m = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 170 && d[i + 2] > 170 && d[i + 1] < 90) m++;
      let idx = 0; for (let b = 0; b < 5; b++) { const o = (40 * W + 40 + b * 40) * 4; idx = idx * 2 + ((d[o] + d[o + 1] + d[o + 2]) / 3 < 128 ? 1 : 0); }
      return { lane: t.tab.tabId, tier: t.tier, m, idx, drawnFor: t.r.drawnFor };
    });
  }, T);
  const shot = async (name) => { const f = path.join(tmp, name + '.png'); await v.screenshot({ path: f }); if (outDir) fs.copyFileSync(f, path.join(outDir, name + '.png')); return pngCounts(f); };
  await v.click('#mGrid');
  await sleep(400);
  const gridT = [F, END, END + 250, L0 + 4000, L0 + 5000];
  const grid = [];
  for (const T of gridT) grid.push({ T: T - L0, tiles: await tilesAt(T), page: await shot('grid-' + (T - L0)) });
  // a paused seek back by one second must show the earlier frame
  const back = await tilesAt(L0 + 4000);
  const want = (T) => Math.floor((T - L0) / STEP);
  console.log(JSON.stringify(grid.map((g) => ({ T: g.T, page: g.page, tiles: g.tiles.map((t) => `${t.lane}:${t.tier}:m${t.m}:#${t.idx}`) }))));
  check('viewer Grid: every screen tile is drawn (4 of 4)', grid.every((g) => g.tiles.length === 4), grid.map((g) => g.tiles.length).join(','));
  check('viewer Grid: no masked pixel in any screen tile canvas', grid.every((g) => g.tiles.every((t) => t.m === 0)));
  check('viewer Grid: no masked pixel on the page as displayed; the unmasked control square is visible', grid.every((g) => g.page.m === 0) && grid.every((g) => g.page.y > 0), grid.map((g) => `m${g.page.m}/y${g.page.y}`).join(' '));
  check('viewer Grid: every screen tile shows the frame for the clock (no tile lags)', grid.every((g) => g.tiles.every((t) => t.idx === want(g.T + L0))), grid.map((g) => g.tiles.map((t) => t.idx).join('/') + '=' + want(g.T + L0)).join(' '));
  check('viewer: a paused seek back by 1 s shows the earlier frame on every screen tile', back.every((t) => t.idx === want(L0 + 4000)), back.map((t) => t.idx).join('/'));
  // speed: a player created by a 2x stage plays at 2x
  const speed = await v.evaluate(() => {
    const s = window.__abx; s.stage.setSpeed(2);
    const t = [...s.stage.tiles.values()].find((x) => x.tab.kind === 'screen');
    s.stage.dropReplayer(t); s.stage.ensureReplayer(t);
    const sp = t.r.speed; s.stage.setSpeed(1); return sp;
  });
  check('viewer: a screen player made while the stage runs at 2x plays at 2x', speed === 2, String(speed));
  // Director at each lane's marker: main tile and filmstrip thumbnails, as displayed
  await v.click('#mDirector');
  const dirShots = [];
  for (const T of [END, END + 250, L0 + 3700]) { await tilesAt(T); await sleep(300); dirShots.push(await shot('director-' + (T - L0))); }
  check('viewer Director and filmstrip: no masked pixel as displayed', dirShots.every((c) => c.m === 0), dirShots.map((c) => `m${c.m}/y${c.y}`).join(' '));
  // hover preview over the timed lane just after its last masked frame
  if (!(await v.evaluate(() => window.__abx.layout.tlOpen))) { await v.evaluate(() => document.activeElement && document.activeElement.blur()); await v.keyboard.press('t'); await sleep(500); }
  const hov = await v.evaluate(async ({ T }) => {
    const s = window.__abx;
    const tl = s.tl;
    const lane = document.querySelector('.tl-lane[data-tab="-3"]');
    if (!lane) return { ok: false, why: 'no lane row' };
    lane.scrollIntoView({ block: 'nearest' }); // seven lanes can be taller than the timeline
    const r = lane.getBoundingClientRect();
    const x = r.left + tl.x(T);
    return { ok: true, y: r.top + r.height / 2, x, left: r.left, width: r.width };
  }, { T: END + 250 });
  let hovCounts = null;
  if (hov.ok) {
    await v.mouse.move(hov.x, hov.y); await sleep(900);
    const vis = await v.evaluate(() => !document.getElementById('tlPreview').hidden && !!document.querySelector('#tlPreview canvas'));
    hovCounts = await shot('hover-preview');
    check('hover preview on a screen lane shows its video with no masked pixel', vis && hovCounts.m === 0, JSON.stringify({ vis, ...hovCounts }));
  } else check('hover preview on a screen lane shows its video with no masked pixel', false, JSON.stringify(hov));

  // ---------- 3. mixed, page-only, and screen-only video exports ----------
  const openVideo = async (from, to) => {
    await v.evaluate(({ from, to }) => window.__abx.tl.setSelection({ from, to }), { from, to });
    await v.click('#export');
    await v.waitForSelector('#insExport[data-open]');
    for (const s of ['[data-kind="video"]', '[data-fmt="16x9"]', '[data-layout="grid"]', '[data-length="sel"]', '[data-fps="30"]', '[data-speed="1"]']) await v.click(s);
    await v.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
    for (const k of ['captions', 'camera', 'skip']) {
      const el = await v.$(`[data-opt="${k}"]`);
      if (el && await el.isChecked()) await el.evaluate((i) => { i.checked = false; i.dispatchEvent(new Event('change')); });
    }
  };
  const include = v.locator('#xdScreen');
  const rows = (kind) => v.locator(`.xd-tab[data-lane-kind="${kind}"] [data-scene-tab]`);
  const rowState = (kind) => rows(kind).evaluateAll((inputs) => inputs.map((i) => ({ id: i.id, checked: i.checked, disabled: i.disabled, visible: i.getClientRects().length > 0 })));
  const excluded = (xs) => xs.length === 4 && xs.every((x) => x.visible && !x.checked && x.disabled);
  const included = (xs) => xs.length === 4 && xs.every((x) => x.checked && !x.disabled);
  const exportVideo = async (name, timeout = 300000) => {
    await v.evaluate(() => { window.__abxLastExport = null; });
    const pending = v.waitForEvent('download', { timeout });
    pending.catch(() => {});
    await v.click('[data-go]');
    const result = v.waitForFunction(() => window.__abxLastExport, null, { timeout }).then(h => h.jsonValue());
    const dl = await Promise.race([pending, result.then(x => {
      if (x.status !== 'done') throw new Error(`${name}: ${x.status}: ${x.message || x.reason}`);
      return pending;
    })]);
    const file = path.join(tmp, name + '-' + dl.suggestedFilename());
    await dl.saveAs(file);
    if (outDir) execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', name === 'export-grid-masked' ? '4.2' : '1.0', '-i', file, '-frames:v', '1', path.join(outDir, name + '.png')]);
    const { diag } = await result;
    return { ...await videoPixels(file), source: diag?.source, rangeReads: diag?.rangeReads || 0, renderer: diag?.window, restrict: diag?.restrict };
  };

  await openVideo(L0, L0 + 10000);
  const defaultRows = await rowState('screen');
  const defaultPages = await rowState('page');
  check('video picker: screen inclusion starts off with four visible, disabled, unselected lanes', !(await include.isChecked()) && excluded(defaultRows), JSON.stringify(defaultRows));
  await include.check();
  const mixedRows = await rowState('screen');
  const mixedPages = await rowState('page');
  check('video picker: enabling screen inclusion selects all lanes without changing the page selection',
    included(mixedRows) && mixedPages.length === dump.tabs.length && mixedPages.some((p) => p.checked) && JSON.stringify(mixedPages) === JSON.stringify(defaultPages),
    JSON.stringify({ screens: mixedRows, pages: mixedPages }));
  const mixed = await exportVideo('export-grid-masked');
  check('mixed MP4: page and masked lanes are visible, the unmasked 10×10 control survives, and no frame leaks magenta',
    mixed.mp4 && mixed.frames > 250 && mixed.magenta === 0 && mixed.yellow > mixed.frames * 0.9 && mixed.page > mixed.frames * 0.9 && mixed.screen > mixed.frames * 0.9, JSON.stringify(mixed));

  await openVideo(F, F + 1000);
  await include.check();
  await v.evaluate(() => {
    window.__abxMaskCaptureRequests = 0;
    window.__abxMaskHiddenPopups = 0;
    window.__abxTestPatch = surface => {
      surface.navigator.mediaDevices.getDisplayMedia = () => {
        window.__abxMaskCaptureRequests++;
        return Promise.reject(new Error('Unexpected picker for in-tab screen export'));
      };
      if (surface.top === surface) {
        window.__abxMaskHiddenPopups++;
        Object.defineProperty(surface.document, 'visibilityState', { configurable: true, value: 'hidden' });
      }
    };
  });
  try {
    const fallback = await exportVideo('export-in-tab-masked', 30_000);
    const startup = await v.evaluate(() => ({ popups: window.__abxMaskHiddenPopups, pickers: window.__abxMaskCaptureRequests }));
    check('in-tab mixed MP4 after one hidden popup: native page and screen frames retain the exact masks with no sharing prompt',
      startup.popups === 1 && startup.pickers === 0 && fallback.renderer === 'studio-tab' && fallback.restrict === 'dom-subtree' &&
      fallback.mp4 && fallback.frames > 25 && fallback.magenta === 0 && fallback.yellow > fallback.frames * 0.9 &&
      fallback.page > fallback.frames * 0.9 && fallback.screen > fallback.frames * 0.9, JSON.stringify({ ...startup, ...fallback }));
  } finally {
    await v.evaluate(() => {
      window.__abxTestPatch = null;
      localStorage.removeItem('abx.export.studio-tab');
    });
  }

  await openVideo(F, F + 3000);
  await include.check();
  await include.uncheck();
  const pageScreenRows = await rowState('screen');
  const pageRows = await rowState('page');
  check('video picker: disabling screen inclusion restores pages-only', !(await include.isChecked()) && excluded(pageScreenRows) && pageRows.some((p) => p.checked) &&
    JSON.stringify(pageRows) === JSON.stringify(defaultPages), JSON.stringify({ screens: pageScreenRows, pages: pageRows }));
  const pageOnly = await exportVideo('export-pages-only');
  check('pages-only MP4: page control is present and screen-lane pixels are absent',
    pageOnly.mp4 && pageOnly.frames > 60 && pageOnly.page > pageOnly.frames * 0.9 && pageOnly.screen === 0 && pageOnly.magenta === 0, JSON.stringify(pageOnly));

  await openVideo(F, F + 3000);
  await include.check();
  for (const row of await rowState('page')) await v.locator(`#${row.id}`).uncheck();
  const controlIndex = await v.evaluate(() => window.__abx.model.tabs.findIndex((t) => t.tabId === -4));
  const controlRow = rows('screen').and(v.locator(`#xdTab${controlIndex}`));
  await controlRow.uncheck();
  const screenOnlyRows = await rowState('screen');
  const screenOnlyPages = await rowState('page');
  check('video picker: screen-only is valid with all page rows unchecked and one screen lane deselected',
    await include.isChecked() && screenOnlyRows.length === 4 && screenOnlyRows.every((row) => !row.disabled && row.checked === (row.id !== `xdTab${controlIndex}`)) &&
    screenOnlyPages.length === dump.tabs.length && screenOnlyPages.every((p) => !p.checked) && await v.locator('[data-go]').isEnabled(),
    JSON.stringify({ screens: screenOnlyRows, pages: screenOnlyPages }));
  await v.uncheck('#xdBlur');
  const screenOnly = await exportVideo('export-screens-only');
  check('unblurred screen-only MP4: masked lanes render without page pixels, the deselected control, or any magenta',
    screenOnly.mp4 && screenOnly.frames > 60 && screenOnly.screen > screenOnly.frames * 0.9 && screenOnly.page === 0 && screenOnly.yellow === 0 && screenOnly.magenta === 0, JSON.stringify(screenOnly));

  // ---------- 4. SOP export (screenshots at the lane markers) ----------
  await v.evaluate(() => window.__abx.tl.setSelection(null));
  await v.click('#export');
  await v.waitForSelector('#insExport[data-open]'); await v.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
  await v.click('[data-kind="sop"]');
  await include.check();
  const sopP = v.waitForEvent('download', { timeout: 300000 });
  await v.click('[data-go]');
  const sop = await sopP;
  const zip = path.join(tmp, 'sop.zip');
  await sop.saveAs(zip);
  const sopDir = path.join(tmp, 'sop');
  execFileSync('unzip', ['-q', '-o', zip, '-d', sopDir]);
  const pngs = execFileSync('find', [sopDir, '-name', '*.png'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  let sm = 0, sy = 0, sl = 0;
  for (const p of pngs) { const c = pngCounts(p); sm += c.m; if (c.y) sy++; if (laneGrey(p) > 50000) sl++; }
  check('SOP: no masked pixel in any screenshot; the lanes and the control are in them', pngs.length > 0 && sm === 0 && sy > 0 && sl >= 4, `${pngs.length} images, magenta ${sm} px, control in ${sy}, a lane in ${sl}`);

  // ---------- 5. without "Include screen video" (the default), no screen lane is exported ----------
  await v.click('#export');
  await v.waitForSelector('#insExport[data-open]'); await v.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
  await v.click('[data-kind="sop"]');
  const defaultOff = !(await include.isChecked());
  const sop2P = v.waitForEvent('download', { timeout: 300000 });
  await v.click('[data-go]');
  const zip2 = path.join(tmp, 'sop2.zip');
  await (await sop2P).saveAs(zip2);
  const sop2 = path.join(tmp, 'sop2');
  execFileSync('unzip', ['-q', '-o', zip2, '-d', sop2]);
  const md2 = fs.readFileSync(path.join(sop2, 'sop.md'), 'utf8');
  const pngs2 = execFileSync('find', [sop2, '-name', '*.png'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  let l2 = 0; for (const p of pngs2) if (laneGrey(p) > 50000) l2++;
  check('default export (box unticked) leaves screen video out: no lane image, no lane step in the SOP', defaultOff && l2 === 0 && !/Look at /.test(md2) && pngs2.length === pngs.length - 4, `checkbox off by default: ${defaultOff}, ${pngs2.length} images (with lanes ${pngs.length}), a lane in ${l2}, lane steps in text: ${/Look at /.test(md2)}`);

  // ---------- 6. a lane that stalls: the export retries it, and fails closed if it never draws ----------
  // Reads of lane -2's GOPs in the export window never answer while stall.left > 0 (each read uses one).
  const stalledSop = async (left) => {
    await v.evaluate((left) => {
      window.__abxLastExport = null;
      window.__stall = { left, hung: 0 };
      window.__abxTestPatch = (w) => {
        const st = window.__stall;
        const get = w.IDBObjectStore.prototype.get;
        w.IDBObjectStore.prototype.get = function (key) {
          if (this.name === 'gops' && Array.isArray(key) && key[1] === -2 && st.left > 0) { st.left--; st.hung++; return {}; }
          return get.call(this, key);
        };
      };
    }, left);
    await v.click('#export');
    await v.waitForSelector('#insExport[data-open]'); await v.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
    await v.click('[data-kind="sop"]');
    await include.check();
    const dl = [];
    const onDl = (d) => dl.push(d);
    v.on('download', onDl);
    await v.click('[data-go]');
    await v.waitForFunction(() => window.__abxLastExport, null, { timeout: 300000, polling: 250 });
    await sleep(500);
    v.off('download', onDl);
    const x = await v.evaluate(() => ({ status: window.__abxLastExport.status, message: window.__abxLastExport.message || '', images: window.__abxLastExport.images, retries: (window.__abxLastExport.diag || {}).screenRetries || 0, hung: window.__stall.hung, toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | ') }));
    await v.evaluate(() => { window.__abxTestPatch = null; window.__stall = null; });
    let lanes = 0, files = 0, name = '';
    if (dl.length) {
      name = dl[0].suggestedFilename();
      const z = path.join(tmp, 'stall-' + left + '.zip'), d = path.join(tmp, 'stall-' + left);
      await dl[0].saveAs(z);
      execFileSync('unzip', ['-q', '-o', z, '-d', d]);
      const ps = execFileSync('find', [d, '-name', '*.png'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
      files = ps.length;
      for (const p of ps) if (laneGrey(p) > 50000) lanes++;
    }
    return { ...x, downloads: dl.length, name, files, lanes };
  };
  const brief = await stalledSop(2);
  check('export: a screen lane that stalls briefly is asked again, and the SOP still shows every lane drawn', brief.status === 'done' && brief.hung === 2 && brief.retries >= 1 && brief.files === pngs.length && brief.lanes >= 4, JSON.stringify(brief));
  const never = await stalledSop(Infinity);
  check('export: a screen lane that never draws fails the export with a clear message, and no image of it is saved', never.status === 'failed' && /screen lane "Large box" did not draw its frame/.test(never.message) && /Export (failed|stopped): the screen lane/.test(never.toast) && never.lanes < 4 && (!never.downloads || /partial/.test(never.name)), JSON.stringify(never));

  await v.evaluate(async (id) => {
    const { get, openDB, editReplaySource } = await import('./db.js');
    const { LONG_REPLAY_MS } = await import('./core/replay-window.js');
    const db = await openDB();
    try {
      const s = await get(db, 'sessions', id);
      await editReplaySource(db, id, { endedAt: s.startedAt + LONG_REPLAY_MS });
    }
    finally { db.close(); }
  }, id);
  await v.reload();
  await v.waitForFunction(() => window.__abx?.replay && window.__abx?.stage);
  await openVideo(F, F + 2000);
  await v.click('[data-layout="director"]');
  await include.check();
  for (const row of await rowState('page')) await v.locator(`#${row.id}`).uncheck();
  const keep = await v.evaluate(() => __abx.model.tabs.findIndex(t => t.tabId === -3));
  for (const row of await rowState('screen')) if (row.id !== `xdTab${keep}`) await v.locator(`#${row.id}`).uncheck();
  const indexed = await exportVideo('export-indexed-screen-only');
  check('indexed Director export reads the selected screen lane without a page checkpoint and applies its exact mask',
    indexed.mp4 && indexed.frames === 60 && indexed.rangeReads > 0 && indexed.screen === indexed.frames && indexed.magenta === 0 && indexed.page === 0,
    JSON.stringify(indexed));

  const range = { from: L0 + 5250, to: L0 + 8250 };
  const saving = await v.evaluate(async range => {
    const { openDB, get, put } = await import('./db.js');
    const db = await openDB();
    const id = 'synthetic-still-saving';
    try {
      await put(db, 'sessions', { id, startedAt: Date.now() - 10000, endedAt: Date.now() });
      const result = await chrome.runtime.sendMessage({ cmd: 'session.trim', id, range });
      const row = await get(db, 'sessions', id);
      return { error: result.error, sealedAt: row.sealedAt, trim: row.trim, pending: row.pendingScreenTrim };
    } finally { db.close(); }
  }, range);
  check('a trim during the recording write grace period refuses without sealing the source', /still saving/.test(saving.error) &&
    !saving.sealedAt && !saving.trim && !saving.pending, JSON.stringify(saving));
  await v.evaluate(async ({ id, L0 }) => {
    const { openScreenDB, getLane, getGop, putLane, putGop } = await import('./screen/store.js');
    const db = await openScreenDB();
    try {
      const lane = await getLane(db, id, -1);
      const gop = await getGop(db, id, -1, L0);
      await putLane(db, { ...lane, laneId: -5, label: 'Outside range', endedAt: L0 + 4999, lastFrameAt: gop.t1, bytes: 0, frames: 0, gops: 0 });
      await putGop(db, { ...gop, laneId: -5 }, () => ({ bytes: gop.bytes, frames: gop.n, gops: 1 }));
    } finally { db.close(); }
  }, { id, L0 });
  const trim = (range) => v.evaluate(({ id, range }) => chrome.runtime.sendMessage({ cmd: 'session.trim', id, range }), { id, range });
  const readTrim = () => v.evaluate(async id => {
    const { openDB, get } = await import('./db.js');
    const { openScreenDB, getLanes, gopTimes } = await import('./screen/store.js');
    const db = await openDB(), sd = await openScreenDB();
    try {
      const { trim, pendingScreenTrim, sourceRevision, sealedAt } = await get(db, 'sessions', id);
      const pageKeys = await Promise.all(['chunks2', 'steps', 'replayPages'].map(store => new Promise((resolve, reject) => {
        const req = db.transaction(store).objectStore(store).index('session').getAllKeys(id);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      })));
      const lanes = await Promise.all((await getLanes(sd, id)).map(async l => ({
        id: l.laneId, gops: await gopTimes(sd, id, l.laneId), trimmed: l.trimmed,
      })));
      return { trim, pendingScreenTrim, sourceRevision, sealedAt, pageKeys, lanes, outsideGops: await gopTimes(sd, id, -5) };
    } finally { db.close(); sd.close(); }
  }, id);
  const fault = async (dbName, run) => {
    await sw.evaluate((dbName) => {
      const p = IDBObjectStore.prototype;
      const put = p.put, del = p.delete;
      globalThis.restoreTrimFault = () => { p.put = put; p.delete = del; };
      p.put = function (value, ...args) {
        if (this.transaction.db.name === 'afr' && this.name === 'sessions' && ((dbName === 'afr' && value.trim) ||
            (dbName === 'summary' && value.trim && value.pendingScreenTrim === null))) {
          const req = put.call(this, value, ...args);
          this.transaction.abort();
          return req;
        }
        return put.call(this, value, ...args);
      };
      p.delete = function (...args) {
        const req = del.apply(this, args);
        if (this.transaction.db.name === dbName && this.name === 'gops') this.transaction.abort();
        return req;
      };
    }, dbName);
    try { return await run(); }
    finally { await sw.evaluate(() => { globalThis.restoreTrimFault(); delete globalThis.restoreTrimFault; }); }
  };
  const original = await readTrim();
  const pageFailure = await fault('afr', () => trim(range));
  const afterPageFailure = await readTrim();
  check('page trim abort reports failure without trimming screen storage', !!pageFailure.error && !pageFailure.partial &&
    JSON.stringify(afterPageFailure) === JSON.stringify(original), JSON.stringify(pageFailure));
  const screenFailure = await fault('abxScreen', () => trim(range));
  const afterScreenFailure = await readTrim();
  check('screen transaction abort reports partial trim and persists the exact retry range without losing any screen GOPs',
    !!screenFailure.error && screenFailure.partial === true && JSON.stringify(afterScreenFailure.pendingScreenTrim) === JSON.stringify(range) &&
    JSON.stringify(afterScreenFailure.lanes) === JSON.stringify(original.lanes), JSON.stringify({ screenFailure, pending: afterScreenFailure.pendingScreenTrim }));
  const differentRange = await trim({ from: range.from + 500, to: range.to });
  check('when a trim is incomplete, a different range cannot replace the saved retry',
    !!differentRange.error && differentRange.partial && JSON.stringify(differentRange.retryRange) === JSON.stringify(range) &&
    JSON.stringify(await readTrim()) === JSON.stringify(afterScreenFailure), JSON.stringify(differentRange));
  await v.reload();
  await v.waitForFunction(() => window.__abx?.replay && window.__abx?.stage);
  const recovery = await v.locator('#trimRecoveryStatus').textContent();
  check('Studio reopens with a visible incomplete-trim status and an enabled retry even without a selection',
    /Trim incomplete/.test(recovery) && await v.locator('#trimRecovery').isVisible() && await v.locator('#trimRetry').isEnabled() &&
    await v.evaluate(() => !__abx.sel), recovery);
  if (outDir) await v.screenshot({ path: path.join(outDir, 'screen-trim-retry.png') });
  const reloaded = v.waitForEvent('load');
  await v.click('#trimRetry');
  await reloaded;
  await v.waitForFunction(() => window.__abx?.replay && window.__abx?.stage);
  const afterRetry = await readTrim();
  check('retry completes the pending screen trim, drops the outside lane and preserves only the boundary GOP',
    !afterRetry.pendingScreenTrim && afterRetry.sourceRevision === afterScreenFailure.sourceRevision && !afterRetry.outsideGops.length && afterRetry.lanes.length === 4 &&
    afterRetry.lanes.every(l => l.gops.length === 1 && l.gops[0] === L0 + 5000 && l.trimmed?.from === range.from && l.trimmed?.to === range.to),
    JSON.stringify(afterRetry));
  const narrow = { from: L0 + 5750, to: L0 + 7250 };
  await v.evaluate(range => { __abx.trimUndoMs = 1500; __abx.tl.setSelection(range); }, narrow);
  await fault('summary', async () => {
    const narrowed = v.waitForEvent('load');
    // Trim asks nothing first: it waits out its Undo toast, then trims
    await v.click('#trimSel');
    await v.waitForSelector('.toast--action');
    if (outDir) await v.screenshot({ path: path.join(outDir, 'screen-trim-undo.png') });
    await narrowed;
    await v.waitForFunction(() => window.__abx?.replay && window.__abx?.stage);
  });
  const afterSummaryFault = await readTrim();
  const shown = await v.locator('#trimRecoveryStatus').textContent();
  check('a failed summary write reloads Studio into the kept range with a retry, not a success',
    /summary could not be saved/.test(shown) && JSON.stringify(afterSummaryFault.pendingScreenTrim) === JSON.stringify(narrow) &&
    await v.evaluate(({ from, to }) => __abx.model.start === from && __abx.model.end === to, narrow), shown);
  if (outDir) await v.screenshot({ path: path.join(outDir, 'screen-trim-reload.png') });
  const summarized = v.waitForEvent('load');
  await v.click('#trimRetry');
  await summarized;
  await v.waitForFunction(() => window.__abx?.replay && window.__abx?.stage);
  const afterNarrow = await readTrim();
  check('retrying a failed summary does not alter the already-trimmed page and screen data',
    !afterNarrow.pendingScreenTrim && afterNarrow.sourceRevision === afterSummaryFault.sourceRevision &&
    JSON.stringify(afterNarrow.pageKeys) === JSON.stringify(afterSummaryFault.pageKeys) &&
    JSON.stringify(afterNarrow.lanes) === JSON.stringify(afterSummaryFault.lanes));
  const bounds = await v.evaluate(() => ({ start: __abx.model.start, end: __abx.model.end,
    screens: __abx.model.tabs.filter(t => t.kind === 'screen').map(t => [t.start, t.end]) }));
  await v.click('#mGrid');
  const edge = await tilesAt(narrow.from);
  const tail = await tilesAt(narrow.to);
  check('narrowing inside one GOP persists exact bounds; Studio decodes the preceding keyframe and the final in-range frame',
    !afterNarrow.pendingScreenTrim && afterNarrow.lanes.length === 4 && afterNarrow.lanes.every(l => l.gops.length === 1 && l.trimmed?.from === narrow.from && l.trimmed?.to === narrow.to) &&
    bounds.start === narrow.from && bounds.end === narrow.to && bounds.screens.length === 4 && bounds.screens.every(([a, b]) => a === narrow.from && b === narrow.to) &&
    edge.some(t => t.idx === want(narrow.from) && t.drawnFor === narrow.from) && tail.some(t => t.idx === want(narrow.to) && t.drawnFor === narrow.to),
    JSON.stringify({ bounds, edge, tail }));
  const outside = await v.evaluate(async ({ id, narrow }) => {
    const { openScreenDB, getLane } = await import('./screen/store.js');
    const { ScreenLanePlayer } = await import('./screen/player.js');
    const db = await openScreenDB();
    const player = new ScreenLanePlayer({ db, sessionId: id, lane: await getLane(db, id, -3), root: document.body });
    try {
      const out = [];
      for (const ts of [narrow.from - 1, narrow.to + 1]) {
        player.show(ts);
        const deadline = performance.now() + 3000;
        while (!player.settled() && performance.now() < deadline) await new Promise(r => setTimeout(r, 5));
        out.push(player.drawnFor === ts && player.drawnT === null && String(player.readPixel(0, 0)) === '31,29,26,255');
      }
      return out;
    } finally { player.destroy(); db.close(); }
  }, { id, narrow });
  check('retained boundary GOP pixels are not displayed outside the effective screen range', outside.length === 2 && outside.every(Boolean), JSON.stringify(outside));
  await openVideo(narrow.from, narrow.to);
  await v.click('[data-length="full"]');
  await include.check();
  for (const row of await rowState('page')) await v.locator(`#${row.id}`).uncheck();
  const trimmed = await exportVideo('export-trimmed-screens');
  check('whole-session export of the trimmed screens is exactly the new range with masks intact',
    trimmed.mp4 && trimmed.frames === 45 && trimmed.screen === 45 && trimmed.page === 0 && trimmed.magenta === 0, JSON.stringify(trimmed));
} catch (e) {
  check('screen mask e2e ran', false, String(e && e.stack || e));
} finally {
  check('no page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
  await ctx.close().catch(() => {});
  if (xvfb) xvfb.kill();
}
const failed = results.filter((r) => !r.ok).length;
console.log('\n' + (results.length - failed) + '/' + results.length + ' checks passed');
process.exit(failed ? 1 : 0);
