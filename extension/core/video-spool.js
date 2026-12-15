import { ArrayBufferTarget, Muxer } from '../lib/afr-mp4.js';
import { MAX_VIDEO_WRITE, removeSpoolEntry, SPOOL_SCHEMA_VERSION, sweepVideoSpools, videoSpoolDirectory, withVideoSpoolOwner } from './video-spool-files.js';

export { MAX_VIDEO_WRITE };

const MOTION_GOP_SECONDS = 2;
const STATIC_GOP_SECONDS = 10;
const encoder = new TextEncoder();
const hex = (data) => Array.from(ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) :
  new Uint8Array(data), (n) => n.toString(16).padStart(2, '0')).join('');
const hash = async (data) => hex(await crypto.subtle.digest('SHA-256', data));
const audioIdentity = ({ config, description }) => JSON.stringify([config.codec, config.sampleRate, config.numberOfChannels, description && hex(description)]);
let sweeping;

function canonical(value) {
  if (value instanceof Set) return [...value].sort();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
}

// Hash short batches of replay events, one batch at a time. Checkpoint identity
// stores only the digest, not the source content or initial privacy options.
export async function exportJobKey({ model, recordingRevision, settings, blur, job, plan, cfg, audio, version, progress }) {
  if (job.showPrivate || job.unblurred || job.separate || (job.voice && !audio) || settings?.replayOffline === false ||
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
  const { id, startedAt, endedAt, importedAt, settings: recordedSettings, blurNodes } = model.session || {};
  const { privateN, ...options } = job;
  await add([SPOOL_SCHEMA_VERSION, version, recordingRevision, id, startedAt, endedAt, importedAt, recordedSettings, blurNodes, settings, blur, options, cfg, plan.dt, plan.frames]);
  if (audio) await add(audioIdentity(audio));
  for (const scene of plan.scenes) await add(scene);
  if (!recordingRevision) {
    for (const tab of model.tabs) {
      const { events, ...metadata } = tab;
      await add(metadata);
      for (const event of events || []) await add(event);
    }
    for (const step of model.steps || []) await add(step);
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

export function openAvcSpool({ spool, cfg, canvas, fps, wait, encodeMs, finishMs, privacyState, audio }) {
  let failure, muxer, target, decoderConfig, first;
  let end = spool.next, sequence = spool.sequence, sampleBytes = 0;
  const enc = new VideoEncoder({
    output(chunk, meta) {
      if (failure) return;
      try {
        sampleBytes += chunk.byteLength;
        if (sampleBytes > MAX_VIDEO_WRITE / 2) throw new Error('The encoded video group exceeded its size limit.');
        if (meta?.decoderConfig?.description) {
          if (decoderConfig && hex(decoderConfig.description) !== hex(meta.decoderConfig.description)) {
            throw new Error('The MP4 encoder configuration changed during export.');
          }
          decoderConfig = meta.decoderConfig;
        }
        muxer.addVideoChunk(chunk, decoderConfig ? { ...meta, decoderConfig } : meta);
      } catch (e) { failure = e; }
    },
    error: (e) => { failure = e; },
  });
  let source = null;
  const close = () => { source?.close(); source = null; if (enc.state !== 'closed') enc.close(); };
  try { enc.configure(cfg); } catch (e) { close(); throw e; }
  const commit = async (checkpoint) => {
    if (failure) throw failure;
    if (!muxer) return;
    if (!await wait(enc.flush(), finishMs, true)) throw new Error('The video encoder did not finish.');
    if (failure) throw failure;
    if (!decoderConfig) throw new Error('The video encoder did not report its MP4 decoder configuration.');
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
  return {
    next: spool.next, close, discard: spool.discard, releaseStaging: spool.releaseStaging,
    label: 'webcodecs ' + cfg.codec, mime: 'video/mp4',
    async add(i, repeat = false) {
      if (failure) throw failure;
      if (i !== end) throw new Error('Video frames must be written in order.');
      if (!muxer) {
        target = new ArrayBufferTarget();
        muxer = new Muxer({ target, video: { codec: 'avc', width: cfg.width, height: cfg.height, frameRate: fps }, audio: audio?.config,
          fastStart: 'fragmented', firstTimestampBehavior: 'strict', minFragmentDuration: STATIC_GOP_SECONDS + 1 });
        first = i;
        sampleBytes = 0;
      }
      if (!repeat || !source) { source?.close(); source = new VideoFrame(canvas, { timestamp: 0 }); }
      const frame = new VideoFrame(source, { timestamp: Math.round((i - first) * 1e6 / fps), duration: Math.round(1e6 / fps) });
      try { enc.encode(frame, { keyFrame: i === first }); } finally { frame.close(); }
      end++;
      const deadline = performance.now() + encodeMs;
      while (enc.encodeQueueSize > 2) {
        if (failure) throw failure;
        if (performance.now() > deadline) throw new Error('The video encoder stopped responding.');
        await wait(new Promise((r) => enc.addEventListener('dequeue', r, { once: true })), 50);
      }
      const gopSeconds = repeat ? STATIC_GOP_SECONDS : MOTION_GOP_SECONDS;
      if (end - first >= fps * gopSeconds || sampleBytes > MAX_VIDEO_WRITE / 4) {
        await commit(true);
        if (spool.durable) return end;
      }
    },
    async finish() {
      try { await commit(); return await spool.finish('video/mp4'); }
      finally { close(); }
    },
  };
}
