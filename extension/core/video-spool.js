import { ArrayBufferTarget, Muxer } from '../lib/afr-mp4.js';
import { avcConfig, avcGroup, avcSets } from './avc-copy.js';
import { MAX_VIDEO_WRITE, removeSpoolEntry, SPOOL_SCHEMA_VERSION, sweepVideoSpools, videoSpoolDirectory, withVideoSpoolOwner } from './video-spool-files.js';

export { MAX_VIDEO_WRITE };

const MOTION_GOP_SECONDS = 2;
const STATIC_GOP_SECONDS = 10;
const encoder = new TextEncoder();
const hex = (data) => Array.from(ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) :
  new Uint8Array(data), (n) => n.toString(16).padStart(2, '0')).join('');
const hash = async (data) => hex(await crypto.subtle.digest('SHA-256', data));
const setsOf = (config) => avcSets(ArrayBuffer.isView(config) ? new Uint8Array(config.buffer, config.byteOffset, config.byteLength) : new Uint8Array(config)).map(hex).join();
const audioIdentity = ({ config, description }) => JSON.stringify([config.codec, config.sampleRate, config.numberOfChannels, description && hex(description)]);
let sweeping;

function canonical(value) {
  if (value instanceof Set) return [...value].sort();
  if (value instanceof Map) return [...value];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
}

// Hash short batches of replay events, one batch at a time. Checkpoint identity
// stores only the digest, not the source content or initial privacy options.
export async function exportJobKey({ model, recordingRevision, settings, blur, job, plan, cfg, audio, version, progress }) {
  if (job.showPrivate || job.separate || (job.voice && !audio) || settings?.replayOffline === false ||
      model.tabs.some(tab => tab.kind === 'screen') ||
      (!recordingRevision && !model.tabs.some((tab) => tab.events?.length))) return null;
  let digest = '';
  let parts = [], size = 0;
  const drain = async () => {
    if (!parts.length) return;
    digest = await hash(encoder.encode(digest + parts.join('')));
    parts = [];
    size = 0;
    progress?.();
  };
  const add = async (value) => {
    const text = JSON.stringify(value, (_, v) => canonical(v)) ?? 'null';
    if (size + text.length > 256 * 1024) await drain();
    parts.push(`${text.length}:${text}`);
    size += text.length;
  };
  const { id, startedAt, endedAt, importedAt, sourceRevision, settings: recordedSettings, blurNodes } = model.session || {};
  const { privateN, ...options } = job;
  await add([SPOOL_SCHEMA_VERSION, version, recordingRevision, sourceRevision, id, startedAt, endedAt, importedAt, recordedSettings, blurNodes, settings, blur, options, cfg, plan.dt, plan.frames]);
  if (audio) await add(audioIdentity(audio));
  for (const scene of plan.scenes) await add(scene);
  if (recordingRevision) for (const tab of model.tabs) await add(tab.video);
  else {
    for (const tab of model.tabs) {
      const { events, ...metadata } = tab;
      await add(metadata);
      for (const event of events || []) await add(event);
    }
    for (const row of [...model.steps || [], ...model.chat || []]) await add(row);
  }
  await drain();
  return digest;
}

export async function openVideoSpool(key, total, { owner, progress } = {}) {
  await (sweeping ||= sweepVideoSpools().catch(() => {}));
  const worker = new Worker(new URL('./video-spool-worker.js', import.meta.url), { type: 'module' });
  let pending = null, closed = false, output = null;
  const settle = ({ value, error }) => {
    if (!pending) return;
    const { resolve, reject, timer } = pending;
    clearTimeout(timer);
    pending = null;
    if (error) reject(Object.assign(new Error(error.message), { name: error.name }));
    else resolve(value);
  };
  const close = () => {
    closed = true;
    worker.terminate();
    settle({ error: { message: 'The local video file is closed.' } });
  };
  const timeout = () => setTimeout(() => {
    settle({ error: { message: 'The local video file stopped responding.' } });
    close();
  }, 30000);
  worker.onmessage = ({ data }) => {
    if (data.progress && pending) {
      clearTimeout(pending.timer);
      pending.timer = timeout();
      progress?.();
    } else settle(data);
  };
  worker.onerror = () => settle({ error: { message: 'Local disk output is unavailable.' } });
  const request = (op, payload, transfer = []) => {
    if (pending || closed) throw new Error('The local video output is not ready for a write.');
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, timer: timeout() };
      try { worker.postMessage({ op, payload }, transfer); }
      catch (e) { settle({ error: e }); }
    });
  };
  const releaseStaging = async () => {
    if (!output) return;
    try { await removeSpoolEntry(await videoSpoolDirectory(owner), output.name); }
    catch (e) { if (e.name !== 'NotFoundError') throw e; }
    output = null;
  };
  const discard = async () => {
    if (output) await withVideoSpoolOwner(owner, 'shared', releaseStaging);
    else if (!closed) {
      try { await request('discard'); } finally { close(); }
    }
  };
  try {
    const { next, sequence, privacy } = await request('open', { key: key || hex(crypto.getRandomValues(new Uint8Array(32))), total, durable: !!key, owner });
    return {
      next, sequence, privacy, durable: !!key, discard, close, releaseStaging,
      append: (buffer, checkpoint) => request('append', { buffer, checkpoint }, buffer instanceof ArrayBuffer ? [buffer] : []),
      async finish(mime) {
        const file = await request('finish');
        output = file;
        close();
        return file.slice(0, file.size, mime);
      },
    };
  } catch (e) {
    await discard().catch(() => {});
    throw e;
  }
}

