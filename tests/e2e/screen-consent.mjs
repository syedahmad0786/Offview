// Run with Node; ABX_SCREEN_EXT can point to a baseline unpacked extension.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const extension = process.env.ABX_SCREEN_EXT || fileURLToPath(new URL('../../extension', import.meta.url));

function installPicker() {
  if (!location.pathname.endsWith('/capture.html')) return;
  const picks = [], cancellations = [], acquisitions = [], streams = [], attempts = [];
  globalThis.__abxTestHooks = { pickMs: 5000 };
  chrome.desktopCapture.chooseDesktopMedia = (types, callback) => {
    const id = picks.length + 1;
    picks.push({ id, types, callback });
    return id;
  };
  chrome.desktopCapture.cancelChooseDesktopMedia = (id) => {
    cancellations.push(id);
  };
  navigator.mediaDevices.getUserMedia = (constraints) => new Promise((resolve) => {
    acquisitions.push({ id: constraints.video.mandatory.chromeMediaSourceId, resolve });
  });
  globalThis.fakePicker = {
    picks, cancellations, acquisitions, streams, attempts,
    deliverPick(index) {
      picks[index].callback(`synthetic-token-${index}`, { canRequestAudioTrack: false });
    },
    deliverStream(index, surface, trackCount) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 64;
      canvas.getContext('2d').fillRect(0, 0, 64, 64);
      const stream = canvas.captureStream(5);
      const first = stream.getVideoTracks()[0];
      if (trackCount === 2) stream.addTrack(first.clone());
      for (const track of stream.getTracks()) {
        const getSettings = track.getSettings.bind(track);
        track.getSettings = () => ({ ...getSettings(), ...(surface === undefined ? {} : { displaySurface: surface }) });
        Object.defineProperty(track, 'label', { value: 'screen:synthetic-private-source' });
      }
      streams[index] = stream;
      acquisitions[index].resolve(stream);
    },
    start(surface, pickMs = 5000) {
      globalThis.__abxTestHooks.pickMs = pickMs;
      attempts.push(Promise.resolve(globalThis.__abxCapture.addSource(surface)));
    },
  };
}

