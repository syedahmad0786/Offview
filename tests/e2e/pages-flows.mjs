// Behaviour checks for the popup, library and settings pages against the mock chrome.* (no extension needed).
//   node tests/e2e/pages-flows.mjs      exits non-zero on the first failed check
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ext = path.join(root, 'extension');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const p = path.join(ext, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!p.startsWith(ext) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = 'http://127.0.0.1:' + server.address().port + '/';
const browser = await chromium.launch({ channel: 'chromium' });
let passed = 0;
const failures = [];

async function open(file, mock, vp = { width: 1280, height: 800 }) {
  const ctx = await browser.newContext({ viewport: vp, reducedMotion: 'reduce' });
  await ctx.addInitScript({ path: path.join(root, 'tests/e2e/pages-mock.js') });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(BASE + file + (file.includes('?') ? '&' : '?') + 'mock=' + mock);
  await page.waitForTimeout(400);
  return { page, ctx, errors };
}
const calls = (page, cmd) => page.evaluate((c) => window.__abxCalls.filter((x) => x.cmd === c), cmd);
const stored = (page) => page.evaluate(() => window.__abxMock.store.abxSettings);
// Settings keeps everything past the common settings of a section in its Advanced fold: open it before using those
const advanced = (page, section) => page.locator('#' + section + ' .st-advanced > summary').click();
async function check(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { failures.push(name); console.log('FAIL ' + name + '\n     ' + String(e.message).split('\n').slice(0, 4).join('\n     ')); }
}

// ---------------- popup ----------------
await check('popup: recording shows REC, live stats and a Stop button', async () => {
  const { page, ctx, errors } = await open('popup.html', 'recording', { width: 360, height: 600 });
  assert.equal(await page.locator('.badge-rec').count(), 1);
  assert.match(await page.locator('#toggle').innerText(), /Stop/);
  assert.match(await page.locator('.pp-readout').innerText(), /9\s*\/ 12/);
  await page.locator('#toggle').click(); await page.waitForTimeout(200);
  assert.equal((await calls(page, 'stop')).length, 1);
  assert.deepEqual(errors, []); await ctx.close();
});
// v1 round 3: Only this window became the This window scope (the old check here clicked that switch).
await check('popup: each scope sends exactly its tabs to start, and the choice is remembered', async () => {
  const want = {
    all: { mode: 'all' },
    window: { mode: 'window', windowId: 1 },
    tab: { mode: 'tab', tabIds: [41] },
  };
  for (const [mode, scope] of Object.entries(want)) {
    const { page, ctx } = await open('popup.html', 'idle', { width: 360, height: 600 });
    await page.locator('[data-scope="' + mode + '"]').click(); await page.waitForTimeout(100);
    assert.equal(await page.locator('[data-scope="' + mode + '"]').getAttribute('aria-checked'), 'true');
    await page.locator('#toggle').click(); await page.waitForTimeout(200);
    const st = await calls(page, 'start');
    assert.equal(st.length, 1, mode); assert.deepEqual(st[0].scope, scope, mode); assert.equal(st[0].via, 'popup');
    assert.equal((await stored(page)).recordScope, mode);
    await ctx.close();
  }
  const { page, ctx } = await open('popup.html', 'idle', { width: 360, height: 600 });
  await page.locator('[data-scope="tabs"]').click(); await page.waitForTimeout(150);
  assert.ok(await page.locator('#picker').isVisible());
  assert.deepEqual(await page.locator('.pp-win-h').allInnerTexts(), ['This window · 5 tabs', 'Window 2 · 3 tabs']);
  assert.equal(await page.locator('#picker input[data-tab="45"]').isDisabled(), true, 'browser pages cannot be ticked');
  assert.equal(await page.locator('#picker input[data-tab="41"]').isChecked(), true, 'the current tab starts ticked');
  await page.locator('#picker input[data-tab="52"]').check(); await page.waitForTimeout(100);
  await page.locator('#toggle').click(); await page.waitForTimeout(200);
  const st = await calls(page, 'start');
  assert.deepEqual(st[0].scope, { mode: 'tabs', tabIds: [41, 52] });
  await ctx.close();
});
await check('popup: Choose tabs with nothing ticked cannot start', async () => {
  const { page, ctx } = await open('popup.html', 'idle', { width: 360, height: 600 });
  await page.locator('[data-scope="tabs"]').click(); await page.waitForTimeout(100);
  await page.locator('#picker input[data-tab="41"]').uncheck(); await page.waitForTimeout(100);
  assert.equal(await page.locator('#toggle').isDisabled(), true);
  assert.match(await page.locator('#hint').innerText(), /Tick at least one tab/);
  await ctx.close();
});
await check('popup: restored browser, excluded and closed tabs do not count as chosen or start recording', async () => {
  const { page, ctx } = await open('popup.html', 'restored-ineligible', { width: 360, height: 600 });
  try {
    const choose = page.locator('[data-scope="tabs"]');
    await choose.click();
    assert.equal(await page.locator('#picker input:checked').count(), 0);
    assert.equal(await page.locator('#picker input:disabled').count(), 2);
    assert.match(await choose.locator('small').innerText(), /^pick tabs$/);
    const record = page.locator('#toggle');
    assert.equal(await record.isDisabled(), true);
    assert.match(await page.locator('#hint').innerText(), /Tick at least one tab/);
    await record.evaluate((el) => el.click());
    assert.deepEqual(await calls(page, 'start'), []);
    await page.locator('#picker input[data-tab="42"]').check();
    assert.equal(await record.isEnabled(), true);
    await record.click();
    assert.deepEqual((await calls(page, 'start')).map((msg) => msg.scope.tabIds), [[42]]);
  } finally { await ctx.close(); }
});
const hitCenter = el => {
  const r = el.getBoundingClientRect();
  return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
};
await check('popup: reopening Choose tabs restores its checkboxes and keeps actions and available sections reachable', async () => {
  for (const height of [600, 900]) {
    const { page, ctx } = await open('popup.html', 'idle', { width: 360, height });
    try {
      const choose = page.locator('[data-scope="tabs"]');
      for (const exit of [choose, page.locator('[data-scope="window"]')]) {
        await choose.click();
        assert.equal(await page.locator('#picker input').count(), 8);
        assert.equal(await page.locator('#recent-block').isVisible(), true);
        if (height === 900) assert.equal(await page.locator('#site').isVisible(), true);
        for (const selector of ['#window-recorder', '#toggle', '#studio']) {
          assert.ok(await page.locator(selector).evaluate(hitCenter), selector);
        }
        if (exit === choose) await page.locator('#picker input[data-tab="52"]').check();
        assert.deepEqual(await page.locator('#picker input:checked').evaluateAll(els => els.map(el => el.dataset.tab)), ['41', '52']);
        await exit.click();
        for (const selector of ['#site', '#recent-block']) assert.equal(await page.locator(selector).isVisible(), true);
      }
    } finally { await ctx.close(); }
  }
});
await check('popup: Choose tabs keeps site controls reachable before and after panel stretch', async () => {
  const page = await browser.newPage({ viewport: { width: 360, height: 900 }, reducedMotion: 'reduce' });
  try {
    await page.addInitScript({ path: path.join(root, 'tests/e2e/pages-mock.js') });
    await page.clock.install({ time: 0 });
    await page.clock.pauseAt(60000);
    const stretchDelay = 300;
    const site = page.locator('#site-exclude');
    for (const early of [true, false]) {
      await page.goto(BASE + 'popup.html?mock=idle');
      await page.clock.runFor(early ? stretchDelay : 2 * stretchDelay);
      assert.equal(await page.locator('body.is-ready').count(), 1);
      assert.equal(await page.locator('body.is-stretched').count(), early ? 0 : 1);
      await page.locator('[data-scope="tabs"]').click();
      const reachableOnOpen = await site.evaluate(hitCenter);
      await page.clock.runFor(stretchDelay);
      assert.equal((await calls(page, 'stats')).length, 1, 'check before the first refresh');
      assert.equal(await page.locator('#picker input').count(), 8);
      assert.ok(await site.evaluate(hitCenter), 'site controls after stretch');
      assert.ok(reachableOnOpen, 'site controls immediately on open');
    }
    const last = page.locator('#picker input').last();
    await last.press('Space');
    assert.ok(await page.locator('#picker').evaluate(el => el.scrollTop > 0));
    await page.evaluate(() => addEventListener('resize', () => { window.resizedTo = innerHeight; }));
    for (const height of [600, 900]) {
      await page.setViewportSize({ width: 360, height });
      await page.waitForFunction(h => window.resizedTo === h, height);
      await page.clock.runFor(stretchDelay);
      assert.equal(await site.evaluate(hitCenter), height === 900);
      assert.ok(await last.evaluate(el => el.checked && el.matches(':focus-visible')));
      assert.ok(await last.evaluate(hitCenter), 'focused tab stays in view at ' + height);
    }
    assert.deepEqual(await calls(page, 'start'), []);
  } finally { await page.close(); }
});
await check('popup: failed Start stays visible through refresh until dismissal or success', async () => {
  const { page, ctx } = await open('popup.html', 'startfail', { width: 360, height: 600 });
  try {
    const record = page.locator('#toggle');
    const alert = page.locator('#err');
    const before = (await calls(page, 'stats')).length;
    await record.click();
    await page.waitForFunction((n) => window.__abxCalls.filter((msg) => msg.cmd === 'stats').length >= n + 3, before);
    assert.equal(await alert.isVisible(), true);
    assert.match(await alert.innerText(), /Could not start this recording/);
    await alert.getByRole('button', { name: 'Dismiss error' }).click();
    assert.equal(await alert.isVisible(), false);
    await record.click();
    await alert.waitFor({ state: 'visible' });
    await record.click();
    await page.locator('.badge-rec').waitFor();
    assert.equal(await alert.isVisible(), false);
    assert.equal((await calls(page, 'start')).length, 3);
  } finally { await ctx.close(); }
});
await check('popup: Open Studio is a primary button that opens the library and starts nothing', async () => {
  const { page, ctx } = await open('popup.html', 'idle', { width: 360, height: 600 });
  const [rb, sb] = [await page.locator('#toggle').boundingBox(), await page.locator('#studio').boundingBox()];
  assert.ok(Math.abs(rb.width - sb.width) < 1 && Math.abs(rb.height - sb.height) < 1, 'same size as Record');
  await page.locator('#studio').click(); await page.waitForTimeout(150);
  assert.equal((await calls(page, 'studio.open')).length, 1);
  assert.equal((await calls(page, 'start')).length, 0);
  await ctx.close();
});
await check('popup: three recent recordings, newest first, including the one afrState still names', async () => {
  const { page, ctx } = await open('popup.html', 'idle', { width: 360, height: 600 });
  const ids = await page.locator('#recent [data-id]').evaluateAll((els) => els.map((e) => e.dataset.id));
  const sess = await page.evaluate(() => window.__abxMock.sessions.map((s) => [s.id, s.startedAt]));
  const newest = sess.slice().sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]);
  assert.deepEqual(ids, newest);
  assert.equal(ids[0], await page.evaluate(() => window.__abxMock.store.afrState.sessionId), 'the just-stopped recording is first');
  await page.locator('#recent [data-id]').first().click(); await page.waitForTimeout(150);
  assert.deepEqual(await page.evaluate(() => window.__abxCalls.filter((x) => x.studio).map((x) => x.studio)), [ids[0]]);
  await ctx.close();
});
await check('popup: remove and add the current tab while recording', async () => {
  const { page, ctx } = await open('popup.html', 'recording', { width: 360, height: 600 });
  assert.match(await page.locator('#tab-scope').innerText(), /Remove tab/);
  await page.locator('#tab-scope').click(); await page.waitForTimeout(1300);
  assert.deepEqual((await calls(page, 'scope.remove')).map((c) => c.tabId), [41]);
  assert.match(await page.locator('#tab-scope').innerText(), /Add tab/);
  assert.match(await page.locator('.pp-tabrow small').innerText(), /Not in this recording/);
  await page.locator('#tab-scope').click(); await page.waitForTimeout(1300);
  assert.deepEqual((await calls(page, 'scope.add')).map((c) => c.tabId), [41]);
  assert.match(await page.locator('#tab-scope').innerText(), /Remove tab/);
  await ctx.close();
});
await check('popup: no shortcut text before chrome.commands answers', async () => {
  const ctx = await browser.newContext({ viewport: { width: 360, height: 600 }, reducedMotion: 'reduce' });
  await ctx.addInitScript({ path: path.join(root, 'tests/e2e/pages-mock.js') });
  const page = await ctx.newPage();
  const seen = [];
  await page.goto(BASE + 'popup.html?mock=idle&shortcut=1200');
  for (let i = 0; i < 8; i++) { seen.push(await page.locator('.pp-key').evaluate((e) => (getComputedStyle(e).visibility === 'visible' ? e.innerText : '').trim())); await page.waitForTimeout(100); }
  assert.ok(seen.every((t) => t === ''), 'nothing shown while waiting: ' + JSON.stringify(seen));
  await page.waitForTimeout(800);
  assert.match(await page.locator('.pp-key').innerText(), /Alt\s*Shift\s*R/);
  await page.goto(BASE + 'popup.html?mock=idle&shortcut=600&shortcutKey=none');
  const early = await page.locator('.pp-key').evaluate((e) => (getComputedStyle(e).visibility === 'visible' ? e.innerText : '').trim());
  await page.waitForTimeout(900);
  assert.equal(early, '');
  assert.match(await page.locator('.pp-key').innerText(), /Set a shortcut/);
  await ctx.close();
});
await check('popup: a discarded stray recording offers Undo', async () => {
  const { page, ctx } = await open('popup.html', 'discarded', { width: 360, height: 600 });
  assert.match(await page.locator('#undo').innerText(), /Discarded a recording under 3 s/);
  assert.ok(!(await page.locator('#recent').innerText()).includes('GoHighLevel +41'), 'hidden from the recent list');
  await page.locator('#undo-btn').click(); await page.waitForTimeout(200);
  assert.equal((await calls(page, 'session.undoDiscard')).length, 1);
  await ctx.close();
});
await check('popup: quality and strict privacy save to abxSettings immediately', async () => {
  const { page, ctx } = await open('popup.html', 'idle', { width: 360, height: 600 });
  await page.locator('[data-q="full"]').click(); await page.locator('input[data-key="strictPrivacy"]').check({ force: true }); await page.waitForTimeout(150);
  const s = await stored(page);
  assert.equal(s.quality, 'full'); assert.equal(s.strictPrivacy, true);
  assert.equal(await page.locator('input[data-key="maskAllInputs"]').count(), 0, 'typed text masking cannot be turned off');
  await ctx.close();
});
await check('settings: Record canvas saves immediately and warns (moved from the popup in round 3)', async () => {
  const { page, ctx } = await open('settings.html', 'idle');
  await advanced(page, 'recording');
  await page.locator('#opt-recordCanvas').check({ force: true }); await page.waitForTimeout(150);
  assert.equal((await stored(page)).recordCanvas, true);
  assert.ok(await page.locator('#canvas-warn').isVisible());
  await ctx.close();
});
await check('settings: old icon preferences offer no toggle and are removed on save', async () => {
  const { page, ctx } = await open('settings.html', 'idle');
  try {
    await page.evaluate(() => chrome.storage.local.set({ abxSettings: {
      clickToRecord: true, toolbarClick: 'toggle', openViewerOnStop: false, recordScope: 'tabs',
    } }));
    assert.equal(await page.locator('#opt-clickToRecord').count(), 0);
    assert.equal(await page.locator('[data-seg="toolbarClick"]').count(), 0);
    assert.equal(await page.locator('#opt-openViewerOnStop').isChecked(), false);
    await page.locator('#opt-openViewerOnStop').check({ force: true });
    const current = await stored(page);
    assert.equal(current.openViewerOnStop, true);
    assert.equal(current.recordScope, 'tabs');
    assert.equal('clickToRecord' in current || 'toolbarClick' in current, false);
  } finally { await ctx.close(); }
});
await check('popup: Never record this site sends site.exclude and shows the excluded note', async () => {
  const { page, ctx } = await open('popup.html', 'idle', { width: 360, height: 600 });
  await page.locator('#site-exclude').click(); await page.waitForTimeout(200);
  assert.equal((await calls(page, 'site.exclude'))[0].url, 'https://mail.google.com/mail/u/0/#inbox');
  assert.match(await page.locator('#site').innerText(), /Never recorded here/);
  await page.locator('#site-undo').click(); await page.waitForTimeout(150);
  assert.ok(!(await stored(page)).exclusions.includes('mail.google.com'));
  await ctx.close();
});
await check('popup: Always strict here sends site.strict', async () => {
  const { page, ctx } = await open('popup.html', 'idle', { width: 360, height: 600 });
  await page.locator('#site-strict').check({ force: true }); await page.waitForTimeout(200);
  const c = await calls(page, 'site.strict');
  assert.equal(c[0].on, true);
  assert.ok((await stored(page)).strictSites.includes('mail.google.com'));
  await ctx.close();
});
await check('popup: no banking suggestion while no banking site is open', async () => {
  const { page, ctx } = await open('popup.html', 'idle', { width: 360, height: 600 });
  await page.waitForTimeout(200);
  assert.ok(await page.locator('#suggest').isHidden());
  await ctx.close();
});
await check('popup: banking suggestion turns on the pack once', async () => {
  const { page, ctx } = await open('popup.html', 'fresh', { width: 360, height: 600 });
  await page.locator('#sug-on').click(); await page.waitForTimeout(150);
  const s = await stored(page);
  assert.ok(s.presets.includes('banking')); assert.equal(s.suggestedPresets, true);
  assert.ok(await page.locator('#suggest').isHidden());
  await ctx.close();
});
await check('popup: storage full makes Free up space the primary action', async () => {
  const { page, ctx } = await open('popup.html', 'storagefull', { width: 360, height: 600 });
  assert.match(await page.locator('#err').innerText(), /Storage full/);
  assert.match(await page.locator('#toggle').innerText(), /Free up space/);
  await page.locator('#toggle').click(); await page.waitForTimeout(100);
  const c = await page.evaluate(() => window.__abxCalls.filter((x) => x.tabsCreate));
  assert.match(c[0].tabsCreate, /settings\.html#storage$/);
  await ctx.close();
});
await check('popup: excluded site and browser pages', async () => {
  let { page, ctx } = await open('popup.html', 'excluded', { width: 360, height: 600 });
  assert.match(await page.locator('#site').innerText(), /Never recorded here/);
  assert.equal(await page.locator('#site-undo').count(), 1);
  await ctx.close();
  ({ page, ctx } = await open('popup.html', 'nopage', { width: 360, height: 600 }));
  assert.match(await page.locator('#site').innerText(), /never recorded/i);
  await ctx.close();
});
await check('popup: idle, recording, Choose tabs and storage full fit 600 px with no scrollbar at DSF 1-2 and widths 360-800; no gap below or beside the footer', async () => {
  const STATES = [['idle', 'idle'], ['recording', 'recording'], ['choose', 'idle', true], ['choose-40-tabs', 'idle&tabs=40', true], ['storagefull', 'storagefull'], ['fresh', 'fresh'], ['discarded', 'discarded']];
  const bad = [];
  let n = 0;
  for (const dsf of [1, 1.25, 1.5, 1.65, 2]) {
    for (const width of [360, 480, 640, 800]) {
      const ctx = await browser.newContext({ viewport: { width, height: 600 }, deviceScaleFactor: dsf, reducedMotion: 'reduce' });
      await ctx.addInitScript({ path: path.join(root, 'tests/e2e/pages-mock.js') });
      const page = await ctx.newPage();
      for (const [name, mock, pick] of STATES) {
        await page.goto(BASE + 'popup.html?mock=' + mock); await page.waitForTimeout(800);
        if (pick) { await page.locator('[data-scope="tabs"]').click(); await page.waitForTimeout(150); }
        const m = await page.evaluate(() => {
          const main = document.querySelector('main'); const fr = document.querySelector('.pp-foot').getBoundingClientRect();
          return { sh: document.documentElement.scrollHeight, h: innerHeight, sw: document.documentElement.scrollWidth, w: innerWidth, over: main.scrollHeight - main.clientHeight,
            cut: [...document.querySelectorAll('.is-cut')].map((e) => e.id), below: innerHeight - fr.bottom, right: innerWidth - fr.right, left: fr.left };
        });
        n++;
        if (m.sh > m.h || m.sw > m.w || m.over > 1 || m.cut.length || Math.abs(m.below) > 0.5 || Math.abs(m.right) > 0.5 || m.left !== 0) bad.push(name + '@' + width + 'x' + dsf + ' ' + JSON.stringify(m));
      }
      await ctx.close();
    }
  }
  if (bad.length) console.log(bad.slice(0, 8).join('\n'));
  assert.deepEqual(bad, [], n + ' combinations');
  console.log('     ' + n + ' state/width/DSF combinations measured');
});

// ---------------- library ----------------
await check('library: groups, live card and storage footer', async () => {
  const { page, ctx, errors } = await open('library.html', 'recording');
  const groups = await page.locator('.lb-group > h2').allInnerTexts();
  assert.ok(groups.length >= 3, groups.join());
  assert.equal(await page.locator('.sc').count(), 7);
  assert.ok(await page.locator('.lb-live').isVisible());
  assert.match(await page.locator('#foot').innerText(), /free · Offview uses/);
  assert.deepEqual(errors, []); await ctx.close();
});
await check('library: / focuses search and filters by site', async () => {
  const { page, ctx } = await open('library.html', 'idle');
  await page.keyboard.press('/');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'q');
  await page.keyboard.type('skool'); await page.waitForTimeout(200);
  assert.equal(await page.locator('.sc').count(), 3);
  await page.keyboard.press('Escape'); await page.waitForTimeout(100);
  assert.equal(await page.locator('.sc').count(), 7);
  await ctx.close();
});
await check('library: arrows move focus between cards, F2 renames, Escape cancels', async () => {
  const { page, ctx } = await open('library.html', 'idle');
  await page.locator('.sc-link').first().focus();
  await page.keyboard.press('ArrowDown');
  const second = await page.evaluate(() => document.activeElement.dataset.id);
  assert.notEqual(second, 'ses_1002');
  await page.keyboard.press('F2'); await page.keyboard.press('Escape'); await page.waitForTimeout(100);
  assert.equal((await calls(page, 'session.rename')).length, 0);
  await page.keyboard.press('F2'); await page.keyboard.press('Control+A'); await page.keyboard.type('Renamed run'); await page.keyboard.press('Enter'); await page.waitForTimeout(200);
  const r = await calls(page, 'session.rename');
  assert.equal(r[0].name, 'Renamed run'); assert.equal(r[0].id, second);
  assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Renamed run');
  await ctx.close();
});
await check('library: keep toggle, delete confirm frees the on-disk estimate', async () => {
  const { page, ctx } = await open('library.html', 'idle');
  const card = page.locator('.sc').nth(1);
  // Keep lives in the card's ⋯ menu (the card shows a Kept mark once kept)
  await card.locator('.sc-more').click(); await page.getByRole('menuitem', { name: /^Keep/ }).click(); await page.waitForTimeout(150);
  assert.equal((await calls(page, 'session.keep'))[0].keep, true);
  await page.locator('.sc-link').nth(1).focus(); await page.keyboard.press('Delete'); await page.waitForTimeout(150);
  // sizes are the on-disk estimate (payload + per-record overhead), never below the 9.8 MB payload
  const est = (await page.locator('dialog[open]').innerText()).match(/Frees about ([\d.]+) MB/);
  assert.ok(est && Number(est[1]) >= 9.8, 'on-disk estimate shown');
  await page.locator('#del-ok').click(); await page.waitForTimeout(250);
  assert.equal(await page.locator('.sc').count(), 6);
  assert.match(await page.locator('.toast').last().innerText(), new RegExp('About ' + est[1].replace('.', '\\.') + ' MB freed'));
  await ctx.close();
});
await check('library: menu is keyboard operable and Trim reports freed MB', async () => {
  const { page, ctx } = await open('library.html', 'idle');
  await page.locator('.sc-more').nth(2).focus(); await page.keyboard.press('Enter'); await page.waitForTimeout(100);
  assert.equal(await page.evaluate(() => document.activeElement.dataset.mact), 'open');
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown'); await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.mact), 'trim');
  await page.keyboard.press('Enter'); await page.waitForTimeout(150);
  await page.locator('#trim-idle').click(); await page.waitForTimeout(300);
  assert.match(await page.locator('#trim-res').innerText(), /MB freed/);
  assert.equal((await calls(page, 'session.trim'))[0].dropIdleTabs, true);
  await ctx.close();
});
await check('library: ? opens the cheat sheet; welcome stays until dismissed', async () => {
  const { page, ctx } = await open('library.html?welcome=1', 'idle');
  await page.keyboard.press('Shift+?'); await page.waitForTimeout(150);
  assert.match(await page.locator('dialog[open]').innerText(), /Keyboard shortcuts/);
  await page.keyboard.press('Escape');
  assert.ok(await page.locator('.lb-welcome').isVisible());
  await page.goto(BASE + 'library.html?mock=idle'); await page.waitForTimeout(300);
  assert.ok(await page.locator('.lb-welcome').isVisible(), 'welcome persists without the param');
  await page.locator('[data-act="welcome-close"]').click();
  await page.goto(BASE + 'library.html?mock=idle&welcome=1'); await page.waitForTimeout(300);
  assert.equal(await page.locator('.lb-welcome').count(), 0, 'dismissed welcome stays dismissed');
  await ctx.close();
});
await check('library: empty, error and loading states', async () => {
  let { page, ctx } = await open('library.html', 'empty');
  // round 3: Studio starts nothing; the empty state points to the control panel and the shortcut
  assert.match(await page.locator('#content').innerText(), /No recordings yet/);
  assert.match(await page.locator('#content').innerText(), /control panel/);
  assert.doesNotMatch(await page.locator('#content').innerText(), /[Cc]lick the Offview icon|[Rr]ight-click/);
  assert.equal(await page.locator('[data-act="start"]').count(), 0);
  await page.waitForTimeout(300);
  assert.equal((await calls(page, 'start')).length, 0);
  await ctx.close();
  ({ page, ctx } = await open('library.html', 'error'));
  assert.match(await page.locator('#content').innerText(), /Could not open storage/);
  assert.ok(await page.locator('#q').isDisabled());
  await ctx.close();
  ({ page, ctx } = await open('library.html', 'loading'));
  assert.equal(await page.locator('.sk').count(), 3);
  await ctx.close();
});

