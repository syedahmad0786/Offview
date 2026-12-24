import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';
import { traceFixture } from '../trace-fixture.mjs';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'offview-navigation-'));
const out = process.argv[2] ? path.resolve(process.argv[2]) : tmp;
const file = path.join(out, 'Atlas.html');
const viewport = { width: 1440, height: 900 };
const errors = [], requests = [];

function recording() {
  const dump = traceFixture();
  if (process.env.OFFVIEW_LONG) dump.session.endedAt += 31 * 60000;
  dump.session.blurNodes = [];
  for (const first of [...dump.chunks]) {
    const next = structuredClone(first);
    first.events.pop();
    first.t1 = first.events.at(-1).timestamp;
    next.pageId += '-details';
    next.t0 = first.t1 + 1500;
    const [meta, snapshot, , edit, end] = next.events;
    next.t1 = end.timestamp = dump.session.endedAt;
    meta.data.href += '/details';
    meta.timestamp = next.t0;
    snapshot.timestamp = next.t0 + 1;
    edit.timestamp = next.t0 + 500;
    edit.data.texts[0].value = 'Back to overview';
    const [head, body] = snapshot.data.node.childNodes[1].childNodes;
    head.childNodes.push({ id: body.id, type: 2, tagName: 'title', attributes: {},
      childNodes: [{ id: 40, type: 3, textContent: 'omit-title' }] });
    body.id = 41;
    body.childNodes[1].childNodes[0].textContent += ' details';
    head.childNodes.push({ id: 60, type: 2, tagName: 'style', attributes: {}, childNodes: [
      { id: 61, type: 3, isStyle: true, textContent: `
        .omit-loading header { visibility:hidden }
        .omit-shade { position:fixed; inset:0; z-index:1; background:#888; transition:opacity .3s }
        @scope (.omit-ready) { header:not(.omit-open) .omit-shade { opacity:0; background-image:url(omit-resource) } }
        @scope ([data-omit]) { header { display:none } }` },
    ] });
    body.attributes.class = 'omit-loading';
    body.childNodes.push({ id: 62, type: 2, tagName: 'header', attributes: {}, childNodes: [
      { id: 63, type: 2, tagName: 'div', attributes: { class: 'omit-shade' }, childNodes: [] },
    ] });
    const changeClass = (ms, id, value) => ({ type: 3, timestamp: snapshot.timestamp + ms,
      data: { source: 0, adds: [], removes: [], texts: [], attributes: [{ id, attributes: { class: value } }] } });
    next.events = [meta, snapshot, changeClass(150, body.id, 'omit-ready'), edit,
      changeClass(1800, 62, 'omit-open'), changeClass(2600, 62, ''), end];
    dump.session.blurNodes.push({ tabId: first.tabId, nodeId: 50 });
    for (const page of [first, next]) {
      const rows = page.events[1].data.node.childNodes[1].childNodes[1].childNodes;
      rows.push({ id: 50, type: 2, tagName: 'div', attributes: { style: 'position:absolute;left:102px;top:500px' },
        childNodes: [{ id: 51, type: 3, textContent: 'omit-manual' }] },
      { id: 52, type: 2, tagName: 'div', attributes: { 'aria-label': 'From: omit-author', style: 'position:absolute;left:102px;top:550px' },
        childNodes: [{ id: 53, type: 3, textContent: 'omit-profile' }] },
      { id: 54, type: 2, tagName: 'input', attributes: { type: 'password', value: 'omit-value', style: 'display:none' }, childNodes: [] });
      page.events.find(e => e.data.texts?.length).data.texts.push({ id: 53, value: 'omit-change' });
      page.events.splice(2, 0, { type: 3, timestamp: page.t0 + 100, data: { source: 5, id: 54, text: 'omit-input' } });
    }
    dump.steps.push({ tabId: first.tabId, kind: 'nav', ts: next.t0, url: meta.data.href, verb: 'Opened', target: first.pageId + ' details' });
    dump.chunks.push(next);
  }
  return dump;
}

