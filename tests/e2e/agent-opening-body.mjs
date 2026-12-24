import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';

const gate = Promise.withResolvers();
const frameGate = Promise.withResolvers();
const report = '<h1>Shipment report</h1><p>Departures at midday are open for booking.</p>';
const bodies = {
  useful: report + '<input value="test-input-echo"><div contenteditable>test-typed-echo</div>',
  hidden: `<div style="opacity:0">${report}</div>`,
  spinner: '<div role="status" aria-busy="true"><h1>Loading</h1><p>Please wait while the workspace is loading.</p></div>',
  partial: '<h1>Shipment report</h1>',
  blank: '',
};
const site = createServer(async (req, res) => {
  if (req.url === '/hold.js') {
    await frameGate.promise;
    res.writeHead(200, { 'content-type': 'application/javascript' });
    return res.end();
  }
  if (req.url === '/load.js') {
    await gate.promise;
    res.writeHead(200, { 'content-type': 'application/javascript' });
    return res.end(`history.replaceState({}, '', '/next');document.querySelector('main').innerHTML='<h1>Final schedule</h1>';`);
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url === '/frame') return res.end('<p>Nested schedule</p>');
  if (req.url === '/frame-only') return res.end('<body><iframe src="/frame"></iframe><script src="/hold.js"></script>');
  if (req.url === '/busy-image') return res.end(`<main aria-busy="true"><img width="80" height="80"
    src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="></main><script src="/hold.js"></script>`);
  res.end(`<!doctype html><title>Fixture</title><body><main>${bodies[req.url.slice(1)] ?? ''}</main>
    <script src="/load.js"></script><b>Late fragment</b><iframe src="/frame"></iframe>`);
});
const b = await mediaBrowser({ name: 'opening-body', dumps: [], bridge: false, allowLoopback: true });
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}/`;
  const owner = await b.ctx.page(pageUrl('agent.html'));
  await poll(() => owner.evaluate(() => !!window.offview), 'agent page');
  const call = async (cmd, args = {}) => {
    const reply = await owner.evaluate(([cmd, args]) => window.offview.call(cmd, { ...args, sessionKey: 'opening' }, 'aside'), [cmd, args]);
    assert.ok(reply.ok, reply.error?.message);
    return reply.result;
  };
  const { sessionId } = await call('start', { strict: true, quality: 'full' });
  const { openPrefix } = await call('delegate');
  const tabs = {};
  for (const name of Object.keys(bodies)) {
    const url = base + name;
    tabs[name] = await owner.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id, openPrefix + encodeURIComponent(url));
    const page = await b.ctx.target(url);
    await poll(() => page.evaluate(() => !!document.querySelector('main')), 'document body');
    assert.equal(await page.evaluate(() => document.readyState), 'loading');
  }
  const facts = () => owner.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const { chunks, steps } = await loadSession(db, id);
      return {
        full: chunks.flatMap(c => c.events.map((e, i, all) => ({ e, at: all.slice(0, i).findLast(x => x.type === 4)?.data.href })).filter(({ e }) => e.type === 2).map(({ e, at }) => ({ id: c.tabId, ts: e.timestamp, at,
          early: JSON.stringify(e).includes('Shipment report'), final: JSON.stringify(e).includes('Final schedule') }))),
        routes: steps.filter(s => s.kind === 'spa').map(s => ({ id: s.tabId, ts: s.ts })),
        leaked: /test-input-echo|test-typed-echo/.test(JSON.stringify(chunks)),
      };
    } finally { db.close(); }
  }, sessionId);
  await poll(async () => {
    const { tabs } = await call('health');
    return tabs.length === 5 && tabs.every(t => t.state === 'ok');
  }, 'attached recorders');
  const opening = await facts();
  assert.deepEqual(opening.full.map(f => f.id), [tabs.useful]);
  assert.ok(opening.full[0].early && !opening.leaked);
  assert.ok((await call('health')).tabs.every(t => t.pageReady === false));
  console.log('PASS only the useful visible body saved an early protected snapshot, none signaled readiness');
  gate.resolve();
  await poll(async () => (await call('health')).tabs.filter(t => t.pageReady).length === 5, 'confirmed task pages');
  const frameOnly = await owner.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id,
    openPrefix + encodeURIComponent(base + 'frame-only'));
  const framePage = await b.ctx.target(base + 'frame-only');
  const busyImage = await owner.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id,
    openPrefix + encodeURIComponent(base + 'busy-image'));
  const imagePage = await b.ctx.target(base + 'busy-image');
  await poll(() => imagePage.evaluate(() => document.images[0]?.naturalWidth === 1), 'loaded image inside busy region');
  await poll(async () => (await call('health')).tabs.find(t => t.tabId === frameOnly)?.pageReady, 'frame-only recovery', 16000);
  assert.equal(await framePage.evaluate(() => document.readyState), 'loading');
  console.log('PASS the worker still recovers a frame-only page with a stalled parser');
  await poll(async () => (await facts()).full.some(f => f.id === busyImage), 'busy-region image recovery', 10000);
  assert.equal(await imagePage.evaluate(() => document.readyState), 'loading');
  console.log('PASS busy-region media survives blocked parsing');
  await call('stop');
  const saved = await facts();
  assert.equal(saved.leaked, false);
  assert.deepEqual(saved.full.filter(f => f.final).map(f => f.id).sort(), Object.values(tabs).sort());
  const route = saved.routes.find(r => r.id === tabs.useful);
  assert.ok(route.ts > opening.full[0].ts);
  const final = saved.full.find(f => f.id === tabs.useful && f.final);
  // The step is stamped by the browser and the checkpoint by the page, some milliseconds apart either way. What belongs
  // together is told by the recording itself: the address written with the checkpoint is the one the step went to.
  assert.ok(Math.abs(final.ts - route.ts) < 1000, `${final.ts - route.ts} ms apart`);
  assert.equal(final.at, base + 'next');
  console.log('PASS the replacement body has its own checkpoint on the real route clock');
  const viewer = await b.ctx.page(pageUrl('viewer.html?session=' + sessionId));
  await poll(() => viewer.evaluate(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs')), 'Studio');
  await viewer.evaluate(id => window.__abx.stage.setPinned(id), tabs.useful);
  await poll(() => viewer.evaluate(id => window.__abx.stage.mainId === id && !!window.__abx.stage.tiles.get(id)?.r, tabs.useful), 'selected task tab');
  for (const early of [true, false]) {
    await viewer.evaluate(t => {
      const s = window.__abx;
      s.T = t ?? s.model.end;
      s.stage.seek(s.T, { exact: true });
    }, early ? opening.full[0].ts + 1 : null);
    await poll(() => viewer.evaluate(early => {
      const stage = window.__abx.stage;
      const body = stage.tiles.get(stage.mainId)?.r?.iframe.contentDocument?.body;
      if (!body) return false;
      return early ? body.innerText.includes('Shipment report') && !body.innerText.includes('Final schedule')
        : body.innerText.includes('Final schedule') && body.innerText.includes('Late fragment') &&
          body.querySelector('iframe')?.contentDocument?.body.innerText.includes('Nested schedule');
    }, early), early ? 'original view' : 'final view and parser-appended frame');
  }
  console.log('PASS Studio replays the original view, later route, late fragment and nested frame');
} finally {
  gate.resolve();
  frameGate.resolve();
  await b.close();
  site.close();
  await rm(b.dir, { recursive: true, force: true });
}