export async function detachVideoOutput(blob, { signal, progress } = {}) {
  const stream = blob.stream().pipeThrough(new TransformStream({
    transform(chunk, controller) {
      progress?.(chunk.byteLength);
      controller.enqueue(chunk);
    },
  }), { signal });
  const detached = await new Response(stream, { headers: { 'content-type': blob.type || 'application/octet-stream' } }).blob();
  if (detached.size !== blob.size) throw new Error('The browser could not prepare the complete download.');
  return detached;
}

function boxes(view, start = 0, end = view.byteLength) {
  const out = [];
  while (start < end) {
    if (end - start < 8) throw new Error('Invalid MP4 box.');
    const size = view.getUint32(start);
    if (size < 8 || start + size > end) throw new Error('Invalid MP4 box size.');
    const type = String.fromCharCode(...new Uint8Array(view.buffer, start + 4, 4));
    out.push({ start, end: start + size, type });
    start += size;
  }
  return out;
}

function fragment(buffer, first, sequence, audioStart) {
  const view = new DataView(buffer);
  const top = boxes(view);
  const [ftyp, moov, moof, mdat, mfra] = top;
  if (top.length !== 5 || ftyp.type !== 'ftyp' || moov.type !== 'moov' ||
      moof.type !== 'moof' || mdat.type !== 'mdat' || mfra.type !== 'mfra') throw new Error('Unexpected MP4 fragment structure.');
  const children = boxes(view, moof.start + 8, moof.end);
  const mfhd = children.find((b) => b.type === 'mfhd');
  const tracks = children.filter((b) => b.type === 'traf');
  const starts = audioStart == null ? [first] : [first, audioStart];
  if (!mfhd || mfhd.end - mfhd.start !== 16 || tracks.length !== starts.length) {
    throw new Error('Unexpected MP4 fragment timing structure.');
  }
  view.setUint32(mfhd.start + 12, sequence);
  for (const [i, track] of tracks.entries()) {
    const tfdt = boxes(view, track.start + 8, track.end).find((b) => b.type === 'tfdt');
    if (!tfdt || tfdt.end - tfdt.start !== 20 || view.getUint8(tfdt.start + 8) !== 1) throw new Error('Unexpected MP4 track timing structure.');
    view.setBigUint64(tfdt.start + 12, BigInt(starts[i]));
  }
  return buffer.slice(first ? moof.start : 0, mdat.end);
}

// A drawn picture in the colours of a JPEG. An encoder names the colours in the stream, one file holds one stream, and
// recorded pictures arrive as JPEGs: some browsers keep their colours, others turn them into those of a canvas.
const JPEG_COLOURS = { fullRange: true, matrix: 'smpte170m', primaries: 'bt709', transfer: 'iec61966-2-1' };
function jpegFrame({ width, height, data }) {
  const size = width * height, out = new Uint8ClampedArray(size * 3 / 2);
  for (let i = 0, o = 0; i < size; i++, o += 4) out[i] = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
  const row = width * 4;
  for (let y = 0, u = size, v = size * 5 / 4; y < height; y += 2) {
    for (let o = y * row, end = o + row; o < end; o += 8, u++, v++) {
      const r = data[o] + data[o + 4] + data[o + row] + data[o + row + 4], g = data[o + 1] + data[o + 5] + data[o + row + 1] + data[o + row + 5],
        b = data[o + 2] + data[o + 6] + data[o + row + 2] + data[o + row + 6];
      out[u] = 128 - 0.042184 * r - 0.082816 * g + 0.125 * b;
      out[v] = 128 + 0.125 * r - 0.104672 * g - 0.020328 * b;
    }
  }
  return new VideoFrame(out, { format: 'I420', codedWidth: width, codedHeight: height, timestamp: 0, colorSpace: JPEG_COLOURS });
}

