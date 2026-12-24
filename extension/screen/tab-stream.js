// Encodes the pictures of background tabs and saves them as each tab's own video lane, on the recording's clock. They come
// from an agent browser's keeper (agent/tab-video.mjs) or from the worker (tab-pictures.js). Those have already confirmed the tab, the page and that the
// picture may be kept; nothing here looks at a page. Loaded in the shared offscreen page (screen/share.html).
import { LANE, bitrateFor, encodeSize, nextLaneId, packGop } from '../core/screen-lane.js';
import { TAB_VIDEO, endPart, fitParts, isTabVideo, passes, startPart } from '../core/tab-video.js';
import { LIVE_CHANNEL, STREAM_CHANNEL } from './tab-stream-channel.js';
import { getLanes, openScreenDB, putGop, putLane, updateLane } from './store.js';

const SIZE = { maxLong: 1280 };
const RATE = { bitsAt1080: 2_250_000 };   // 1.5 Mbit/s at 1280x720
const CODECS = ['avc1.640028', 'avc1.42e028', 'vp8', 'vp09.00.10.08'];
const SAVE_MS = 3000;
const ACT_MAX = 8 * 3600;                 // seconds whose pictures are counted: a byte each in the row, which must stay small
const SMALL = 48000;                       // a row above 64 KB is a file of its own to Chrome: such a group is not written again and again
const STILL_KEY_MS = 60000;                // stills come seconds apart: one key picture a minute is enough to seek by
const OUTPUT_MS = 1000;
const FIRST_OUTPUT_MS = 10000;             // the first picture of a graphics card's encoder can take two seconds
const NEWEST = 40;                         // tabs whose newest picture stays in memory for the live view
const ANSWER_MS = 3000;                    // a picture is decoded, or a codec says whether it is there
const SAVED_MS = 10000;                    // the database has written
const CLOSE_MS = 6000;                     // every tab has ended
const HELD = 40;                           // confirmed pictures that may wait for it, in one tab

let opened = null;
const sessions = new Map();   // recording -> its tabs
let ids = Promise.resolve(), warming = null, firstMs = null;

// Nothing here may wait for ever: a graphics process or a disk that stopped answering would keep every later picture, gap
// and Stop waiting behind it. What is late counts as failed, and the tab goes on with its next picture.
function within(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' did not answer in time.')), ms); })]).finally(() => clearTimeout(timer));
}

const db = () => (opened ||= openScreenDB(() => { opened = null; }).catch((e) => { opened = null; throw e; }));

const inDb = (fn) => within(db().then(fn), SAVED_MS, 'The database');

function bytesOf(data) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(data);
  const raw = atob(data);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function configFor(width, height) {
  const bitrate = bitrateFor(width, height, RATE);
  for (const codec of CODECS) {
    const config = { codec, width, height, bitrate, framerate: 10, latencyMode: 'realtime', bitrateMode: 'variable' };
    if (codec.startsWith('avc1')) config.avc = { format: 'annexb' };
    try { if ((await within(VideoEncoder.isConfigSupported(config), ANSWER_MS, 'The encoder')).supported) return config; } catch { /* next */ }
  }
  throw new Error('No video encoder is available in this browser.');
}

