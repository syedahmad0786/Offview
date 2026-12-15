import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { compareFixture } from '../compare-fixture.mjs';
import { traceFixture } from '../trace-fixture.mjs';

const root = fileURLToPath(new URL('../../extension/', import.meta.url));
const photos = process.argv[2] && !process.argv[2].startsWith('--') ? path.resolve(process.argv[2]) : null;
if (photos) await mkdir(photos, { recursive: true });
const profile = await mkdtemp(path.join(os.tmpdir(), 'offview-compare-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: { width: 1280, height: 800 },
  args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`],
});
const errors = [];
ctx.on('page', page => page.on('pageerror', e => errors.push(e.message)));
await ctx.route(/^https?:/, route => { errors.push('External request'); return route.abort(); });

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const control = await ctx.newPage();
  await control.goto(origin + 'settings.html');
  const settings = (terms = [], privateSites = []) => control.evaluate(abxSettings =>
    chrome.storage.local.set({ abxSettings }), { blur: { terms }, privateSites, replayOffline: true });
  const send = (cmd, props) => control.evaluate(msg => chrome.runtime.sendMessage(msg), { cmd, id: 'run-first', ...props });
  const seed = dumps => control.evaluate(async dumps => {
    const { importDump, openDB } = await import('/db.js');
    localStorage.setItem('abx.welcome', 'dismissed');
    const db = await openDB();
    for (const d of dumps) await importDump(db, d);
    db.close();
  }, dumps);
  await settings();
  await seed(['first', 'second', 'other'].map(compareFixture));
  const page = await ctx.newPage();
  const at = selector => page.locator(selector);
  const shot = async name => {
    if (!photos) return;
    await page.mouse.move(0, 0);
    await page.screenshot({ path: path.join(photos, name + '.png'), fullPage: true, animations: 'disabled' });
  };
  const choices = n => page.waitForFunction(n => document.querySelectorAll('.cmp-choice').length === n &&
    !document.getElementById('progress')?.textContent.includes('Checking'), n);
  const rows = () => at('.cmp-row').evaluateAll(rows => rows.map(r => r.dataset.change));
  const evidence = () => at('.cmp-section > .cmp-fact').evaluateAll(rows => rows.map(r => [r.querySelector('b').textContent, r.dataset.change]));
  const ready = viewer => viewer.waitForFunction(() => window.__abx?.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'));
  const seek = async (link, id, time, tab) => {
    const [viewer] = await Promise.all([ctx.waitForEvent('page'), link.click()]);
    await ready(viewer);
    const actual = await viewer.evaluate(() => {
      const { sessionId, model, T, stage } = window.__abx;
      return { id: sessionId, time: T - model.start, pinned: stage.pinned, pane: document.querySelector('#inspector').dataset.tab };
    });
    console.log('Studio seek', actual);
    assert.equal(actual.id, id);
    assert.equal(actual.time, time);
    if (tab) {
      assert.equal(actual.pinned, tab);
      await viewer.waitForFunction(tab => {
        const doc = window.__abx.stage.tileFor(tab)?.r?.iframe?.contentDocument;
        return doc?.querySelector('h1')?.textContent === 'Mars' && doc.querySelector('button')?.textContent === 'Show moons';
      }, tab);
      if (photos && id === 'run-first') await viewer.screenshot({ path: path.join(photos, 'Seek.png') });
    } else assert.equal(actual.pane, 'trace');
    await viewer.close();
    await page.bringToFront();
  };

  await page.goto(origin + 'library.html');
  await page.getByRole('link', { name: 'Compare runs' }).click();
  await choices(3);
  await at('#find').fill('does not exist');
  await at('#progress').getByText(/No other saved/).waitFor();
  await at('#find').fill('window');
  await choices(2);
  await at('.cmp-choice[href$="left=run-first"]').click();
  await choices(2);
  assert.equal(await at('.cmp-choice[href*="right=run-first"]').count(), 0);
  await shot('Choose');
  await at('.cmp-choice[href$="right=run-second"]').press('Enter');
  await at('.cmp-row').first().waitFor();
  assert.deepEqual(await rows(), ['same', 'removed', 'changed', 'same', 'same']);
  assert.match(await at('#runs').innerText(), /5 steps · 1 problem[\s\S]*48 s[\s\S]*4 steps · 0 problems[\s\S]*31 s/);
  assert.match(await at('.cmp-overview').innerText(), /17 s faster/);
  assert.deepEqual(await at('.cmp-elapsed').allTextContents(), ['6 s', '5 s', '11 s', '11 s', '8 s', '8 s', '9 s', '11 s', '8 s']);
  assert.deepEqual(await evidence(), [['catalog_lookup', 'removed'], ['archive lookup', 'removed'], ['weather.example/outlook', 'removed'], ['weather.example/hourly', 'added']]);
  assert.equal(await at('.cmp-common .cmp-fact').count(), 6);
  assert.match(await at('.cmp-reply p').first().innerText(), /archived bulletin/);
  assert.match(await at('.cmp-reply p').last().innerText(), /14:30/);
  await shot('Rerun');
  for (const width of [360, 520, 640, 900, 1024, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (width === 360) await shot('Narrow');
  }
  await at('.cmp-rule summary').click();
  assert.match(await at('.cmp-rule').innerText(), /one third/);
  await at('#differences').check();
  assert.deepEqual(await rows(), ['removed', 'changed']);
  await shot('Rule');
  await at('#differences').uncheck();
  await seek(at('.cmp-row[data-change="changed"] a').first(), 'run-first', 18000);
  await seek(at('.cmp-row[data-change="changed"] a').last(), 'run-second', 6000);
  await seek(at('.cmp-step').filter({ hasText: 'Mars calendar' }).first(), 'run-first', 29000, 42);
  await seek(at('.cmp-step').filter({ hasText: 'Mars calendar' }).last(), 'run-second', 14000, 42);
  await at('#swap').click();
  await at('.cmp-row[data-change="added"]').waitFor();
  assert.deepEqual(await rows(), ['same', 'added', 'changed', 'same', 'same']);
  assert.match(await at('.cmp-overview').innerText(), /17 s slower/);
  await page.getByLabel('Change run A').click();
  await at('.cmp-choice[href*="left=run-other"]').click();
  await at('.cmp-column').first().waitFor();
  assert.deepEqual(await rows(), []);
  await at('#swap').click();
  await at('.cmp-column').last().getByText('Run the invoice checks').waitFor();
  assert.match(await at('.cmp-overview').innerText(), /Little in common/);
  assert.deepEqual(await at('.cmp-column').evaluateAll(els => els.map(el => el.querySelectorAll('a').length)), [5, 3]);
  assert.deepEqual(await evidence(), [
    ...['mission/brief.md', 'flight review', 'catalog_lookup', 'archive lookup', 'weather.example/outlook', 'web_fetch', 'atlas.example/mars', 'schedule_check'].map(s => [s, 'removed']),
    ...['billing/parser.ts', 'Edit', 'currency-rounding', 'Bash'].map(s => [s, 'added']),
  ]);
  await at('.cmp-common summary').click();
  assert.equal(await at('.cmp-common .cmp-fact b').innerText(), 'read_file');
  assert.match(await at('.cmp-reply p').last().innerText(), /rounds once/);
  await shot('Unrelated');
  await seek(at('.cmp-step').filter({ hasText: 'npm test -- invoices' }), 'run-other', 14000);
  console.log('Aligned and unrelated runs, intervals, inventories, problem counts, final replies and reverse comparison passed.');

  await page.goto(origin + 'viewer.html?session=run-first');
  await ready(page);
  await at('#compareRun').click();
  await choices(2);
  assert.equal(new URL(page.url()).searchParams.get('left'), 'run-first');
  await page.goto(origin + 'viewer.html?session=run-other');
  await ready(page);
  await page.keyboard.press('Control+k');
  await at('#cmdk[open]').waitFor();
  await page.keyboard.type('compare');
  await page.keyboard.press('Enter');
  await choices(2);
  assert.equal(new URL(page.url()).searchParams.get('left'), 'run-other');
  await page.goto(origin + 'library.html');
  await at('.sc[data-id="run-first"] .sc-more').click();
  await page.getByRole('menuitem', { name: 'Compare with…' }).click();
  await at('.cmp-choice[href$="right=run-other"]').click();
  await at('.cmp-column').first().waitFor();
  await send('session.chatHidden', { hidden: true });
  await at('.cmp-reply').first().getByText('Conversation text is hidden.').waitFor();
  assert.doesNotMatch(await at('main').innerHTML(), /flight|archived|weather|schedule_check|departure|catalog_lookup|afternoon/i);
  assert.match(await at('.cmp-column').first().innerText(), /Mars calendar/);
  await shot('Hidden');
  await send('session.chatHidden', { hidden: false });
  await at('.cmp-reply').first().getByText(/archived bulletin/).waitFor();
  await settings(['departure', 'afternoon'], ['weather.example']);
  await at('.cmp-reply').first().getByText(/•••/).waitFor();
  assert.doesNotMatch(await at('main').innerHTML(), /departure|afternoon|outlook/);
  await send('session.blurNodes', { blurNodes: [{ tabId: 42, nodeId: 1, text: 'bulletin' }] });
  await page.waitForFunction(() => document.querySelector('.cmp-reply') && !document.querySelector('main').textContent.includes('bulletin'));
  await send('session.rename', { name: 'Contact sable@example.org' });
  await at('.cmp-run h2').first().getByText('Contact •••').waitFor();
  assert.doesNotMatch(await at('main').innerHTML(), /sable@/);
  await page.getByLabel('Change run A').click();
  await choices(2);
  assert.doesNotMatch(await at('#choices').innerHTML(), /sable@/);
  await at('.cmp-choice[href*="left=run-first"]').click();
  await at('.cmp-reply').first().waitFor();
  await send('session.delete');
  await at('[role="alert"]').waitFor();
  assert.equal(await at('.cmp-step').count(), 0);
  await page.getByRole('link', { name: 'Choose recordings' }).click();
  await choices(2);
  const large = traceFixture(true);
  large.session.endedAt = large.session.startedAt + 31 * 60000;
  large.session.name = 'Sky Atlas · Lunaris';
  const node = large.chunks[0].events[1].data.node;
  node.childNodes[1].childNodes[1].childNodes.push({ type: 2, tagName: 'img', id: 900, childNodes: [],
    attributes: { class: 'avatar', alt: 'Lunaris' } });
  large.steps.findLast(s => s.intent === 'result').text = 'Checked Luna**ris** and Tireshire before closing.';
  const copies = Array.from({ length: 10 }, (_, i) => {
    const d = compareFixture('other');
    d.session.id = `copy-${i}`;
    return d;
  });
  await seed([...copies, large]);
  await control.evaluate(async () => {
    const { openDB, get, put } = await import('/db.js');
    await import('/shared/detect.js');
    const db = await openDB(), session = await get(db, 'sessions', 'sky-trace');
    const { newTypedKey, typedHashes } = globalThis.ABX.detect;
    const key = newTypedKey();
    session.typed = { v: 1, h: typedHashes(key, 'Tireshire') };
    db.transaction('abxEchoKeys', 'readwrite').objectStore('abxEchoKeys').put(key, session.id);
    await put(db, 'sessions', session);
    db.close();
  });
  await page.reload();
  await choices(10);
  await at('#more').click();
  await choices(13);
  assert.doesNotMatch(await at('#choices').innerHTML(), /Lunaris/);
  await at('.cmp-choice[href$="left=sky-trace"]').click();
  await at('#more').click();
  await choices(12);
  await at('.cmp-choice[href$="right=run-other"]').click();
  await at('.cmp-column').first().waitFor();
  assert.doesNotMatch(await at('main').innerHTML(), /Lunaris|Luna\*\*|Tireshire/);
  assert.equal(await at('.cmp-reply p').first().innerText(), 'Checked ••• and ••• before closing.');
  for (const n of [60, 120, 180]) {
    assert.equal(await at('.cmp-column').first().locator('.cmp-step').count(), n);
    await at('#moreSteps').click();
  }
  assert.equal(await at('.cmp-column').first().locator('.cmp-step').count(), 200);
  assert.equal(await at('.cmp-column').last().locator('.cmp-step').count(), 3);
  assert.equal(await at('#moreSteps').isVisible(), false);
  await control.evaluate(async () => {
    const { openDB } = await import('/db.js');
    const db = await openDB();
    const tx = db.transaction('abxEchoKeys', 'readwrite');
    tx.objectStore('abxEchoKeys').delete('sky-trace');
    await new Promise(resolve => { tx.oncomplete = resolve; });
    db.close();
  });
  await page.reload();
  await at('[role="alert"]').waitFor();
  assert.equal(await at('.cmp-step').count(), 0);
  assert.deepEqual(errors, []);
  console.log('Studio entry, command menu, card action, hide/restore, private sites, terms, deletion, 13-recording picker, 200-step indexed run, learned names, typed echoes, missing-key and local-only checks passed.');
} finally {
  await ctx.close();
  await rm(profile, { recursive: true, force: true });
}
