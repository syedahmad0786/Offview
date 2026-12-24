import { HOST_NAME } from './agent/protocol.js';
import { guideCues, timeNarration } from './core/narration.js';
import { studioSopOptions } from './core/names.js';
import { typedOverflow } from './core/export-privacy.js';
import { esc } from './core/format.js';
import { icon } from './ui/icons.js';

const bridgeNeeded = 'Install or update the local Offview bridge to use narration.';

function request(message, signal) {
  return new Promise((resolve, reject) => {
    if (location.protocol !== 'chrome-extension:' || !chrome.runtime.connectNative) throw new Error(bridgeNeeded);
    signal?.throwIfAborted();
    const port = chrome.runtime.connectNative(HOST_NAME);
    const parts = [];
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error(bridgeNeeded)), 15000);
    function finish(error, result) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      port.disconnect();
      if (error) reject(error);
      else resolve(result);
    }
    signal?.addEventListener('abort', abort, { once: true });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      finish(new Error(bridgeNeeded));
    });
    port.onMessage.addListener(m => {
      if (m.type !== 'narration') return;
      if (m.error) return finish(new Error(m.error));
      if (m.voices) return finish(null, m.voices);
      parts.push(atob(m.data));
      if (m.more) return;
      const pcm = new Int16Array(Uint8Array.from(parts.join(''), c => c.charCodeAt(0)).buffer);
      finish(null, { pcm, sampleRate: m.sampleRate });
    });
    port.postMessage({ type: 'narration', ...message });
  });
}

const sampleRate = 48000;
const channels = { numberOfChannels: 1, sampleRate };
async function audioConfig() {
  if (!globalThis.VideoEncoder || !globalThis.AudioEncoder || !globalThis.AudioData) return null;
  for (const codec of ['mp4a.40.2', 'opus']) {
    const cfg = { codec, ...channels, bitrate: codec === 'opus' ? 64000 : 96000 };
    if ((await AudioEncoder.isConfigSupported(cfg).catch(() => null))?.supported) return cfg;
  }
  return null;
}

export function voicePicker(refresh, toast) {
  let enabled = false, voices, voice, message = '', preview, controller;
  const stop = () => {
    controller?.abort();
    preview?.close();
    controller = preview = null;
  };
  async function load() {
    const current = controller = new AbortController();
    try {
      if (!await audioConfig()) throw new Error('This browser cannot encode narrated MP4s. Try a recent Chromium browser.');
      const list = await request({ op: 'voices' }, current.signal);
      if (!list.length) throw new Error('No offline voices found. Install a system voice and try again.');
      voices = list;
      voice = list[0].id;
    } catch (e) {
      if (!current.signal.aborted) message = e.message;
    }
    if (!current.signal.aborted) refresh(null, true);
  }
  return {
    get enabled() { return enabled; },
    get voice() { return enabled ? voice : null; },
    stop,
    render(reason) {
      const label = `<label class="opt" ${reason ? `data-tip="${esc(reason)}"` : ''}>
        <span class="txt"><b>Narrate steps</b></span>
        <span class="switch"><input type="checkbox" data-narrate ${enabled ? 'checked' : ''} ${reason && !enabled ? 'disabled' : ''}><span class="track"></span></span></label>`;
      if (!enabled) return label;
      return label + `<div class="xd-voice">
        ${voices ? `<select class="select" aria-label="Narration voice" data-voice>${voices.map(v =>
          `<option value="${esc(v.id)}" ${v.id === voice ? 'selected' : ''}>${esc(v.name)}${v.lang ? ` · ${esc(v.lang)}` : ''}</option>`).join('')}</select>
          <button class="btn btn-sm" data-listen>${icon('play', 13)}Preview</button>` : ''}
        <span class="xd-hint" role="status">${esc(reason || message || (voices ? 'Offline voice. The picture holds longer when a step needs more time.' : 'Looking for voices on this computer…'))}</span></div>`;
    },
    bind(d) {
      const toggle = d.querySelector('[data-narrate]');
      if (!toggle) {
        if (preview) stop();
        return;
      }
      toggle.onchange = () => {
        stop();
        enabled = toggle.checked;
        message = '';
        refresh(toggle, enabled);
        if (enabled && !voices) load();
      };
      const select = d.querySelector('[data-voice]');
      if (!select) return;
      select.onchange = () => { stop(); voice = select.value; };
      const button = d.querySelector('[data-listen]');
      button.onclick = async () => {
        stop();
        const current = controller = new AbortController();
        button.disabled = true;
        try {
          const ctx = preview = new AudioContext();
          const { pcm, sampleRate } = await request({ op: 'speak', voice, text: 'Here is how your walkthrough will sound.' }, current.signal);
          if (current.signal.aborted) return;
          const src = ctx.createBufferSource();
          src.buffer = ctx.createBuffer(1, pcm.length, sampleRate);
          src.buffer.copyToChannel(Float32Array.from(pcm, n => n / 32768), 0);
          src.connect(ctx.destination);
          src.onended = () => { if (ctx === preview) stop(); };
          src.start();
        } catch (e) {
          if (!current.signal.aborted) { stop(); toast(e.message, 'triangle-alert'); }
        } finally { button.disabled = false; }
      };
    },
  };
}