// The encoder of this computer failed, not the export: another encoder can make the file.
export class EncoderError extends Error {}

export const canvasFrame = (picture, cfg) => new VideoFrame(picture.data, { format: 'RGBX', codedWidth: cfg.width, codedHeight: cfg.height, timestamp: 0 });

// The settings of this browser's encoder that write what a recorded stream has, and how it takes a drawn picture, so that
// drawn and copied pictures can share one file: { cfg, frameOf }, or null when none does.
export async function encoderLike(stream, configs, wait) {
  const wanted = stream.sets.map(hex).join();
  for (const cfg of configs) for (const frameOf of [jpegFrame, canvasFrame]) {
    let found = false;
    const encoder = new VideoEncoder({ output(_, meta) { const d = meta?.decoderConfig?.description; if (d) found = setsOf(d) === wanted; }, error() { /* the next one */ } });
    try {
      if (!(await VideoEncoder.isConfigSupported(cfg)).supported) continue;
      encoder.configure(cfg);
      const frame = frameOf(new ImageData(cfg.width, cfg.height), cfg);
      try { encoder.encode(frame, { keyFrame: true }); } finally { frame.close(); }
      if (await wait(encoder.flush()) && found) return { cfg, frameOf };
    } catch { /* the next one */ } finally { if (encoder.state !== 'closed') encoder.close(); }
  }
  return null;
}