await check('library: welcome describes the new model (control panel, shortcut), never click-to-record or right-click', async () => {
  const { page, ctx } = await open('library.html?welcome=1', 'fresh');
  const t = await page.locator('.lb-welcome').innerText();
  assert.match(t, /control panel|toolbar/); assert.match(t, /Record/);
  assert.doesNotMatch(t, /[Rr]ight-click|[Cc]lick the Offview icon to start/);
  await ctx.close();
});
await check('library: card favicons are one clean row (5 max, same size, no overlap), then +N', async () => {
  const { page, ctx } = await open('library.html', 'idle', { width: 1440, height: 900 });
  const rows = await page.locator('.sc-favs').evaluateAll((els) => els.map((el) => {
    const icons = [...el.querySelectorAll('.fav, .fav-mono')].map((i) => i.getBoundingClientRect());
    const more = el.querySelector('.sc-more-n');
    return { n: icons.length, sizes: [...new Set(icons.map((r) => r.width + 'x' + r.height))], overlap: icons.some((r, i) => i && r.left < icons[i - 1].right), more: more ? more.textContent : '' };
  }));
  assert.ok(rows.every((r) => r.n <= 5 && r.sizes.length <= 1 && !r.overlap), JSON.stringify(rows));
  const wide = rows.find((r) => r.more);
  assert.ok(wide && wide.n === 5 && /^\+\d+$/.test(wide.more), JSON.stringify(rows));
  await ctx.close();
});
await check('library: a discarded stray recording shows an Undo toast', async () => {
  const { page, ctx } = await open('library.html', 'discarded');
  await page.waitForTimeout(1200);
  const t = page.locator('.toast.lb-undo');
  assert.match(await t.innerText(), /Discarded a recording under 3 s/);
  await t.locator('button').click(); await page.waitForTimeout(200);
  assert.equal((await calls(page, 'session.undoDiscard')).length, 1);
  await ctx.close();
});
await check('Studio shell: library and settings share the header (brand, Recordings / Settings nav, current page marked)', async () => {
  for (const [file, cur] of [['library.html', 'Recordings'], ['settings.html', 'Settings']]) {
    const { page, ctx, errors } = await open(file, 'idle');
    assert.deepEqual(await page.locator('.shell-nav a').allInnerTexts(), ['Recordings', 'Settings']);
    assert.equal(await page.locator('.shell-nav a[aria-current="page"]').innerText(), cur);
    assert.match(await page.locator('.shell-brand').innerText(), /Offview\s*Studio/);
    const box = await page.locator('.shell').boundingBox();
    assert.equal(Math.round(box.height), 70, file);
    assert.deepEqual(errors, []); await ctx.close();
  }
});

