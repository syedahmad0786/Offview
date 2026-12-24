import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-reinject-'));
const ext = path.join(root, 'extension');
await fs.cp(process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
const swPath = path.join(ext, 'sw.js');
await fs.writeFile(swPath, `
const testWorkerGeneration = crypto.randomUUID();
const testExecuteScript = chrome.scripting.executeScript.bind(chrome.scripting);
chrome.scripting.executeScript = async (options) => {
  if (options.files?.includes('content.js')) {
    const { abxTestInjection } = await chrome.storage.local.get('abxTestInjection');
    if (abxTestInjection?.tabId === options.target.tabId) {
      const documentId = options.target.documentIds[0];
      const hit = { documentId, generation: testWorkerGeneration, attempt: crypto.randomUUID(), at: Date.now() };
      await chrome.storage.local.set({ abxTestInjectionHit: hit, ['attempt:' + abxTestInjection.id + ':' + hit.attempt]: hit });
      if (abxTestInjection.mode === 'no-hello') return [{ documentId, frameId: 0 }];
      throw new Error('Synthetic executeScript failure');
    }
  }
  return testExecuteScript(options);
};
` + await fs.readFile(swPath, 'utf8'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Recorder fixture</title><p id="note">Initial fixture</p>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://localhost:${server.address().port}`;
let browser, control, origin;
let passed = 0, failed = 0;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(fn, label, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const result = await fn();
    if (result) return result;
    await wait(75);
  }
  throw new Error('Timed out waiting for ' + label);
}
const send = (msg) => control.evaluate((m) => chrome.runtime.sendMessage(m), msg);
const read = (keys) => control.evaluate((keys) => chrome.storage.local.get(keys), keys);
const badge = () => control.evaluate(() => chrome.action.getBadgeText({}));
async function open(route) {
  const page = await browser.newPage();
  await page.goto(base + route);
  const tab = await control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url), page.url());
  return { page, tab };
}
async function start(scope) {
  const result = await send({ cmd: 'start', scope });
  assert.equal(result.recording, true, JSON.stringify(result));
  return result.sessionId;
}
const data = (id) => control.evaluate(async (sid) => {
  const { openDB, getAllBySession } = await import('/db.js');
  const db = await openDB();
  try {
    const [tabs, chunks] = await Promise.all([
      getAllBySession(db, 'tabs', sid), getAllBySession(db, 'chunks2', sid),
    ]);
    return { tabs, count: chunks.length, pages: [...new Set(chunks.map((c) => c.pageId))] };
  } finally { db.close(); }
}, id);
const tabRow = async (id, tab) => (await data(id)).tabs.find((t) => t.tabId === tab.id);
const status = async (id, tab) => (await tabRow(id, tab))?.status;
function captureGaps(row) {
  assert.ok(row, 'tab row exists');
  if (row.captureGaps === undefined) return [];
  assert.ok(Array.isArray(row.captureGaps), 'captureGaps is an array when present');
  return row.captureGaps;
}
async function expectOpenGap(id, tab, from, history = []) {
  const gaps = captureGaps(await tabRow(id, tab));
  assert.equal(gaps.length, history.length + 1, 'observed capture failure adds one gap');
  const gap = gaps.at(-1);
  assert.ok(Number.isSafeInteger(gap.from) && gap.from >= from && gap.from <= Date.now(), 'from is a millisecond timestamp for this failure');
  assert.deepEqual(gaps, [...history, { from: gap.from, to: null }], 'the open gap contains only timestamps');
  return gaps;
}
async function expectClosedGap(id, tab, open, closedAfter) {
  const gaps = captureGaps(await tabRow(id, tab));
  assert.equal(gaps.length, open.length, 'closing a gap keeps the full interval history');
  const { to } = gaps.at(-1);
  assert.ok(Number.isSafeInteger(to) && to >= Math.max(open.at(-1).from, closedAfter) && to <= Date.now(),
    'to is a millisecond timestamp for this closure');
  assert.deepEqual(gaps, [...open.slice(0, -1), { from: open.at(-1).from, to }], 'closing updates only the end timestamp');
  return gaps;
}
const fault = (tab, mode = 'reject') => control.evaluate(async (entry) => {
  await chrome.storage.local.remove(['abxTestInjection', 'abxTestInjectionHit']);
  if (entry) await chrome.storage.local.set({ abxTestInjection: entry });
}, tab ? { tabId: tab.id, mode, id: crypto.randomUUID() } : null);
const hit = async () => (await read('abxTestInjectionHit')).abxTestInjectionHit;
async function firstHit() {
  const records = await read(null);
  const prefix = 'attempt:' + records.abxTestInjection?.id + ':';
  return Object.entries(records).filter(([key]) => key.startsWith(prefix)).map(([, attempt]) => attempt)
    .sort((a, b) => a.at - b.at)[0];
}
async function expectFailure(id, tab) {
  let last;
  const stats = await until(async () => {
    const stats = await send({ cmd: 'stats' });
    last = { state: stats.state, tabs: stats.tabs, badge: await badge() };
    return last.state?.error && last.badge === '!' && stats;
  }, 'capture error').catch((error) => {
    throw new Error(`${error.message}: ${JSON.stringify(last)}`, { cause: error });
  });
  assert.equal(stats.state.recording, true, 'Stop and Retry must still be available');
  assert.equal(stats.tabs.uncaptured, 1);
  assert.equal(await status(id, tab), 'uncaptured');
  assert.equal((await read('afrState')).afrState.error, stats.state.error);
  assert.equal(await badge(), '!');
  assert.match(await control.evaluate(() => chrome.action.getTitle({})), /no tabs are being captured/i);
}
async function expectRecovery(id, tab, previous, requireNewPage = true) {
  await until(async () => {
    const stats = await send({ cmd: 'stats' });
    return stats.state?.recording && !stats.state.error && stats.tabs.uncaptured === 0 &&
      await status(id, tab) === 'live' && await badge() === 'REC';
  }, 'healthy capture state');
  const after = await until(async () => {
    const d = await data(id);
    return d.count > previous.count && d;
  }, 'new chunk from the recorder');
  if (requireNewPage) assert.ok(after.pages.some((page) => !previous.pages.includes(page)), 'fresh document recorded');
  assert.equal((await read('afrState')).afrState.error, undefined);
}
async function startOne(route) {
  const { page, tab } = await open(route);
  const id = await start({ mode: 'tab', tabIds: [tab.id] });
  const before = await until(async () => {
    const d = await data(id);
    return d.count && d;
  }, 'initial capture');
  return { page, tab, id, before };
}
async function photograph(page, name, selector) {
  const renders = process.env.ABX_REINJECT_RENDERS;
  if (!renders) return;
  await fs.mkdir(renders, { recursive: true });
  await page.locator(selector).screenshot({ path: path.join(renders, name + '.png') });
}
async function test(name, fn) {
  try { await fn(); passed++; console.log('PASS', name); }
  catch (e) { failed++; console.error('FAIL', name, e.stack || e); }
  finally {
    await fault();
    if ((await read('afrState')).afrState?.recording) await send({ cmd: 'stop' });
    await control.evaluate(async (origin) => {
      const fixtures = (await chrome.tabs.query({})).filter((tab) => tab.url?.startsWith(origin + '/'));
      if (fixtures.length) await chrome.tabs.remove(fixtures.map((tab) => tab.id));
    }, base);
    await Promise.allSettled(browser.pages().filter((p) => p !== control).map((p) => p.close()));
  }
}