async function speech(voice, text, signal) {
  const { pcm, sampleRate: rate } = await request({ op: 'speak', voice, text }, signal);
  let from = 0, to = pcm.length;
  while (from < to && Math.abs(pcm[from]) < 64) from++;
  while (to > from && Math.abs(pcm[to - 1]) < 64) to--;
  if (to === from) throw new Error('The selected voice returned no speech. Try another voice.');
  from = Math.max(0, from - Math.round(rate * 0.02));
  to = Math.min(pcm.length, to + Math.round(rate * 0.04));
  const ctx = new OfflineAudioContext(1, Math.ceil((to - from) * sampleRate / rate), sampleRate);
  const src = ctx.createBufferSource();
  src.buffer = ctx.createBuffer(1, to - from, rate);
  src.buffer.copyToChannel(Float32Array.from(pcm.subarray(from, to), n => n / 32768), 0);
  src.connect(ctx.destination);
  src.start();
  return (await ctx.startRendering()).getChannelData(0);
}

export async function prepareNarration({ state, h, job, scenePlan, run, diag }, model, status) {
  const detect = globalThis.ABX?.detect;
  const cfg = await audioConfig();
  if (!cfg || job.separate) throw new Error('Narration needs a single MP4 with audio encoding.');
  if (!globalThis.ABX?.privacy?.privateFor || !state.settings) throw new Error('Text protection is unavailable.');
  let opts = await studioSopOptions(state, { ...h.blurOpts(), names: true }, detect);
  // names and the like are never spoken; without blur the voice does not wait for typed words that cannot all be known
  if (typedOverflow(model.session) && (job.unblurred || job.handOnly)) opts = { ...opts, typed: null, bare: true };
  const cues = guideCues(model, scenePlan, job.range, detect, opts);
  const fps = job.fps;
  const samples = frame => Math.round(frame * sampleRate / fps);
  const micros = n => Math.round(n * 1e6 / sampleRate);
  const packetSize = cfg.codec === 'opus' ? 960 : 1024;
  const packets = [];
  let failure, meta, written = 0;
  const encoder = new AudioEncoder({
    output(chunk, info) {
      if (info?.decoderConfig) meta = info;
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      packets.push(data);
    },
    error(e) { failure = e; },
  });
  async function write(end, pcm) {
    const start = written;
    while (written < end) {
      run.check();
      if (failure) throw failure;
      const n = Math.min(end - written, 4800);
      const data = pcm ? pcm.subarray(written - start, written - start + n) : new Float32Array(n);
      const audio = new AudioData({ ...channels, timestamp: micros(written), format: 'f32-planar', numberOfFrames: n, data });
      try { encoder.encode(audio); } finally { audio.close(); }
      written += n;
      if (encoder.encodeQueueSize > 8) {
        await run.wait(new Promise(r => encoder.addEventListener('dequeue', r, { once: true })));
        run.progress();
      }
    }
  }
  try {
    encoder.configure(cfg);
    const result = await timeNarration(scenePlan, cues, fps, async (text, frame, index) => {
      run.progress();
      status(`Narrating step ${index + 1} of ${cues.length}…`);
      const pcm = await speech(job.voice, text, run.signal);
      await write(samples(frame) + sampleRate * 0.08);
      await write(written + pcm.length, pcm);
      return 240 + pcm.length * 1000 / sampleRate;
    });
    await write(samples(scenePlan.frames) + packetSize);
    await run.wait(encoder.flush());
    if (failure) throw failure;
    diag.narration = { ...result, codec: cfg.codec };
  } finally { if (encoder.state !== 'closed') encoder.close(); }
  return {
    config: { ...channels, codec: cfg.codec === 'opus' ? 'opus' : 'aac' },
    description: meta?.decoderConfig?.description,
    mux(muxer, first, end) {
      const from = Math.ceil(samples(first) / packetSize), to = Math.ceil(samples(end) / packetSize);
      if (to > packets.length) throw new Error('The audio encoder stopped before the end of the video.');
      for (let i = from; i < to; i++) {
        muxer.addAudioChunkRaw(packets[i], 'key', micros((i - from) * packetSize), micros(packetSize), i === from ? meta : undefined);
        packets[i] = null;
      }
      return from * packetSize;
    },
  };
}
