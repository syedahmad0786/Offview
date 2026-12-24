// Offview Cloud on the person's own account, storage only (no Workers Paid): Studio's Export tab hides
// "Render in cloud" when the paired Worker has no renderer and shows it when it has one; Settings says which.
// The bridge's cloud status is stubbed in the page (no Worker, no network).   node tests/e2e/cloud-storage-only.mjs [outDir]
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'cloud-storage-only'));
await fs.mkdir(out, { recursive: true });
const ORIGIN = 'https://offview-cloud.synthetic.example';
const rig = await createRig();
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' :: ' + JSON.stringify(detail) : '')); };
const stub = status => {
  const send = chrome.runtime.sendMessage.bind(chrome.runtime);
  chrome.runtime.sendMessage = (msg, ...rest) => msg?.cmd === 'cloud' && ['status', 'refresh'].includes(msg.op) ? Promise.resolve(status) : send(msg, ...rest);
};

try {
  const page = await rig.browser.newPage();
  await page.goto(rig.base + '/still');
  const id = await rig.control.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    return (await chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tab', tabIds: [tab.id] } })).sessionId;
  }, rig.base + '/still');
  await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'first snapshot');
  await sleep(1500);
  await rig.send({ cmd: 'stop', openViewer: false });
  await waitFor(async () => (await rig.data(id)).session?.endedAt, 'stopped recording', 60000);

  const viewer = new URL('/viewer.html?session=' + id, rig.worker.url()).href;
  for (const [label, status, expected] of [['storage only', { origin: ORIGIN, render: false }, false], ['with renderer', { origin: ORIGIN, render: true }, true],
    ['older bridge without the flag', { origin: ORIGIN }, true], ['not paired', { origin: null }, false]]) {
    const p = await rig.browser.newPage();
    await p.setViewportSize({ width: 1366, height: 768 });
    await p.goto(viewer);
    await p.waitForFunction(() => window.__abx?.model && window.__abx.stage, null, { timeout: 60000 });
    await p.evaluate(stub, status);
    await p.evaluate(() => document.activeElement?.blur());
    await p.keyboard.press('e');
    await p.waitForSelector('#insExport[data-open]');
    await p.click('#insExport [data-kind="video"]');
    await sleep(800);
    const shown = await p.evaluate(() => !!document.querySelector('#insExport [data-cloud-render]'));
    check(label + ': Render in cloud ' + (expected ? 'shown' : 'hidden'), shown === expected, { shown });
    if (label === 'storage only' || label === 'with renderer') await p.locator('#insExport').screenshot({ path: path.join(out, 'studio-export-' + label.replace(/ /g, '-') + '.png') });
    await p.close();
  }

  for (const [label, status, text, note] of [['storage-only', { origin: ORIGIN, render: false }, 'Paired with ' + ORIGIN + ' · storage only'], ['render', { origin: ORIGIN, render: true, state: 'valid' }, 'Paired with ' + ORIGIN],
    ['revoked', { origin: ORIGIN, render: true, state: 'revoked' }, 'Paired with ' + ORIGIN + ' · revoked', /no longer accepts this device/],
    ['offline', { origin: ORIGIN, render: true, state: 'offline' }, 'Paired with ' + ORIGIN + ' · not verified', /Could not reach your Worker/]]) {
    const p = await rig.browser.newPage();
    await p.setViewportSize({ width: 1280, height: 800 });
    await p.goto(new URL('/settings.html', rig.worker.url()).href);
    await p.evaluate(stub, status);
    await p.click('#cloud-settings');
    await p.waitForFunction(t => document.querySelector('#cloud-state')?.textContent === t, text, { timeout: 10000 }).catch(() => {});
    const state = await p.evaluate(() => [document.querySelector('#cloud-state').textContent, document.querySelector('#cloud-status').textContent]);
    check('Settings ' + label + ': library ' + (label === 'revoked' ? 'hidden' : 'offered'), await p.evaluate(() => document.querySelector('#cloud-open').hidden) === (label === 'revoked'));
    check('Settings ' + label + ': ' + state[0], state[0] === text && (note ? note.test(state[1]) && !/expire after five minutes/.test(state[1]) : (label === 'render') !== /not deployed/.test(state[1])), state);
    await p.screenshot({ path: path.join(out, 'settings-cloud-' + label + '.png') });
    await p.close();
  }
} finally {
  await rig.browser.close().catch(() => {});
  await rig.hardKill();
}
const failed = results.filter(ok => !ok).length;
console.log(results.length - failed + '/' + results.length + ' passed; screenshots in ' + out);
process.exit(failed ? 1 : 0);
