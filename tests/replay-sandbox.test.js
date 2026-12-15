// regression: the shipped replayer cannot make its frame script-capable, whatever a recording or a caller asks for.
// The contract test in privacy-release-contract checks what Studio passes; this checks the bundle itself, and
// tests/e2e/import-sandbox.mjs checks the frame Studio really builds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const bundle = fs.readFileSync(new URL('../extension/lib/afr-replay.js', import.meta.url), 'utf8');

test('the vendored replayer never adds allow-scripts to its frame and has no script-capable canvas option', () => {
  assert.ok(!bundle.includes('allow-scripts'), 'the bundle can still ask for allow-scripts');
  assert.ok(!bundle.includes('UNSAFE_replayCanvas'), 'the old option is still read');
  assert.ok(bundle.includes('var e=["allow-same-origin"];') && bundle.includes('this.iframe.setAttribute("sandbox",e.join(" "))'), 'the frame sandbox is allow-same-origin only');
  // canvas replay itself stays available under the renamed option
  assert.ok(bundle.includes('if(!this.config.replayCanvas)return;') && bundle.includes('replayCanvas:!1,'));
});
