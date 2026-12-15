import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { storyFixture } from './agent-media-lib.mjs';
import { root } from './export-lib.mjs';

const ext = process.env.ABX_EXT || path.join(root, 'extension');
const out = process.argv[2];
if (out) fs.mkdirSync(out, { recursive: true });
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true,
  viewport: { width: 1366, height: 705 }, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href;
  const p = await ctx.newPage(), errors = [];
  p.on('pageerror', e => errors.push(e.message));
  await p.goto(origin + 'settings.html');
  const id = await p.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try { return await importDump(db, dump); } finally { db.close(); }
  }, storyFixture({ id: 'studio-history' }));
  const url = origin + 'viewer.html?session=' + encodeURIComponent(id);
  const history = p.locator('#insHistory #editsDialog[open]');
  const command = async query => {
    await p.keyboard.press('ControlOrMeta+k');
    await p.fill('#cmdk[open] input', query);
    await p.keyboard.press('Enter');
  };
  await p.goto(url);
  await p.waitForSelector('#insTabHistory');
  assert.deepEqual(await p.locator('.ins-tabs [role=tab]').allTextContents(), ['Steps', 'Style', 'Export', 'History']);
  await p.focus('#insTabSteps');
  await p.keyboard.press('End');
  await history.waitFor();
  assert.equal(await history.evaluate(d => d instanceof HTMLDialogElement && !d.matches(':modal') && getComputedStyle(d).position === 'static'), true);
  assert.equal(await p.locator('#insTabHistory[aria-selected=true]:focus').count(), 1);
  await p.keyboard.press('Home');
  await history.waitFor({ state: 'hidden' });
  await p.click('#insTabHistory');
  await p.click('#editAI');
  await p.keyboard.type('Skip clips');
  await p.click('#insTabSteps');
  await p.click('#insTabHistory');
  assert.equal(await p.inputValue('#aiRequest'), 'Skip clips');
  assert.equal(await p.evaluate(() => window.__abx.playing), false);
  await p.click('#aiCancel');
  await p.click('#editsDirect');
  await p.click('#editsDetail [data-act=drop][data-beat=b4]');
  await p.waitForSelector('#editsDetail .ve-draft');
  await p.click('#insTabStyle');
  await p.click('#insTabExport');
  await p.waitForSelector('#insExport[data-open]');
  await p.click('#insTabHistory');
  await p.waitForSelector('#editsDetail .ve-draft');
  assert.match(await p.textContent('.ve-main'), /saved by Offview, for you/);
  await p.evaluate(() => document.querySelector('.vm').style.setProperty('--side', '300px'));
  await p.locator('[data-act=save]').scrollIntoViewIfNeeded();
  const layout = await history.evaluate(d => {
    const box = d.getBoundingClientRect();
    return { width: box.width, overflow: d.scrollWidth - d.clientWidth, fits: [...d.querySelectorAll('.ve-detail :is(button, select)')].every(el => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.left >= box.left && rect.right <= box.right;
    }) };
  });
  assert.ok(layout.width <= 300 && layout.overflow === 0 && layout.fits, JSON.stringify(layout));
  if (out) await p.screenshot({ path: path.join(out, 'history-detail.png') });
  await p.evaluate(() => document.querySelector('.vm').style.removeProperty('--side'));
  await p.click('[data-act=save]');
  await p.waitForSelector('[data-version="2"] #editsDetail .ve-clip');
  assert.match(await p.textContent('.ve-main'), /Version 2 · saved by you/);
  await history.evaluate(d => d.close());
  await p.waitForSelector('#insTabSteps[aria-selected=true]');
  await p.focus('#tlView');
  await p.keyboard.press(']');
  await p.waitForSelector('body.panes-hidden');
  await command('agent edits');
  await history.waitFor();
  await p.waitForSelector('[data-version="2"] [data-act=show]');
  if (out) await p.screenshot({ path: path.join(out, 'history.png') });
  await command('keyboard shortcuts');
  await p.waitForSelector('#cheat:modal');
  await p.keyboard.press('Escape');
  await p.waitForSelector('#cheat:modal', { state: 'hidden' });
  assert.equal(await history.isVisible(), true);
  await p.keyboard.press('Escape');
  await p.waitForSelector('#insTabSteps[aria-selected=true]');
  assert.equal(await history.count(), 0);
  await p.goto(url + '&edit=1');
  await p.waitForSelector('#insHistory [data-version="1"] #editsDetail .ve-clip');
  assert.deepEqual(errors, []);
  console.log('PASS History tab, keyboard, drafts, saved versions, hidden inspector, native dismissal, deep link', layout);
} finally { await ctx.close(); }
