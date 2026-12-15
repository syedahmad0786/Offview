import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sourceTime } from '../extension/core/edit-list.js';
import { scenePlanOf } from '../extension/core/walkthrough-plan.js';
import { pageWindows } from '../extension/handoff/pages.js';
import { reloadWindow, validLanding } from '../extension/media/page-time.js';

const start = 1797323073700;
const a = 'https://ledger.test/customers', b = 'https://ledger.test/orders', c = 'https://stock.test/count';
const step = (t, url, kind = 'nav') => ({ ts: start + t, tabId: 7, kind, url });
const documentAt = (at, url) => [
  { type: 4, timestamp: start + at - 1, data: { href: url } },
  { type: 2, timestamp: start + at },
];
const events = [...documentAt(4, a), ...documentAt(5896, b), ...documentAt(14382, c)];
const steps = [step(5852, a, 'click'), step(5861, b), step(13958, b, 'click'), step(13966, c), step(15321, c, 'click')];
const tab = { tabId: 7, firstUrl: a, navs: steps, events, clicks: [{ ts: start + 5852 }, { ts: start + 13958 }] };
const range = { from: start, to: start + 17958 };
const tile = { tab, pages: pageWindows(tab, steps, range.to, () => false, true) };
const before = { tabId: 7, t: start + 5852, url: a };

for (const fps of [15, 30]) test(`Plain ${fps} fps preserves a single tab clock and clicks across document and site changes`, () => {
  const model = { tabs: [tab], steps };
  const plan = scenePlanOf(model, { presentation: 'plain', range, fps });
  assert.equal(plan.frames, Math.ceil(17958 * fps / 1000));
  assert.equal(plan.skippedMs, 0);
  assert.equal(plan.scenes.length, 1);
  const [clip] = plan.scenes[0].spans;
  const shown = Array.from({ length: plan.frames }, (_, k) => sourceTime(clip, k, fps));
  assert.ok(shown.every((t, k) => t < range.to && t > (shown[k - 1] ?? start - 1)));
  for (const s of steps.filter(s => s.kind === 'click')) assert.equal(shown[Math.floor((s.ts - start) * fps / 1000)], s.ts);
  for (const [i, page] of tile.pages.entries()) {
    if (!i) continue;
    const frame = shown.findIndex(t => t >= page.since);
    const prior = { ...before, t: shown[frame - 1], url: i === 1 ? a : b };
    const landed = shown.findIndex(t => t >= page.ts);
    assert.ok(landed > frame);
    for (let j = frame; j < landed; j++) {
      const loading = reloadWindow(tile, prior, shown[j], { steps, session: {} }, {});
      assert.equal(loading.url, i === 1 ? b : c);
      assert.equal(validLanding(tab, prior, loading, shown[j]), false);
      assert.equal(validLanding(tab, prior, loading, shown[landed]), true);
    }
    assert.equal(reloadWindow(tile, prior, shown[landed], { steps, session: {} }, {}), null);
  }
});

test('a navigation hold cannot cover an action, an excluded endpoint or a different document', () => {
  const window = (list, settings = {}, captured = {}) =>
    reloadWindow(tile, before, start + 5867, { steps: list, session: { settings: captured } }, settings);
  const page = window(steps);
  assert.equal(page.url, b);
  for (const kind of ['click', 'type', 'key', 'select', 'scroll', 'toggle', 'nav', 'spa', 'excluded']) {
    assert.equal(window([...steps, step(5870, b, kind)].sort((a, b) => a.ts - b.ts)), null);
  }
  assert.equal(window([{ ...steps[1], urlPartial: true }]), null);
  assert.equal(window([step(5861, c)]), null);
  for (const url of [a, b]) {
    const settings = { exclusions: [url.slice(8)] };
    assert.equal(window(steps, settings), null);
    assert.equal(window(steps, {}, settings), null);
  }
  const gap = [{ t0: start + 5880, t1: start + 5888 }];
  for (const extra of [{ clicks: [step(5878, b, 'click')] }, { navs: [...steps, step(5891, c)] },
    { failed: gap }, { life: gap }, { closedAt: start + 5890 }]) {
    assert.equal(validLanding({ ...tab, ...extra }, before, page, start + 5933), false);
  }
});