// holdSeconds: a picture that does not change is written once and stays up to this long, instead of being encoded
// again for every frame. The file keeps its length and every change keeps its frame. frameOf: how a drawn picture is given
// to the encoder; without it the canvas itself is, whose colours a browser may describe otherwise from one frame to the next.
export function openAvcSpool({ spool, cfg, canvas, fps, wait, encodeMs, finishMs, privacyState, audio, holdSeconds = 0, stream, frameOf }) {
  let failure, muxer, target, first;
  let decoderConfig = stream && { codec: cfg.codec, codedWidth: cfg.width, codedHeight: cfg.height, description: avcConfig(stream) };
  let end = spool.next, sequence = spool.sequence, sampleBytes = 0;
  const enc = new VideoEncoder({
    output(chunk, meta) {
      if (failure) return;
      try {
        sampleBytes += chunk.byteLength;
        if (sampleBytes > MAX_VIDEO_WRITE / 2) throw new Error('The encoded video group exceeded its size limit.');
        if (meta?.decoderConfig?.description) {
          if (decoderConfig && setsOf(decoderConfig.description) !== setsOf(meta.decoderConfig.description)) {
            throw new EncoderError('The MP4 encoder configuration changed during export.');
          }
          decoderConfig ??= meta.decoderConfig;
        }
        muxer.addVideoChunk(chunk, decoderConfig ? { ...meta, decoderConfig } : meta);
      } catch (e) { failure = e; }
    },
    error: (e) => { failure = new EncoderError(e?.message || 'The video encoder failed.'); },
  });
  let source = null, held = null;
  const close = () => { source?.close(); source = held = null; if (enc.state !== 'closed') enc.close(); };
  try { enc.configure(cfg); } catch (e) { close(); throw e; }
  const encode = async (from, frames) => {
    const frame = new VideoFrame(source, { timestamp: Math.round((from - first) * 1e6 / fps), duration: Math.round(frames * 1e6 / fps) });
    try { enc.encode(frame, { keyFrame: from === first }); } finally { frame.close(); }
    const deadline = performance.now() + encodeMs;
    while (enc.encodeQueueSize > 2) {
      if (failure) throw failure;
      if (performance.now() > deadline) throw new EncoderError('The video encoder stopped responding.');
      await wait(new Promise((r) => enc.addEventListener('dequeue', r, { once: true })), 50);
    }
  };
  // ends: the picture changes after this, or the file may end here. Its last frame is then written on its own. A program
  // that jumps to a moment takes the next stored picture, which must still be this one, and many programs take the
  // length of a video from where its last picture starts.
  const release = async (ends) => {
    if (!held) return;
    const { from, frames } = held;
    held = null;
    if (ends && frames > 1) { await encode(from, frames - 1); await encode(from + frames - 1, 1); }
    else await encode(from, frames);
  };
  const commit = async (checkpoint) => {
    if (failure) throw failure;
    if (!muxer) return;
    await release(true);
    // a browser refuses the flush before it reports the encoder's own error
    const flushed = enc.flush().catch(e => { throw new EncoderError(e?.message || 'The video encoder failed.'); });
    if (!await wait(flushed, finishMs)) throw new EncoderError('The video encoder did not finish.');
    if (failure) throw failure;
    await write(checkpoint);
  };
  const write = async (checkpoint) => {
    if (!decoderConfig) throw new EncoderError('The video encoder did not report its MP4 decoder configuration.');
    const audioStart = audio?.mux(muxer, first, end);
    muxer.finalize();
    const buffer = fragment(target.buffer, first, ++sequence, audioStart);
    const codec = audio ? encoder.encode(hex(decoderConfig.description) + audioIdentity(audio)) : decoderConfig.description;
    await spool.append(buffer, {
      frame: end, sequence, codec: await hash(codec),
      privacy: checkpoint && spool.durable ? privacyState() : null,
    });
    muxer = target = null;
  };
  const begin = (i, seconds) => {
    target = new ArrayBufferTarget();
    muxer = new Muxer({ target, video: { codec: 'avc', width: cfg.width, height: cfg.height, frameRate: fps }, audio: audio?.config,
      fastStart: 'fragmented', firstTimestampBehavior: 'strict', minFragmentDuration: seconds });
    first = i;
    sampleBytes = 0;
  };
  return {
    next: spool.next, close, discard: spool.discard, releaseStaging: spool.releaseStaging,
    label: 'webcodecs ' + cfg.codec, mime: 'video/mp4',
    async add(i, repeat = false) {
      if (failure) throw failure;
      if (i !== end) throw new Error('Video frames must be written in order.');
      if (!muxer) {
        begin(i, STATIC_GOP_SECONDS + 1);
      }
      if (repeat && held && held.frames < holdSeconds * fps) held.frames++;
      else {
        await release(!repeat);
        if (!repeat || !source) { source?.close(); source = frameOf ? frameOf(canvas.getContext('2d').getImageData(0, 0, cfg.width, cfg.height), cfg) : new VideoFrame(canvas, { timestamp: 0 }); }
        // A new picture is always written at once. Its first repeat is written again and is the one that stays up:
        // the second pass is what makes small text sharp.
        if (repeat && holdSeconds) held = { from: i, frames: 1 };
        else await encode(i, 1);
      }
      end++;
      const gopSeconds = repeat ? STATIC_GOP_SECONDS : MOTION_GOP_SECONDS;
      if (end - first >= fps * gopSeconds || sampleBytes > MAX_VIDEO_WRITE / 4) {
        await commit(true);
        if (spool.durable) return end;
      }
    },
    // One recorded group of pictures, as it is: [{ data, frame }], up to the frame `to`. A picture that stays up is
    // repeated as often as a drawn one, and also in its last frame (see release).
    async copy(pictures, to) {
      if (failure) throw failure;
      if (!stream || pictures[0].frame !== end) throw new Error('Video frames must be written in order.');
      await commit();
      begin(end, 1e9); // one group is one fragment
      const group = avcGroup(stream), hold = Math.max(1, Math.round(holdSeconds * fps)) || Infinity;
      const put = (data, at, until, type) => muxer.addVideoChunkRaw(data, type, Math.round((at - first) * 1e6 / fps), Math.round((until - at) * 1e6 / fps), { decoderConfig });
      for (const [k, { data, frame }] of pictures.entries()) {
        const until = pictures[k + 1]?.frame ?? to;
        for (let at = frame; at < until;) {
          const next = at < until - 1 ? Math.min(until - 1, at + hold) : until;
          put(at === frame ? group.add(data) : group.repeat(), at, next, at === frame && !k ? 'key' : 'delta');
          at = next;
        }
      }
      end = to;
      await write(true);
      if (spool.durable) return end;
    },
    async finish() {
      try { await commit(); return await spool.finish('video/mp4'); }
      finally { close(); }
    },
  };
}
