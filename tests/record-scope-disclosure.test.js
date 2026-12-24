// What a personal recording collects besides the chosen tabs is shown at the Settings switch and in the
// panel before Start, separately from tab selection; each grant's lifetime is documented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scopeAlso } from '../extension/core/scope.js';
import { asideScope } from '../extension/settings-agent.js';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('the panel names the Aside task log and Aside window video only when allowed, whatever tabs are chosen', () => {
  assert.equal(scopeAlso({}, true), null);
  assert.equal(scopeAlso({ asideChat: false, windowVideo: false }, true), null);
  assert.match(scopeAlso({ asideChat: true }, false), /all active Aside tasks, with their commands and output/);
  assert.doesNotMatch(scopeAlso({ asideChat: true, windowVideo: true }, false), /window/, 'no helper, no window video');
  assert.match(scopeAlso({ asideChat: true, windowVideo: true }, true), /Aside tasks[\s\S]*whole Aside window as unblurred video/);
  assert.match(scopeAlso({ windowVideo: true }, true), /Settings → Agent control/);
  const html = read('extension/popup.html');
  assert.ok(html.indexOf('id="scope-also"') > html.indexOf('id="picker"') && html.indexOf('id="scope-also"') < html.indexOf('id="toggle"'), 'below the tab choice, above Start');
  assert.match(read('extension/popup.js'), /Also recorded, whatever tabs you choose:/);
});

test('Settings states the Aside scope and grant lifetime beside its switch, and the window video lifetime', () => {
  assert.match(asideScope(true), /all active Aside tasks[\s\S]*commands and output, whichever tabs you choose/);
  assert.match(asideScope(true), /“Record this” saves only itself and its subagents/);
  assert.match(asideScope(true), /until you turn it off here, with or without Agent control/);
  assert.equal(asideScope(false), null, 'off adds nothing to a recording, so nothing is shown');
  const src = read('extension/settings-agent.js');
  assert.match(src, /id="aside-scope" role="status"/);
  assert.match(src, /stays on until you turn it off here or in the panel; while it is on, the local bridge stays connected/);
});

test('each grant and its lifetime is documented, and the bridge docs match the window-video connection', () => {
  const usage = read('extension/USAGE.md');
  for (const re of [/How long each permission lasts/, /Aside task log.*until you turn it off/, /Record real window video.*limited mode/, /Share for personal recordings.*until you stop sharing/, /Clean or owner export approval.*one batch only/]) assert.match(usage, re);
  assert.match(read('docs/AGENT-CONTROL.md'), /while \*\*Record real window\s+video\*\* is on/);
});
