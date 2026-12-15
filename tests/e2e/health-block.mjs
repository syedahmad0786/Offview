// The popup's recording-health warnings block (ui/health-block.js) in a real Chromium page: popup.html served over
// HTTP with the fake chrome.* from pages-mock.js and a stubbed { cmd: 'health' } reply.
//   node tests/e2e/health-block.mjs            (CHROMIUM_BIN=/path/to/chromium to use a local browser)
//   ABX_SHOTS=<dir> also saves screenshots of the block.
import assert from 'node:assert/strict';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { sessionHealth } from '../../extension/core/health.js';

const ext = fileURLToPath(new URL('../../extension/', import.meta.url));
const MOCK = readFileSync(fileURLToPath(new URL('./pages-mock.js', import.meta.url)), 'utf8');
const SHOTS = process.env.ABX_SHOTS || '';
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', woff2: 'font/woff2', svg: 'image/svg+xml' };
const server = createServer((req, res) => {
  const path = join(ext, decodeURIComponent(new URL(req.url, 'http://localhost').pathname));
  try {
    if (!path.startsWith(ext) || !statSync(path).isFile()) throw new Error();
    res.writeHead(200, { 'Content-Type': types[path.split('.').pop()] || 'application/octet-stream' });
    createReadStream(path).pipe(res);
  } catch { res.writeHead(404).end(); }
});

let browser;
let base;
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port + '/';
  browser = await chromium.launch({
    ...(process.env.CHROMIUM_BIN ? { executablePath: process.env.CHROMIUM_BIN } : { channel: 'chromium' }),
  });
});
after(async () => {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
});

const NOW = Date.now();
const SECRET = 'https://bank.example.com/acct/9917?token=abc';
const live = (o) => ({ open: true, attached: true, lastHeartbeatAt: NOW - 1000, blank: 'ok', url: SECRET, title: 'Jane Doe private inbox', ...o });
const FAILING = sessionHealth({ sessionId: 'ses_1001', recording: true, tabs: [live({ tabId: 41, lastHeartbeatAt: NOW - 60000 }), live({ tabId: 42, attached: false, detachedAt: NOW - 30000 })] }, NOW);
const DEGRADED = sessionHealth({ sessionId: 'ses_1001', recording: true, tabs: [live({ tabId: 41 }), live({ tabId: 42, lastHeartbeatAt: NOW - 60000 }), live({ tabId: 43, lastHeartbeatAt: NOW - 60000 }), live({ tabId: 44, excluded: true })] }, NOW);
const UNCLAIMED = sessionHealth({ sessionId: 'task-a', recording: true, tabs: [live({ tabId: 41 })], unclaimedTabs: [77] }, NOW);
const OK = sessionHealth({ sessionId: 'ses_1001', recording: true, tabs: [live({ tabId: 41 })] }, NOW);

// reply: 'mock' leaves the mock's own answer ({ error: 'unknown cmd' }), 'undefined', 'throw', or a health object.
async function popup(t, { scenario = 'recording', reply = 'mock' } = {}) {
  const page = await browser.newPage({ viewport: { width: 360, height: 600 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  t.after(() => assert.deepEqual(errors, []));
  await page.addInitScript((s) => { window.__ABX_MOCK = s; }, scenario);
  await page.addInitScript(MOCK);
  await page.addInitScript((reply) => {
    window.__healthReply = reply;
    window.__healthCalls = 0;
    const orig = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (msg, cb) => {
      if (msg?.cmd !== 'health' || window.__healthReply === 'mock') return orig(msg, cb);
      window.__healthCalls++;
      const r = window.__healthReply;
      if (r === 'throw') return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
      return Promise.resolve(r === 'undefined' ? undefined : JSON.parse(JSON.stringify(r)));
    };
  }, reply);
  await page.goto(base + 'popup.html');
  await page.waitForFunction(() => document.body.classList.contains('is-ready'));
  await page.waitForTimeout(150);
  return page;
}
const block = (page) => page.locator('#health');
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, name + '.png') }); };

