import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { registry } from '../../agent/winacl.mjs';
import { HOST_NAME } from '../../extension/agent/protocol.js';
import { traceFixture } from '../trace-fixture.mjs';
import { installExportWindowHook } from '../e2e/export-lib.mjs';

const win = process.platform === 'win32';
if (win) {
  assert.ok(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted');
  for (const browser of ['Chromium', 'Google\\Chrome']) {
    assert.throws(() => registry(['query', `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${HOST_NAME}`]), { status: 1 });
  }
}
const out = path.resolve(process.argv[2] || 'spoken-walkthrough');
fs.mkdirSync(out, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-voice-'));
const profile = path.join(tmp, 'profile');
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'bridge') };
const install = (...args) => execFileSync(process.execPath, ['agent/install.mjs',
  ...(win ? ['--browsers', 'chrome,chromium'] : ['--profile-dir', profile]), ...args], { env, stdio: 'inherit' });
const write = (name, data) => fs.writeFileSync(path.join(out, name), data);
const errors = [], requests = [];

function videoHash(bytes) {
  const hash = createHash('sha256');
  let fragments = 0;
  for (let i = 0; i < bytes.length;) {
    const size = bytes.readUInt32BE(i);
    assert.ok(size >= 8 && i + size <= bytes.length);
    if (bytes.toString('ascii', i + 4, i + 8) === 'mdat') {
      hash.update(bytes.subarray(i + 8, i + size));
      fragments++;
    }
    i += size;
  }
  assert.ok(fragments > 1 && !bytes.includes(Buffer.from('soun')));
  return hash.digest('hex');
}

function observeExport(owner) {
  let picture;
  import('/stage/stage.js').then(({ Stage }) => {
    const frame = Stage.prototype.frame;
    Stage.prototype.frame = function (time, now) {
      picture = { time, now, tab: this.pinned, page: this.taskTime == null && document.querySelector('.xp-title-card')?.hidden };
      return frame.call(this, time, now);
    };
  });
  window.VideoEncoder = class extends VideoEncoder {
    constructor({ output, error }) {
      super({ error, output(chunk, meta) {
        owner.capturePacket?.(chunk, meta);
        output(chunk, meta);
      } });
    }
    configure(cfg) { owner.videoConfig = { ...cfg }; super.configure(cfg); }
    encode(frame, options) {
      owner.framesIn.push({ ...picture, keyFrame: options.keyFrame });
      super.encode(frame, options);
    }
  };
  const connect = chrome.runtime.connectNative;
  chrome.runtime.connectNative = name => {
    const port = connect(name);
    const send = port.postMessage.bind(port);
    port.postMessage = message => {
      if (message.type === 'narration') owner.lines.push(message.text);
      send(message);
    };
    return port;
  };
}

async function unavailable(p) {
  await p.evaluate(() => {
    window.bridge = chrome.runtime.connectNative;
    chrome.runtime.connectNative = undefined;
  });
  await p.check('[data-narrate]');
  await p.getByText(/local Offview bridge/).waitFor();
  assert.equal(await p.isEnabled('[data-go]'), false);
  await p.uncheck('[data-narrate]');
  await p.evaluate(() => {
    chrome.runtime.connectNative = () => {
      let receive;
      return { onMessage: { addListener(fn) { receive = fn; } }, onDisconnect: { addListener() {} }, disconnect() {},
        postMessage() { receive({ type: 'narration', voices: [] }); } };
    };
  });
  await p.check('[data-narrate]');
  await p.getByText(/No offline voices/).waitFor();
  assert.equal(await p.isEnabled('[data-go]'), false);
  await p.uncheck('[data-narrate]');
  await p.evaluate(() => { chrome.runtime.connectNative = window.bridge; window.lines = []; });
  assert.equal(await p.isEnabled('[data-go]'), true);
}

function recordInputs(collect) {
  window.lines = [];
  window.framesIn = [];
  if (!collect) return;
  window.packets = [];
  window.capturePacket = (chunk, meta) => {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    packets.push({ chunk: new EncodedVideoChunk({ data, type: chunk.type, timestamp: chunk.timestamp, duration: chunk.duration }), meta });
  };
}