function tabLane(sessionId, tabId, saved) {
  const row = saved || { sessionId, tabId, source: TAB_VIDEO, kind: 'still', surface: 'tab', label: 'Tab video', state: 'live', endLogged: true,
    startedAt: null, bytes: 0, frames: 0, gops: 0, parts: [], act: new Uint8Array(0) };
  let encoder, config, size, output, first = true, waiting = 0, failedAt = -Infinity, failure = null, gop = [], gopKind, decoderConfig, savedAt = 0, stored = { n: 0, bytes: 0 };
  let queue = Promise.resolve(), shut = false;
  let newest = null, hides = 0;               // the last picture that was kept, until something must not be seen
  // null: the worker has ended this lane, because this page did not answer in time (sw-screen.js endTabVideo). Nothing is
  // added to it any more: the recording may be saved to its file by now.
  const patch = (cur) => { const { sessionId: s, laneId: l, tabId: t, ...rest } = row; return cur?.state === 'ended' ? null : rest; };

  // One lane is numbered and stored at a time, across all tabs. A start that fails (the disk was full at that moment)
  // must not stand in the way of the next one: not of this tab's, which begins again with its next picture, and not
  // of any other tab's.
  async function create(at) {
    row.startedAt = at;
    const made = ids.catch(() => {}).then(async () => {
      row.laneId = nextLaneId((await inDb((d) => getLanes(d, sessionId))).map((l) => l.laneId));
      if ((await inDb((d) => putLane(d, row)))?.gone) row.gone = true;
    });
    ids = made;
    try { await made; } catch (e) {
      row.startedAt = null;
      delete row.laneId;
      throw e;
    }
  }

  async function save(open) {
    if (!gop.length) return;
    const record = packGop(gop, { sessionId, laneId: row.laneId, codec: config.codec, ...size, decoderConfig, open });
    row.bytes += record.bytes - stored.bytes;
    row.frames += record.n - stored.n;
    if (!stored.n) row.gops++;
    const second = (ts) => Math.max(0, Math.floor((ts - row.startedAt) / 1000));
    const act = new Uint8Array(Math.max(row.act.length, Math.min(ACT_MAX, second(record.t1) + 1)));
    act.set(row.act);
    for (let i = stored.n; i < record.n; i++) { const s = second(record.ts[i]); if (s < act.length && act[s] < 255) act[s]++; }
    row.act = act;
    row.firstFrameAt ??= record.t0;
    row.lastFrameAt = record.t1;
    Object.assign(row, { ...size, codec: config.codec, decoderConfig });
    stored = open ? { n: record.n, bytes: record.bytes } : { n: 0, bytes: 0 };
    savedAt = record.t1;
    if (!open) gop = [];
    const kept = await inDb((d) => putGop(d, record, patch));
    if (kept?.gone) row.gone = true;
    if (kept?.ended) shut = true;
    chrome.runtime.sendMessage({ cmd: 'safe.touch', id: sessionId }).catch(() => {});
  }

  async function saveParts() {
    if (row.laneId && (await inDb((d) => updateLane(d, sessionId, row.laneId, (cur) => cur.state === 'ended' ? null : { parts: row.parts, kind: row.kind })))?.gone) row.gone = true;
  }

  async function configure(width, height) {
    await save(false);
    if (encoder?.state === 'configured') encoder.close();
    size = { w: width, h: height };
    config = await configFor(width, height);
    encoder = new VideoEncoder({
      output(chunk, meta) {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        const d = meta?.decoderConfig;
        if (d) {
          decoderConfig = { codec: d.codec, codedWidth: d.codedWidth || width, codedHeight: d.codedHeight || height,
            ...(d.description && { description: new Uint8Array(ArrayBuffer.isView(d.description) ? d.description.buffer.slice(0) : d.description) }) };
        }
        const picture = { ts: chunk.timestamp / 1000, key: chunk.type === 'key', data };
        if (gop.length || picture.key) gop.push(picture);
        if (output?.ts === picture.ts) output.resolve(picture);
      },
      error(e) { output?.reject(e); },
    });
    encoder.configure(config);
    first = true;
  }

  async function picture({ ts, kind, fps, reason }, data) {
    if (row.gone) return { gone: true };
    if (shut) return { dropped: true };
    if (ts <= (row.lastPictureAt ?? 0)) return { late: true };
    if (first && Date.now() - failedAt < FIRST_OUTPUT_MS) return { dropped: true };
    if (row.startedAt == null) await create(ts);
    if (row.gone) return { gone: true };
    const decoder = new ImageDecoder({ data: bytesOf(data), type: 'image/jpeg' }), decoding = decoder.decode();
    const { image } = await within(decoding, ANSWER_MS, 'The picture').catch((e) => {
      decoding.then((late) => late.image.close(), () => {});
      decoder.close();
      throw e;
    });
    try {
      const { w, h } = encodeSize(image.displayWidth, image.displayHeight, SIZE);
      if (encoder?.state !== 'configured' || size.w !== w || size.h !== h) await configure(w, h);
      const key = !gop.length || gopKind !== kind || row.parts.at(-1)?.to !== null || row.parts.at(-1).kind === 'gap' ||
        ts - gop[0].ts >= (kind === 'still' ? STILL_KEY_MS : LANE.keyMs) || gop.length >= LANE.maxGopFrames;
      if (key) await save(false);
      output = Object.assign(Promise.withResolvers(), { ts });
      const { visibleRect } = image;
      const frame = new VideoFrame(image, { timestamp: Math.round(ts * 1000), visibleRect: { x: visibleRect.x, y: visibleRect.y, width: w, height: h }, displayWidth: w, displayHeight: h });
      try { encoder.encode(frame, { keyFrame: key }); } finally { frame.close(); }
      let timer;
      const encoded = await Promise.race([output.promise, new Promise((r) => { timer = setTimeout(r, first ? FIRST_OUTPUT_MS : OUTPUT_MS); })]);
      clearTimeout(timer);
      if (!encoded && first) {
        failedAt = Date.now();
        throw new Error('The video encoder did not start.');
      }
      if (!encoded) return { dropped: true };
      first = false;
      gopKind = kind;
      row.lastPictureAt = ts;
      row.parts = fitParts(startPart(row.parts, ts, { kind, fps, reason }));
      if (kind === 'video') row.kind = 'tab';
      if (key || ts - savedAt >= SAVE_MS && gop.reduce((n, p) => n + p.data.byteLength, 0) < SMALL) await save(true);
      return { ok: true };
    } finally { image.close(); decoder.close(); }
  }

  // Everything of one tab runs in order; a failure ends this encoder, never the lane.
  function run(fn) {
    const result = queue.then(fn);
    queue = result.catch(() => {
      if (encoder && encoder.state !== 'closed') encoder.close();
      encoder = null;
      gop = [];
      stored = { n: 0, bytes: 0 };
    });
    return result;
  }

  return {
    row,
    newest: () => newest,
    forget: () => { newest = null; },
    // While the encoder starts, a picture is taken over at once, so that the next one can come: none is lost.
    async picture(info, data) {
      if (failure) { const e = failure; failure = null; throw e; }
      if (waiting >= HELD) return { dropped: true };
      waiting++;
      const before = hides;
      const saved = run(() => picture(info, data)).finally(() => { waiting--; });
      saved.then((r) => { if (r.ok && before === hides) { newest = { ts: info.ts, data }; crowd(sessionId); } }, () => {});
      if (!first) return saved;
      let held = false;
      saved.catch((e) => { if (held) failure = e; });
      return Promise.race([saved, new Promise((r) => { setTimeout(() => { held = true; r({ ok: true, held }); }, 50); })]);
    },
    gap(at, reason) {
      if (!passes(reason)) { hides++; newest = { gap: reason }; }
      return this.saveGap(at, reason);
    },
    saveGap: (at, reason) => run(async () => {
      if (row.gone) return { gone: true };
      if (row.startedAt == null) await create(at);
      const parts = startPart(row.parts, Math.max(at, row.lastPictureAt ?? 0), { kind: 'gap', reason });
      if (parts === row.parts) return { ok: true };
      row.parts = fitParts(parts);
      await save(false);
      await saveParts();
      return { ok: true };
    }),
    leave: (at) => run(async () => {
      row.parts = endPart(row.parts, Math.max(at, row.lastPictureAt ?? 0));
      await save(false);
      await saveParts();
      if (encoder?.state === 'configured') encoder.close();
      encoder = null;
      first = true;
      return { ok: true };
    }),
    end: (at) => run(async () => {
      row.parts = endPart(row.parts, Math.max(at, row.lastPictureAt ?? 0));
      await save(false);
      if (encoder?.state === 'configured') encoder.close();
      Object.assign(row, { state: 'ended', endedAt: Math.max(at, row.lastPictureAt ?? 0), endReason: 'stopped' });
      if (row.laneId) await inDb((d) => updateLane(d, sessionId, row.laneId, patch));
    }),
  };
}

