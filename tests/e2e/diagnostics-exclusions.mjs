// The diagnostics log names the origin of a recorded page, and never that of an excluded one: a page the exclusion
// stops when its recorder says hello, and entries that were written before the site was excluded (synthetic fixture).
// Usage: node tests/e2e/diagnostics-exclusions.mjs
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
try {
  const port = new URL(rig.base).port;
  const open = async (host, path) => { const page = await rig.browser.newPage(); await page.goto('http://' + host + ':' + port + path); await sleep(1500); return page; };
  const log = () => rig.control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'diag.export' }));
  const set = (exclusions) => rig.control.evaluate((x) => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false, cleanup: {}, exclusions: x } }), exclusions);
  // a rule with a wildcard and a rule with a path cannot keep the recorder from being put into the page
  await set(['*rivate.localhost', 'open.localhost/still']);
  await rig.control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'all' } }));
  await open('private.localhost', '/work');
  await open('open.localhost', '/still');
  let out = JSON.stringify((await waitFor(async () => { const d = await log(); return d.entries.filter((e) => e.type === 'page.hello').length >= 2 && d; }, 'both pages to say hello')).entries);
  assert.ok(!out.includes('private.localhost'), 'the excluded site is in the log: ' + out.match(/.{0,120}private\.localhost.{0,60}/)?.[0]);
  assert.ok(!out.includes('open.localhost'), 'the site of an excluded path is in the log: ' + out.match(/.{0,120}open\.localhost.{0,60}/)?.[0]);
  await open('open.localhost', '/work');
  await open('later.localhost', '/work');
  out = JSON.stringify((await waitFor(async () => { const d = await log(); return /open\.localhost/.test(JSON.stringify(d)) && /later\.localhost/.test(JSON.stringify(d)) && d; }, 'the recorded sites in the log')));
  await set(['*rivate.localhost', 'later.localhost']);
  await sleep(800);
  out = JSON.stringify(await log());
  assert.ok(!out.includes('later.localhost') && out.includes('open.localhost'), 'entries from before a site was excluded no longer name it');
  await rig.control.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop' }));
  console.log('PASS the diagnostics log names no excluded site');
} finally { await rig.close(); }
