// Crash-safe recordings, what the person sees: the recovery notice in the panel, the library and the replay, the
// Interrupted and Damaged marks, dismissal across pages, the interrupted gap on the timeline, a damaged recording
// that still opens (and one with nothing left that can still be deleted), and truthful storage figures.
// ABX_SHOTS=<dir> writes screenshots; ABX_UI_BASELINE=1 runs against an extension without this UI (screenshots
// only, prefixed crash-safe-before-).
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { safeNotice, noticeText, keptUntilText } from '../../extension/core/safe-notice.js';
import { gapLabel } from '../../extension/core/lane-health.js';
import { fmtBytes } from '../../extension/core/format.js';

const SHOTS = process.env.ABX_SHOTS || '';
const BASE = process.env.ABX_UI_BASELINE === '1';
const check = BASE ? () => {} : (fn) => fn();
const rig = await createRig();
const url = (p) => new URL(p, rig.worker.url()).href;
const pages = {};
async function open(name, p, { width = 1280, height = 860 } = {}) {
  if (pages[name]) await pages[name].close().catch(() => {});
  const page = await rig.browser.newPage();
  await page.setViewportSize({ width, height });
  await page.goto(url(p));
  pages[name] = page;
  return page;
}
async function shot(page, name) {
  if (!SHOTS) return;
  await fs.mkdir(SHOTS, { recursive: true });
  await sleep(300);
  await page.screenshot({ path: path.join(SHOTS, 'crash-safe-' + (BASE ? 'before-' : '') + name + '.png') });
}
const noticeOf = (page) => page.evaluate(() => {
  const box = document.querySelector('.sn-box');
  const body = box?.querySelector('.sn-body');
  return box ? { role: box.getAttribute('role'), live: box.getAttribute('aria-live'), text: body ? [...body.querySelectorAll('p')].map((p) => p.textContent).join(' ') : '',
    links: body ? [...body.querySelectorAll('a')].map((a) => ({ text: a.textContent, href: a.getAttribute('href') })) : [], dismiss: box.querySelector('[data-sn-dismiss]')?.getAttribute('aria-label') || null,
    width: box.querySelector('.sn')?.scrollWidth || 0, client: box.querySelector('.sn')?.clientWidth || 0 } : null;
});
const expected = (report, opts) => noticeText(safeNotice(report, opts));
const marksOn = (page, id) => page.evaluate((sid) => [...document.querySelectorAll('.sc[data-id="' + CSS.escape(sid) + '"] [data-mark]')].map((m) => ({ kind: m.dataset.mark, text: m.firstChild && m.textContent, title: m.title })), id);
const waitNotice = (page, includes) => waitFor(async () => { const n = await noticeOf(page); return n && n.text.includes(includes) ? n : null; }, 'notice with ' + includes, 15000);
const noIds = (text, ids) => { for (const id of ids) assert.equal(text.includes(id), false, 'no recording id shown'); assert.equal(/r-[0-9a-f]{8}|\.abx|recordings-v1/.test(text), false, 'no file name or path shown'); };

