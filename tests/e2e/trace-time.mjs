import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { asideTime, codingTime, helperTime } from '../time-fixture.mjs';
import { traceFixture } from '../trace-fixture.mjs';
import { launch, openViewer, serve } from './export-lib.mjs';

const temp = await mkdtemp(path.join(os.tmpdir(), 'offview-clock-'));
const session = path.join(temp, 'session.json');
const { server, base } = await serve(session);
const { ctx, profile } = await launch();
const errors = [];
try {
  await writeFile(session, JSON.stringify(asideTime()));
  const page = await openViewer(ctx, base, errors);
  const panel = page.locator('#insTrace');
  const view = name => panel.locator(`[data-view="${name}"]`).click();
  const open = async dump => {
    await writeFile(session, JSON.stringify(dump));
    await page.reload();
    await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    await page.click('#insTabTrace');
  };
  const fit = async () => {
    assert.deepEqual(await panel.evaluate(el => [el, ...el.querySelectorAll('.tr-body, .tr-foot, .tr-meter, .tr-step')]
      .filter(e => e.scrollWidth > e.clientWidth + 1).map(e => e.className)), []);
  };
  const snap = async name => {
    if (!process.argv[2]) return;
    await mkdir(process.argv[2], { recursive: true });
    await page.mouse.move(31, 588);
    await page.waitForTimeout(400);
    await (name === 'Narrow' ? panel : page).screenshot({ path: path.resolve(process.argv[2], `${name}.png`) });
  };
  await page.setViewportSize({ width: 1512, height: 960 });
  await page.click('#insTabTrace');
  await panel.locator('[data-step="5"]').click();
  assert.equal(await panel.locator('.tr-measure').count(), 9);
  assert.match(await panel.innerText(), /700 ms span · 832 ms response · gpt-6\.2-sol/);
  assert.doesNotMatch(await panel.innerText(), /\$|0 tokens/);
  await fit();
  await snap('Aside');
  const clock = panel.locator('[data-view=usage]');
  await clock.focus();
  await page.keyboard.press('Enter');
  assert.equal(await clock.getAttribute('aria-pressed'), 'true');
  assert.match(await panel.innerText(), /Where the time went[\s\S]*18 s[\s\S]*No token counts logged[\s\S]*By step group[\s\S]*By tool/);
  assert.match(await panel.innerText(), /Cost unavailable\./);
  await fit();
  await snap('Aside-time');
  await panel.locator('.tr-meter').filter({ hasText: 'web_search' }).click();
  assert.equal(await page.evaluate(() => window.__abx.T - window.__abx.model.start), 5300);
  await open(codingTime());
  for (const [width, height] of [[1512, 960], [1280, 800], [1024, 800]]) {
    await page.setViewportSize({ width, height });
    await view('activity');
    assert.equal(await panel.locator('.tr-measure').count(), 6);
    assert.match(await panel.innerText(), /1.4 s tool · 410 tokens · Shared response · sample-4/);
    assert.match(await panel.innerText(), /3 s after Stop · 83 tokens/);
    await fit();
    await view('usage');
    assert.match(await panel.innerText(), /1,469[\s\S]*\$0\.00357[\s\S]*Steps 2–4[\s\S]*1,140 tokens/);
    assert.doesNotMatch(await panel.innerText(), /Cost unavailable/);
    assert.equal(await panel.locator('.tr-meter').filter({ hasText: 'Between steps' }).count(), 2);
    await fit();
    if (width === 1024) await snap('Narrow');
  }
  await view('map');
  await panel.locator('.tr-branch summary').nth(1).click();
  await panel.locator('.tr-branch[open] .tr-measure').first().waitFor();
  assert.equal(await panel.locator('.tr-measure').count(), 3);
  await open(await helperTime(temp, 'claude'));
  await view('usage');
  const agents = panel.locator('[data-agent-filter]');
  assert.match(await panel.innerText(), /2,200[\s\S]*\$0.06[\s\S]*By agent[\s\S]*Subagent 2[\s\S]*1,200 tokens/);
  await agents.selectOption('3');
  assert.match(await panel.innerText(), /300 ms[\s\S]*Subagent 2[\s\S]*1,200[\s\S]*reader-2/);
  assert.doesNotMatch(await panel.innerText(), /\$|2,200|reader-1/);
  assert.match(await panel.innerText(), /Cost unavailable\./);
  await fit();
  await agents.selectOption('0');
  await view('map');
  assert.match(await panel.locator('.tr-tree').innerText(), /400 tokens[\s\S]*600 tokens[\s\S]*1,200 tokens/);
  await open(traceFixture(true));
  await view('usage');
  assert.equal(await panel.locator('.tr-breakdown section').first().locator('button').count(), 17);
  await panel.locator('.tr-breakdown section').first().locator('button').last().click();
  assert.equal(await page.evaluate(() => window.__abx.T - window.__abx.model.start), 192000);
  const hidden = codingTime();
  hidden.session.chatHidden = true;
  await open(hidden);
  assert.equal(await panel.locator('.tr-measure,.tr-breakdown,.tr-foot').count(), 0);
  assert.doesNotMatch(await panel.innerText(), /sample-4|1,469|tokens/);
  const tail = await page.evaluate(async () => {
    const { recordCoding } = await import('./agent/coding-record.js');
    const { setConsent } = await import('./agent/consent.js');
    const log = 'a'.repeat(24), target = { kind: 'codex', log };
    const now = Date.now(), to = now - 4000;
    const session = { id: 'demo', startedAt: to - 3000, endedAt: to, startedBy: { via: 'native' } };
    const writes = [], requests = [];
    const write = async ({ rows }) => { writes.push(rows.map(r => r.trace?.usage?.tokens)); return { ok: true, added: rows.length }; };
    const stop = { role: 'agent', task: 1, at: to, kind: 'trace', text: 'Stop recording', trace: { usage: { boundary: 'stop', tokens: 23 } } };
    const result = { role: 'agent', task: 1, kind: 'result', text: 'Done' };
    const bridge = { connected: () => true, asideRequest: async request => {
      requests.push([request.usage, request.code]);
      const final = requests.length === 1 ? { ...result, at: request.tailTo - 2 } :
        { ...result, at: now - 1000, trace: { usage: { tokens: 37 } } };
      return { log, ok: true, done: true, messages: [stop, { ...stop, at: to + 2 }, { ...stop, text: 'Not the control' }, final] };
    } };
    await setConsent({ enabled: true, codexChat: true });
    const early = await recordCoding(session, bridge, write, target, true);
    const done = await recordCoding(session, bridge, write, target, true);
    await setConsent({ codexChat: false });
    await recordCoding(session, bridge, write, target, true);
    return { requests, writes, pending: early.pending, added: done.added };
  });
  assert.deepEqual(tail, { requests: [[true, false], [true, false]], writes: [[23, 37]], pending: true, added: 2 });
  assert.deepEqual(errors, []);
  console.log('Aside SQLite timing, counted and shared responses, delayed reply, 3 viewport widths, keyboard, Map, grouped seeks and hidden chat passed.');
} finally {
  await ctx.close();
  server.close();
  await rm(profile, { recursive: true, force: true });
  await rm(temp, { recursive: true, force: true });
}