for (const reply of ['mock', 'undefined', 'throw']) {
  test('health block: hidden when the worker reply is ' + reply, async (t) => {
    const page = await popup(t, { reply });
    assert.equal(await page.locator('#live').isVisible(), true, 'the popup still renders recording stats');
    assert.equal(await block(page).isVisible(), false);
    assert.equal(await block(page).textContent(), '');
    assert.equal(await block(page).getAttribute('role'), 'status');
    if (reply === 'mock') await shot(page, 'health-hidden');
  });
}

test('health block: failing reply shows "Not recording" with plain actions and no page data', async (t) => {
  const page = await popup(t, { reply: FAILING });
  const b = block(page);
  await b.locator('.pp-health-card').waitFor({ state: 'visible' });
  assert.equal(await b.getAttribute('role'), 'status');
  assert.equal(await b.getAttribute('aria-live'), 'polite');
  assert.equal(await b.locator('.pp-health-title').textContent(), 'Not recording');
  assert.equal(await b.locator('svg.ic').count(), 1);
  const items = await b.locator('li').allInnerTexts();
  assert.deepEqual(items, [
    'A tab is not connected to the recorder. Wait a few seconds while Offview reconnects.',
    'A tab stopped sending updates. Wait a few seconds while Offview reconnects.',
  ]);
  const html = await page.content();
  for (const needle of ['bank.example', 'token=', 'Jane Doe']) assert.ok(!html.includes(needle), needle);
  await shot(page, 'health-failing');
  const box = await b.boundingBox();
  assert.ok(box.width <= 360 && box.height < 140, JSON.stringify(box));
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.equal(overflow, 0);
});

test('health block: degraded reply groups tabs and updates live, then hides when healthy', async (t) => {
  const page = await popup(t, { reply: DEGRADED });
  const b = block(page);
  await b.locator('.pp-health-card').waitFor({ state: 'visible' });
  assert.equal(await b.locator('.pp-health-title').textContent(), 'Needs attention');
  assert.deepEqual(await b.locator('li').allInnerTexts(), ['2 tabs stopped sending updates. Wait a few seconds while Offview reconnects.']);
  await shot(page, 'health-degraded');
  const calls = await page.evaluate(() => window.__healthCalls);
  assert.ok(calls >= 1);
  await page.evaluate((h) => { window.__healthReply = h; }, OK);
  await page.waitForFunction(() => !document.querySelector('#health').classList.contains('is-on'), null, { timeout: 4000 });
  assert.equal(await b.isVisible(), false);
  await page.evaluate((h) => { window.__healthReply = h; }, FAILING);
  await page.waitForFunction(() => document.querySelector('#health .pp-health-title')?.textContent === 'Not recording', null, { timeout: 4000 });
});

test('health block: an unclaimed tab in the group shows as needs attention with the claim action', async (t) => {
  const page = await popup(t, { reply: UNCLAIMED });
  const b = block(page);
  await b.locator('.pp-health-card').waitFor({ state: 'visible' });
  assert.equal(await b.locator('.pp-health-title').textContent(), 'Needs attention');
  assert.deepEqual(await b.locator('li').allInnerTexts(), ['A tab in your group is not part of any agent recording. Claim it with add, or open pages through open.']);
  assert.equal(await b.locator('li[data-code="unclaimed_tab"]').count(), 1);
  assert.ok(!(await b.textContent()).includes('77'), 'tab ids stay out of the visible text');
  await shot(page, 'health-unclaimed');
});

test('health block: not shown and not requested while idle', async (t) => {
  const page = await popup(t, { scenario: 'idle', reply: FAILING });
  await page.waitForTimeout(1300);
  assert.equal(await block(page).isVisible(), false);
  assert.equal(await page.evaluate(() => window.__healthCalls), 0);
});

test('health block: keyboard focus order is unchanged (the block has no focusable controls)', async (t) => {
  const page = await popup(t, { reply: FAILING });
  await block(page).locator('.pp-health-card').waitFor({ state: 'visible' });
  assert.equal(await block(page).locator('a, button, input, [tabindex]').count(), 0);
});
