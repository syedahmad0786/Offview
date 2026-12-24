// Settings layout: common settings first, everything else in each section's Advanced fold, and a
// filter box at the top. Runs against the mock chrome.* (tests/e2e/pages-mock.js), no extension needed.
//   node tests/e2e/settings-layout.mjs      exits non-zero when a check fails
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

// Every input, button and select in Settings' main column on main before the folds (3a1d4bf, mock 'idle'): 30 inputs,
// 27 buttons, 0 selects. The filter adds its own box and, only when nothing matches, a Clear button.
const BEFORE = { input: 30, button: 27, select: 0 };
const PERMISSIONS = ['aside-chat', 'claude-chat', 'codex-chat', 'opt-hideCode', 'window-video', 'tab-video'];

async function open(vp = { width: 1280, height: 800 }, hash = '') {
  const ctx = await browser.newContext({ viewport: vp, reducedMotion: 'reduce' });
  await ctx.addInitScript(() => Object.defineProperty(navigator, 'userAgentData', { value: { platform: 'Windows' } }));
  await ctx.addInitScript({ path: path.join(root, 'tests/e2e/pages-mock.js') });
  // Aside on Windows: the helper last found Aside started its bridge, so Settings offers window video
  await ctx.addInitScript(() => { window.__abxMock.store.abxScreenOrigin = 'aside'; });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(BASE + 'settings.html?mock=idle' + hash);
  await page.waitForSelector('#tel-state:not(:empty)', { state: 'attached' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(300);
  return { page, ctx, errors };
}
const stored = (page) => page.evaluate(() => window.__abxMock.store.abxSettings);
const folds = (page) => page.evaluate(() => Object.fromEntries([...document.querySelectorAll('.st-sec')].map((s) => [s.id, s.querySelector('.st-advanced')?.open ?? null])));
const shown = (page) => page.evaluate(() => [...document.querySelectorAll('.st-sec')].filter((s) => s.getBoundingClientRect().height > 0).map((s) => s.id));
async function check(name, fn) {
  try { await fn(); passed++; console.log('ok   ' + name); }
  catch (e) { failures.push(name); console.log('FAIL ' + name + '\n     ' + String(e.message).split('\n').slice(0, 6).join('\n     ')); }
}

await check('every section has an Advanced fold, closed by default, except Keyboard', async () => {
  const { page, ctx, errors } = await open();
  assert.deepEqual(await folds(page), { recording: false, privacy: false, exclusions: false, storage: false, keyboard: null, agent: false, usage: false, about: false });
  for (const id of ['recording', 'privacy', 'exclusions', 'storage', 'agent', 'usage', 'about']) {
    assert.equal(await page.locator('#' + id + ' > .st-advanced').count(), 1, id + ': the fold is the section\'s own');
    assert.equal(await page.locator('#' + id + ' > :last-child').evaluate((el) => el.matches('details.st-advanced')), true, id + ': the fold is last');
  }
  assert.deepEqual(errors, []); await ctx.close();
});

const heights = {};
await check('optional packs describe page exclusions without promising to hide window video', async () => {
  const { page, ctx } = await open();
  const exclusions = await page.locator('#exclusions').innerText();
  assert.match(exclusions, /off by default/i);
  assert.match(exclusions, /page lanes.*not.*window video/i);
  assert.equal(await page.locator('#pack-passwords').isChecked(), true);
  await ctx.close();
});
for (const [w, h] of [[1280, 800], [1366, 705], [1600, 1000]]) {
  await check(`with every fold closed the page is under 2 screens at 1280x800 (measured ${w}x${h})`, async () => {
    const { page, ctx } = await open({ width: w, height: h });
    const m = await page.evaluate(() => {
      const main = document.querySelector('main.st-main');
      const scroller = main.scrollHeight > main.clientHeight + 1 ? main : document.documentElement;
      return { total: scroller.scrollHeight, visible: scroller === main ? main.clientHeight : innerHeight, scroller: scroller === main ? 'main' : 'page' };
    });
    heights[w + 'x' + h] = m;
    console.log(`     ${w}x${h}: ${m.total} / ${m.visible} px (${m.scroller} scrolls) = ${(m.total / m.visible).toFixed(2)} screens`);
    if (w === 1280) assert.ok(m.total < 2 * m.visible, `${m.total} px is not under 2 x ${m.visible}`);
    await ctx.close();
  });
}

await check('every control is still reachable: with all folds open the counts match main and each one is shown', async () => {
  const { page, ctx } = await open();
  assert.equal(await page.locator('#window-recorder').isHidden(), true);
  await page.evaluate(() => {
    document.querySelectorAll('main details').forEach((d) => { d.open = true; });
    const send = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = msg => msg.share === 'state' ? Promise.resolve({ armed: true }) : send(msg);
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.waitForSelector('button#window-recorder[data-armed="true"]', { timeout: 2000 });
  assert.equal(await page.locator('#window-recorder').textContent(), 'Stop sharing');
  for (const id of PERMISSIONS) assert.equal(await page.locator(`main input#${id}[type="checkbox"][role="switch"]`).count(), 1, id);
  const r = await page.evaluate(() => {
    const own = (el) => el.closest('.st-find, #st-nomatch');
    const list = (sel) => [...document.querySelectorAll('main ' + sel)].filter((el) => !own(el));
    const hidden = list('input, button, select').filter((el) => { const b = (el.closest('.switch') || el).getBoundingClientRect(); return !(b.width > 0 && b.height > 0); }).map((el) => el.id || el.dataset.key || el.textContent.trim());
    return { input: list('input').length, button: list('button').length, select: list('select').length, hidden };
  });
  assert.deepEqual({ input: r.input, button: r.button, select: r.select }, { input: BEFORE.input + PERMISSIONS.length, button: BEFORE.button + 1, select: BEFORE.select });
  assert.deepEqual(r.hidden, [], 'controls with no box with every fold open');
  await ctx.close();
});

await check('task permissions share a visible explanation and filtering reveals window video', async () => {
  const { page, ctx } = await open();
  const scope = page.locator('#task-scope');
  assert.ok(await scope.isVisible());
  assert.match(await scope.textContent(), /Claude Code and Codex.*code changes with nearby lines/);
  for (const id of PERMISSIONS.slice(0, 4)) {
    assert.ok(await page.locator(`label[for="${id}"]`).isVisible());
    assert.equal(await page.locator('#' + id).getAttribute('aria-describedby'), 'task-scope');
  }
  await page.click('label[for="opt-hideCode"]');
  await page.waitForFunction(() => window.__abxMock.store.abxSettings.hideCode === true);
  await page.waitForSelector('#opt-hideCode:checked');
  await page.click('label[for="opt-hideCode"]');
  await page.waitForFunction(() => window.__abxMock.store.abxSettings.hideCode === false);
  await page.fill('#st-filter', 'window video');
  assert.equal((await folds(page)).agent, false);
  assert.ok(await page.locator('label[for="window-video"]').isVisible());
  await ctx.close();
});

await check('Record real window video is visible by default, off, and expands its warning when enabled', async () => {
  const { page, ctx } = await open();
  const label = page.locator('#agent label[for="window-video"]');
  const warning = page.locator('#window-video-warning');
  const toggle = page.getByRole('switch', { name: 'Record real window video', exact: true });
  assert.equal((await folds(page)).agent, false);
  assert.equal(await label.locator('b').innerText(), 'Record real window video');
  assert.ok(await label.isVisible());
  assert.equal(await toggle.getAttribute('id'), 'window-video');
  assert.equal(await toggle.isChecked(), false);
  assert.match(await label.innerText(), /what you type without blur/);
  assert.equal(await warning.isVisible(), false);
  assert.ok((await label.boundingBox()).height < 28, 'one line before enabling');
  await page.evaluate(() => {
    const send = chrome.runtime.sendMessage;
    let windowVideo = false;
    chrome.runtime.sendMessage = msg => {
      if (msg.cmd !== 'agent.consent') return send(msg);
      windowVideo = msg.set?.windowVideo ?? windowVideo;
      return Promise.resolve({ windowVideo });
    };
  });
  await label.click();
  await warning.waitFor();
  assert.match(await warning.innerText(), /including what you type, is recorded and exported without automatic blur/);
  assert.match(await page.locator('#window-video-cover').innerText(), /completely covered by other windows stops painting.*another monitor is fine.*--disable-features=CalculateNativeWinOcclusion/);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the launch switch wraps inside the card');
  if (process.env.ABX_SHOTS) await page.locator('#agent .st-card').first().screenshot({ path: path.join(process.env.ABX_SHOTS, 'settings-window-video.png') });
  assert.equal(await toggle.isChecked(), true);
  await toggle.press('Space');
  await warning.waitFor({ state: 'hidden' });
  assert.equal((await folds(page)).agent, false);
  await ctx.close();
});

await check('the folds open from the keyboard (Enter and Space on the summary)', async () => {
  const { page, ctx } = await open();
  const sum = page.locator('#recording .st-advanced > summary');
  await sum.focus(); await page.keyboard.press('Enter');
  assert.equal((await folds(page)).recording, true);
  assert.ok(await page.locator('#opt-recordIframes').isVisible() || await page.locator('label[for="opt-recordIframes"]').isVisible());
  await page.keyboard.press('Space');
  assert.equal((await folds(page)).recording, false);
  await ctx.close();
});

await check('the filter finds a setting inside a fold: "iframes" shows Same-origin iframes with its fold open', async () => {
  const { page, ctx } = await open();
  await page.locator('#st-filter').fill('iframes');
  assert.ok(await page.locator('label[for="opt-recordIframes"]').isVisible(), 'Same-origin iframes is shown');
  assert.equal((await folds(page)).recording, true, 'its fold is open');
  assert.deepEqual(await shown(page), ['recording'], 'sections without a match are hidden');
  const rows = await page.evaluate(() => [...document.querySelectorAll('#recording .opt, #recording .st-block, #recording .st-qitem')].filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.querySelector('b').textContent));
  assert.deepEqual(rows, ['Same-origin iframes'], 'only the matching row');
  assert.equal(await page.locator('#st-nomatch').innerText(), '');
  await ctx.close();
});

await check('the filter matches descriptions, opens the folds and lists that hold a match, and hides the rest', async () => {
  const { page, ctx } = await open();
  await page.locator('#st-filter').fill('posthog');
  assert.deepEqual(await shown(page), ['usage', 'about']);
  const f = await folds(page);
  assert.equal(f.usage && f.about, true);
  await page.locator('#st-filter').fill('northwind');
  assert.ok(await page.locator('#terms-list').isVisible(), 'the names to blur');
  assert.ok(await page.locator('#excl-list').isVisible(), 'your excluded sites, their list opened');
  await page.locator('#st-filter').fill('storage');
  assert.ok((await shown(page)).includes('storage'), 'a section title shows the whole section');
  assert.equal((await folds(page)).storage, false, 'without opening its fold');
  await ctx.close();
});

await check('no match says so with a Clear button, and clearing restores every section and fold', async () => {
  const { page, ctx } = await open();
  await page.locator('#st-filter').fill('zzzx nothing');
  assert.deepEqual(await shown(page), []);
  assert.match(await page.locator('#st-nomatch').innerText(), /No settings match/);
  await page.locator('#st-nomatch button', { hasText: 'Clear' }).click();
  assert.equal(await page.locator('#st-filter').inputValue(), '');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'st-filter', 'focus goes back to the box');
  assert.equal((await shown(page)).length, 8);
  assert.deepEqual(Object.values(await folds(page)).filter((x) => x), [], 'every fold closed again');
  assert.equal(await page.locator('#st-nomatch').innerText(), '');
  await ctx.close();
});

await check('/ focuses the filter unless you are typing in a field; Escape clears it', async () => {
  const { page, ctx } = await open();
  await page.locator('h2#h-storage').click();
  await page.keyboard.press('/');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'st-filter');
  assert.equal(await page.locator('#st-filter').inputValue(), '', 'the slash is not typed');
  await page.keyboard.type('iframes');
  assert.deepEqual(await shown(page), ['recording']);
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#st-filter').inputValue(), '');
  assert.equal((await shown(page)).length, 8);
  // typing in a field keeps the slash
  await page.locator('#excl-input').fill('');
  await page.locator('#excl-input').focus();
  await page.keyboard.type('example.com/billing');
  assert.equal(await page.locator('#excl-input').inputValue(), 'example.com/billing');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'excl-input');
  // Escape from the page (not in a field) also clears
  await page.locator('#st-filter').fill('blur');
  await page.locator('h2#h-about').click({ force: true });
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#st-filter').inputValue(), '');
  await ctx.close();
});

