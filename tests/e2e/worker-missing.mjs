// The files of an unpacked install are replaced by a build with the same version and another worker address, and the
// browser is restarted without Reload: Chrome starts no worker. The Library and the panel must say what to do.
//   node tests/e2e/worker-missing.mjs      (SHOTS=<dir> also saves screenshots)
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'offview-no-worker-'));
const profile = path.join(temp, 'profile'), ext = path.join(temp, 'extension');
const file = path.join(ext, 'manifest.json');
async function page(browser, name) {
  const p = await browser.newPage();
  await p.setViewportSize({ width: name === 'popup.html' ? 360 : 1280, height: 600 });
  await p.goto(`chrome-extension://${EXTENSION_ID}/${name}`);
  return p;
}
let browser;
const launch = () => chromium.launchPersistentContext(profile, {
  executablePath: chromium.executablePath(), headless: true, ignoreDefaultArgs: ['--disable-extensions'],
});

try {
  await fs.cp(fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
  const manifest = JSON.parse(await fs.readFile(file));
  await fs.mkdir(path.join(profile, 'Default'), { recursive: true });
  const permissions = { api: manifest.permissions, explicit_host: manifest.host_permissions, scriptable_host: [], manifest_permissions: [] };
  await fs.writeFile(path.join(profile, 'Default', 'Preferences'), JSON.stringify({
    extensions: { ui: { developer_mode: true }, settings: { [EXTENSION_ID]: {
      location: 4, manifest, path: ext, state: 1, creation_flags: 1, active_permissions: permissions, granted_permissions: permissions,
    } } },
  }));
  browser = await launch();
  const ready = await page(browser, 'library.html');
  await ready.getByText('No recordings yet').waitFor();
  const panel = await page(browser, 'popup.html');
  await panel.getByText('Not recording').waitFor();
  assert.equal(await panel.getByText('needs a reload').count() + await ready.getByText('needs a reload').count(), 0);
  await new Promise(resolve => setTimeout(resolve, 1500));
  await browser.close();

  await fs.rename(path.join(ext, manifest.background.service_worker), path.join(ext, 'sw-other.js'));
  manifest.background.service_worker = 'sw-other.js';
  await fs.writeFile(file, JSON.stringify(manifest));
  browser = await launch();
  for (const name of ['popup.html', 'library.html', 'popup.html']) {
    const p = await page(browser, name);
    const note = p.getByRole('alert').filter({ hasText: 'Offview needs a reload' });
    await note.waitFor({ timeout: 10000 }).catch(async e => { throw new Error(name + ' shows: ' + (await p.locator('body').innerText()).slice(0, 500), { cause: e }); });
    assert.match(await note.innerText(), /Open the Extensions page and click Reload on Offview\. Your recordings are safe\./);
    assert.doesNotMatch(await p.locator('body').innerText(), /Loading|Could not open storage/);
    if (name === 'popup.html') assert.ok(await p.locator('#toggle').isDisabled());
    if (process.env.SHOTS) await p.screenshot({ path: path.join(process.env.SHOTS, name + '.png') });
    const opened = browser.waitForEvent('page');
    await note.getByRole('button', { name: 'Open Extensions page' }).click();
    assert.match((await opened).url() || 'chrome://extensions', /^(chrome:\/\/extensions|about:blank)/);
  }
  console.log('PASS Library and panel ask for Reload when no worker answers, and not on a working install');
} finally {
  await browser?.close();
  await fs.rm(temp, { recursive: true, force: true });
}
