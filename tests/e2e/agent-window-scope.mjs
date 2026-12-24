import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { holdIn } from './held-tabs.mjs';

const b = await mediaBrowser({ name: 'agent-window', dumps: [], allowLoopback: true });
const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<title>${req.url}</title><p>${req.url}</p><input>`);
});
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}/`;
  const ctl = b.settings;
  const caller = await b.ctx.page(pageUrl('agent.html'));
  await poll(() => caller.evaluate(() => !!window.offview), 'command page');
  const task = await caller.evaluate(async () => (await chrome.tabs.getCurrent()).windowId);
  const call = (cmd, args) => caller.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, args]);
  const open = async (windowId, label) => {
    const url = base + label;
    const tab = await ctl.evaluate(opts => chrome.tabs.create(opts), { windowId, url, active: false });
    const page = await b.ctx.target(url);
    await poll(() => page.evaluate(() => !!document.querySelector('p')), label);
    return { id: tab.id, page };
  };
  const stored = id => ctl.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const { tabs, chunks, steps, session } = await loadSession(db, id);
      const ids = rows => [...new Set(rows.map(r => r.tabId))].sort();
      return { windowId: session.windowId, tabs: ids(tabs), chunks: ids(chunks), steps: ids(steps), text: JSON.stringify(chunks) };
    } finally { db.close(); }
  }, id);
  const existing = await open(task, 'existing');
  await open(task, 'unclaimed');
  const key = { sessionKey: 'existing-page' };
  const first = await call('start', key);
  await holdIn(b.ctx, key.sessionKey, existing.id);
  const person = await b.ctx.page(base + 'personal-input', { newWindow: true });
  await poll(() => person.evaluate(() => document.hasFocus() && !!document.querySelector('input')), 'foreground input');
  const front = await ctl.evaluate(async () => {
    window.changes = [];
    chrome.windows.onFocusChanged.addListener(id => changes.push(id));
    chrome.tabs.onActivated.addListener(info => changes.push(info.tabId));
    return (await chrome.windows.getLastFocused()).id;
  });
  assert.notEqual(front, task);
  await person.evaluate(() => document.querySelector('input').focus());
  let inputs = 0;
  async function checkFocus() {
    assert.deepEqual(await ctl.evaluate(async () => [(await chrome.windows.getLastFocused()).id, changes]), [front, []]);
    assert.ok(await person.evaluate(() => document.hasFocus() && document.activeElement.matches('input')));
    await person.cdp.send('Input.insertText', { text: 'x' });
    assert.equal(await person.evaluate(() => document.querySelector('input').value.length), ++inputs);
  }
  const change = (tab, text) => tab.page.evaluate(t => { document.querySelector('p').textContent = t; }, text);
  await checkFocus();
  await open(front, 'personal-switch');
  await change(existing, 'updated-after-switch');
  await delay(1100);
  assert.ok((await call('stop', key)).ok);
  const after = await stored(first.result.sessionId);
  assert.deepEqual(after.tabs, [existing.id]);
  assert.deepEqual(after.chunks, after.tabs);
  assert.match(after.text, /updated-after-switch/);
  console.log('PASS an explicitly claimed tab keeps its delayed content after switching windows');

  for (const key of [{ sessionKey: 'background' }, {}]) {
    await checkFocus();
    const start = await call('start', { ...key, scope: 'window' });
    assert.deepEqual(start.result.scope.tabIds, []);
    const label = key.sessionKey || 'unkeyed';
    const unrelated = await open(front, 'personal-' + label);
    const work = await open(task, 'work-' + label);
    assert.equal((await call('tabs.add', { ...key, tabIds: [existing.id] })).result.tabs[0].outcome, 'not_yours');
    await holdIn(b.ctx, key.sessionKey, existing.id);
    await checkFocus();
    await change(unrelated, 'personal-update');
    await change(work, 'new-task-update');
    await change(existing, 'claimed-update-' + label);
    await delay(1100);
    assert.ok((await call('stop', key)).ok);
    await checkFocus();
    const saved = await stored(start.result.sessionId);
    assert.deepEqual(saved.tabs, [existing.id, work.id].sort());
    assert.deepEqual(saved.chunks, saved.tabs);
    assert.ok(saved.steps.every(id => saved.tabs.includes(id)));
    assert.doesNotMatch(saved.text, /personal|unclaimed/);
    assert.match(saved.text, /new-task-update/);
    assert.ok(saved.text.includes('claimed-update-' + label));
    assert.equal(saved.windowId, task);
    assert.equal(start.result.scope.windowId, task);
    console.log('PASS only new caller-window tabs and claimed existing work persist:', label);
  }

  const cli = await b.cli('start', '--window');
  const [mcp] = await b.mcp([{ name: 'offview_start', arguments: { scope: 'window', sessionKey: 'bridge' } }]);
  assert.equal(mcp.isError, true);
  for (const reply of [cli, JSON.parse(mcp.content[0].text)]) {
    assert.equal(reply.error.code, 'bad_request');
    assert.match(reply.error.message, /windowId/);
  }
  assert.equal((await call('start', { scope: 'window', windowId: 999999999 })).error.code, 'not_found');
  assert.equal((await call('start', { scope: 'window', tabIds: [existing.id] })).error.code, 'bad_request');
  assert.equal((await b.cli('status')).recording, false);
  assert.equal((await b.cli('status', '--session-key', 'bridge')).recording, false);
  await checkFocus();
  console.log('PASS callerless CLI and MCP, missing and conflicting targets never start a recording');

  const named = await b.cli('start', '--window', task);
  assert.equal(named.scope.windowId, task);
  await open(front, 'personal-cli');
  const work = await open(task, 'named-task');
  await checkFocus();
  await change(work, 'named-window-update');
  await delay(1100);
  assert.equal((await b.cli('stop')).sessionId, named.sessionId);
  const saved = await stored(named.sessionId);
  assert.deepEqual(saved.tabs, [work.id]);
  assert.deepEqual(saved.chunks, saved.tabs);
  assert.match(saved.text, /named-window-update/);
  await checkFocus();
  console.log('PASS an explicit CLI task window takes its new page without taking focus');
} finally {
  await b.close();
  site.close();
  await rm(b.dir, { recursive: true, force: true });
}