async function previousStream() {
  const { openAvcSpool } = await import('/core/reference-video-spool.js');
  const frames = window.framesIn;
  const parts = [];
  const Original = window.VideoEncoder;
  window.VideoEncoder = class {
    constructor({ output }) { this.output = output; }
    configure() {}
    encode(frame, { keyFrame }) {
      const { chunk, meta } = window.packets.shift();
      if (chunk.timestamp !== frame.timestamp || (keyFrame && chunk.type !== 'key')) {
        throw new Error(`Packet ${frames.length - window.packets.length}: ${chunk.timestamp} (${chunk.type}), frame ${frame.timestamp} (key ${keyFrame})`);
      }
      this.output(chunk, meta);
    }
    async flush() {}
    close() {}
  };
  try {
    const spool = { next: 0, sequence: 0, append: part => parts.push(part), finish: () => new Blob(parts) };
    const canvas = new OffscreenCanvas(2, 2);
    canvas.getContext('2d');
    const sink = openAvcSpool({ spool, cfg: window.videoConfig, canvas,
      fps: window.videoConfig.framerate, wait: p => p.then(() => true) });
    for (let i = 0; i < frames.length; i++) await sink.add(i, i > 0 && !frames[i + 1]?.keyFrame);
    const blob = await sink.finish();
    return new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(',')[1]);
      reader.readAsDataURL(blob);
    });
  } finally { window.VideoEncoder = Original; }
}

