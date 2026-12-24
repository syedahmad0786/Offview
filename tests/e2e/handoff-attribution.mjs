import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';
import { traceFixture } from '../trace-fixture.mjs';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'offview-pages-'));
const out = process.argv[2] ? path.resolve(process.argv[2]) : tmp;
const file = path.join(out, 'Pages.html');
const restricted = path.join(tmp, 'restricted.html');
const viewport = { width: 1280, height: 720 };
const routes = [
  { tabId: 41, source: 'Venus', host: 'ranking.test', title: 'Annual ranking', commit: 5100, meta: 5790, ready: 5877 },
  { tabId: 42, source: 'Mars', host: 'reference.test', title: 'Edition details', commit: 13400, meta: 13918, ready: 13986 },
];

function recording() {
  const dump = traceFixture(), t = dump.session.startedAt;
  if (process.env.OFFVIEW_LONG) dump.session.endedAt += 31 * 60000;
  dump.session.damaged = { from: t + 6400, to: t + 6700, chunks: 1 };
  for (const [i, r] of routes.entries()) {
    const first = dump.chunks[i], next = structuredClone(first);
    first.events.pop();
    first.t1 = first.events.at(-1).timestamp;
    const url = `https://${r.host}/read`;
    Object.assign(dump.tabs[i], { url, title: r.title });
    next.pageId = 'landing-' + i;
    next.t0 = t + r.meta;
    next.t1 = dump.session.endedAt;
    const [meta, snapshot, , , end] = next.events;
    meta.data.href = url;
    meta.timestamp = next.t0;
    snapshot.timestamp = t + r.ready;
    end.timestamp = next.t1;
    const body = snapshot.data.node.childNodes[1].childNodes[1];
    body.childNodes[1].attributes.style += ';font-size:60px';
    body.childNodes[1].childNodes[0].textContent = r.title;
    body.childNodes[2].childNodes[0].textContent = 'See sources';
    next.events = [meta, snapshot, end];
    dump.chunks.push(next);
    dump.steps.push({ tabId: r.tabId, kind: 'nav', ts: t + r.commit, url, verb: 'Went to', target: r.host + '/read' });
  }
  return dump;
}

const errors = [], requests = [];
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
    async function save(target) {
      await studio.goto(new URL('/viewer.html?session=' + id, worker.url()).href);
      await studio.waitForFunction(() => window.__abx?.model && !document.body.classList.contains('loading-tabs')); // until then Studio ignores the click
      await studio.click('#export');
      await studio.click('#insExport [data-kind=handoff]');
      const pending = studio.waitForEvent('download');
      await studio.click('#insExport [data-go]');
      await (await pending).saveAs(target);
    }
    await save(file);
    await studio.evaluate(async id => {
      await chrome.storage.local.set({ abxSettings: { exclusions: ['reference.test'] } });
      const m = await import('/db.js'), db = await m.openDB();
      try { await m.editReplaySource(db, id, { settings: { privateSites: ['ranking.test'] } }); }
      finally { db.close(); }
    }, id);
    await save(restricted);
  } finally { await ctx.close(); }
}

function visible() {
  const el = id => document.getElementById(id);
  const frame = document.querySelector('#page iframe');
  return {
    // the slider's own value is rounded to a whole millisecond; the bar beside it holds the exact time
    ms: Math.round(parseFloat(el('seek').style.getPropertyValue('--progress')) * Number(el('seek').max) * 10) / 1000,
    title: frame?.getBoundingClientRect().width ? frame.contentDocument.querySelector('h1')?.innerText : null,
    caption: el('caption').hidden ? '' : el('caption').innerText,
    lane: el('lane').selectedOptions[0].text,
    status: el('status').hidden ? '' : el('status').innerText,
  };
}