// Starts the browser's encoder on an empty picture, before a tab needs it.
async function warm() {
  const began = performance.now();
  const encoder = new VideoEncoder({ output() { firstMs ??= Math.round(performance.now() - began); }, error() { /* the first tab tries again */ } });
  try {
    encoder.configure(await configFor(1280, 720));
    const frame = new VideoFrame(new Uint8Array(1280 * 720 * 4), { format: 'RGBX', codedWidth: 1280, codedHeight: 720, timestamp: 0 });
    try { encoder.encode(frame, { keyFrame: true }); } finally { frame.close(); }
    await encoder.flush();
  } catch { /* a tab's own encoder says what is wrong */ } finally { if (encoder.state !== 'closed') encoder.close(); }
}

async function open(sessionId) {
  if (sessions.has(sessionId)) return true;
  warming ||= warm();
  const tabs = new Map();
  for (const lane of await inDb((d) => getLanes(d, sessionId))) {
    if (isTabVideo(lane) && lane.state === 'live') tabs.set(lane.tabId, tabLane(sessionId, lane.tabId, lane));
  }
  if (!sessions.has(sessionId)) sessions.set(sessionId, tabs);
  return true;
}

// An agent browser has one recording at a time, and its keeper names none.
const openOne = (sessionId) => sessionId ?? [...sessions.keys()].at(-1);

