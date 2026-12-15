import assert from 'node:assert/strict';
import test from 'node:test';
import { startAgentVideo } from '../extension/viewer-export.js';

test('agent video refuses unsafe or mismatched sources before creating an export surface', async () => {
  const previous = globalThis.location;
  globalThis.location = new URL('chrome-extension://example/viewer.html');
  try {
    const state = { sessionId: 's1', model: { session: { id: 's1', endedAt: 100 }, tabs: [], steps: [], act: [] } };
    const h = { blurOpts: () => ({}) };
    const attempt = async (patch, viewer = {}) => (await startAgentVideo({
      ...state, ...viewer, model: { ...state.model, session: { ...state.model.session, ...patch } },
    }, h)).reason;
    assert.equal(await attempt({ id: 'another' }), 'conflict');
    assert.equal(await attempt({ endedAt: null }), 'conflict');
    assert.equal(await attempt({}, { exporting: true }), 'conflict');
    assert.equal(await attempt({ settings: { recordCanvas: true } }), 'forbidden');
    assert.notEqual(await attempt({ settings: { saveImages: true } }), 'forbidden', 'saved pictures and fonts do not refuse a video');
    assert.equal(await attempt({ typed: { h: ['test'] } }), 'privacy-key');
    assert.equal(await attempt({ typed: { overflow: true } }), 'privacy-capacity');
    assert.equal(await attempt({}), 'no-tabs');
    assert.equal((await startAgentVideo(state, h, { signal: AbortSignal.abort() })).status, 'cancelled');
  } finally {
    if (previous === undefined) delete globalThis.location;
    else globalThis.location = previous;
  }
});
