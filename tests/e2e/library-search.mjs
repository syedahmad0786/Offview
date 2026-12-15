import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { traceFixture } from '../trace-fixture.mjs';

const root = fileURLToPath(new URL('../../extension/', import.meta.url));
const photos = process.argv[2] && !process.argv[2].startsWith('--') ? path.resolve(process.argv[2]) : null;
if (photos) await mkdir(photos, { recursive: true });
const profile = await mkdtemp(path.join(os.tmpdir(), 'offview-find-'));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, viewport: { width: 1280, height: 800 },
  args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`],
});
const errors = [];
const watch = page => page.on('pageerror', e => errors.push(e.message));
ctx.on('page', watch);
await ctx.route(/^https?:/, r => { errors.push('External request'); return r.abort(); });

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const control = await ctx.newPage();
  await control.goto(origin + 'settings.html');
  const seed = (from, to) => control.evaluate(async ({ from, to, sample }) => {
    const { openDB, importDump, get, put } = await import('/db.js');
    await import('/shared/detect.js');
    const db = await openDB();
    const titles = ['Check the Mars tables', 'Review the source file', 'Verify the release build',
      'Compare the planet charts', 'Rebuild the lookup table', 'Prepare the research brief', 'Audit session notes'];
    localStorage.setItem('abx.welcome', 'dismissed');
    for (let i = from; i < to; i++) {
      const d = structuredClone(sample);
      const delta = Date.UTC(2026, 11, 12, 7, 30) - d.session.startedAt - i * 4500000;
      const id = 'survey-' + i;
      Object.assign(d.session, { id, name: titles[i] || `Observatory log ${i}`, startedAt: d.session.startedAt + delta, endedAt: d.session.endedAt + delta });
      for (const s of d.steps) s.ts += delta;
      for (const c of d.chunks) {
        c.t0 += delta;
        c.t1 += delta;
        for (const e of c.events) e.timestamp += delta;
      }
      const row = intent => d.steps.find(s => s.intent === intent);
      if (i === 0 || i === 3) {
        const url = 'https://meridian.example/observations/mars?hidden=NeverIndexThis';
        d.tabs[1].url = url;
        d.chunks[1].events[0].data.href = url;
        for (const s of d.steps.filter(s => s.tabId === 42)) s.url = url;
      }
      if (i === 0) {
        row('instruction').text = 'Compare the latest Meridian charts with the atlas.';
        row('plan').text = 'I’ll use the Meridian catalog as the reference.';
        row('action').text = 'Used Meridian guide skill';
        row('action').trace.skill = 'Meridian guide';
      }
      if ([1, 4, 6].includes(i)) row('trace').trace.sources[0].value = 'maps/meridian.csv';
      if ([2, 4, 6].includes(i)) row('command').text = 'npm run align-orbits -- --catalog meridian';
      if (i === 3) d.steps = d.steps.filter(s => s.kind !== 'chat');
      if (i === 4) {
        d.tabs = []; d.chunks = [];
        d.steps = d.steps.filter(s => s.kind === 'chat').map(s => ({ ...s, src: 'codex', agent: 'codex' }));
        for (const file of ['weekday.mjs', 'overnight.mjs']) d.steps.push({
          sessionId: id, tabId: 0, ts: d.session.startedAt + 10300, kind: 'chat', src: 'codex', task: 1,
          intent: 'action', role: 'agent', text: 'Changed a file',
          change: { op: 'add', file, hunks: [{ lines: [`+export const ${file.split('.')[0]} = 42;`] }] },
        });
      }
      if (i === 5) {
        d.session.name += ' · Hushword';
        row('plan').text = 'Review **Fablecroft** next. Compare Fable**croft**.';
        row('command').text = 'printf catalog-proof Hushword Fablecroft Tireshire lizzy@example.net';
        const person = d.chunks[0].events[1].data.node.childNodes[1].childNodes[1].childNodes[0];
        person.attributes['data-name'] = 'Fablecroft';
        person.childNodes[0].textContent = 'Fablecroft';
      }
      if (i === 6) d.session.chatHidden = true;
      await importDump(db, d);
      if (i === 3) {
        const old = await get(db, 'sessions', id);
        delete old.sourceRevision; delete old.indexedReplay;
        await put(db, 'sessions', old);
      }
      if (i === 5) {
        const session = await get(db, 'sessions', id);
        const { newTypedKey, typedHashes } = globalThis.ABX.detect;
        const key = newTypedKey();
        session.typed = { v: 1, h: typedHashes(key, 'Tireshire') };
        db.transaction('abxEchoKeys', 'readwrite').objectStore('abxEchoKeys').put(key, id);
        await put(db, 'sessions', session);
      }
    }
    db.close();
  }, { from, to, sample: traceFixture() });
  const settings = terms => control.evaluate(terms => chrome.storage.local.set({
    abxSettings: { blur: { terms }, replayOffline: true },
  }), terms);
  await settings(['Hushword']);
  await seed(0, 50);
  const page = await ctx.newPage();
  const open = async () => {
    await page.goto(origin + 'library.html');
    await page.waitForSelector('.sc-link');
    await page.bringToFront();
  };
  const shot = async name => {
    if (!photos) return;
    await page.mouse.move(0, 0);
    await page.evaluate(async () => Promise.allSettled(document.getAnimations().map(a => a.finished)));
    await page.screenshot({ path: path.join(photos, name + '.png') });
  };
  const type = async value => page.evaluate(value => new Promise(resolve => {
    const box = document.querySelector('#content'), field = document.querySelector('#q');
    const previous = box.querySelector('.lb-status');
    const start = performance.now();
    let first;
    const observer = new MutationObserver(() => {
      const status = box.querySelector('.lb-status');
      if (status !== previous && box.querySelector('.lb-result')) first ??= Math.round(performance.now() - start);
      if (status && status !== previous && box.getAttribute('aria-busy') === 'false') {
        observer.disconnect();
        box.getBoundingClientRect();
        resolve({ first, ms: Math.round(performance.now() - start), status: status.textContent });
      }
    });
    observer.observe(box, { childList: true, subtree: true, attributes: true });
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }), value);
  const expected = async (value, matches) => {
    const { first, ms, status } = await type(value);
    console.log(value, ms + ' ms', status, first == null ? '' : `first result ${first} ms`);
    assert.doesNotMatch(status, /Could not/);
    assert.deepEqual(await page.locator('.lb-result').evaluateAll(cards => cards.map(c => c.dataset.id)), matches.map(i => `survey-${i}`));
    return ms;
  };
  const checkSeek = async (i, ms, pane, tab) => {
    const link = page.locator(`.lb-result[data-id="survey-${i}"] .lb-moment`).first();
    assert.doesNotMatch(await link.getAttribute('href'), /meridian|align-orbits/i);
    const [viewer] = await Promise.all([ctx.waitForEvent('page'), link.click({ modifiers: ['ControlOrMeta'] })]);
    await viewer.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    const actual = await viewer.evaluate(() => {
      const { sessionId, T, model, stage, chat } = window.__abx;
      return { id: sessionId, ms: T - model.start, pinned: stage.pinned, tab: stage.mainId, chat: chat.isOpen, pane: document.querySelector('#inspector').dataset.tab };
    });
    console.log('opened', actual);
    assert.equal(actual.id, `survey-${i}`);
    assert.equal(actual.ms, ms);
    if (tab) {
      assert.equal(actual.tab, tab);
      assert.equal(actual.pinned, tab);
      await viewer.waitForFunction(tab => {
        const doc = window.__abx.stage.tileFor(tab).r?.iframe?.contentDocument;
        return doc?.querySelector('h1')?.textContent === 'Mars' && doc.querySelector('button')?.textContent === 'Show moons';
      }, tab);
    }
    if (pane === 'chat') assert.ok(actual.chat);
    if (pane === 'trace') assert.equal(actual.pane, 'trace');
    if (photos && i < 3) await viewer.screenshot({ path: path.join(photos, ['Studio.png', 'Trace.png', 'Command.png'][i]) });
    await viewer.close();
    await page.bringToFront();
  };
  const bench = async total => {
    const times = [];
    for (let i = 0; i < 5; i++) for (const word of ['meridian.example', 'maps/meridian.csv', 'npm run align-orbits', 'nonexistent search']) times.push((await type(word)).ms);
    times.sort((a, b) => a - b);
    const stats = await control.evaluate(async () => {
      const { openDB, listSessions } = await import('/db.js');
      const { indexRecording, findRecording } = await import('/core/library-index.js');
      const { matchingMoments } = await import('/core/library-search.js');
      const db = await openDB();
      const settings = globalThis.ABX.privacy.withDefaults((await chrome.storage.local.get('abxSettings')).abxSettings);
      const rows = await listSessions(db);
      const docs = [];
      let moments = 0;
      for (const row of rows) {
        const entry = await indexRecording(db, row, settings);
        await findRecording(db, row, entry, ['moons']);
        docs.push([row.id, entry]);
        moments += entry.doc.moments.length;
      }
      db.close();
      const queries = [['meridian.example'], ['maps/meridian.csv'], ['npm', 'run', 'align-orbits'], ['no-such-thing']];
      const samples = [];
      for (let i = 0; i < 100; i++) {
        const start = performance.now();
        for (const [, entry] of docs) matchingMoments(entry.doc, queries[i % queries.length]);
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      return { recordings: rows.length, moments, bytes: new TextEncoder().encode(JSON.stringify(docs)).length, scanMedianMs: samples[49], scanP95Ms: samples[94] };
    });
    assert.equal(stats.recordings, total);
    console.log('bench', { ...stats, inputMedianMs: times[9], inputP95Ms: times[18] });
  };
  await open();
  await page.keyboard.press('/');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'q');
  await expected('meridian.example', [0, 3]);
  await checkSeek(0, 9600, null, 42);
  await checkSeek(3, 8000, null, 42);
  await expected('maps/meridian.csv', [1, 4]);
  await checkSeek(1, 500, 'trace');
  await checkSeek(4, 500, 'trace');
  await expected('npm run align-orbits', [2, 4]);
  await checkSeek(2, 15100, 'chat');
  await checkSeek(4, 15100, 'chat');
  for (const file of ['weekday.mjs', 'overnight.mjs']) {
    await expected(file, [4]);
    const link = page.locator('.lb-moment');
    assert.ok(!(await link.getAttribute('href')).includes(file));
    const [viewer] = await Promise.all([ctx.waitForEvent('page'), link.click({ modifiers: ['ControlOrMeta'] })]);
    await viewer.bringToFront();
    await viewer.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    assert.equal(await viewer.evaluate(() => window.__abx.T - window.__abx.model.start), 10300);
    assert.equal(await viewer.innerText('.code-top strong'), file);
    assert.equal(await viewer.innerText('#insTrace [data-change][aria-current] b'), file);
    assert.ok((await viewer.innerText('.code-view')).includes(`export const ${file.split('.')[0]} = 42;`));
    if (file === 'overnight.mjs') {
      await viewer.click('#codeMask');
      await page.waitForSelector('.lb-empty');
      await viewer.getByRole('button', { name: 'Show code' }).click();
      await page.waitForSelector('.lb-moment');
    }
    await viewer.close();
    await page.bringToFront();
  }
  await expected('export const', []);
  if (process.argv.includes('--bench')) await bench(50);
  await expected('meridian', [0, 1, 2, 3, 4]);
  await page.locator('.lb-more').first().click();
  await shot('Results');
  for (const width of [1920, 1024, 800, 480, 360]) {
    await page.setViewportSize({ width, height: width === 1920 ? 1080 : 800 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `width ${width}`);
    if (width === 480) await shot('Narrow');
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const word of ['Hushword', 'Fablecroft', 'Tireshire', 'lizzy@example.net', 'NeverIndexThis', 'source conventions']) await expected(word, []);
  await expected('review next', [5]);
  assert.equal(await page.locator('.lb-snippet').innerText(), 'Review ••• next. Compare •••.');
  await expected('catalog-proof', [5]);
  assert.doesNotMatch(await page.locator('#content').innerHTML(), /Hushword|Fablecroft|Tireshire|lizzy/);
  await shot('Masked');
  await expected('align-orbits', [2, 4]);
  await settings(['Hushword', 'align-orbits']);
  await page.waitForSelector('.lb-empty');
  await expected('meridian.csv', [1, 4]);
  const hide = hidden => control.evaluate(hidden => chrome.runtime.sendMessage({ cmd: 'session.chatHidden', id: 'survey-1', hidden }), hidden);
  await hide(true);
  await page.waitForFunction(() => document.querySelector('.lb-status')?.textContent === '1 recording · 1 moment');
  assert.equal(await page.locator('.lb-result').getAttribute('data-id'), 'survey-4');
  await hide(false);
  await page.waitForFunction(() => document.querySelectorAll('.lb-result').length === 2);
  await settings(['Hushword']);
  await expected('Show moons', Array.from({ length: 26 }, (_, i) => i).filter(i => i !== 4));
  await page.click('.lb-next');
  assert.equal(await page.locator('.lb-result').count(), 49);
  await page.focus('#q');
  await page.keyboard.press('ArrowDown');
  assert.ok(await page.evaluate(() => document.activeElement.matches('.lb-moment')));
  await page.keyboard.press('Escape');
  await page.waitForSelector('.lb-grid');
  await page.fill('#q', 'meridian guide');
  await page.waitForSelector('.lb-moment[data-kind="skill"]');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  assert.equal(await page.evaluate(() => window.__abx.T - window.__abx.model.start), 500);
  if (process.argv.includes('--bench')) {
    await seed(50, 500);
    await open();
    await expected('meridian.example', [0, 3]);
    await expected('maps/meridian.csv', [1, 4]);
    await expected('npm run align-orbits', [2, 4]);
    await bench(500);
  }
  assert.deepEqual(errors, []);
} finally {
  await ctx.close();
  await rm(profile, { recursive: true, force: true });
}