await check('a setting inside a fold still saves: Same-origin iframes, opened from the fold and from the filter', async () => {
  const { page, ctx } = await open();
  const before = (await stored(page)).recordIframes !== false;
  await page.locator('#recording .st-advanced > summary').click();
  await page.locator('label[for="opt-recordIframes"]').click(); await page.waitForTimeout(200);
  assert.equal((await stored(page)).recordIframes, !before);
  assert.match(await page.locator('.toast').last().innerText(), /Saved/);
  await page.locator('#recording .st-advanced > summary').click();
  await page.locator('#st-filter').fill('strict privacy');
  await page.locator('label[for="opt-strictPrivacy"]').click(); await page.waitForTimeout(200);
  assert.equal((await stored(page)).strictPrivacy, true);
  await page.locator('#st-filter').fill('iframes');
  await page.locator('label[for="opt-recordIframes"]').click(); await page.waitForTimeout(200);
  assert.equal((await stored(page)).recordIframes, before);
  await ctx.close();
});

await check('the Agent control and Usage data folds stay open when their sections redraw', async () => {
  const { page, ctx, errors } = await open();
  await page.locator('#agent .st-advanced > summary').click();
  await page.locator('#usage .st-advanced > summary').click();
  const marks = await page.evaluate(() => { const ds = [...document.querySelectorAll('#agent .st-advanced, #usage .st-advanced')]; ds.forEach((d, i) => { d.dataset.mark = String(i); }); return ds.length; });
  assert.equal(marks, 2);
  await page.locator('label[for="tel-on"]').click();
  await page.waitForFunction(() => /^On\./.test(document.getElementById('tel-state').textContent));
  await page.locator('label[for="agent-on"]').click(); await page.waitForTimeout(400);
  await page.evaluate(() => chrome.runtime.sendMessage({ cmd: 'telemetry', set: false }));
  await page.waitForFunction(() => /^Off\./.test(document.getElementById('tel-state').textContent));
  const f = await folds(page);
  assert.equal(f.agent && f.usage, true, 'both folds still open');
  assert.equal(await page.locator('.st-advanced[data-mark]').count(), 2, 'the same fold elements');
  assert.ok(await page.locator('#tel-sent').isVisible());
  assert.deepEqual(errors, []); await ctx.close();
});

