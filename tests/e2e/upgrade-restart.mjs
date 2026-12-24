import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { workerURL } from './worker-url.mjs';

const source = fileURLToPath(new URL('../../extension', import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'offview-upgrade-'));
const profile = path.join(temp, 'profile');
const ext = path.join(temp, 'extension');
let browser;

async function launch() {
  browser = await chromium.launchPersistentContext(profile, {
    executablePath: chromium.executablePath(), headless: true, ignoreDefaultArgs: ['--disable-extensions'],
  });
  const ours = w => new URL(w.url()).host === EXTENSION_ID;
  return browser.serviceWorkers().find(ours) || browser.waitForEvent('serviceworker', { predicate: ours, timeout: 12000 });
}

async function replace(folder, revision) {
  await fs.rm(ext, { force: true, recursive: true });
  await fs.cp(folder, ext, { recursive: true });
  await fs.appendFile(path.join(ext, 'shared', 'privacy.js'), `\nglobalThis.importRevision = ${revision};\n`);
}

try {
  await replace(process.argv[2] || source, 1);
  const file = path.join(ext, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(file));
  if (!process.argv[2]) {
    manifest.version = '1.0.0';
    manifest.background.service_worker = 'legacy.js';
    await fs.writeFile(file, JSON.stringify(manifest));
    await fs.writeFile(path.join(ext, 'legacy.js'), `import './shared/privacy.js';
      void chrome.storage.local.set({ abxKeyProofV1: true });`);
  }
  assert.equal(manifest.version, '1.0.0');
  await fs.mkdir(path.join(profile, 'Default'), { recursive: true });
  const permissions = { api: manifest.permissions, explicit_host: manifest.host_permissions, scriptable_host: [], manifest_permissions: [] };
  const installed = { location: 4, manifest, path: ext, state: 1, creation_flags: 1, active_permissions: permissions, granted_permissions: permissions };
  await fs.writeFile(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
    extensions: { ui: { developer_mode: true }, settings: { [EXTENSION_ID]: installed } },
  }));
  const old = await launch();
  assert.equal(await old.evaluate(() => globalThis.importRevision), 1);
  await old.evaluate(async () => {
    for (let i = 0; i < 100; i++) {
      if ((await chrome.storage.local.get('abxKeyProofV1')).abxKeyProofV1) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Previous worker did not initialize');
  });
  await browser.close();
  await replace(source, 2);
  const worker = await launch();
  assert.equal(worker.url(), workerURL);
  assert.equal(await worker.evaluate(() => globalThis.importRevision), 2);
  const panel = await browser.newPage();
  await panel.goto(new URL('/popup.html', worker.url()).href);
  const start = () => panel.evaluate(() => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'all' }, via: 'popup' }));
  assert.equal((await start()).code, 'upgrade-notice');
  const dismiss = panel.locator('[data-upgrade-dismiss]');
  await dismiss.waitFor();
  await worker.evaluate(() => chrome.storage.session.set({ offviewKeeper: true }));
  await dismiss.waitFor({ state: 'detached' });
  assert.equal((await start()).recording, true);
  await panel.evaluate(() => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await worker.evaluate(() => chrome.storage.session.remove('offviewKeeper'));
  await panel.bringToFront();
  await dismiss.click();
  await dismiss.waitFor({ state: 'detached' });
  await browser.close();
  const reopened = await launch();
  const library = await browser.newPage();
  await library.goto(new URL('/library.html', reopened.url()).href);
  const state = await library.evaluate(async () => {
    await chrome.runtime.sendMessage({ cmd: 'sessions' });
    return chrome.storage.local.get(['abxUpgradeNotice', 'abxLastVersion']);
  });
  assert.deepEqual(state, { abxLastVersion: await reopened.evaluate(() => chrome.runtime.getManifest().version) });
  console.log('PASS restart updates imports, blocks personal Start, exempts keeper sessions and remembers acknowledgment');
} finally {
  await browser?.close();
  await fs.rm(temp, { recursive: true, force: true });
}
