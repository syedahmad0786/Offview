import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { longReview, planted, skyErrors } from '../problem-fixture.mjs';
import { traceFixture } from '../trace-fixture.mjs';
import { launch, openViewer, serve } from './export-lib.mjs';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'offview-problems-'));
const session = path.join(tmp, 'session.json'), out = process.argv[2];
if (out) await mkdir(out, { recursive: true });
const { server, base } = await serve(session);
const { ctx, profile } = await launch();
const errors = [];
try {
  await writeFile(session, JSON.stringify(longReview()));
  const page = await openViewer(ctx, base, errors);
  await page.setViewportSize({ width: 1512, height: 960 });
  const pane = page.locator('#insTrace');
  const next = pane.getByRole('button', { name: 'Next problem' });
  const markers = page.locator('#tlLanes [data-problem]');
  const list = pane.locator('[data-problem]');
  const at = () => page.evaluate(() => window.__abx.T - window.__abx.model.start);
  const snap = async name => {
    if (!out) return;
    await page.mouse.move(42, 702);
    await page.waitForFunction(() => performance.now() - (window.__abx.stage.cutAt || 0) > 350);
    await page.screenshot({ path: path.join(out, name + '.png') });
  };
  const open = async dump => {
    await writeFile(session, JSON.stringify(dump));
    await page.reload();
    await page.waitForFunction(() => window.__abx?.trace && !document.body.classList.contains('loading-tabs'));
  };
  const count = async () => page.evaluate(() => {
    const { model, trace } = window.__abx;
    return trace.flags.map(p => [p.kind, p.ts - model.start]);
  });
  assert.deepEqual(await count(), planted);
  assert.equal(await markers.count(), planted.length);
  await page.click('.tl-lab.problem-row');
  assert.equal(await list.count(), planted.length);
  assert.match(await pane.locator('.tr-totals').innerText(), /Refused 2/);
  const started = Date.now();
  for (const [i, [, ms]] of planted.entries()) {
    await next.click();
    assert.equal(await at(), ms);
    assert.equal(await list.nth(i).getAttribute('aria-current'), 'time');
    assert.match(await markers.nth(i).getAttribute('title'), / · /);
    assert.ok((await list.nth(i).locator('small').innerText()).length > 10);
    if (i === 0) await snap('Problems');
  }
  await next.click();
  assert.equal(await at(), planted[0][1]);
  console.log(`Long run: only ${planted.length} planted problems, all clock seeks and wrap in ${Date.now() - started} ms.`);
  await page.click('#insTabSteps');
  await markers.nth(2).click();
  assert.equal(await at(), 57000);
  assert.ok(await pane.isVisible());
  await pane.locator('summary').first().click();
  assert.match(await pane.innerText(), /3 identical steps[\s\S]+30s between/);
  await snap('Rules');
  await pane.locator('summary').first().click();
  await page.evaluate(() => window.__abx.tl.zoom(6));
  await list.last().click();
  assert.equal(await at(), planted.at(-1)[1]);
  assert.ok(await page.evaluate(() => {
    const { T, tl } = window.__abx;
    return tl.v0 <= T && tl.v1 >= T && !window.__abx.playing;
  }));
  for (const width of [1440, 1280, 1024]) {
    await page.setViewportSize({ width, height: 840 });
    assert.ok(await pane.evaluate(p => p.scrollWidth <= p.clientWidth && [...p.querySelectorAll('.tr-body, .steps-head, .tr-problem-head')].every(el => el.scrollWidth <= el.clientWidth)));
  }
  await page.setViewportSize({ width: 1512, height: 960 });
  await open(skyErrors());
  const sky = await count();
  assert.deepEqual(sky.filter(p => p[0] === 'error'), [['error', 13238], ['error', 102578]]);
  for (const [i, [kind, ms]] of sky.entries()) {
    if (kind !== 'error') continue;
    await markers.nth(i).click();
    assert.equal(await at(), ms);
    assert.match(await list.nth(i).innerText(), ms < 20000 ? /Venus/ : /Mars/);
    await page.waitForFunction(() => document.querySelector('.aside-page')?.innerText.includes('Error'));
    await snap(ms < 20000 ? 'Venus' : 'Mars');
  }
  console.log('Sky Atlas clock reconstruction: both errors and two gaps', sky);
  const dense = traceFixture(true);
  for (const m of dense.steps.filter(s => s.intent === 'action')) {
    m.text = 'Error';
    delete m.trace;
  }
  await open(dense);
  assert.equal((await count()).length, 199);
  assert.ok(await markers.count() < 199);
  assert.ok(await markers.evaluateAll(items => items.every((el, i) => !i || el.getBoundingClientRect().left >= items[i - 1].getBoundingClientRect().right)));
  await markers.last().click();
  assert.ok(await at() >= 195000);
  assert.equal(await list.count(), 199);
  await open(traceFixture(true));
  assert.equal(await markers.count(), 0);
  await page.click('#insTabTrace');
  await pane.locator('[data-view="problems"]').click();
  assert.ok(await next.isDisabled());
  assert.match(await pane.innerText(), /No problems matched/);
  const pii = longReview();
  pii.steps.find(m => m.intent === 'question').text = 'Ask pat@example.org?';
  await open(pii);
  await page.click('#blur'); // Studio starts with blur off
  await page.click('.tl-lab.problem-row');
  assert.doesNotMatch(await pane.innerHTML(), /pat@example/);
  await page.click('#blur');
  assert.match(await pane.innerText(), /pat@example/);
  await page.click('#blur');
  assert.doesNotMatch(await pane.innerHTML(), /pat@example/);
  pii.session.chatHidden = true;
  await open(pii);
  assert.equal(await markers.count(), 0);
  await page.click('#insTabTrace');
  assert.match(await pane.innerText(), /Conversation text is hidden/);
  assert.doesNotMatch(await pane.innerHTML(), /pat@example|data-problem/);
  assert.deepEqual(errors, []);
  console.log('Three viewport widths, zoom, dense packing, clean control, blur and hidden text passed.');
} finally {
  await ctx.close();
  server.close();
  await rm(profile, { recursive: true, force: true });
  await rm(tmp, { recursive: true, force: true });
}