async function fixture(t, { openPanel = true } = {}) {
  const profile = await mkdtemp(path.join(tmpdir(), 'abx-screen-consent-'));
  let ctx;
  t.after(async () => {
    try { await ctx?.close(); } finally { await rm(profile, { recursive: true, force: true }); }
  });
  ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, viewport: null,
    args: [
      `--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
      '--window-position=0,0', '--window-size=800,600',
    ],
  });
  ctx.setDefaultTimeout(5000);
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const base = `chrome-extension://${new URL(worker.url()).host}`;
  await ctx.addInitScript(installPicker);
  const local = 'http://127.0.0.1:9876/';
  await ctx.route(`${local}**`, (route) => route.fulfill({ contentType: 'text/html', body: '<title>Synthetic recording target</title>' }));
  await (ctx.pages()[0] || await ctx.newPage()).goto(local);
  const control = await ctx.newPage();
  await control.goto(`${base}/settings.html`);
  const cmd = (msg) => control.evaluate((msg) => chrome.runtime.sendMessage(msg), msg);
  const recording = await cmd({ cmd: 'start' });
  assert.equal(recording.recording, true, JSON.stringify(recording));
  let page;
  if (openPanel) {
    page = await ctx.newPage();
    await page.goto(`${base}/capture.html`);
    await ready(page);
  }
  return { ctx, page, cmd };
}

const ready = (page) => page.waitForFunction(() => globalThis.fakePicker && globalThis.__abxCapture && document.querySelector('#state')?.textContent.startsWith('Recording'));
const start = (page, surface, pickMs) => page.evaluate(([surface, pickMs]) => fakePicker.start(surface, pickMs), [surface, pickMs]);
const waitForPicks = (page, count) => page.waitForFunction((count) => fakePicker.picks.length >= count, count);
const deliverPick = (page, index = 0) => page.evaluate((index) => fakePicker.deliverPick(index), index);
const waitForAcquisitions = (page, count) => page.waitForFunction((count) => fakePicker.acquisitions.length >= count, count);
const deliverStream = (page, surface, index = 0, trackCount = 1) => page.evaluate((args) => fakePicker.deliverStream(...args), [index, surface, trackCount]);
const settled = (page, index = 0) => page.evaluate((index) => fakePicker.attempts[index], index);
const pickedTypes = (page) => page.evaluate(() => fakePicker.picks.map(({ types }) => types));
const cancellations = (page) => page.evaluate(() => fakePicker.cancellations);

function snapshot(page) {
  return page.evaluate(async () => {
    const { openScreenDB, allLanes } = await import(chrome.runtime.getURL('screen/store.js'));
    const db = await openScreenDB();
    try {
      const gops = await new Promise((resolve, reject) => {
        const request = db.transaction('gops').objectStore('gops').count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return {
        sources: [...__abxCapture.sources.values()].map(({ surface }) => surface),
        tracks: fakePicker.streams.map((stream) => stream.getTracks().map(({ readyState }) => readyState)),
        lanes: (await allLanes(db)).map(({ surface }) => surface),
        gops,
      };
    } finally {
      db.close();
    }
  });
}

const blank = { sources: [], tracks: [], lanes: [], gops: 0 };
const denied = { ...blank, tracks: [['ended']] };

async function snapshotAfterStream(page) {
  let state = await snapshot(page);
  for (let i = 0; i < 40 && state.sources.length && !state.lanes.length; i++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    state = await snapshot(page);
  }
  return state;
}

test('a Window-only request cannot create a Monitor lane from the picker result', async (t) => {
  const { page } = await fixture(t);
  await start(page, 'window');
  await waitForPicks(page, 1);
  assert.deepEqual(await snapshot(page), blank, 'the native picker has not consented yet');
  await deliverPick(page);
  await waitForAcquisitions(page, 1);
  assert.deepEqual(await snapshot(page), blank, 'a picker token alone is not a verified surface');
  await deliverStream(page, 'monitor');
  await settled(page);
  assert.deepEqual(await snapshotAfterStream(page), denied, 'reject the mismatched surface before any lane write');
  assert.deepEqual(await pickedTypes(page), [['window']]);
});

test('a timed-out waiter cannot adopt a late, otherwise matching stream', async (t) => {
  const { page } = await fixture(t);
  await start(page, 'window', 300);
  await waitForPicks(page, 1);
  await deliverPick(page);
  await waitForAcquisitions(page, 1);
  const timedOut = await page.evaluate(() => new Promise((resolve) => {
    setTimeout(() => resolve(document.querySelector('#msg')?.textContent || ''), 600);
  }));
  assert.deepEqual(await snapshot(page), blank);
  await deliverStream(page, 'window');
  await settled(page);
  assert.deepEqual(await snapshotAfterStream(page), denied, 'late media must be disposed after the waiter expires');
  assert.match(timedOut, /timed out/i);
});

test('screen.open with add:true only opens or focuses the capture panel', async (t) => {
  const { ctx, cmd } = await fixture(t, { openPanel: false });
  const [opened] = await Promise.all([cmd({ cmd: 'screen.open', add: true }), cmd({ cmd: 'screen.open', add: true })]);
  assert.equal(opened.opened, true, JSON.stringify(opened));
  const page = ctx.pages().find((page) => page.url().includes('/capture.html')) || await ctx.waitForEvent('page');
  await ready(page);
  assert.equal((await cmd({ cmd: 'screen.open' })).opened, false);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
  assert.equal(ctx.pages().filter((page) => page.url().includes('/capture.html')).length, 1);
  assert.deepEqual(await pickedTypes(page), [], 'the command is not a local source choice');
  assert.deepEqual(await snapshot(page), blank);
});

test('Cancel closes the native picker and discards its delayed callback after a new request', async (t) => {
  const { page } = await fixture(t);
  await start(page, 'window');
  await waitForPicks(page, 1);
  await page.locator('#cancel-pick').click();
  await settled(page);
  await start(page, 'monitor');
  await waitForPicks(page, 2);
  await deliverPick(page, 0);
  await deliverPick(page, 1);
  await waitForAcquisitions(page, 1);
  assert.deepEqual(await cancellations(page), [1]);
  assert.deepEqual(await pickedTypes(page), [['window'], ['screen']]);
  assert.deepEqual(await page.evaluate(() => fakePicker.acquisitions.map(({ id }) => id)), ['synthetic-token-1']);
  assert.deepEqual(await snapshot(page), blank, 'the cancelled picker must not admit a source');
  await deliverStream(page, 'monitor');
  await settled(page, 1);
  const observed = await snapshotAfterStream(page);
  assert.deepEqual(observed.sources, ['monitor']);
  assert.deepEqual(observed.lanes, ['monitor'], 'a fresh explicit matching choice starts the real encoder');
  assert.equal(observed.tracks[0][0], 'live');
});

test('a timed-out native picker ignores its callback without opening media', async (t) => {
  const { page } = await fixture(t);
  await start(page, 'window', 300);
  await waitForPicks(page, 1);
  await page.waitForFunction(() => fakePicker.cancellations.length > 0);
  await settled(page);
  await deliverPick(page);
  assert.deepEqual(await cancellations(page), [1]);
  assert.deepEqual(await page.evaluate(() => fakePicker.acquisitions.length), 0);
  assert.deepEqual(await snapshot(page), blank);
});

test('stopping the recording discards a late, otherwise matching stream', async (t) => {
  const { page, cmd } = await fixture(t);
  await start(page, 'window');
  await waitForPicks(page, 1);
  await deliverPick(page);
  await waitForAcquisitions(page, 1);
  await cmd({ cmd: 'stop' });
  await page.locator('#cancel-pick').waitFor({ state: 'hidden' });
  await deliverStream(page, 'window', 0, 2);
  await settled(page);
  assert.deepEqual(await snapshot(page), { ...blank, tracks: [['ended', 'ended']] });
});

test('pagehide cancels the native picker before a late callback', async (t) => {
  const { page } = await fixture(t);
  await start(page, 'window');
  await waitForPicks(page, 1);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  await settled(page);
  await deliverPick(page);
  assert.deepEqual(await cancellations(page), [1]);
  assert.deepEqual(await page.evaluate(() => fakePicker.acquisitions.length), 0);
  assert.deepEqual(await snapshot(page), blank);
});

test('Cancel during media acquisition keeps the cancelled stream out after a newer request', async (t) => {
  const { page } = await fixture(t);
  await start(page, 'window');
  await waitForPicks(page, 1);
  await deliverPick(page);
  await waitForAcquisitions(page, 1);
  await page.locator('#cancel-pick').click();
  await start(page, 'monitor');
  await waitForPicks(page, 2);
  await deliverStream(page, 'window', 0, 2);
  await settled(page);
  assert.deepEqual(await snapshotAfterStream(page), { ...denied, tracks: [['ended', 'ended']] });
  await deliverPick(page, 1);
  await waitForAcquisitions(page, 2);
  await deliverStream(page, 'monitor', 1);
  await settled(page, 1);
  const observed = await snapshotAfterStream(page);
  assert.deepEqual(observed.sources, ['monitor']);
  assert.deepEqual(observed.lanes, ['monitor']);
});

test('missing and malformed displaySurface cannot be inferred from a track label', async (t) => {
  const { page } = await fixture(t);
  for (const [index, surface] of [undefined, 'Monitor', 'browser'].entries()) {
    await start(page, 'monitor');
    await waitForPicks(page, index + 1);
    await deliverPick(page, index);
    await waitForAcquisitions(page, index + 1);
    await deliverStream(page, surface, index);
    await settled(page, index);
  }
  assert.deepEqual(await snapshotAfterStream(page), { ...blank, tracks: Array(3).fill(['ended']) });
});

test('local diagnostics correlate the explicit choice and rejection without exposing native identifiers', async (t) => {
  const { page, cmd } = await fixture(t);
  await page.locator('#add-window').click();
  await waitForPicks(page, 1);
  await deliverPick(page);
  await waitForAcquisitions(page, 1);
  await deliverStream(page, 'monitor');
  await page.waitForFunction(() => fakePicker.streams[0].getTracks().every((track) => track.readyState === 'ended'));
  const { entries } = await cmd({ cmd: 'diag.export' });
  const requested = entries.find((entry) => entry.type === 'screen.request');
  const rejected = entries.find((entry) => entry.type === 'screen.surface_rejected');
  assert.ok(requested?.requestId);
  assert.equal(requested.src, 'capture');
  assert.equal(rejected?.src, 'capture');
  assert.equal(rejected.requestId, requested.requestId);
  assert.equal(rejected.requestedSurface, 'window');
  assert.equal(rejected.displaySurface, 'monitor');
  assert.doesNotMatch(JSON.stringify(entries), /synthetic-private-source|synthetic-token-/);
});
