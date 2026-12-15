import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const extension = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-interrupted-tabs-'));
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
  res.end('<!doctype html><title>Continuity fixture</title><button type="button">Act</button><main></main><script>window.rendererNonce = crypto.randomUUID();</script>');
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const started = Date.now();
const expectEventually = async (label, read, accept) => {
  let value;
  const deadline = Date.now() + 8000;
  do {
    value = await read();
    if (accept(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 75));
  } while (Date.now() < deadline);
  assert.fail(`${label}; last observation: ${JSON.stringify(value)}`);
};
const marker = (lane, phase) => `continuity marker ${lane} ${phase}`;
const emit = (page, text) => page.evaluate((value) => {
  const element = document.createElement('p');
  element.textContent = value;
  document.querySelector('main').append(element);
  return { text: element.textContent, at: Date.now() };
}, text);

let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true,
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 10000 });
  await worker.evaluate(() => {
    const ports = new Map(), held = new Set(), attempts = new Map(), hellos = new Map(), disconnects = new Map();
    const blockedInjections = new Set(), injectionFailures = new Map();
    const execute = chrome.scripting.executeScript.bind(chrome.scripting);
    chrome.scripting.executeScript = (arg, ...rest) => {
      const tab = arg.target.tabId;
      if (!blockedInjections.has(tab) || !arg.target.documentIds) return execute(arg, ...rest);
      injectionFailures.set(tab, (injectionFailures.get(tab) || 0) + 1);
      return Promise.reject(new Error('Synthetic Chromium injection failure for continuity probe'));
    };
    chrome.runtime.onConnect.addListener((port) => {
      const tab = port.sender?.tab?.id;
      if (port.name !== 'abx' || !tab || port.sender.frameId !== 0) return;
      if (held.has(tab)) {
        attempts.set(tab, (attempts.get(tab) || 0) + 1);
        port.disconnect();
        return;
      }
      ports.set(tab, port);
      port.onMessage.addListener((message) => {
        if (message.type === 'hello') {
          const records = hellos.get(tab) || [];
          records.push({ pageId: message.pageId, reconnects: message.reconnects });
          hellos.set(tab, records);
        }
      });
    });
    globalThis.__continuityProbe = {
      status: (tab) => ({
        blocked: attempts.get(tab) || 0, hellos: hellos.get(tab) || [],
        disconnects: disconnects.get(tab) || 0, injectionFailures: injectionFailures.get(tab) || 0,
      }),
      interrupt(tab) {
        const port = ports.get(tab);
        if (!port) throw new Error(`No live content port for ${tab}`);
        held.add(tab);
        port.disconnect();
        ports.delete(tab);
        disconnects.set(tab, (disconnects.get(tab) || 0) + 1);
      },
      release: (tab) => held.delete(tab),
      blockInjection: (tab) => blockedInjections.add(tab),
      allowInjection: (tab) => blockedInjections.delete(tab),
    };
  });
  const control = await context.newPage();
  await control.goto(new URL('/settings.html', worker.url()).href);
  await control.evaluate(async () => chrome.storage.local.set({ abxSettings: {
    quality: 'balanced', openViewerOnStop: false, cleanup: {},
  } }));
  const send = (message) => control.evaluate((m) => chrome.runtime.sendMessage(m), message);
  const browserTabs = () => control.evaluate(() => chrome.tabs.query({}));
  const observation = (tab) => worker.evaluate((id) => globalThis.__continuityProbe.status(id), tab);
  const lanes = await Promise.all(['steady', 'port', 'document', 'idle'].map(async (name) => {
    const page = await context.newPage();
    const url = `${base}/${name}`;
    await page.goto(url);
    const id = (await browserTabs()).find((tab) => tab.url === url)?.id;
    assert(Number.isInteger(id), `${name} must have a real Chrome tab ID`);
    return { name, page, url, id, renderer: await page.evaluate(() => window.rendererNonce) };
  }));
  const [steady, port, documentLane, idle] = lanes;
  const initial = await send({ cmd: 'start', scope: { mode: 'tabs', tabIds: lanes.map((lane) => lane.id) } });
  assert.equal(initial?.recording, true, JSON.stringify(initial));
  assert(initial.sessionId);

  const persisted = () => control.evaluate(async (sessionId) => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('afr');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const read = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction(['sessions', 'chunks2', 'tabs'], 'readonly');
    const [session, chunks, tabs] = await Promise.all([
      read(tx.objectStore('sessions').get(sessionId)),
      read(tx.objectStore('chunks2').index('session').getAll(sessionId)),
      read(tx.objectStore('tabs').index('session').getAll(sessionId)),
    ]);
    db.close();
    const markers = {};
    // a row's bytes are in the row (z) or, since the crash-safe layout, in the recording's file (f)
    const { readSafeBytes } = await import('/safe/files.js');
    for (const row of chunks) {
      const z = row.z || (row.f ? await readSafeBytes(row.sessionId, row.f).catch(() => null) : null);
      const json = z ? await new Response(new Blob([z]).stream().pipeThrough(new DecompressionStream('gzip'))).text() : row.json;
      const put = (text, event) => {
        if (typeof text !== 'string' || !text.startsWith('continuity marker ')) return;
        const hits = markers[text] ||= [];
        if (!hits.some((hit) => hit.tabId === row.tabId && hit.pageId === row.pageId)) {
          hits.push({ tabId: row.tabId, pageId: row.pageId, at: event.timestamp });
        }
      };
      const walk = (node, ev) => {
        if (node?.type === 3) put(node.textContent, ev);
        for (const child of node?.childNodes || []) walk(child, ev);
      };
      for (const event of JSON.parse(json || '[]')) {
        if (event.type === 2) walk(event.data.node, event);
        if (event.type === 3 && event.data.source === 0) {
          for (const item of event.data.adds || []) walk(item.node, event);
          for (const item of event.data.texts || []) put(item.value, event);
        }
      }
    }
    return { endedAt: session?.endedAt, markers, chunks: chunks.length,
      tabs: tabs.map(({ tabId, status, captureGaps }) => ({ tabId, status, captureGaps })) };
  }, initial.sessionId);
  const observedMarkers = (data, lane, phase) => data.markers[marker(lane.name, phase)] || [];
  const marked = (data, lane, phase, pageId) => {
    const hits = observedMarkers(data, lane, phase);
    return hits.length > 0 && hits.every((hit) => hit.tabId === lane.id && hit.pageId === pageId);
  };
  for (const lane of lanes) {
    const hello = await expectEventually(`${lane.name} initial content hello`, () => observation(lane.id), (status) => status.hellos.length === 1);
    lane.initialPageId = hello.hellos[0].pageId;
    assert(lane.initialPageId);
    assert.equal(hello.hellos[0].reconnects, 0);
  }
  await steady.page.getByRole('button', { name: 'Act' }).click();
  await Promise.all(lanes.map((lane) => emit(lane.page, marker(lane.name, 'before'))));
  await expectEventually('every lane persisted a before marker in its own document', persisted,
    (data) => lanes.every((lane) => marked(data, lane, 'before', lane.initialPageId)));

  await worker.evaluate((id) => globalThis.__continuityProbe.interrupt(id), port.id);
  await expectEventually('the cut content port really attempted reconnect while held', () => observation(port.id),
    (status) => status.disconnects === 1 && status.blocked > 0);
  assert.equal((await emit(port.page, marker(port.name, 'outage'))).text, marker(port.name, 'outage'));
  assert.equal(await port.page.evaluate(() => window.rendererNonce), port.renderer);
  assert.deepEqual(observedMarkers(await persisted(), port, 'outage'), [], 'outage marker must not already be committed on the cut port');
  await worker.evaluate((id) => globalThis.__continuityProbe.release(id), port.id);
  const restoredPort = await expectEventually('same content instance reconnects on the continuous renderer', () => observation(port.id),
    (status) => status.hellos.some((hello) => hello.pageId === port.initialPageId && hello.reconnects > 0));
  assert.equal(await port.page.evaluate(() => window.rendererNonce), port.renderer);

  await worker.evaluate((id) => globalThis.__continuityProbe.blockInjection(id), documentLane.id);
  const restoredUrl = `${base}/replacement`;
  await documentLane.page.goto(restoredUrl);
  const replacementNonce = await documentLane.page.evaluate(() => window.rendererNonce);
  assert(replacementNonce && replacementNonce !== documentLane.renderer, 'navigation must destroy the previous document');
  assert.equal((await browserTabs()).find((tab) => tab.url === restoredUrl)?.id, documentLane.id, 'replacement must stay on the logical lane');
  assert.equal((await send({ cmd: 'capture.retry' })).ok, true);
  assert((await observation(documentLane.id)).injectionFailures > 0, 'a real reconciliation attempt must hit the injected API failure');
  const uncaptured = await expectEventually('failed reconciliation is persisted on the replacement lane', persisted,
    (data) => data.tabs.some((tab) => tab.tabId === documentLane.id && tab.status === 'uncaptured'));
  const lost = await emit(documentLane.page, marker(documentLane.name, 'outage'));
  assert.equal(lost.text, marker(documentLane.name, 'outage'));
  await documentLane.page.locator('main p').evaluate((el) => el.remove());
  assert.equal(await documentLane.page.locator('main p').count(), 0, 'the gap marker must be gone before a later Full can recover it');
  await worker.evaluate((id) => globalThis.__continuityProbe.allowInjection(id), documentLane.id);
  assert.equal((await send({ cmd: 'capture.retry' })).ok, true);
  const restoredTab = await expectEventually('replacement tab connects from a fresh document', () => observation(documentLane.id),
    (status) => status.hellos.some((hello) => hello.pageId !== documentLane.initialPageId && hello.reconnects === 0));
  documentLane.restoredPageId = restoredTab.hellos.find((hello) => hello.pageId !== documentLane.initialPageId).pageId;
  assert.equal(await documentLane.page.evaluate(() => window.rendererNonce), replacementNonce, 'retry must restore capture on the same replacement document');
  await Promise.all(lanes.map((lane) => emit(lane.page, marker(lane.name, 'after'))));
  await expectEventually('port outage marker was recovered and every live lane persists after restoration', persisted, (data) =>
    marked(data, port, 'outage', port.initialPageId) &&
    lanes.every((lane) => marked(data, lane, 'after', lane.restoredPageId || lane.initialPageId)));

  const stopWitnesses = await Promise.all(lanes.map((lane) => emit(lane.page, marker(lane.name, 'stop'))));
  const stopped = await send({ cmd: 'stop' });
  assert.equal(stopped?.recording, false, JSON.stringify(stopped));
  assert.equal(stopped.error, undefined, JSON.stringify(stopped));
  const final = await persisted();
  assert(final.endedAt, 'Stop must persist the session end');
  for (const [i, lane] of lanes.entries()) {
    assert(marked(final, lane, 'before', lane.initialPageId), `${lane.name} lost its before marker: ${JSON.stringify(final.markers)}`);
    assert(marked(final, lane, 'after', lane.restoredPageId || lane.initialPageId), `${lane.name} lost its after marker: ${JSON.stringify(final.markers)}`);
    assert(marked(final, lane, 'stop', lane.restoredPageId || lane.initialPageId), `${lane.name} lost its Stop marker: ${JSON.stringify(final.markers)}`);
    const beforeStop = final.endedAt - stopWitnesses[i].at;
    assert(beforeStop >= 0 && beforeStop < 1000, `${lane.name} final DOM mutation did not immediately precede Stop: ${beforeStop}ms`);
  }
  assert(marked(final, port, 'outage', port.initialPageId), 'continuous renderer did not retain its disconnected mutation');
  assert.deepEqual(observedMarkers(final, documentLane, 'outage'), [], 'an uncaptured transient marker must not be credited as captured');
  assert.deepEqual((await observation(steady.id)).hellos, [{ pageId: steady.initialPageId, reconnects: 0 }]);
  const tabRow = (data, lane) => data.tabs.find((tab) => tab.tabId === lane.id);
  const openGap = (tabRow(uncaptured, documentLane).captureGaps || []).find((gap) => gap.from <= lost.at && gap.to === null);
  const gap = (tabRow(final, documentLane).captureGaps || []).find((gap) =>
    Number.isFinite(gap.from) && gap.from <= lost.at && Number.isFinite(gap.to) && gap.to >= lost.at && gap.to <= final.endedAt);
  assert(openGap && gap && openGap.from === gap.from,
    `Failed reconciliation must persist an open gap and close that same interval on recovery: ${JSON.stringify({ lost, open: tabRow(uncaptured, documentLane), final: tabRow(final, documentLane) })}`);
  assert.equal(tabRow(final, documentLane).captureGaps.length, 1, 'one continuous outage should not become multiple intervals');
  for (const lane of [steady, port, idle]) {
    assert.deepEqual(tabRow(final, lane).captureGaps || [], [], `${lane.name} has no known loss; must not report a gap`);
  }
  const studio = await control.evaluate(async ({ id, tabId }) => {
    const store = await import('/db.js'), { buildSession } = await import('/core/session.js');
    const db = await store.openDB();
    try {
      const m = buildSession(await store.loadSession(db, id));
      const lane = m.tabs.find(t => t.tabId === tabId);
      return { idle: lane.idle, life: lane.life, interruptions: m.accounting.interruptions?.map(r => r.tabId) };
    } finally { db.close(); }
  }, { id: initial.sessionId, tabId: idle.id });
  assert.deepEqual(studio, { idle: true, life: [], interruptions: [documentLane.id] });
  console.log(JSON.stringify({
    lanes: lanes.map((lane) => ({ lane: lane.name, tabId: lane.id, before: lane.initialPageId, after: lane.restoredPageId || lane.initialPageId, throughStop: true })),
    portRecovery: { blockedReconnects: restoredPort.blocked, sameRenderer: true, outagePersisted: true },
    gaps: [{ lane: documentLane.name, marker: lost.text, at: lost.at, ...gap, reason: 'replacement document was uncaptured after reconciliation failed' }],
    eligibleIdleLane: { captured: true, idle: studio.idle, observedGaps: 0 },
    chunks: final.chunks,
    ms: Date.now() - started,
  }));
} finally {
  await context?.close();
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(profile, { recursive: true, force: true });
}
