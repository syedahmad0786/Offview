window.log = [];
window.info = (track) => ({ label: track.label, settings: track.getSettings(), caps: track.getCapabilities ? track.getCapabilities() : null, hint: track.contentHint });
window.gdm = (opts) => new Promise((res) => {
  const b = document.getElementById('go');
  b.onclick = async () => {
    try { const s = await navigator.mediaDevices.getDisplayMedia(opts); window.stream = s; res(info(s.getVideoTracks()[0])); }
    catch (e) { res({ err: String(e) }); }
  };
});
window.gum = async (id, extra = {}) => {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: false, video: { mandatory: Object.assign({ chromeMediaSource: 'desktop', chromeMediaSourceId: id }, extra) } });
    window.stream = s; return info(s.getVideoTracks()[0]);
  } catch (e) { return { err: String(e) }; }
};
// Encode the current stream for `seconds`. Returns stats; keeps chunks in window.chunks.
window.encodeRun = async ({ gateMode = 'draw', noEnc = false, gate = 0, gateQ = 'medium', codec = 'vp09.00.10.08', bitrate = 1_500_000, fps = 10, seconds = 10, keyEveryMs = 3000, maxW = 0, hw = 'no-preference', mode = 'variable', hint = 'text', latency = 'realtime', track } = {}) => {
  track = (track || window.stream.getVideoTracks()[0]);
  track.contentHint = hint;
  if (fps) await track.applyConstraints({ frameRate: { max: fps } }).catch(() => {});
  const proc = new MediaStreamTrackProcessor({ track: track.clone() });
  const reader = proc.readable.getReader();
  const chunks = []; let bytes = 0, frames = 0, dropped = 0, lastKey = -1e12, encMs = 0, cfgDone = false, enc, inFrames = 0;
  const t0 = performance.now(); let firstTs = null;
  const errs = [];
  const cpu0 = performance.now();
  enc = new VideoEncoder({ output: (c, meta) => { const d = new Uint8Array(c.byteLength); c.copyTo(d); chunks.push({ ts: c.timestamp, type: c.type, data: d }); bytes += c.byteLength; frames++; if (meta && meta.decoderConfig) window.decCfg = Object.assign({}, meta.decoderConfig, { description: meta.decoderConfig.description ? new Uint8Array(meta.decoderConfig.description) : undefined }); }, error: (e) => errs.push(String(e)) });
  let w, h, lastTs = -1e12, gc, gx, prev = null, gateMs = 0, same = 0;
  const minGap = fps ? 1e6 / fps * 0.9 : 0;
  while (performance.now() - t0 < seconds * 1000) {
    const { value: f, done } = await reader.read();
    if (done) break;
    inFrames++;
    if (firstTs == null) firstTs = f.timestamp;
    if (f.timestamp - lastTs < minGap || enc.encodeQueueSize > 2) { dropped++; f.close(); continue; }
    lastTs = f.timestamp;
    if (gate) {
      const g0 = performance.now();
      if (!gc) { const gw = Math.max(16, Math.round(f.displayWidth / gate)), gh = Math.max(16, Math.round(f.displayHeight / gate)); gc = new OffscreenCanvas(gw, gh); gx = gc.getContext('2d', { willReadFrequently: gateMode !== 'gpu' }); gx.imageSmoothingQuality = gateQ; }
      if (gateMode === 'copy') {
        window.fmt = f.format;
        const n = f.allocationSize(); if (!window.gbuf || window.gbuf.byteLength !== n) { window.gbuf = new ArrayBuffer(n); window.gprev = new ArrayBuffer(n); }
        await f.copyTo(window.gbuf);
        const a = new Uint32Array(window.gbuf), b = new Uint32Array(window.gprev);
        let ch = !prev; if (!ch) for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { ch = true; break; }
        const t = window.gbuf; window.gbuf = window.gprev; window.gprev = t; prev = true;
        gateMs += performance.now() - g0;
        if (!ch && f.timestamp - lastKey < 60e6) { same++; f.close(); continue; }
      } else {
      if (gateMode === 'bitmap') { const bm = await createImageBitmap(f, { resizeWidth: gc.width, resizeHeight: gc.height, resizeQuality: 'medium' }); gx.drawImage(bm, 0, 0); bm.close(); }
      else gx.drawImage(f, 0, 0, gc.width, gc.height);
      const cur = new Uint32Array(gx.getImageData(0, 0, gc.width, gc.height).data.buffer);
      let changed = !prev;
      if (prev) for (let i = 0; i < cur.length; i++) if (cur[i] !== prev[i]) { changed = true; break; }
      prev = cur; gateMs += performance.now() - g0;
      if (!changed && f.timestamp - lastKey < 60e6) { same++; f.close(); continue; }
      }
    }
    if (!cfgDone) {
      w = f.displayWidth; h = f.displayHeight;
      if (maxW && w > maxW) { h = Math.round(h * maxW / w / 2) * 2; w = maxW; }
      const cfg = { codec, width: w, height: h, bitrate, framerate: fps || 30, hardwareAcceleration: hw, latencyMode: latency, bitrateMode: mode, scalabilityMode: undefined };
      if (codec.startsWith('avc1')) cfg.avc = { format: 'annexb' };
      const sup = await VideoEncoder.isConfigSupported(cfg);
      if (!sup.supported) { f.close(); reader.cancel(); return { err: 'unsupported', cfg }; }
      enc.configure(cfg); cfgDone = true; window.encCfg = cfg;
    }
    let frame = f;
    if (maxW && f.displayWidth > maxW) { const bm = await createImageBitmap(f, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' }); frame = new VideoFrame(bm, { timestamp: f.timestamp }); bm.close(); f.close(); }
    const key = frame.timestamp - lastKey >= keyEveryMs * 1000;
    if (key) lastKey = frame.timestamp;
    const e0 = performance.now(); if (!noEnc) enc.encode(frame, { keyFrame: key }); encMs += performance.now() - e0; frame.close();
  }
  reader.cancel(); await enc.flush(); enc.close();
  const dur = (performance.now() - t0) / 1000;
  window.chunks = chunks;
  return { fmt: window.fmt, gate, gateMsAvg: +(gateMs / Math.max(1, inFrames)).toFixed(2), same, codec, w, h, bitrate, fps, seconds: dur, inFrames, frames, dropped, bytes, mbPerMin: bytes / 1e6 / dur * 60, keys: chunks.filter((c) => c.type === 'key').length, errs, keySizes: chunks.filter((c) => c.type === 'key').map((c) => c.data.length).slice(0, 4), deltaAvg: Math.round(chunks.filter((c) => c.type !== 'key').reduce((a, c) => a + c.data.length, 0) / Math.max(1, chunks.filter((c) => c.type !== 'key').length)) };
};
// Decode the frame at index i (from its keyframe). Returns ms and a PNG data URL.
window.decodeAt = async (i, png = true) => {
  const cs = window.chunks; let k = i; while (k > 0 && cs[k].type !== 'key') k--;
  const t0 = performance.now(); let last = null;
  const dec = new VideoDecoder({ output: (f) => { if (last) last.close(); last = f; }, error: (e) => console.error(e) });
  const cfg = Object.assign({}, window.decCfg || { codec: window.encCfg.codec });
  if (!cfg.codedWidth) { cfg.codedWidth = window.encCfg.width; cfg.codedHeight = window.encCfg.height; }
  dec.configure(cfg);
  for (let j = k; j <= i; j++) dec.decode(new EncodedVideoChunk({ type: cs[j].type, timestamp: cs[j].ts, data: cs[j].data }));
  await dec.flush(); dec.close();
  const ms = performance.now() - t0;
  let url = null;
  if (png && last) { const c = new OffscreenCanvas(last.displayWidth, last.displayHeight); c.getContext('2d').drawImage(last, 0, 0); const b = await c.convertToBlob({ type: 'image/png' }); url = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); }); }
  if (last) last.close();
  return { ms, decoded: i - k + 1, url };
};
// Grab a raw frame straight from the stream (reference for legibility).
window.grab = async () => {
  const proc = new MediaStreamTrackProcessor({ track: window.stream.getVideoTracks()[0].clone() });
  const r = proc.readable.getReader(); const { value: f } = await r.read(); r.cancel();
  const c = new OffscreenCanvas(f.displayWidth, f.displayHeight); c.getContext('2d').drawImage(f, 0, 0); f.close();
  const b = await c.convertToBlob({ type: 'image/png' }); return await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(b); });
};
if (location.pathname.endsWith('off.html')) chrome.runtime.onMessage.addListener((m, s, reply) => { if (m.gum) { gum(m.gum).then(async (r) => { if (!r.err) r.enc = await encodeRun({ seconds: 3, fps: 5 }); reply(r); }); return true; } });
