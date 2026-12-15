import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { boxToRect, containFit } from '../../extension/core/screen-blur.js';
import { root, serve } from './export-lib.mjs';

const fixture = path.relative(root, fileURLToPath(new URL('../fixtures/screen-blur-editor.html', import.meta.url)));
const other = { id: 'other-lane', laneId: -2, x: .05, y: .1, w: .2, h: .2, from: 100, to: 800 };
const errors = [];
const near = (actual, expected, tolerance = .005) => assert.ok(
  Math.abs(actual - expected) <= tolerance, `expected ${expected} ± ${tolerance}, got ${actual}`,
);
const all = (page) => page.evaluate(() => JSON.parse(window.__boxes));
const own = async (page) => (await all(page)).filter((box) => box.laneId === -1);
const selected = (page) => page.evaluate(() => window.__ed.selectedId);
const outline = (page) => page.locator('.blur-editor__outline[data-box-id]');
const toolbar = (page) => page.getByRole('toolbar', { name: 'Blur box controls' });
const scope = (page, name) => toolbar(page).getByRole('button', { name });
const activate = (page) => page.getByRole('button', { name: 'Draw blur boxes' }).click();

async function mouse(page, x, y, endX, endY, checkDraft) {
  const host = await page.locator('#host').boundingBox();
  await page.mouse.move(host.x + x, host.y + y);
  await page.mouse.down();
  if (endX !== undefined) {
    await page.mouse.move(host.x + endX, host.y + endY, { steps: 4 });
    if (checkDraft) await checkDraft();
  }
  await page.mouse.up();
}

async function create(page) {
  await activate(page);
  await mouse(page, 96, 54, 480, 270);
  const [box] = await own(page);
  assert.ok(box, 'a lane box was created');
  return box;
}

