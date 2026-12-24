import test from 'node:test';
import assert from 'node:assert/strict';
import { recordReplay, verifiedReplay } from '../extension/core/replay-recording.js';

const identity = { origin: 'chrome-extension://test', handle: 'one-document' };
const track = {
  kind: 'video', enabled: true, readyState: 'live', muted: false,
  getSettings: () => ({ displaySurface: 'browser' }), getCaptureHandle: () => identity,
};
const stream = (...tracks) => ({ getTracks: () => tracks });
const verify = changes => {
  const video = { ...track, ...changes };
  return verifiedReplay(stream(video), video, identity);
};

test('replay recording requires this exact live browser video track and no other tracks', () => {
  assert.equal(verify({}), true);
  for (const displaySurface of ['monitor', 'window', 'application', undefined]) {
    assert.equal(verify({ getSettings: () => ({ displaySurface }) }), false);
  }
  for (const changes of [{ muted: true }, { enabled: false }, { readyState: 'ended' }, { kind: 'audio' }]) {
    assert.equal(verify(changes), false);
  }
  for (const tracks of [[], [{ ...track }], [track, { kind: 'audio' }], [track, track]]) {
    assert.equal(verifiedReplay(stream(...tracks), track, identity), false);
  }
});

test('replay recording rejects unverifiable, stale and other-tab handles even on the same origin', () => {
  assert.equal(verify({ getCaptureHandle: undefined }), false);
  for (const handle of [null, {}, { ...identity, origin: 'https://example.test' }, { ...identity, handle: 'other' }]) {
    assert.equal(verify({ getCaptureHandle: () => handle }), false);
  }
});

test('interruption discards even a nonempty recorder result and stops sharing', async t => {
  let handle, video, recorder;
  class Recorder {
    static isTypeSupported() { return true; }
    start() {
      recorder = this;
      this.state = 'recording';
      this.onstart();
    }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({ data: new Blob(['incomplete']) });
      this.onstop();
    }
  }
  const devices = {
    setCaptureHandleConfig(config) { handle = config.handle; },
    async getDisplayMedia(options) {
      assert.equal(options.audio, false);
      assert.equal(options.surfaceSwitching, 'exclude');
      assert.equal(options.preferCurrentTab, true);
      video = Object.assign(new EventTarget(), track, {
        getCaptureHandle: () => ({ origin: identity.origin, handle }),
        stop() { this.readyState = 'ended'; },
      });
      return Object.assign(new EventTarget(), stream(video), { getVideoTracks: () => [video] });
    },
  };
  const globals = {
    window: Object.assign(new EventTarget(), { navigation: new EventTarget(), MediaRecorder: Recorder }),
    MediaRecorder: Recorder, document: { hidden: false }, location: { origin: identity.origin, href: 'viewer' },
    navigator: { mediaDevices: devices },
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]);
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  for (const interrupt of [
    () => video.dispatchEvent(new Event('mute')),
    () => video.dispatchEvent(new Event('ended')),
    () => video.dispatchEvent(new Event('capturehandlechange')),
    () => window.navigation.dispatchEvent(new Event('navigate')),
    () => window.dispatchEvent(new Event('visibilitychange')),
    () => recorder.onerror(),
    () => recorder.stop(),
  ]) {
    const take = new AbortController();
    await assert.rejects(recordReplay({ take, prepare: async () => {}, play: interrupt, duration: 1000 }), /interrupted/);
    take.abort();
    assert.equal(video.readyState, 'ended');
    assert.equal(handle, undefined);
  }
});
