import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { makeLongFixture, START } from '../../perf/long-fixture.mjs';

const root = process.env.ABX_EXTENSION_DIR || fileURLToPath(new URL('../../extension/', import.meta.url));
const out = process.env.ABX_SHOTS;
const dump = makeLongFixture({ tabs: 2, hours: 1 / 60 });
dump.session.name = 'Weekly board review';
dump.session.startedBy = { agent: 'Board assistant', via: 'page' };
dump.steps.push({ kind: 'marker', verb: 'Marker', target: 'Review complete', tabId: 2, ts: START + 42004 });
dump.tabs[1].captureGaps = [{ from: START + 14000, to: START + 21000 }];

async function openRecording(page, fixture) {
  page.setDefaultTimeout(5000);
  await page.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.origin !== 'http://studio.test') return route.abort();
    if (u.pathname === '/test.json') return route.fulfill({ json: fixture() });
    return route.fulfill({ path: path.join(root, u.pathname) });
  });
  await page.goto('http://studio.test/viewer.html?demo=/test.json');
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await page.evaluate(() => document.fonts.ready);
}

const b = await chromium.launch({ channel: 'chromium' });
try {
  for (const [width, height, dpr] of [[1280, 800, 1], [2040, 1220, 1.65]]) {
    const page = await b.newPage({ viewport: { width, height }, deviceScaleFactor: dpr });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let fixture = dump;
    const shot = async name => {
      if (!out) return;
      await mkdir(out, { recursive: true });
      await page.screenshot({ path: path.join(out, `${name}-${width}.png`), animations: 'disabled' });
    };
    await openRecording(page, () => fixture);
    await page.locator('#accounting').waitFor();
    await shot('viewer');
    const sources = page.getByRole('button', { name: /Capture interrupted/i });
    await sources.focus();
    await page.keyboard.press('Enter');
    await page.locator('#accPop').waitFor();
    await shot('sources');
    const dialog = page.getByRole('dialog', { name: 'Recording sources' });
    assert.equal(await dialog.count(), 1, 'interruptions open a named sources dialog');
    assert.equal(await dialog.getByRole('button', { name: 'Close' }).evaluate(e => e === document.activeElement), true);
    const details = await dialog.innerText();
    assert.match(details, /Board assistant/);
    assert.match(details, /Tab 2 · task-2\.example\.invalid/);
    assert.match(details, /0:14.*0:21/);
    await page.keyboard.press('Escape');
    assert.equal(await sources.evaluate(e => e === document.activeElement), true);
    const markers = page.getByText('Agent markers (1)', { exact: true });
    await markers.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Enter');
    assert.match(await page.locator('#time').innerText(), /0:42/);
    assert.equal(await markers.evaluate(e => e === document.activeElement), true);
    await page.locator('#tlView').focus();
    await page.keyboard.press('ArrowLeft');
    assert.doesNotMatch(await page.locator('#time').innerText(), /0:42/);
    await markers.click();
    await shot('markers');
    await page.getByRole('button', { name: /Review complete/ }).first().click();
    assert.match(await page.locator('#time').innerText(), /0:42/);
    assert.equal(await page.locator('.mk.agent-marker').count() > 0, true);
    await page.locator('#tlToggle').click();
    await page.locator('.mk.agent-marker').click();
    assert.match(await page.locator('#time').innerText(), /0:42/);
    await sources.click();
    await dialog.getByRole('button', { name: 'Close' }).click();
    assert.equal(await dialog.isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    console.log(`PASS sources, focus return, marker seek, layout: ${width}x${height} @ ${dpr}`);
    fixture = structuredClone(dump);
    delete fixture.session.startedBy;
    delete fixture.tabs[1].captureGaps;
    fixture.steps = fixture.steps.filter(s => s.kind !== 'marker');
    await page.reload();
    // with nothing wrong, Recording sources leaves the header for the command menu
    assert.equal(await page.getByRole('button', { name: 'Recording sources' }).count(), 0);
    await page.keyboard.press('Control+k');
    await page.keyboard.type('Recording sources');
    await page.keyboard.press('Enter');
    assert.match(await dialog.innerText(), /starter not identified/);
    assert.match(await dialog.innerText(), /Older recordings may not track interruptions/);
    assert.equal(await markers.isVisible(), false);
    assert.deepEqual(errors, []);
    await page.close();
  }

  const dense = structuredClone(dump);
  const learnedName = 'Cassia Evergreen';
  const longLabel = `Review ${'UninterruptedRecordingSourceName'.repeat(5)}`;
  const tiedAt = START + 42004;
  const marker = (target, agent) => ({ kind: 'marker', verb: 'Marker', target, tabId: 2, ts: tiedAt, agent });
  dense.steps.find(s => s.kind === 'marker').agent = learnedName;
  const click = (target, ts) => ({ kind: 'click', verb: 'Clicked', target, tabId: 2, ts });
  dense.steps.push(marker('Second tied marker'), marker(longLabel),
    click('Click at the same time', tiedAt), click('Click after the markers', tiedAt + 100));
  const cases = [
    ['keyboard chooses the first tied marker exactly', async ({ page, summary, assertSelected }) => {
      await summary.focus();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      await assertSelected('Review complete');
    }],
    ['pointer chooses a different tied marker before the next click', async ({ summary, button, assertSelected }) => {
      await summary.click();
      await button('Second tied marker').click();
      await assertSelected('Second tied marker');
    }],
    ...['Space', 'Enter'].map(key => [`privacy refresh keeps marker focus and ${key} selects`, async ({ page, summary, button, assertSelected }) => {
      await summary.click();
      const target = button('Review complete');
      assert.match(await target.innerText(), /Cassia Evergreen/);
      await target.focus();
      await page.evaluate(name => window.__abx.knownNames.add(name), learnedName);
      await page.waitForFunction(name => {
        const target = [...document.querySelectorAll('#markerJump button')].find(node => node.textContent.includes('Review complete'));
        return target?.querySelector('.abx-redact') && !target.textContent.includes(name);
      }, learnedName);
      assert.equal(await target.evaluate(el => el === document.activeElement), true, 'focus stays on the same marker after real viewer redaction refresh');
      await page.keyboard.press(key);
      await assertSelected('Review complete');
    }]),
    ['long marker label leaves its timestamp on one line at 1280×720', async ({ summary, button }) => {
      await summary.click();
      const time = button(longLabel).locator('time');
      const measured = await time.evaluate(el => {
        const range = new Range();
        range.selectNodeContents(el);
        return { text: el.textContent, lines: new Set([...range.getClientRects()].map(r => r.top)).size };
      });
      assert.deepEqual(measured, { text: '0:42', lines: 1 }, 'the timestamp is readable alongside the wrapping label');
    }],
  ];
  const failures = [];
  for (const [name, run] of cases) {
    const page = await b.newPage({ viewport: { width: 1280, height: 720 } });
    try {
      await openRecording(page, () => dense);
      await page.click('#blur'); // Studio starts with blur off
      const summary = page.getByText('Agent markers (3)', { exact: true });
      const button = label => page.locator('#markerJump').getByRole('button', { name: label, exact: false });
      const assertSelected = async (label) => {
        const selected = await page.evaluate(label => {
          const { model, T, playing, tl } = window.__abx;
          const expectedIndex = model.steps.findIndex(s => s.kind === 'marker' && s.target === label);
          return {
            time: T - model.start,
            playheadTime: tl.T - model.start,
            expectedTime: model.steps[expectedIndex].ts - model.start,
            playing,
            log: [...document.querySelectorAll('#log li.cur')].map(el => Number(el.dataset.i)),
            timeline: [...document.querySelectorAll('#tlLanes .mk.cur')].map(el => Number(el.dataset.i)),
            expectedIndex,
          };
        }, label);
        assert.deepEqual(selected, {
          time: tiedAt - START, playheadTime: tiedAt - START, expectedTime: tiedAt - START, playing: false,
          log: [selected.expectedIndex], timeline: [selected.expectedIndex], expectedIndex: selected.expectedIndex,
        });
      };
      await run({ page, summary, button, assertSelected });
      console.log(`PASS ${name}`);
    } catch (error) {
      failures.push(name);
      console.error(`FAIL ${name}\n${error.stack}`);
    } finally {
      await page.close();
    }
  }
  assert.deepEqual(failures, [], 'marker regressions');
} finally { await b.close(); }