const checks = [
  ['inactive drag passes through without creating a box', async (page) => {
    await mouse(page, 96, 54, 480, 270);
    assert.deepEqual(await all(page), [other]);
    assert.equal(await page.evaluate(() => window.__videoDowns), 1);
    assert.equal(await page.locator('.blur-editor').evaluate((node) => getComputedStyle(node).pointerEvents), 'none');
  }],
  ['active drag previews a dashed box, then creates and selects a whole-lane box', async (page) => {
    await activate(page);
    assert.equal(await page.locator('.blur-editor').evaluate((node) => getComputedStyle(node).cursor), 'crosshair');
    await mouse(page, 96, 54, 480, 270, async () => {
      assert.deepEqual(await own(page), []);
      const draft = page.locator('.blur-editor__outline:not([data-box-id])');
      assert.equal(await draft.evaluate((node) => getComputedStyle(node).borderTopStyle), 'dashed');
    });
    const lane = await own(page);
    assert.equal(lane.length, 1);
    const [box] = lane;
    for (const [key, value] of Object.entries({ x: .1, y: .1, w: .4, h: .4 })) near(box[key], value);
    assert.equal(box.from, null);
    assert.equal(box.to, null);
    assert.equal(await selected(page), box.id);
    assert.equal(await outline(page).evaluate((node) => getComputedStyle(node).borderTopStyle), 'solid');
    assert.ok(await toolbar(page).isVisible());
    assert.equal(await scope(page, 'Whole lane').getAttribute('aria-pressed'), 'true');
    await page.screenshot({ path: '/tmp/blur-editor.png' });
  }],
  ['drawing from a top letterbox clamps the box to the video edge', async (page) => {
    await page.evaluate(() => window.__resize(960, 700));
    await activate(page);
    await mouse(page, 96, 30, 480, 270);
    const [box] = await own(page);
    near(box.y, 0);
    near(box.h, (270 - 80) / 540);
  }],
  ['a click on empty space clears selection and a drag under 6 px reselects the box', async (page) => {
    const box = await create(page);
    await mouse(page, 600, 400);
    assert.equal(await selected(page), null);
    assert.ok(!await toolbar(page).isVisible());
    assert.equal(await outline(page).evaluate((node) => getComputedStyle(node).borderTopStyle), 'dashed');
    await mouse(page, 200, 160, 204, 164);
    assert.equal(await selected(page), box.id);
    await mouse(page, 200, 160, 205, 165);
    assert.deepEqual(await own(page), [box]);
  }],
  ['dragging a selected box moves it and pointer capture keeps it clamped outside the host', async (page) => {
    const initial = await create(page);
    await mouse(page, 200, 160, 296, 214);
    const [moved] = await own(page);
    near(moved.x, .2);
    near(moved.y, .2);
    await mouse(page, 300, 180, 1100, 650);
    const [clamped] = await own(page);
    for (const box of [moved, clamped]) {
      assert.equal(box.id, initial.id);
      assert.equal(box.w, initial.w);
      assert.equal(box.h, initial.h);
    }
    near(clamped.x + clamped.w, 1);
    near(clamped.y + clamped.h, 1);
    const bar = await toolbar(page).boundingBox(), host = await page.locator('#host').boundingBox();
    assert.ok(bar.x >= host.x && bar.x + bar.width <= host.x + host.width);
    assert.ok(bar.y >= host.y && bar.y + bar.height < host.y + clamped.y * host.height);
  }],
  ['the scope controls apply current time, a timeline range, and whole lane', async (page) => {
    await create(page);
    await page.evaluate(() => window.__setNow(2500));
    const range = scope(page, 'Selection');
    assert.ok(await range.isDisabled());
    assert.match(await range.getAttribute('title'), /timeline/i);
    await scope(page, 'From here on').click();
    assert.deepEqual((await own(page)).map(({ from, to }) => [from, to]), [[2500, null]]);
    assert.equal(await scope(page, 'From here on').getAttribute('aria-pressed'), 'true');
    await page.evaluate(() => window.__setSel({ from: 4000, to: 5500 }));
    assert.ok(await range.isEnabled());
    await range.click();
    assert.deepEqual((await own(page)).map(({ from, to }) => [from, to]), [[4000, 5500]]);
    await scope(page, 'Whole lane').click();
    assert.deepEqual((await own(page)).map(({ from, to }) => [from, to]), [[null, null]]);
  }],
  ['deleting from the toolbar and keyboard preserves the other lane', async (page) => {
    await create(page);
    await scope(page, 'Delete blur box').click();
    assert.deepEqual(await all(page), [other]);
    assert.equal(await selected(page), null);
    await mouse(page, 96, 54, 480, 270);
    assert.equal((await own(page)).length, 1);
    await page.keyboard.press('Delete');
    assert.deepEqual(await all(page), [other]);
    await mouse(page, 96, 54, 480, 270);
    await page.keyboard.press('Backspace');
    assert.deepEqual(await all(page), [other]);
  }],
  ['out-of-time boxes are faint in drawing mode and hidden outside it', async (page) => {
    await create(page);
    await scope(page, 'From here on').click();
    await page.evaluate(() => window.__setNow(999));
    const opacity = () => outline(page).evaluate((node) => Number(getComputedStyle(node).opacity));
    near(await opacity(), .35);
    await activate(page);
    assert.ok(!await outline(page).isVisible());
    assert.ok(!await toolbar(page).isVisible());
    await activate(page);
    near(await opacity(), .35);
    await page.evaluate(() => window.__setNow(1000));
    near(await opacity(), 1);
  }],
  ['ResizeObserver repositions the outline to match the new contain fit', async (page) => {
    const box = await create(page);
    await page.evaluate(() => window.__resize(600, 400));
    const rect = boxToRect(box, containFit(3840, 2160, 600, 400));
    await page.waitForFunction((expected) => {
      const host = document.querySelector('#host').getBoundingClientRect();
      const actual = document.querySelector('.blur-editor__outline').getBoundingClientRect();
      return Math.abs(actual.x - host.x - expected.x) < .1 && Math.abs(actual.y - host.y - expected.y) < .1
        && Math.abs(actual.width - expected.w) < .1 && Math.abs(actual.height - expected.h) < .1;
    }, rect, { timeout: 2000 });
  }],
  ['Escape clears selection first, then exits drawing mode and emits one event', async (page) => {
    await create(page);
    await scope(page, 'Whole lane').focus();
    await page.keyboard.press('Escape');
    assert.equal(await selected(page), null);
    assert.deepEqual(await page.evaluate(() => [window.__ed.active, window.__exits]), [true, 0]);
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.evaluate(() => [window.__ed.active, window.__exits]), [false, 1]);
  }],
  ['arrow keys nudge by 1%, or 5% with Shift', async (page) => {
    const original = await create(page);
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Shift+ArrowDown');
    const [nudged] = await own(page);
    near(nudged.x, original.x + .01);
    near(nudged.y, original.y + .05);
  }],
  ['zero video size renders nothing and destroy removes only the overlay', async (page) => {
    const box = await create(page);
    await page.evaluate(() => window.__setVideo(0, 0));
    assert.ok(!await outline(page).isVisible());
    assert.ok(!await toolbar(page).isVisible());
    await mouse(page, 500, 300, 600, 400);
    assert.deepEqual(await own(page), [box]);
    await page.evaluate(() => window.__ed.destroy());
    assert.equal(await page.locator('#host .blur-editor').count(), 0);
    assert.ok(await page.locator('#video').isVisible());
  }],
  ['no console errors or page errors', async () => {
    assert.deepEqual(errors, []);
  }],
];

const { server, base } = await serve();
let browser, passed = 0;
try {
  browser = await chromium.launch();
  for (const [description, check] of checks) {
    let page;
    try {
      page = await browser.newPage({ viewport: { width: 1200, height: 880 } });
      page.on('pageerror', (error) => errors.push(error.message));
      page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
      const response = await page.goto(`${base}/${fixture.split(path.sep).join('/')}`);
      assert.ok(response.ok());
      await page.waitForFunction(() => window.__ed, null, { timeout: 2000 });
      await check(page);
      const changes = await page.evaluate(() => window.__changes.map((json) => JSON.parse(json)));
      for (const change of changes) assert.deepEqual(change.filter((box) => box.laneId === -2), [other]);
      console.log(`PASS ${description}`);
      passed++;
    } catch (error) {
      console.log(`FAIL ${description}: ${error.stack}`);
    } finally {
      await page?.close();
    }
  }
} finally {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
}
console.log(`${passed}/${checks.length} checks passed`);
process.exitCode = passed === checks.length ? 0 : 1;
