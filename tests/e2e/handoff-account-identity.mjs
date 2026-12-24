import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';
import { blurOn } from './blur-on.mjs';

const dir = await mkdtemp(path.join(os.tmpdir(), 'offview-account-'));
const extension = path.resolve('extension');
const name = 'Tessa Linden', email = 'bridgeqa@example.org';
const article = 'Rows of linden trees by the park. Height: 678.9 m.', mention = 'Ask Linden about them';
const titles = ['Museum Plaza', 'Garden Towers'];
const text = (id, textContent) => ({ id, type: 3, textContent });
const tag = (id, tagName, attributes, ...childNodes) => ({ id, type: 2, tagName, attributes, childNodes });

function recording(indexed) {
  const id = `account-${indexed}`, start = 1780000000000, end = start + (indexed ? 31 * 60000 : 7000);
  const session = { id, startedAt: start, endedAt: end, name: 'Public architecture search' };
  const tabId = 9, chunks = [], steps = [];
  for (const [i, title] of titles.entries()) {
    const url = `https://search.test/places/${i}`, t = start + i * 3000;
    const body = tag(5, 'body', { style: 'margin:40px;font:24px sans-serif' },
      tag(6, 'button', { 'aria-label': `Google Account: ${name} (${email})` }, text(7, 'Account')),
      tag(8, 'span', {}, text(9, name)), tag(10, 'h1', {}, text(11, title)),
      tag(12, 'p', {}, text(13, article)), tag(14, 'div', {}), tag(17, 'p', {}, text(18, mention)));
    const node = { id: 1, type: 0, childNodes: [tag(2, 'html', {}, tag(3, 'head', {}), body)] };
    const events = [
      { type: 4, timestamp: t, data: { href: url, width: 1180, height: 680 } },
      { type: 2, timestamp: t + 4, data: { node, initialOffset: { left: 0, top: 0 } } },
    ];
    if (i) events.push({ type: 3, timestamp: t + 950, data: { source: 0, texts: [], attributes: [], removes: [],
      adds: [{ parentId: 14, nextId: null, node: text(31, `Signed in: ${name}`) }] } });
    events.push({ type: 3, timestamp: i ? end : t + 2750, data: { source: 3, id: 1, x: 0, y: 0 } });
    chunks.push({ sessionId: id, tabId, pageId: `public${i}`, t0: t, t1: events.at(-1).timestamp, events });
    steps.push({ sessionId: id, tabId, kind: 'nav', ts: t, url, verb: 'Opened', target: title });
  }
  return { format: 'afr-session', version: 2, session, tabs: [{ tabId, sessionId: id, title: 'Building search', url: steps[1].url }], steps, chunks };
}

const errors = [], requests = [];
async function download(indexed, file) {
  const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', viewport: { width: 1440, height: 900 },
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    const page = await ctx.newPage();
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(new URL('/library.html', worker.url()).href);
    await blurOn(page);
    const source = await page.evaluate(async dump => {
      const m = await import('/db.js'), db = await m.openDB();
      const { recordingForExport } = await import('/core/studio-sop.js');
      try {
        const id = await m.importDump(db, dump);
        const { replay } = await recordingForExport(db, id, { dbm: m, D: globalThis.ABX.detect });
        return { id, replay };
      } finally { db.close(); }
    }, recording(indexed));
    assert.equal(source.replay, indexed);
    await page.goto(new URL(`/viewer.html?session=${source.id}`, worker.url()).href);
    await page.bringToFront();
    await page.waitForFunction(() => window.__abx?.stage);
    await page.click('#export');
    await page.click('#insExport [data-kind=handoff]');
    const pending = page.waitForEvent('download');
    await page.click('#insExport [data-go]');
    await (await pending).saveAs(file);
  } finally { await ctx.close(); }
}

async function replay(file) {
  const browser = await chromium.launch({ channel: 'chromium', args: ['--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctx = await browser.newContext({ offline: true });
      const url = pathToFileURL(file).href;
      ctx.on('request', r => { if (r.url() !== url) requests.push(r.url()); });
      const page = await ctx.newPage();
      page.on('pageerror', e => errors.push(e.message));
      await page.goto(url);
      await page.waitForSelector('#clock:not(:empty)');
      const frame = page.frameLocator('#page iframe');
      for (const ms of [900, 3600, 5300, 1500]) {
        await page.locator('#seek').evaluate((s, value) => { s.value = value; s.dispatchEvent(new Event('input')); }, ms);
        await frame.locator('h1').filter({ hasText: titles[Number(ms >= 3000)] }).waitFor();
        if (ms === 5300) await frame.getByText('Signed in:').waitFor();
        const body = await frame.locator('body').innerText();
        assert.ok(!body.includes(name) && !body.includes(email) && !body.includes('Linden'));
        assert.ok(body.includes(article) && body.includes('•'));
      }
      await ctx.close();
    }
  } finally { await browser.close(); }
}

try {
  for (const indexed of [false, true]) {
    const file = path.join(dir, `account-${indexed}.html`);
    await download(indexed, file);
    const html = await readFile(file, 'utf8');
    const blocks = [...html.matchAll(/<script type="application\/octet-stream" id="[^"]+">([^<]+)<\/script>/g)]
      .map(([, value]) => gunzipSync(Buffer.from(value, 'base64')).toString());
    assert.equal(blocks.length, 2);
    for (const payload of [html, ...blocks]) assert.ok(!payload.includes(name) && !payload.includes(email) && !payload.includes('Linden'), 'account identity in download');
    const events = JSON.parse(blocks[1]);
    const snapshots = events.filter(e => e.type === 2);
    assert.equal(snapshots.length, 2);
    for (const snapshot of snapshots) assert.ok(JSON.stringify(snapshot).includes(article));
    assert.match(blocks[1], /Signed in: •+/);
    await replay(file);
    console.log(`${indexed ? 'Indexed' : 'Whole'} download: two snapshots, added identity and 8 offline seeks checked.`);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
} finally { await rm(dir, { recursive: true, force: true }); }