async function render(source, name, spoken) {
  const ext = path.join(tmp, name);
  fs.cpSync(source, ext, { recursive: true });
  installExportWindowHook(ext, observeExport);
  if (name === 'silent') fs.copyFileSync(path.resolve(process.argv[3] || 'extension', 'core/video-spool.js'), path.join(ext, 'core/reference-video-spool.js'));
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, env, viewport: { width: 1440, height: 900 }, acceptDownloads: true,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--auto-accept-this-tab-capture',
      '--screen-info={0,0 1920x1080}', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  try {
    await ctx.route(/^https?:/, route => { requests.push(route.request().url()); return route.abort(); });
    ctx.on('page', p => p.on('pageerror', e => errors.push(e.message)));
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    const url = page => new URL('/' + page, sw.url()).href;
    const p = await ctx.newPage();
    await p.goto(url('settings.html'));
    const id = await p.evaluate(async data => {
      const m = await import('/db.js'), db = await m.openDB();
      try { return await m.importDump(db, data); } finally { db.close(); }
    }, traceFixture());
    await p.goto(url('viewer.html?session=' + id));
    await p.click('#export');
    await p.waitForSelector('#insExport [data-video-length]');
    if (name !== 'before') assert.equal(await p.isChecked('[data-narrate]'), false);
    if (spoken) {
      await unavailable(p);
      await p.check('[data-narrate]');
      await p.waitForFunction(() => document.querySelector('[data-voice]') || !/Looking/.test(document.querySelector('.xd-voice').textContent));
      assert.ok(await p.$('[data-voice]'), await p.locator('.xd-voice').innerText());
      const voices = await p.locator('[data-voice] option').allTextContents();
      console.log(`${voices.length} installed voices: ${voices.slice(0, 3).join(', ')}`);
      await p.evaluate(() => {
        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...args) {
          window.preview = this.buffer.getChannelData(0).some(n => Math.abs(n) > 0.01) && this.buffer.duration;
          return start.apply(this, args);
        };
      });
      await p.click('[data-listen]');
      await p.waitForFunction(() => window.preview > 0.1);
      console.log('Preview seconds:', await p.evaluate(() => window.preview));
      await p.screenshot({ path: path.join(out, 'Studio-Narration.png') });
    }
    await p.evaluate(recordInputs, name === 'silent');
    const saved = p.waitForEvent('download', { timeout: 150000 }).catch(() => null);
    await p.click('#insExport [data-go]');
    await p.waitForFunction(() => window.__abxLastExport, null, { timeout: 150000 });
    const result = await p.evaluate(() => window.__abxLastExport);
    assert.equal(result.status, 'done', JSON.stringify(result));
    const download = await saved;
    assert.ok(download);
    const file = path.join(out, name + '.mp4');
    await download.saveAs(file);
    const bytes = fs.readFileSync(file);
    const frames = await p.evaluate(() => window.framesIn);
    assert.equal(frames.length, result.frames);
    assert.ok(frames.every(f => Number.isFinite(f.time) && Number.isFinite(f.now)));
    if (!spoken) {
      const hash = videoHash(bytes);
      console.log(`${name}: ${result.frames} frames, H.264 SHA-256 ${hash}`);
      const inputs = createHash('sha256').update(JSON.stringify(frames.map(({ time, now, tab, page }) => [time, now, tab, page]))).digest('hex');
      console.log('Picture timeline SHA-256:', inputs);
      if (name !== 'silent') return { inputs };
      const reference = Buffer.from(await p.evaluate(previousStream), 'base64');
      const baseline = videoHash(reference);
      console.log('Base muxer on the same WebCodecs packets:', baseline);
      assert.equal(hash, baseline);
      return { inputs, baseline, hash };
    }
    const { timing, codec, added } = result.diag.narration;
    assert.deepEqual(await p.evaluate(() => window.lines), ['Opened Venus', 'Clicked Show moons', 'Opened Mars', 'Clicked Show moons']);
    assert.deepEqual(timing.map(t => t.sourceMs), [1600, 3800, 9600, 12700]);
    const fixture = traceFixture();
    const steps = fixture.steps.filter(s => s.kind === 'click' || s.kind === 'nav');
    const actual = steps.map(s => frames.findIndex(f => f.page && f.tab === s.tabId && f.time >= s.ts));
    assert.deepEqual(timing.map(t => t.frame), actual);
    for (const [i, t] of timing.entries()) {
      const cut = frames.findIndex((f, j) => j > t.frame && (!f.page || f.tab !== steps[i].tabId));
      assert.equal(t.until, Math.min(actual[i + 1] ?? frames.length, cut < 0 ? frames.length : cut));
    }
    assert.ok(bytes.includes(Buffer.from('soun')));
    const { fps } = result.diag;
    const measured = await p.evaluate(async ({ base64, timing, fps }) => {
      const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
      const video = document.createElement('video');
      video.src = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
      video.muted = true;
      await video.play();
      video.pause();
      const context = new OfflineAudioContext(1, 1, 48000);
      const audio = await context.decodeAudioData(bytes.buffer);
      const samples = audio.getChannelData(0);
      const ms = n => Math.round(n * 1000 / audio.sampleRate);
      const at = f => Math.round(f * audio.sampleRate / fps);
      const spans = timing.map(({ frame, until, sourceMs }) => {
        let first = at(frame), last = at(until) - 1;
        while (first <= last && !(Math.abs(samples[first]) >= 0.01)) first++;
        while (last > first && !(Math.abs(samples[last]) >= 0.01)) last--;
        return { sourceMs, pictureMs: ms(at(frame)), firstMs: ms(first), lastMs: ms(last), limitMs: ms(at(until)) };
      });
      const outside = samples.findIndex((n, i) => Math.abs(n) >= 0.01 && !timing.some(t => i >= at(t.frame) && i < at(t.until)));
      return { width: video.videoWidth, audioSeconds: audio.duration, videoSeconds: video.duration, rate: audio.sampleRate, outside, spans };
    }, { base64: bytes.toString('base64'), timing, fps });
    const proof = { codec, added, fps, ...measured };
    console.log(JSON.stringify(proof));
    write('timing.json', JSON.stringify(proof, null, 2) + '\n');
    assert.equal(measured.width, 1920);
    assert.ok(Math.abs(measured.audioSeconds - result.durationMs / 1000) < 0.12);
    assert.equal(measured.outside, -1);
    for (const s of measured.spans) {
      assert.ok(s.firstMs - s.pictureMs <= 280 && s.lastMs - s.firstMs >= 150 && s.lastMs < s.limitMs - 55, JSON.stringify(s));
    }
    return proof;
  } finally { await ctx.close(); }
}

try {
  install();
  const before = process.argv[3] && await render(path.resolve(process.argv[3]), 'before', false);
  const off = await render(path.resolve('extension'), 'silent', false);
  const proof = await render(path.resolve('extension'), 'Sky-Atlas', true);
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
  if (before) assert.equal(before.inputs, off.inputs);
  write('timing.json', JSON.stringify({ ...proof, before, off, requests }, null, 2) + '\n');
} finally {
  install('--uninstall');
  fs.rmSync(tmp, { force: true, recursive: true, maxRetries: 5 });
}