try {
  browser = await chromium.launchPersistentContext(path.join(root, 'profile'), {
    executablePath: process.env.ABX_CHROMIUM || chromium.executablePath(), headless: true, viewport: null,
    args: ['--window-size=1920,1080', '--screen-info={0,0 1920x1080}', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker', { timeout: 10000 });
  origin = new URL('/', worker.url()).href.slice(0, -1);
  control = await browser.newPage();
  await control.goto(origin + '/settings.html');
  await control.evaluate(() => chrome.storage.local.set({
    abxSettings: { quality: 'full', openViewerOnStop: false, exclusions: ['localhost/excluded'] },
  }));

  await test('restarted worker rejects stale REC for a replaced document and recovers on next load', async () => {
    const { page, tab, id, before } = await startOne('/restart-before');
    assert.deepEqual(captureGaps(await tabRow(id, tab)), [], 'healthy capture has no gaps');
    await fault(tab);
    await page.goto(base + '/restart-failed');
    const previousHit = await until(firstHit, 'first rejected injection');
    await expectFailure(id, tab);
    const open = await expectOpenGap(id, tab, previousHit.at);

    let previousAttempt = previousHit.attempt;
    for (let i = 0; i < 2; i++) {
      assert.equal((await send({ cmd: 'capture.retry' })).ok, true);
      const retry = await hit();
      assert.notEqual(retry.attempt, previousAttempt, 'Retry attempted injection again');
      assert.equal(retry.documentId, previousHit.documentId);
      assert.equal(retry.generation, previousHit.generation);
      assert.deepEqual(captureGaps(await tabRow(id, tab)), open, 'Retry does not append or reset an open gap');
      previousAttempt = retry.attempt;
    }

    // Seed the persisted false healthy state a new worker has to reconcile, regardless of how navigation handled it.
    await control.evaluate(async () => {
      const { afrState } = await chrome.storage.local.get('afrState');
      delete afrState.error;
      await chrome.storage.local.set({ afrState });
      await chrome.action.setBadgeText({ text: 'REC' });
    });
    const cdp = await browser.newCDPSession(control);
    try {
      await cdp.send('ServiceWorker.enable');
      await cdp.send('ServiceWorker.stopAllWorkers');
      const activeWorker = (await cdp.send('Target.getTargets')).targetInfos.find((t) => t.url === worker.url());
      if (activeWorker) await cdp.send('Target.closeTarget', { targetId: activeWorker.targetId });
    } finally { await cdp.detach(); }
    const recoveryHit = await until(async () => {
      await send({ cmd: 'stats' }).catch(() => {});
      const h = await hit();
      return h && h.generation !== previousHit.generation && h;
    }, 'recovery rejected injection in the replacement document');
    assert.equal(recoveryHit.documentId, previousHit.documentId);
    await expectFailure(id, tab);
    assert.deepEqual(captureGaps(await tabRow(id, tab)), open, 'a restarted worker reuses the persisted open gap');

    await page.locator('#note').evaluate((el) => { el.textContent = 'Not captured while the attachment is broken'; });
    const countWhileFailed = (await data(id)).count;
    const popup = await browser.newPage();
    await popup.setViewportSize({ width: 390, height: 720 });
    await popup.goto(origin + '/popup.html');
    await popup.getByText('1 tab not captured', { exact: false }).waitFor();
    assert.equal(await popup.getByText('Capture paused', { exact: true }).count(), 1);
    assert.equal(await popup.getByRole('button', { name: 'Retry', exact: true }).isEnabled(), true);
    assert.equal(await popup.getByRole('button', { name: /stop/i }).first().isEnabled(), true);
    await photograph(popup, 'popup-capture-paused', 'body');
    await popup.close();
    const viewer = await browser.newPage();
    await viewer.goto(origin + '/viewer.html?session=' + id);
    await viewer.getByRole('button', { name: /capture interrupted/i }).click();
    await viewer.getByText('Could not start or resume capture').waitFor();
    await photograph(viewer, 'viewer-interrupted-capture', '#accPop');
    await viewer.close();
    assert.equal((await data(id)).count, countWhileFailed, 'mutation did not produce a chunk');

    await fault();
    const recoveredAfter = Date.now();
    await page.goto(base + '/restart-recovered');
    await expectRecovery(id, tab, before);
    await expectClosedGap(id, tab, open, recoveredAfter);
  });

  await test('navigation without hello is marked uncaptured and popup Retry resumes capture', async () => {
    const { page, tab, id, before } = await startOne('/nav-before');
    await fault(tab, 'no-hello');
    await page.goto(base + '/nav-failed');
    const attempted = await until(firstHit, 'successful executeScript without hello');
    assert.deepEqual(captureGaps(await tabRow(id, tab)), [], 'pending hello alone does not open a gap');
    await expectFailure(id, tab);
    assert.ok(Date.now() - attempted.at >= 2000, 'worker waited for hello before reporting failure');
    const open = await expectOpenGap(id, tab, attempted.at);
    assert.equal((await send({ cmd: 'capture.retry' })).ok, true);
    const retry = await hit();
    assert.notEqual(retry.attempt, attempted.attempt);
    assert.equal(retry.documentId, attempted.documentId);
    assert.deepEqual(captureGaps(await tabRow(id, tab)), open, 'successful injection without verified hello does not close the gap');
    await fault();
    const popup = await browser.newPage();
    await popup.goto(origin + '/popup.html');
    const recoveredAfter = Date.now();
    await popup.getByRole('button', { name: 'Retry', exact: true }).click();
    await expectRecovery(id, tab, before);
    await popup.locator('.badge-rec').waitFor();
    const history = await expectClosedGap(id, tab, open, recoveredAfter);

    await fault(tab);
    await page.goto(base + '/nav-failed-again');
    const nextAttempt = await until(firstHit, 'second failed attachment');
    await expectFailure(id, tab);
    const reopened = await expectOpenGap(id, tab, nextAttempt.at, history);
    const closedAfter = Date.now();
    await page.close();
    await until(async () => await status(id, tab) === 'closed', 'closed tab row');
    const closed = await expectClosedGap(id, tab, reopened, closedAfter);
    assert.equal((await send({ cmd: 'stop' })).recording, false);
    assert.deepEqual(captureGaps(await tabRow(id, tab)), closed, 'closed tab retains all gap history after Stop');
    await send({ cmd: 'session.delete', id });
    assert.equal(await tabRow(id, tab), undefined, 'deleting the session deletes the closed tab row and its gap history');
  });

  await test('discarded tab stays discarded until restore, then failed injection is not healthy REC', async () => {
    const { tab, id, before } = await startOne('/discard');
    await control.bringToFront();
    await control.evaluate((id) => chrome.tabs.discard(id), tab.id);
    await until(async () => await status(id, tab) === 'discarded', 'browser discard');
    const discarded = await control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url && t.discarded), tab.url);
    assert.ok(discarded, 'browser reports a discarded tab');
    await fault(discarded);
    assert.equal((await send({ cmd: 'capture.retry' })).ok, true);
    assert.equal(await hit(), undefined, 'discarded tab was not injected by Retry');
    assert.deepEqual(captureGaps(await tabRow(id, tab)), [], 'discard alone has no capture gap');
    await control.evaluate((id) => chrome.tabs.reload(id), discarded.id);
    const attempted = await until(firstHit, 'first injection after restoring the discarded tab');
    await expectFailure(id, tab);
    const open = await expectOpenGap(id, tab, attempted.at);
    const beforeRetry = await hit();
    assert.equal((await send({ cmd: 'capture.retry' })).ok, true);
    const retry = await hit();
    assert.notEqual(retry.attempt, beforeRetry.attempt);
    assert.equal(retry.documentId, attempted.documentId);
    assert.deepEqual(captureGaps(await tabRow(id, tab)), open, 'another failed restoration attempt leaves the open gap unchanged');
    await fault();
    const recoveredAfter = Date.now();
    await control.evaluate((id) => chrome.tabs.reload(id), discarded.id);
    await expectRecovery(id, tab, before);
    await expectClosedGap(id, tab, open, recoveredAfter);
  });

  await test('mixed Start records the good tab and reports the failed tab; all-failed Start rolls back', async () => {
    const { page: goodPage, tab: good } = await open('/start-good');
    const { tab: bad } = await open('/start-bad');
    await fault(bad);
    const startedAfter = Date.now();
    const id = await start({ mode: 'tabs', tabIds: [good.id, bad.id] });
    const stats = await send({ cmd: 'stats' });
    assert.equal(stats.tabs.uncaptured, 1);
    assert.equal(await status(id, bad), 'uncaptured');
    assert.equal(stats.state.error, undefined);
    assert.equal(await badge(), 'REC');
    await goodPage.goto(base + '/excluded');
    await until(async () => await status(id, good) === 'excluded', 'excluded tab row');
    assert.deepEqual(captureGaps(await tabRow(id, good)), [], 'exclusion alone has no capture gap');
    const openGaps = await expectOpenGap(id, bad, startedAfter);
    const stoppedAfter = Date.now();
    assert.equal((await send({ cmd: 'stop' })).recording, false);
    await expectClosedGap(id, bad, openGaps, stoppedAfter);
    const priorSessions = (await send({ cmd: 'sessions' })).length;
    const result = await send({ cmd: 'start', scope: { mode: 'tab', tabIds: [bad.id] } });
    assert.equal(result.code, 'no-eligible-tabs');
    assert.equal((await read('afrState')).afrState.recording, false);
    assert.notEqual(await badge(), 'REC');
    assert.equal((await send({ cmd: 'sessions' })).length, priorSessions);
  });

  await test('window scope arms when empty and flags failed attachment of a moved-in tab', async () => {
    const { tab } = await open('/window-move');
    const otherWindow = await control.evaluate((tabId) => chrome.windows.create({ tabId }), tab.id);
    await fault(tab);
    const id = await start({ mode: 'window', windowId: tab.windowId });
    assert.equal((await send({ cmd: 'stats' })).state.error, undefined);
    const before = await data(id);
    assert.equal(before.count, 0);
    assert.ok(before.tabs.every((row) => captureGaps(row).length === 0), 'arming without an eligible tab opens no gaps');
    assert.equal(await hit(), undefined, 'arming did not attempt injection');
    await control.evaluate(({ id, windowId }) => chrome.tabs.move(id, { windowId, index: -1 }), tab);
    await until(hit, 'failed injection on window attach');
    await expectFailure(id, tab);
    await fault();
    await send({ cmd: 'capture.retry' });
    await expectRecovery(id, tab, before);
    await control.evaluate((id) => chrome.windows.remove(id).catch(() => {}), otherWindow.id);
  });
} finally {
  await browser?.close();
  server.close();
  await fs.rm(root, { recursive: true, force: true });
}

console.log(`${passed}/${passed + failed} re-injection checks passed`);
process.exitCode = failed ? 1 : 0;