// ---------------- settings ----------------
await check('settings: exclusion list validates with normalizePattern', async () => {
  const { page, ctx, errors } = await open('settings.html', 'idle');
  await page.locator('#excl-input').fill('not a site'); await page.locator('#excl-input').press('Enter');
  assert.ok(await page.locator('#excl-err').isVisible());
  assert.equal(await page.locator('#excl-input').getAttribute('aria-invalid'), 'true');
  await page.locator('#excl-input').fill('https://www.Example.com/Billing?x=1'); await page.locator('#excl-input').press('Enter'); await page.waitForTimeout(150);
  assert.ok((await stored(page)).exclusions.includes('example.com/billing'));
  await page.locator('input[data-pack="banking"]').check({ force: true }); await page.waitForTimeout(150);
  await page.locator('#excl-input').fill('paypal.com'); await page.locator('#excl-input').press('Enter');
  assert.match(await page.locator('#excl-err').innerText(), /covered by Banking/);
  assert.deepEqual(errors, []); await ctx.close();
});
await check('settings: packs, terms, cleanup and quality save immediately with a Saved toast', async () => {
  const { page, ctx } = await open('settings.html', 'idle');
  await page.locator('input[data-pack="banking"]').check({ force: true }); await page.waitForTimeout(150);
  assert.ok((await stored(page)).presets.includes('banking'));
  assert.match(await page.locator('.toast').last().innerText(), /Saved/);
  await advanced(page, 'privacy'); await advanced(page, 'storage');
  await page.locator('#terms-input').fill('Contoso'); await page.locator('#terms-input').press('Enter'); await page.waitForTimeout(150);
  assert.ok((await stored(page)).blur.terms.includes('Contoso'));
  await page.locator('[data-remove="terms"][data-v="Northwind"]').click(); await page.waitForTimeout(150);
  assert.ok(!(await stored(page)).blur.terms.includes('Northwind'));
  await page.locator('[data-seg="cleanup.maxTotalMB"] [data-v="5120"]').click(); await page.waitForTimeout(150);
  assert.equal((await stored(page)).cleanup.maxTotalMB, 5120);
  await page.locator('.st-q[data-q="lite"]').click(); await page.waitForTimeout(150);
  assert.equal((await stored(page)).quality, 'lite');
  await page.locator('#clean-now').click(); await page.waitForTimeout(250);
  assert.match(await page.locator('.toast').last().innerText(), /Deleted 1 recording|Nothing to clean up/);
  await ctx.close();
});
await check('settings: blur off disables its sub-options; strict-everywhere note', async () => {
  const { page, ctx } = await open('settings.html', 'idle');
  await page.locator('#opt-blur-enabled').uncheck({ force: true }); await page.waitForTimeout(100);
  assert.ok(await page.locator('#opt-blur-names').isDisabled());
  await advanced(page, 'privacy');
  await page.locator('#opt-strictPrivacy').check({ force: true }); await page.waitForTimeout(100);
  assert.match(await page.locator('#strict-sites-desc').innerText(), /on for every site/);
  await ctx.close();
});
await check('settings: hash opens the section and nav marks it current', async () => {
  const { page, ctx } = await open('settings.html', 'idle');
  await page.goto(BASE + 'settings.html?mock=idle#storage'); await page.waitForTimeout(600);
  const top = await page.evaluate(() => document.getElementById('storage').getBoundingClientRect().top);
  assert.ok(top < 200, 'storage section scrolled into view: ' + top);
  assert.equal(await page.locator('.st-nav a[aria-current="true"]').innerText(), 'Storage');
  await ctx.close();
});

