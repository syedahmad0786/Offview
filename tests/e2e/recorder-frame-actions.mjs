import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const profile = await mkdtemp(join(tmpdir(), 'offview-frames-'));
const server = createServer((req, res) => {
  const name = req.url.slice(1);
  const children = name === 'parent' ? `<iframe src="/child"></iframe><iframe src="http://localhost:${server.address().port}/outside"></iframe>`
    : name === 'child' ? '<iframe src="/nested"></iframe>' : '';
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Actions</title><style>iframe { display: block; width: 460px; height: 260px; }</style>
    <button>Approve ${name}</button><output></output>
    <label><input type="checkbox">Confirm ${name}</label><input type="text" aria-label="Subject">${children}
    <script>
      window.done = [];
      window.pointers = [];
      document.addEventListener('click', () => pointers.push(Date.now()), true);
      const button = document.querySelector('button');
      button.onclick = e => {
        done.push({ ts: Date.now(), label: button.textContent, trusted: e.isTrusted });
        document.querySelector('output').textContent = 'Applied ' + button.textContent;
      };
    </script>`);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium', headless: true, args: [`--load-extension=${ext}`, `--disable-extensions-except=${ext}`],
});
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/parent`);
  const control = await ctx.newPage();
  await control.goto(new URL('/settings.html', sw.url()).href);
  const tabId = await control.evaluate(async url => (await chrome.tabs.query({})).find(t => t.url === url).id, page.url());
  const send = msg => control.evaluate(m => chrome.runtime.sendMessage(m), msg);
  const start = async () => {
    const r = await send({ cmd: 'start', scope: { mode: 'tab', tabIds: [tabId] } });
    assert.ok(r.recording && r.sessionId);
    await control.waitForFunction(async () => (await chrome.runtime.sendMessage({ cmd: 'stats' })).tabs.captured === 1);
    return r.sessionId;
  };
  const ledger = id => control.evaluate(async sid => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const d = await loadSession(db, sid);
      const events = d.chunks.flatMap(c => c.events);
      return {
        clicks: d.steps.filter(s => s.kind === 'click').map(s => s.label),
        pointers: events.filter(e => e.type === 3 && e.data.source === 2 && e.data.type === 2).map(e => e.timestamp),
        attached: events.filter(e => e.data?.isAttachIframe).length,
        rewrites: events.filter(e => e.type === 3 && e.data.source === 0 && JSON.stringify(e.data).includes('Rewrite finished')).length,
        typed: d.steps.filter(s => s.kind === 'type').map(s => s.label),
        original: JSON.stringify(events).includes('NotForStorage'),
        leaked: JSON.stringify(d.steps).includes('NotForStorage'),
      };
    } finally { db.close(); }
  }, id);
  const click = async name => {
    const frame = page.frames().find(f => f.url().endsWith('/' + name));
    await frame.locator('button').click();
    const hit = await frame.evaluate(() => window.done.at(-1));
    assert.ok(hit.trusted);
    return hit;
  };
  const setFrames = async enabled => {
    await control.locator('label[for="opt-recordIframes"]').click();
    await control.waitForFunction(async v => (await chrome.storage.local.get('abxSettings')).abxSettings.recordIframes === v, enabled);
  };
  const stop = async () => assert.equal((await send({ cmd: 'stop', openViewer: false })).recording, false);
  const addFrame = async () => {
    await page.evaluate(() => new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.onload = () => resolve();
      frame.src = '/later';
      document.body.appendChild(frame);
    }));
    return click('later');
  };

  await control.locator('#recording .st-advanced > summary').click();
  await setFrames(false);
  const blocked = await start();
  for (const frame of ['parent', 'child', 'nested', 'outside']) await click(frame);
  await addFrame();
  await stop();

  await page.reload();
  await setFrames(true);
  const first = await start();
  const early = await click('child');
  const joint = await sw.evaluate(id => globalThis.ABX.sessions.start({
    scope: 'tabs', tabIds: [id], startedBy: { agent: 'aside', via: 'page', callerKey: 'frame-task' },
  }), tabId);
  assert.ok(joint.sessionId);
  await sleep(300);
  const child = await click('child');
  const nested = await click('nested');
  await click('outside');
  const inner = page.frames().find(f => f.url().endsWith('/nested'));
  await inner.locator('[aria-label="Subject"]').fill('NotForStorage');
  await inner.locator('label').click();
  const toggleClicks = await inner.evaluate(() => pointers.length - done.length);
  const sameDocument = await inner.evaluate(() => {
    const doc = document;
    doc.open();
    doc.write('<!doctype html><button>Apply rewrite</button><output></output>');
    doc.close();
    doc.querySelector('button').onclick = e => {
      window.rewritten = { ts: Date.now(), trusted: e.isTrusted };
      doc.querySelector('output').textContent = 'Rewrite finished';
    };
    return doc === document;
  });
  assert.ok(sameDocument);
  await inner.locator('button').click();
  const rewrite = await inner.evaluate(() => window.rewritten);
  assert.ok(rewrite.trusted);
  await inner.goto(new URL('/reloaded', page.url()).href);
  const reloaded = await click('reloaded');
  const added = await addFrame();
  await sw.evaluate(() => globalThis.ABX.sessions.stop({ callerKey: 'frame-task' }));
  const rapid = await page.evaluate(() => {
    const button = document.querySelector('button');
    for (const label of ['Review', 'Confirm', 'Confirm']) { button.textContent = label; button.click(); }
    return window.done.slice(-3);
  });
  await stop();
  await sleep(500);
  const off = await ledger(blocked), full = await ledger(first), shared = await ledger(joint.sessionId);
  const joined = ['Clicked ' + child.label, 'Clicked ' + nested.label, 'Checked Confirm nested', 'Clicked Apply rewrite', 'Clicked ' + reloaded.label, 'Clicked ' + added.label];
  const expected = ['Clicked ' + early.label, ...joined, ...rapid.map(hit => 'Clicked ' + hit.label)];
  console.log(JSON.stringify({ off, full, shared }));
  assert.deepEqual(off.clicks, ['Clicked Approve parent']);
  assert.equal(off.attached, 0);
  assert.equal(off.pointers.length, 1);
  assert.deepEqual(shared.clicks, joined);
  assert.deepEqual(full.clicks, expected);
  assert.equal(shared.pointers.length, 5 + toggleClicks);
  for (const d of [full, shared]) {
    assert.ok(d.original);
    assert.ok(!d.leaked);
    assert.equal(d.rewrites, 1);
    assert.deepEqual(d.typed, ['Typed in Subject']);
    for (const hit of [child, nested, rewrite, reloaded, added]) assert.ok(d.pointers.some(ts => Math.abs(ts - hit.ts) < 100));
  }
  assert.equal(full.pointers.length - shared.pointers.length, 1 + rapid.length);
  console.log('PASS frame switch, shared snapshots, nested actions, masked input and rapid final clicks');
} finally {
  await ctx.close();
  server.close();
  await rm(profile, { recursive: true, force: true });
}
