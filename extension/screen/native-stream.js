import { LANE, packGop } from '../core/screen-lane.js';
import { putGop, putLane, updateLane } from './store.js';

const PART_BYTES = 384 << 10, FRAME_BYTES = 16 << 20, GOP_BYTES = 32 << 20;
const invalid = new Error('Invalid window stream');
const gone = new Error('Recording deleted');
const saveFailed = new Error('Screen save failed');
const check = (ok) => { if (!ok) throw invalid; };
const dimension = (n) => Number.isInteger(n) && n > 0 && n <= 8192 && n % 2 === 0;

function decode(data) {
  check(typeof data === 'string' && data.length && data.length <= PART_BYTES / 3 * 4 && data.length % 4 === 0 && !/\s/.test(data));
  try {
    if (Uint8Array.fromBase64) return Uint8Array.fromBase64(data, { lastChunkHandling: 'strict' });
    const raw = atob(data), bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes;
  } catch { throw invalid; }
}

export function nativeStream({ db, lane, send, ended, touch, verify }) {
  const { sessionId, laneId, startedAt } = lane;
  const row = { ...lane, state: 'live', bytes: 0, frames: 0, gops: 0, gaps: lane.gaps || [] };
  // What the helper saw of a covered window: covers are the times the window was fully behind other windows, still
  // the stretches inside them of LANE.stillMs or more with no change larger than LANE.smallChange. A browser stops
  // painting a covered window, so a still stretch with work logged in it is a frozen picture (core/window-coverage.js).
  let covers = [], still = [], coverAt = null, stillAt, pictureAt;
  const facts = () => (covers.length || pictureAt != null ? { covers, still, pictureAt } : {});
  const moved = (ts) => {
    if (ts - stillAt >= LANE.stillMs) still = [...still, { from: stillAt, to: ts }];
    stillAt = Math.max(stillAt, ts);
  };
  const done = Promise.withResolvers();
  let queue = Promise.resolve(), live = false, finished = false, stopAt, stopReason, timer;
  let pending, seq = 0, lastTs = -Infinity, resumeAt, config, group = [], groupBytes = 0;
  let bytes = 0, frames = 0, gops = 0, firstFrameAt;
  const activity = [];
  const validTime = (t) => Number.isFinite(t) && t >= startedAt && t <= Date.now() + 60000;

  async function commit(write, patch) {
    let result;
    try { result = await write; } catch { throw saveFailed; }
    if (result?.gone || result?.updated === false) throw gone;
    Object.assign(row, patch);
    try { await touch(); } catch {}
  }

  async function save(open) {
    if (!group.length) return;
    const rec = packGop(group, { sessionId, laneId, ...config, open });
    const patch = { ...config, firstFrameAt, lastFrameAt: rec.t1, bytes, frames, gops, act: Uint8Array.from(activity), ...facts() };
    if (resumeAt != null) patch.gaps = [...row.gaps.slice(0, -1), { ...row.gaps.at(-1), to: rec.t0 }];
    await commit(putGop(db, rec, patch), patch);
    resumeAt = null;
    if (!open) { group = []; groupBytes = 0; }
  }

  async function frame(m) {
    const { ts, key, w, h, codec, part, parts } = m;
    check(m.seq === seq && part === (pending?.chunks.length || 0));
    if (!pending) {
      check(Number.isInteger(parts) && parts > 0 && parts <= 256);
      check(validTime(ts) && ts > lastTs && typeof key === 'boolean' && dimension(w) && dimension(h));
      check(typeof codec === 'string' && /^avc1\.[0-9a-f]{6}$/i.test(codec));
      check(row.gaps.at(-1)?.to !== null || (key && resumeAt != null && ts >= resumeAt));
      check(key || (group.length && group.length < LANE.maxNativeGopFrames && ts - group[0].ts < LANE.keyMs &&
        codec === config.codec && w === config.w && h === config.h));
      check(m.changed === undefined || (Number.isSafeInteger(m.changed) && m.changed >= 0));
      pending = { ts, key, w, h, codec, parts, chunks: [], size: 0, changed: m.changed };
    }
    check(['ts', 'key', 'w', 'h', 'codec', 'parts'].every((k) => pending[k] === m[k]));
    const chunk = decode(m.data);
    pending.size += chunk.length;
    check(pending.size <= FRAME_BYTES);
    pending.chunks.push(chunk);
    if (part + 1 < parts) return;
    const data = parts === 1 ? chunk : new Uint8Array(pending.size);
    if (parts > 1) {
      let offset = 0;
      for (const piece of pending.chunks) { data.set(piece, offset); offset += piece.length; }
    }
    const { changed } = pending;
    pending = null;
    seq++;
    lastTs = ts;
    if (stopAt != null && ts > stopAt) { send({ op: 'ack', seq: m.seq }); return; }
    if (changed > LANE.smallChange) {
      pictureAt = ts;
      if (coverAt != null) moved(ts);
    }
    if (key) {
      await save(false);
      config = { w, h, codec, decoderConfig: { codec, codedWidth: w, codedHeight: h } };
      gops++;
    }
    groupBytes += data.length;
    check(groupBytes <= GOP_BYTES);
    group.push({ ts, key, data });
    bytes += data.length;
    frames++;
    firstFrameAt ??= ts;
    const sec = Math.floor((ts - startedAt) / 1000);
    activity[sec] = Math.min(255, (activity[sec] || 0) + 1);
    if (key || ts - row.lastFrameAt >= 3000) await save(true);
    send({ op: 'ack', seq: m.seq });
  }

  async function finish(reason, at = Date.now(), failure, code) {
    finished = true;
    clearTimeout(timer);
    if (stopReason) reason = stopReason;
    const endedAt = stopAt ?? Math.max(startedAt, lastTs, at);
    if (failure && stopAt == null) {
      try { send({ op: 'stop', endedAt }); } catch {}
    }
    if (live && failure !== gone && failure !== saveFailed) {
      try { await save(false); } catch (e) { failure = e; }
    }
    group = [];
    pending = null;
    if (coverAt != null) {
      const to = Math.max(coverAt, endedAt);
      moved(to);
      covers = [...covers.slice(0, -1), { from: coverAt, to }];
      coverAt = null;
    }
    const outcome = () => ({
      state: 'ended', endedAt, ...facts(),
      endReason: failure === gone ? 'recording deleted' : failure === saveFailed ? 'save failed' : reason,
      partial: !!failure || !row.frames || !['stopped', 'closed'].includes(reason),
      saveFailures: Number(failure === saveFailed),
      ...(code && { endCode: code }),
      ...(failure === saveFailed ? { error: saveFailed.message } : {}),
    });
    if (live && failure !== gone) {
      const patch = outcome();
      try {
        await commit(updateLane(db, sessionId, laneId, (cur) => {
          row.foreground = cur.foreground;
          return patch;
        }), patch);
      } catch (e) { failure = e; }
    }
    Object.assign(row, outcome());
    try { await ended(row); } catch {}
    done.resolve(row);
  }

  async function handle(m) {
    if (m.op === 'ended') {
      check((!pending || stopReason) && validTime(m.endedAt) && ['stopped', 'closed', 'unavailable', 'error'].includes(m.reason));
      return finish(m.reason, m.endedAt, undefined, typeof m.code === 'string' && /^[a-z_]{1,32}$/.test(m.code) ? m.code : undefined);
    }
    if (m.op === 'started') {
      check(!live && m.surface === 'window');
      // the window the helper chose must still be the one asked for, or nothing of it is kept
      const refused = verify ? await verify(m).catch(() => 'verify_failed') : null;
      if (refused) {
        try { send({ op: 'stop', endedAt: Date.now() }); } catch {}
        return finish('unavailable', Date.now(), undefined, refused);
      }
      row.foreground = lane.foreground;
      await commit(putLane(db, row));
      live = true;
      return;
    }
    if (stopReason) return;
    check(live);
    if (m.op === 'frame') return frame(m);
    if (m.op === 'cover') {
      if (typeof m.covered !== 'boolean' || !validTime(m.at) || m.covered === (coverAt != null) || (m.covered && covers.length >= 512)) return;
      if (m.covered) {
        coverAt = stillAt = m.at;
        covers = [...covers, { from: m.at, to: null }];
      } else {
        const to = Math.max(coverAt, m.at);
        moved(to);
        covers = [...covers.slice(0, -1), { from: coverAt, to }];
        coverAt = null;
      }
      const patch = facts();
      await commit(updateLane(db, sessionId, laneId, () => patch), patch);
      return;
    }
    check(!pending && validTime(m.startedAt) && m.startedAt >= lastTs);
    const gap = row.gaps.at(-1);
    if (m.op === 'gap') {
      check(m.reason === 'minimized' && gap?.to !== null);
      await save(false);
      const gaps = [...row.gaps, { from: m.startedAt, to: null, reason: 'minimized' }];
      await commit(updateLane(db, sessionId, laneId, () => ({ gaps })), { gaps });
    } else {
      check(m.op === 'resumed' && gap?.to === null && resumeAt == null && m.startedAt >= gap.from);
      resumeAt = m.startedAt;
    }
  }

  function enqueue(fn) {
    queue = queue.then(async () => {
      if (finished) return;
      try { await fn(); } catch (e) {
        if (!finished) await finish(e === invalid ? 'invalid stream' : 'interrupted', Date.now(), e);
      }
    });
    return queue;
  }

  function interrupt(reason = 'interrupted') {
    const at = Date.now();
    enqueue(() => finish(reason, at));
    return done.promise;
  }

  function stop(endedAt = Date.now(), reason) {
    if (!finished && stopAt == null) {
      stopAt = endedAt;
      stopReason = reason;
      timer = setTimeout(() => interrupt('timeout'), 3000);
      try { send({ op: 'stop', endedAt }); } catch { interrupt(); }
    }
    return done.promise;
  }

  return { receive: (m) => enqueue(() => handle(m)), stop, interrupt, stopping: () => finished || stopAt != null };
}
