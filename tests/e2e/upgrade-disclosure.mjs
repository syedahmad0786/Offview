// In a real browser: a fresh install (a real onInstalled 'install') owes no typing notice; the
// record the worker stores on an update from 1.0.0 shows the notice in the control panel above Start and in Library
// until dismissed. Playwright's Chromium reinstalls a command-line extension on every launch and disables it on
// chrome.runtime.reload(), so the update event itself is not fired here: the record is made by the worker's own
// upgradeRecord() from that event's details, and tests/upgrade-notice.test.js checks the worker passes them. With the
// Aside task log and window video allowed, the panel says so under What to record, apart from the tab choice, and
// Settings states the Aside scope and how long it lasts beside its switch.
// Usage: node tests/e2e/upgrade-disclosure.mjs   (SHOTS=dir keeps screenshots)
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ov-upgrade-'));
const src = fileURLToPath(new URL('../../extension', import.meta.url));
const ext = src;
const current = JSON.parse(await fs.readFile(path.join(ext, 'manifest.json'), 'utf8')).version;
const shots = process.env.SHOTS || null;
if (shots) await fs.mkdir(shots, { recursive: true });

const browser = await chromium.launchPersistentContext(path.join(root, 'profile'), {
  executablePath: chromium.executablePath(), headless: true, viewport: null,
  args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
});
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + JSON.stringify(detail).slice(0, 600) : '')); if (!ok) failed++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
try {
  let worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const E = p => new URL('/' + p, worker.url()).href;
  const stored = async () => (await worker.evaluate(() => chrome.storage.local.get('abxUpgradeNotice'))).abxUpgradeNotice ?? null;
  async function panel() {
    const page = await browser.newPage();
    await page.setViewportSize({ width: 360, height: 600 });
    await page.goto(E('popup.html'));
    await page.waitForFunction(() => document.body.classList.contains('is-ready'));
    return page;
  }
  await sleep(1000);
  check('a fresh install owes no upgrade notice', await stored() === null);
  let page = await panel();
  check('a fresh install shows no notice in the panel', (await page.locator('#upgrade').innerText()).trim() === '');
  await page.close();

  const seed = await browser.newPage();
  await seed.goto(E('popup.html'));
  await seed.evaluate(async () => {
    const { upgradeRecord, UPGRADE_NOTICE_KEY } = await import('./core/upgrade-notice.js');
    const rec = upgradeRecord({ reason: 'update', previousVersion: '1.0.0' }, chrome.runtime.getManifest().version);
    await chrome.storage.local.set({ [UPGRADE_NOTICE_KEY]: rec });
  });
  await seed.close();
  const rec = await stored();
  check(`updating in place from 1.0.0 to ${current} stores the notice`, rec?.from === '1.0.0' && rec?.to === current, rec);
  page = await panel();
  const notice = page.locator('#upgrade-notice');
  await notice.waitFor({ timeout: 5000 }).catch(() => {});
  const text = await notice.innerText().catch(() => '');
  check('the panel shows the notice with the version', text.includes(current) && /keep what you type/.test(text), text);
  check('it states what stays masked and that exclusions and blur do not clean footage',
    /Password fields and recognized card number and security code fields stay masked/.test(text) && /Site exclusions and blur remove nothing from window or screen video/.test(text), text);
  const order = await page.evaluate(() => {
    const n = document.querySelector('#upgrade-notice'), go = document.querySelector('#toggle'), scope = document.querySelector('#scope-block');
    return { aboveStart: !!(n.compareDocumentPosition(go) & Node.DOCUMENT_POSITION_FOLLOWING), aboveScope: !!(n.compareDocumentPosition(scope) & Node.DOCUMENT_POSITION_FOLLOWING), visible: n.getBoundingClientRect().height > 0 };
  });
  check('the notice sits above What to record and Start, visible', order.aboveStart && order.aboveScope && order.visible, order);
  if (shots) await page.screenshot({ path: path.join(shots, 'panel-upgrade-notice.png') });
  const lib = await browser.newPage();
  await lib.goto(E('library.html'));
  check('Library shows the same notice', /keep what you type/.test(await lib.locator('#upgrade-notice').innerText({ timeout: 5000 }).catch(() => '')));
  await page.click('[data-upgrade-dismiss]');
  await sleep(300);
  check('Got it dismisses it everywhere', await stored() === null && (await page.locator('#upgrade').innerText()).trim() === '' && !(await lib.locator('#upgrade-notice').count()));
  await page.close(); await lib.close();


  // The Aside task log and window video, as allowed in Settings, shown apart from the tab choice
  const settings = await browser.newPage();
  await settings.goto(E('settings.html'));
  await settings.waitForSelector('#aside-scope', { state: 'attached' });
  check('with the Aside log off, Settings shows no extra scope', await settings.locator('#aside-scope').isHidden());
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { asideChat: true } }));
  await settings.reload();
  await settings.waitForFunction(() => /all active Aside tasks/.test(document.querySelector('#aside-scope')?.textContent || ''));
  const scopeText = await settings.locator('#aside-scope').innerText();
  check('Settings states the Aside scope and its lifetime beside the switch', /whichever tabs you choose/.test(scopeText) && /until you turn it off here/.test(scopeText), scopeText);
  if (shots) await settings.locator('#aside-scope').evaluate(e => e.closest('.st-card').scrollIntoView());
  if (shots) await settings.screenshot({ path: path.join(shots, 'settings-aside-scope.png') });
  page = await panel();
  await page.evaluate(() => chrome.storage.local.set({ abxSettings: { recordScope: 'tab' } }));
  await page.reload();
  await page.waitForFunction(() => document.body.classList.contains('is-ready'));
  const also = await page.locator('#scope-also').innerText().catch(() => '');
  const placed = await page.evaluate(() => {
    const p = document.querySelector('#scope-also');
    return { visible: !p.classList.contains('hidden') && p.getBoundingClientRect().height > 0, insideScope: !!p.closest('#scope-block'), notInPicker: !p.closest('#picker') };
  });
  check('with This tab chosen, the panel still lists the Aside task log before Start', /Also recorded, whatever tabs you choose:/.test(also) && /all active Aside tasks, with their commands and output/.test(also), also);
  check('the line is in What to record, apart from the tab picker', placed.visible && placed.insideScope && placed.notInPicker, placed);
  if (shots) await page.screenshot({ path: path.join(shots, 'panel-scope-also.png') });
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { asideChat: false } }));
  await page.reload();
  await page.waitForFunction(() => document.body.classList.contains('is-ready'));
  check('with the Aside log off, the line is gone', await page.locator('#scope-also').evaluate(p => p.classList.contains('hidden')));
} catch (e) {
  console.log('FAIL ' + (e.stack || e));
  failed++;
} finally {
  await browser.close();
  await fs.rm(root, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