async function replay() {
  const browser = await chromium.launch({ channel: 'chromium' });
  try {
    const ctx = await browser.newContext({ viewport, offline: true });
    ctx.on('request', r => { if (!r.url().startsWith('file:')) requests.push(r.url()); });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    p.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await p.goto(pathToFileURL(file).href);
    await p.waitForSelector('#clock:not(:empty)');
    assert.equal(await p.evaluate(() => navigator.onLine), false);
    const seek = async ms => {
      await p.locator('#seek').evaluate((s, n) => { s.value = n; s.dispatchEvent(new Event('input')); }, ms);
      await p.waitForFunction(() => document.querySelector('#status').hidden || !document.querySelector('#status').textContent.includes('Opening'));
    };
    const outcomes = [];
    for (const r of routes) {
      const frames = [];
      for (const ms of [r.commit - 80, r.commit, r.commit + 33, r.meta, r.ready - 1, r.ready, r.ready + 100, r.commit + 33]) {
        await seek(ms);
        frames.push(await p.evaluate(visible));
        if (out !== tmp && [r.commit - 80, r.commit + 33, r.ready + 100].includes(ms)) {
          await p.screenshot({ path: path.join(out, `${r.source}-${ms}.png`) });
        }
      }
      await p.locator('.tr-step').filter({ hasText: r.host }).first().click();
      assert.equal(Number(await p.inputValue('#seek')), r.commit);
      frames.push(await p.evaluate(visible));
      await seek(r.commit - 250);
      if (r === routes[1]) await p.selectOption('#lane', String(r.tabId));
      await p.click('#play');
      while (frames.at(-1).ms < r.ready + 150 && frames.length < 220) {
        await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
        frames.push(await p.evaluate(visible));
      }
      await p.click('#play');
      assert.ok(frames.at(-1).ms >= r.ready + 150);
      console.log(r.host, frames.slice(0, 7), 'playing samples:', frames.length - 9);
      outcomes.push([r, frames]);
    }
    for (const [r, frames] of outcomes) {
      assert.ok(frames.slice(9).some(f => f.ms >= r.commit && f.ms < r.ready));
      for (const frame of frames) {
        const before = frame.ms < r.commit, gap = !before && frame.ms < r.ready;
        assert.equal(frame.title, before ? r.source : gap ? null : r.title, JSON.stringify(frame));
        assert.ok(frame.lane.includes(before ? 'atlas.example' : gap ? 'Not shown' : r.host), JSON.stringify(frame));
        if (gap) {
          assert.equal(frame.caption, '');
          assert.match(frame.status, /not shown/i);
        } else if (!before) assert.equal(frame.caption, `Went to ${r.host}/read`);
      }
    }
    await seek(6500);
    assert.equal((await p.evaluate(visible)).title, null);
    assert.match((await p.evaluate(visible)).status, /not shown/i);
    await seek(6700);
    assert.equal((await p.evaluate(visible)).title, routes[0].title);
    await p.goto(pathToFileURL(restricted).href);
    await p.waitForSelector('#clock:not(:empty)');
    for (const r of routes) {
      await seek(r.ready + 100);
      const frame = await p.evaluate(visible);
      assert.equal(frame.title, null);
      assert.equal(frame.caption, '');
      assert.match(frame.status, /not shown/i);
    }
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
    console.log('Offline Chromium', browser.version(), 'Trace, seeks, auto and pinned playback, damaged and restricted pages passed; no requests or errors');
  } finally { await browser.close(); }
}

async function unpack(target) {
  const html = await readFile(target, 'utf8');
  return [...html.matchAll(/<script type="application\/octet-stream" id="[^"]+">([^<]+)<\/script>/g)]
    .map(m => JSON.parse(gunzipSync(Buffer.from(m[1], 'base64'))));
}

try {
  await mkdir(out, { recursive: true });
  await download();
  const [data, ...lanes] = await unpack(file);
  assert.equal(lanes.length, 2);
  for (const [i, r] of routes.entries()) {
    assert.equal(data.trace.steps.find(s => s.title.includes(r.host)).ts, data.start + r.commit);
    assert.equal(lanes[i].findLast(e => e.type === 2).timestamp, data.start + r.ready);
    assert.ok(lanes[i].filter(e => e.type === 4).every(e => e.data.href === 'about:blank'));
  }
  await replay();
  const [, ...hidden] = await unpack(restricted);
  assert.deepEqual(hidden.map(events => events.filter(e => e.type === 2).length), [1, 1]);
  assert.doesNotMatch(JSON.stringify(hidden), /Annual ranking|Edition details|See sources/);
} finally { await rm(tmp, { recursive: true, force: true }); }