function tab(sessionId, tabId) {
  sessionId = openOne(sessionId);
  const tabs = sessions.get(sessionId);
  if (!tabs) throw new Error('This recording takes no pictures.');
  if (!tabs.has(tabId)) tabs.set(tabId, tabLane(sessionId, tabId));
  return tabs.get(tabId);
}

async function close(at, sessionId) {
  sessionId = openOne(sessionId);
  const tabs = sessions.get(sessionId) || new Map();
  const ended = await within(Promise.allSettled([...tabs.values()].map((t) => t.end(at))), CLOSE_MS, 'The video').then(() => true, () => false);
  const rows = [...tabs.values()].map((t) => t.row).filter((r) => r.laneId && !r.gone);
  sessions.delete(sessionId);
  if (!ended) return null;                       // the worker ends what is left
  return { tabs: rows.length, frames: rows.reduce((n, r) => n + r.frames, 0), bytes: rows.reduce((n, r) => n + r.bytes, 0), encoderMs: firstMs };
}

// With very many tabs the oldest pictures go, so that they never fill the memory.
function crowd(sessionId) {
  const held = [...sessions.get(sessionId)?.values() || []].filter((t) => t.newest()?.data);
  if (held.length > NEWEST) held.sort((a, b) => a.newest().ts - b.newest().ts)[0].forget();
}

export const streaming = () => sessions.size > 0;
export const tabStreams = () => [...sessions.values()].flatMap((tabs) => [...tabs.values()]).map(({ row }) => ({ sessionId: row.sessionId, laneId: row.laneId }));

const stream = globalThis.offviewTabStream = {
  open, close,
  picture: (info, data, sessionId) => tab(sessionId, info.tabId).picture(info, data),
  gap: ({ tabId, at, reason }, sessionId) => tab(sessionId, tabId).gap(at, reason),
  leave: ({ tabId, at }, sessionId) => sessions.get(openOne(sessionId))?.get(tabId)?.leave(at) ?? null,
};
const channel = new BroadcastChannel(STREAM_CHANNEL);
channel.onmessage = async ({ data: { from, n, method, values } }) => {
  if (!Object.hasOwn(stream, method)) return;
  try { channel.postMessage({ to: from, n, value: await stream[method](...values) }); }
  catch (e) { channel.postMessage({ to: from, n, error: String(e?.message || e) }); }
};

// Read only: it never waits for an encoder or the database, and holds nothing up.
const live = new BroadcastChannel(LIVE_CHANNEL);
live.onmessage = ({ data: { from, sessionId, known } }) => {
  if (!from || !sessions.has(sessionId)) return;
  const tabs = {};
  for (const [tabId, ts] of Object.entries(known || {})) {
    const last = sessions.get(sessionId).get(Number(tabId))?.newest();
    if (last) tabs[tabId] = last.gap || last.ts !== ts ? last : { ts: last.ts };
  }
  live.postMessage({ to: from, tabs });
};