await check('a link to something inside a fold opens it (settings.html#h-blur)', async () => {
  const { page, ctx } = await open({ width: 1280, height: 800 }, '#h-blur');
  assert.equal((await folds(page)).privacy, true);
  assert.ok(await page.locator('#h-blur').isVisible());
  await ctx.close();
});

await check('while filtering, the nav marks only a section the filter shows, at the top and at the bottom of the results', async () => {
  const { page, ctx } = await open({ width: 1280, height: 600 });
  await page.fill('#st-filter', 'canvas');
  await page.waitForTimeout(200);
  const vis = await shown(page);
  const current = () => page.evaluate(() => document.querySelector('.st-nav a[aria-current="true"]')?.dataset.sec);
  await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
  await page.waitForTimeout(200);
  const top = await current();
  await page.evaluate(() => { window.scrollTo(0, document.documentElement.scrollHeight); window.dispatchEvent(new Event('scroll')); });
  await page.waitForTimeout(300);
  const bottom = await current();
  assert.ok(vis.length >= 1 && vis.length < 8 && vis.includes(top) && bottom === vis.at(-1), JSON.stringify({ vis, top, bottom }));
  await page.fill('#st-filter', 'zzzz');
  await page.waitForTimeout(300);
  const none = await current();
  assert.equal(none, undefined, 'no section is marked when nothing matches: ' + none);
  await ctx.close();
});

await check('privacy wording that explains a network request or data use is still in the page', async () => {
  const { page, ctx } = await open();
  const text = await page.evaluate(() => document.querySelector('main').textContent.replace(/\s+/g, ' '));
  for (const s of ['this and “Save pictures and fonts” above are the only network requests Offview makes', 'a picture or font up to 12 MB', 'Never load images, fonts or other assets from the original sites',
    'Frames an agent views are sent to that agent\'s model provider', 'Never page content, addresses, titles, typed text, notes, recording names or ids, or file paths',
    'small anonymous usage events go to PostHog', 'With usage data off, Offview makes no analytics requests', 'Offview Cloud is separate and off by default', 'They see emails, numbers and names as placeholders']) {
    assert.ok(text.includes(s), 'missing: ' + s);
  }
  assert.equal(await page.locator('#tel-on').getAttribute('aria-describedby'), 'tel-desc tel-state');
  assert.match(await page.locator('#tel-desc').textContent(), /Never page content/);
  await ctx.close();
});

await browser.close();
server.close();
console.log(`\n${passed} passed, ${failures.length} failed` + (failures.length ? ': ' + failures.join('; ') : ''));
console.log('heights ' + JSON.stringify(heights));
process.exit(failures.length ? 1 : 0);