// ---------------- privacy (REVIEW 8.9): names, sites and the current tab go through the detectors ----------------
const PRIVATE = /jane\.doe|janedoe|1234567|eyJzdWIi/i;
const domLeaks = (page) => page.evaluate((src) => { const m = document.documentElement.outerHTML.match(new RegExp('.{0,50}(?:' + src + ').{0,20}', 'i')); return m ? m[0] : ''; }, PRIVATE.source);
await check('library: an address or phone in a recording name is a bar, never in the DOM', async () => {
  const { page, ctx, errors } = await open('library.html', 'private', { width: 1440, height: 900 });
  assert.equal(await domLeaks(page), '');
  const names = await page.locator('.sc-link').allInnerTexts();
  assert.ok(names.some((n) => n.startsWith('Follow-up for ')), names.join(' | '));
  assert.ok(await page.locator('.sc-link .abx-mask[data-kind="email"]').count() >= 1);
  assert.ok(await page.locator('.sc-link .abx-mask[data-kind="phone"]').count() >= 1);
  assert.match(await page.locator('.sc').first().getAttribute('aria-label'), /\[email\]/);
  assert.deepEqual(errors, []); await ctx.close();
});
await check('popup: the recent recording and the current tab hold no address, handle or token', async () => {
  const { page, ctx, errors } = await open('popup.html', 'private', { width: 360, height: 600 });
  assert.equal(await domLeaks(page), '');
  assert.ok(await page.locator('#recent .abx-mask').count() >= 1);
  assert.match(await page.locator('#recent [data-id]').first().getAttribute('aria-label'), /\[email\]/);
  assert.match(await page.locator('#site').innerText(), /x\.com/);
  assert.deepEqual(errors, []); await ctx.close();
});

await browser.close();
server.close();
console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
process.exit(failures.length ? 1 : 0);
