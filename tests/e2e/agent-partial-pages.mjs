import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, rm } from 'node:fs/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { cliHeld } from './held-tabs.mjs';

const gate = Promise.withResolvers();
const site = createServer(async (req, res) => {
  if (req.url === '/wait.js') {
    await gate.promise;
    res.writeHead(200, { 'content-type': 'application/javascript' });
    return res.end();
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>Orders</title>${req.url === '/ready' ? '' : '<script src="/wait.js"></script>'}
    <h1>Local order review</h1><button onclick="this.textContent='Verified'">Check</button>`);
});
const b = await mediaBrowser({ name: 'partial-pages', dumps: [], allowLoopback: true });
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}/`;
  const owner = await b.ctx.page(pageUrl('agent.html'));
  await poll(() => owner.evaluate(() => !!window.offview), 'command page');
  const key = 'mixed-task';
  const cli = (...args) => b.cli('--session-key', key, ...args);
  const call = async cmd => {
    const reply = await owner.evaluate(([cmd, sessionKey]) => window.offview.call(cmd, { sessionKey }, 'aside'), [cmd, key]);
    assert.equal(reply.ok, true, reply.error?.message);
    return reply.result;
  };
  const open = name => owner.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id, base + name);
  const ready = await open('ready');
  const active = await b.ctx.target(base + 'ready');
  const steps = await open('steps');
  const empty = await open('empty');
  await poll(() => owner.evaluate(async ids => (await Promise.all(ids.map(id => chrome.tabs.get(id)))).every(t => t.url.startsWith('http:')), [steps, empty]), 'blocked pages');
  const start = await cliHeld(b, key, cli, [ready, steps, empty]);
  assert.deepEqual(start.tabs.map(t => t.outcome), ['added', 'added', 'added']);
  await poll(async () => (await call('health')).tabs.find(t => t.tabId === ready)?.pageReady, 'healthy document');
  await active.evaluate(() => document.querySelector('button').click());
  await owner.evaluate(async ([sessionId, tabId]) => {
    const { openDB, writeSharedChunk, gzip } = await import('/db.js');
    const db = await openDB();
    const now = Date.now();
    await writeSharedChunk(db, { pageId: 'steps', tabId, t0: now, t1: now, seq: 0, n: 0, full: 0, ...await gzip('[]') },
      [{ sessionId, steps: [{ tabId, ts: now, kind: 'scroll', label: 'Scroll' }] }], [], 0);
    db.close();
  }, [start.sessionId, steps]);
  const live = await call('status');
  const stop = await cli('stop', '--export', 'walkthrough', '--presentation', 'plain');
  const w = stop.walkthrough;
  const guide = w.sop?.path ? await readFile(w.sop.path, 'utf8') : '';
  const status = await cli('status');
  const get = await cli('show', start.sessionId);
  const job = w.jobId && await cli('job', w.jobId);
  const evidence = await owner.evaluate(async id => {
    const { openDB, getAllBySession } = await import('/db.js');
    const db = await openDB();
    const tabs = await getAllBySession(db, 'tabs', id);
    const chunks = await getAllBySession(db, 'chunks2', id);
    const pages = await getAllBySession(db, 'replayPages', id);
    db.close();
    return tabs.map(t => ({ id: t.tabId, events: chunks.filter(c => c.tabId === t.tabId).map(c => c.n),
      saved: pages.some(p => p.tabId === t.tabId && Number.isFinite(p.firstFull)) }));
  }, start.sessionId);
  assert.deepEqual(evidence.find(t => t.id === steps).events, [0]);
  assert.deepEqual(evidence.find(t => t.id === empty).events, []);
  assert.deepEqual(evidence.filter(t => t.saved).map(t => t.id), [ready]);
  assert.deepEqual([live.last.tabs, live.last.capturedTabs, live.last.readyTabs, live.last.unreadyTabs, live.last.closedTabs], [3, 1, 1, 2, 0]);
  assert.match(live.recordingAlert, /1 ready, 2 not ready/);
  console.log('PASS live: one ready, one step-only, one without a batch');
  assert.equal(w.status, 'done');
  assert.ok(w.video.path);
  assert.equal(w.partial, true);
  assert.equal(job.partial, true);
  const { missedTabs, ...counts } = job.tabCounts;
  assert.deepEqual(counts, { tabs: 3, capturedTabs: 1, closedTabs: 0 });
  assert.deepEqual(missedTabs.map(t => [t.tabId, t.reason]).sort(), [[steps, 'no_snapshot'], [empty, 'no_snapshot']].sort(), 'both tabs without a page are named');
  assert.equal(stop.recordingSummary.capturedTabs, 1);
  assert.equal(get.recording.capturedTabs, 1);
  for (const text of [stop.recordingAlert, status.recordingAlert, get.recordingAlert, job.recordingAlert, w.warnings.join(' '), guide, (await call('recording.sop')).markdown]) {
    assert.match(text, /Partial tab coverage: saved snapshots for 1 of 3 observed tabs\. 2 without a snapshot/);
  }
  assert.match(guide, /Partial walkthrough/);
  console.log('PASS protected movie retained; Stop, job, status, Show and guides disclose the missing sources');
} finally {
  gate.resolve();
  await b.close();
  site.close();
  await rm(b.dir, { recursive: true, force: true });
}