async function download() {
  const ext = path.resolve('extension');
  const ctx = await chromium.launchPersistentContext(path.join(tmp, 'profile'), { channel: 'chromium', viewport,
    args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
  try {
    await ctx.route(/^https?:/, r => r.abort());
    const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    const studio = await ctx.newPage();
    studio.on('pageerror', e => errors.push(e.message));
    await studio.goto(new URL('/library.html', worker.url()).href);
    const id = await studio.evaluate(async dump => {
      const m = await import('/db.js'), db = await m.openDB();
      try { return await m.importDump(db, dump); } finally { db.close(); }
    }, recording());
    await studio.goto(new URL('/viewer.html?session=' + id, worker.url()).href);
    await studio.waitForFunction(() => window.__abx?.model && !document.body.classList.contains('loading-tabs')); // until then Studio ignores the click
    await studio.click('#export');
    await studio.click('#insExport [data-kind=handoff]');
    const pending = studio.waitForEvent('download');
    await studio.click('#insExport [data-go]');
    await (await pending).saveAs(file);
  } finally { await ctx.close(); }
}

async function replay(landings) {
  const browser = await chromium.launch({ channel: 'chromium' });
  try {
    const ctx = await browser.newContext({ viewport, offline: true });
    ctx.on('request', r => { if (r.url() !== pathToFileURL(file).href) requests.push(r.url()); });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    p.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await p.goto(pathToFileURL(file).href);
    await p.waitForSelector('#clock:not(:empty)');
    assert.equal(await p.evaluate(() => navigator.onLine), false);
    const seek = ms => p.locator('#seek').evaluate((s, value) => { s.value = value; s.dispatchEvent(new Event('input')); }, ms);
    const frame = p.frameLocator('#page iframe');
    const state = async () => {
      assert.match(await frame.locator('body').innerText(), /•{11}\s+•{11}/);
      return [await frame.locator('h1:visible').innerText(), await frame.locator('button:visible').innerText()];
    };
    const states = [], expected = [];
    const shadeVisible = expected => {
      const doc = document.querySelector('#page iframe')?.contentDocument;
      const shade = doc?.querySelector('header div');
      const style = shade && doc.defaultView.getComputedStyle(shade);
      return style?.visibility === 'visible' && style.opacity === expected;
    };
    for (const [i, [planet, from, to]] of [['Venus', 4500, 6500], ['Mars', 13300, 15500]].entries()) {
      const overview = [planet, 'Moons revealed'], details = [planet + ' details', 'Back to overview'];
      for (const ms of [from, to]) {
        await seek(ms);
        states.push(await state());
        expected.push(ms === from ? overview : details);
        if (out !== tmp) await p.screenshot({ path: path.join(out, `${planet}-${ms}.png`) });
      }
      await seek(from);
      states.push(await state());
      expected.push(overview);
      await p.click('#play');
      await p.waitForFunction(to => Number(document.querySelector('#seek').value) >= to, to);
      states.push(await state());
      expected.push(details);
      assert.ok(await p.evaluate(shadeVisible, '0'), 'the recorded close exposes the public page during playback');
      await p.click('#play');
      for (const ms of [600, 2300, 3200, 600]) {
        await seek(landings[i] + ms);
        await p.waitForFunction(shadeVisible, ms === 2300 ? '1' : '0', { timeout: 2000 });
        assert.deepEqual(await state(), details);
        if (out !== tmp) await p.screenshot({ path: path.join(out, `${planet}-overlay-${ms}.png`) });
      }
    }
    console.log('Offline Chromium', browser.version(), { states, requests, errors });
    assert.deepEqual(states, expected);
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}

try {
  await mkdir(out, { recursive: true });
  await download();
  const html = await readFile(file, 'utf8');
  const blocks = [...html.matchAll(/<script type="application\/octet-stream" id="[^"]+">([^<]+)<\/script>/g)];
  assert.equal(blocks.length, 3);
  assert.doesNotMatch(html, /omit-/);
  const [record, ...lanes] = blocks.map(([, encoded]) => {
    const json = gunzipSync(Buffer.from(encoded, 'base64')).toString();
    assert.doesNotMatch(json, /omit-|data-omit|url\(/);
    return JSON.parse(json);
  });
  for (const events of lanes) {
    assert.match(JSON.stringify(events), /@scope \(\.e\w+\)\{header:not\(\.e\w+\) \.e\w+\{opacity:0\}\}/);
    assert.ok(events.filter(e => e.type === 4).every(e => e.data.href === 'about:blank'));
  }
  await replay(lanes.map(events => events.findLast(e => e.type === 2).timestamp - record.start));
} finally { await rm(tmp, { recursive: true, force: true }); }