try {
  // 0. nothing to tell
  let popup = await open('popup', '/popup.html', { width: 360, height: 600 });
  await popup.waitForSelector('body.is-ready');
  await shot(popup, 'popup-nothing');
  if (!BASE) assert.equal((await noticeOf(popup))?.text || '', '', 'no notice with nothing to tell');

  // 1. a finished recording, sealed; the storage figures before and after its bytes move into its file
  const a = await rig.finished('/a', 'alpha marker', { then: ['/a2'] });
  await rig.send({ cmd: 'session.rename', id: a.id, name: 'Checkout flow' });
  await waitFor(async () => (await rig.catalog(a.id))?.name === 'Checkout flow', 'the name in the copy', 15000);
  const figures = async () => {
    const st = await open('settings', '/settings.html#storage');
    await st.waitForFunction(() => document.querySelector('#meter .st-legend')?.textContent.includes('Recordings'));
    const meter = await st.locator('#meter').innerText();
    if (await st.locator('#storage .st-advanced > summary').count()) await st.click('#storage .st-advanced > summary'); // the storage explanation is in its Advanced fold
    const section = await st.locator('#storage').innerText();
    if (!BASE) { assert.ok(section.includes('The Recordings figure above includes these files.'), section); assert.equal(/indexeddb|opfs|file system/i.test(section), false, 'no storage jargon'); }
    const lib = await open('library', '/library.html');
    await lib.waitForSelector('.sc-size');
    await lib.waitForFunction(() => document.querySelector('#foot')?.textContent.includes('uses'));
    await sleep(500);
    const r = { meter, card: await lib.locator('.sc-size').first().innerText(), foot: await lib.locator('#foot').innerText(), storage: await rig.send({ cmd: 'storage' }), data: await rig.data(a.id), files: await rig.files() };
    r.usage = await rig.control.evaluate(async () => (await navigator.storage.estimate()).usage);
    return r;
  };
  const sealed = await figures();
  await rig.restart();
  await waitFor(async () => (await rig.catalog(a.id))?.moved, 'the bytes to move into the file', 30000);
  const moved = await figures();
  const dirA0 = await rig.dirOf(a.id);
  const fileOf = (f) => Object.values(f.files[dirA0] || {}).reduce((x, y) => x + y, 0);
  const fileA = fileOf(moved);
  const model = moved.storage.sessionsBytes;
  const stored = moved.data.session.bytesStored;
  check(() => {
    assert.ok(sealed.data.inDb === 0 && moved.data.inDb === 0, 'the bytes are in the file, never in the database');
    assert.equal(fileOf(sealed), fileA, 'the same file before and after a browser start');
    assert.equal(model, sealed.storage.sessionsBytes);
    // the payload is on disk once (the file) plus the rows, and is shown so from the start
    assert.ok(sealed.meter.includes('Recordings (1) ' + fmtBytes(model - stored + fileA)), sealed.meter);
    assert.ok(moved.meter.includes('Recordings (1) ' + fmtBytes(model - stored + fileA)), moved.meter);
    assert.ok(model - stored + fileA >= fileA && fileA > 0, 'a moved recording is never shown as 0 or below its file');
    assert.ok(model - stored + fileA < model + fileA, 'nor counted twice');
    assert.ok(parseFloat(moved.card) > 0, moved.card);
    assert.ok(moved.meter.includes('Offview uses ' + fmtBytes(Math.max(moved.storage.usage, model - stored + fileA))), moved.meter);
    assert.ok(Math.abs(moved.storage.usage - moved.usage) < 64 * 1024, 'the worker and the page measure the same usage');
    assert.ok(moved.foot.includes('Offview uses '), moved.foot);
  });
  console.log('storage: model ' + model + ' B (' + stored + ' B payload), file ' + fileA + ' B, database payload before the move ' + sealed.data.inDb + ' B; card ' + sealed.card + ' -> ' + moved.card + '; settings before: ' + sealed.meter.replace(/\n/g, ' | ') + '; after: ' + moved.meter.replace(/\n/g, ' | '));

  // 2. a live recording, then a hard kill and the IndexedDB folder deleted
  const b = await rig.record('/b');
  await b.page.click('#go');
  await b.page.fill('#field', 'typed-secret-ui');
  await rig.send({ cmd: 'session.rename', id: b.id, name: 'Research run' });
  await sleep(7000);
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  const report = await waitFor(() => rig.local('abxSafeReport'), 'the recovery report', 20000);
  assert.equal(report.reason, 'store_recreated');
  const itemB = report.recovered.find((r) => r.id === b.id);
  assert.ok(itemB?.interrupted, JSON.stringify(report));
  const want = expected(report, {});
  console.log('notice: ' + want);

  popup = await open('popup', '/popup.html', { width: 360, height: 600 });
  await popup.waitForSelector('body.is-ready');
  const lib = await open('library', '/library.html');
  await lib.waitForSelector('.sc');
  let view = await open('viewer', '/viewer.html?session=' + encodeURIComponent(b.id));
  await view.waitForSelector('#tlToggle');
  await view.waitForFunction(() => !document.querySelector('#loading:not([hidden]) .vl-bar') && document.querySelector('.tl-lane'), null, { timeout: 20000 }).catch(() => {});
  if (!BASE) {
    const p = await waitNotice(popup, 'restored');
    assert.equal(p.text, want);
    assert.ok(want.startsWith('The browser closed without warning and its recording store had to be rebuilt. 2 recordings were restored:'), want);
    assert.ok(want.includes("'Research run' was still recording: it was kept up to " + keptUntilText(itemB.keptUntil).replace('Kept up to ', '') + ', the last moments may be missing.'), want);
    assert.equal(p.role, 'status'); assert.equal(p.live, 'polite');
    assert.equal(p.dismiss, 'Dismiss this notice about restored recordings');
    assert.ok(p.width <= p.client + 1, 'the notice fits the panel width');
    assert.deepEqual([...new Set(p.links.map((l) => l.text))].sort(), ['Checkout flow', 'Research run']);
    noIds(p.text, [a.id, b.id]);
    assert.equal(p.text.includes('typed-secret'), false);
    const l = await waitNotice(lib, 'restored');
    assert.equal(l.text, want);
    assert.deepEqual(l.links.find((x) => x.text === 'Research run').href, 'viewer.html?session=' + encodeURIComponent(b.id));
    assert.deepEqual((await marksOn(lib, b.id)).map((m) => [m.kind, m.title]), [['interrupted', keptUntilText(itemB.keptUntil)]]);
    assert.deepEqual(await marksOn(lib, a.id), []);
    // a narrow Studio window: the notice and the marks wrap, nothing overflows
    await lib.setViewportSize({ width: 480, height: 860 });
    await sleep(300);
    const narrow = await noticeOf(lib);
    assert.ok(narrow.width <= narrow.client + 1, 'the notice fits a narrow window');
    assert.equal(await lib.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, 'no sideways scroll');
    await shot(lib, 'library-narrow');
    await lib.setViewportSize({ width: 1280, height: 860 });
    // keyboard: the dismiss control is reachable with Tab
    await lib.locator('.sn-body a').last().focus();
    await lib.keyboard.press('Tab');
    assert.equal(await lib.evaluate(() => document.activeElement?.matches('[data-sn-dismiss]')), true);
    const v = await waitNotice(view, 'still running');
    assert.equal(v.text, expected(report, { only: b.id }));
    assert.ok(v.text.startsWith('This recording was still running when the browser or the computer stopped without warning.'));
    assert.equal(await view.locator('#marks [data-mark="interrupted"]').getAttribute('title'), keptUntilText(itemB.keptUntil));
    await view.click('#tlToggle');
    const gap = await view.waitForSelector('.life[data-reason="interrupted"]', { timeout: 10000 });
    assert.equal(await gap.getAttribute('title'), 'Recording interrupted: the browser or the computer stopped without warning');
    assert.equal(gapLabel('interrupted'), await gap.getAttribute('title'));
    // the link in the panel opens the recording in Studio (the panel closes itself)
    const target = url('/viewer.html?session=' + encodeURIComponent(b.id));
    await shot(view, 'viewer-interrupted');
    await view.close();
    const before = new Set(rig.browser.pages());
    await popup.locator('.sn-body a', { hasText: 'Research run' }).first().click({ noWaitAfter: true }).catch(() => {});
    const studio = await waitFor(() => rig.browser.pages().find((pg) => !before.has(pg) && pg.url() === target), 'the recording to open in Studio', 10000);
    view = pages.viewer = studio;
    await waitNotice(view, 'still running');
    popup = await open('popup', '/popup.html', { width: 360, height: 600 });
    await waitNotice(popup, 'restored');
  } else { await view.click('#tlToggle').catch(() => {}); }
  await shot(popup, 'popup-restored-interrupted');
  await shot(lib, 'library-restored-interrupted');
  if (BASE) await shot(view, 'viewer-interrupted');

  // 3. dismissed in the library, gone everywhere
  if (!BASE) {
    await lib.click('[data-sn-dismiss]');
    await waitFor(async () => (await rig.send({ cmd: 'safe.report' })).report === null, 'the report to be cleared');
    for (const page of [lib, popup, view]) await waitFor(async () => ((await noticeOf(page))?.text || '') === '', 'the notice to leave every page');
    assert.equal(await lib.evaluate(() => document.activeElement?.id), 'main', 'focus moves to the recordings');
    assert.deepEqual((await marksOn(lib, b.id)).map((m) => m.kind), ['interrupted'], 'the mark stays after the notice goes');
  }
  await shot(lib, 'library-dismissed');
  if (BASE) await rig.send({ cmd: 'safe.dismiss' });

  // 4. a recording whose copy is gone as well: lost
  const c = await rig.finished('/c', 'gamma marker');
  await rig.send({ cmd: 'session.rename', id: c.id, name: 'Old test' });
  await waitFor(async () => (await rig.catalog(c.id))?.name === 'Old test', 'the name in the copy', 15000);
  const dirC = await rig.dirOf(c.id);
  await rig.control.evaluate(async (dir) => { const root = await navigator.storage.getDirectory(); await (await root.getDirectoryHandle('recordings-v1')).removeEntry(dir, { recursive: true }); }, dirC);
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  const report2 = await waitFor(() => rig.local('abxSafeReport'), 'the second report', 20000);
  assert.deepEqual(report2.lost.map((l) => l.name), ['Old test']);
  const want2 = expected(report2, {});
  console.log('notice: ' + want2);
  popup = await open('popup', '/popup.html', { width: 360, height: 600 });
  await popup.waitForSelector('body.is-ready');
  const lib2 = await open('library', '/library.html');
  await lib2.waitForSelector('.sc');
  if (!BASE) {
    const p = await waitNotice(popup, 'could not be restored');
    assert.equal(p.text, want2);
    assert.ok(/1 recording could not be restored: 'Old test', (\d{1,2} \w{3}|\w{3} \d{1,2})\./.test(p.text), p.text);
    assert.equal(p.links.some((l) => l.text === 'Old test'), false, 'a lost recording is not a link');
    assert.equal((await waitNotice(lib2, 'could not be restored')).text, want2);
  }
  await shot(popup, 'popup-lost');
  await shot(lib2, 'library-lost');
  await rig.send({ cmd: 'safe.dismiss' });

  // 5. part of a recording's file can no longer be read: the replay checks it once and plays what is left
  await waitFor(async () => { const e = await rig.catalog(a.id); return e?.moved && e.file ? e : null; }, 'the restored recording in its file', 30000);
  const whole = await rig.data(a.id);
  const dirA = await rig.dirOf(a.id);
  await rig.control.evaluate(async ({ dir, file, rows }) => {
    const root = await navigator.storage.getDirectory();
    const handle = await (await (await root.getDirectoryHandle('recordings-v1')).getDirectoryHandle(dir)).getFileHandle(file);
    const last = rows.map((r) => r.f).sort((x, y) => y[1] - x[1])[0];
    const w = await handle.createWritable({ keepExistingData: true });
    await w.truncate(last[1] + Math.floor(last[2] / 2));
    await w.close();
  }, { dir: dirA, file: (await rig.catalog(a.id)).file, rows: whole.rows.chunks2 });
  // a page that has read a megabyte of the file keeps it: the cut is met by a page that reads the file from disk
  await rig.control.reload();
  assert.ok((await rig.data(a.id)).error, 'reading past the cut fails');
  const viewA = await open('viewer', '/viewer.html?session=' + encodeURIComponent(a.id));
  if (!BASE) {
    await waitFor(async () => (await rig.data(a.id)).session?.damaged, 'the replay to have the recording checked', 20000);
    await viewA.waitForSelector('#marks [data-mark="damaged"]', { timeout: 20000 });
    await viewA.waitForSelector('#stage iframe, #stage .tile', { timeout: 20000 });
    assert.equal(await viewA.locator('#loading h2').count() ? await viewA.locator('#loading h2').first().isVisible() : false, false, 'no dead error');
    const v = await waitNotice(viewA, 'can no longer be read');
    assert.equal(v.text, 'Part of this recording can no longer be read from disk. The rest still plays.');
    const r3 = await rig.local('abxSafeReport');
    assert.equal(r3.reason, 'damaged');
    popup = await open('popup', '/popup.html', { width: 360, height: 600 });
    assert.equal((await waitNotice(popup, 'can no longer be read')).text, "Part of 'Checkout flow' can no longer be read from disk. The rest still plays.");
    const lib3 = await open('library', '/library.html');
    await lib3.waitForSelector('.sc');
    await waitFor(async () => (await marksOn(lib3, a.id)).some((m) => m.kind === 'damaged'), 'the Damaged mark');
    assert.equal((await marksOn(lib3, a.id)).find((m) => m.kind === 'damaged').title, 'Part of this recording can no longer be read from disk. The rest still plays.');
    await shot(lib3, 'library-damaged');
  } else await sleep(5000);
  await shot(viewA, 'viewer-damaged');
  await shot(popup, 'popup-damaged');

  // 6. nothing left: the recording still opens with its details, and can be deleted
  await rig.control.evaluate(async (dir) => { const root = await navigator.storage.getDirectory(); await (await root.getDirectoryHandle('recordings-v1')).removeEntry(dir, { recursive: true }); }, dirA);
  await rig.send({ cmd: 'safe.check', id: a.id });
  const gone = await rig.data(a.id);
  assert.equal(gone.session.damaged.all, true);
  const viewGone = await open('viewer', '/viewer.html?session=' + encodeURIComponent(a.id));
  if (!BASE) {
    await viewGone.waitForSelector('[data-nothing-left]', { timeout: 20000 });
    assert.equal(await viewGone.locator('[data-nothing-left] h2').innerText(), 'Nothing in this recording can be played');
    assert.equal(await viewGone.locator('#name').inputValue(), 'Checkout flow');
    assert.ok((await viewGone.locator('#meta').innerText()).length > 0, 'its details are shown');
    assert.equal(await viewGone.locator('#marks [data-mark="damaged"]').getAttribute('title'), 'Nothing can be played');
    const lib4 = await open('library', '/library.html');
    await lib4.waitForSelector('.sc[data-id="' + a.id + '"]');
    assert.equal((await marksOn(lib4, a.id)).find((m) => m.kind === 'damaged').title, 'Nothing can be played');
    await shot(lib4, 'library-damaged-nothing-left');
  } else await sleep(4000);
  await shot(viewGone, 'viewer-damaged-nothing-left');
  if (!BASE) {
    await viewGone.click('#deleteDamaged');
    await viewGone.waitForURL(/library\.html/, { timeout: 10000 });
    assert.equal((await rig.data(a.id)).session, undefined, 'deleted');
  }
  await rig.send({ cmd: 'safe.dismiss' });
  popup = await open('popup', '/popup.html', { width: 360, height: 600 });
  await popup.waitForSelector('body.is-ready');
  await sleep(500);
  if (!BASE) assert.equal((await noticeOf(popup))?.text || '', '');
  await shot(popup, 'popup-after-dismiss');
  console.log('crash-safe-ui: ok' + (BASE ? ' (baseline screenshots)' : ''));
} finally {
  await rig.close();
}
