import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
try {
  await rig.control.evaluate(() => chrome.storage.local.set({ abxSettings: { quality: 'full', recordCanvas: true, openViewerOnStop: false } }));
  const page = await rig.browser.newPage();
  await page.goto(rig.base + '/still');
  await page.evaluate(() => {
    document.body.innerHTML = `<button id="view">Open orders</button><div id="table" style="height:2500px"></div>
      <input aria-label="Search"><textarea aria-label="Note"></textarea><div contenteditable="true" aria-label="Description"></div>
      <input type="password" aria-label="Password"><div id="component"></div>`;
    document.querySelector('#component').attachShadow({ mode: 'open' }).innerHTML = '<input aria-label="Filter">';
    document.querySelector('#view').onclick = () => history.pushState(null, '', '/orders');
  });
  const id = await rig.control.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    return (await chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tab', tabIds: [tab.id] } })).sessionId;
  }, page.url());
  await waitFor(async () => (await rig.data(id)).rows.chunks2.some(c => c.full), 'first snapshot');
  await page.click('#view');
  await sleep(440);
  const start = Date.now();
  await page.evaluate(async () => {
    const table = document.querySelector('#table');
    const refresh = () => {
      for (let i = 0; i < 6; i++) {
        const cell = table.appendChild(document.createElement('div'));
        cell.dispatchEvent(new Event('input', { bubbles: true }));
      }
    };
    refresh();
    setTimeout(() => scrollTo(0, 250), 420);
    setTimeout(() => scrollTo(0, 610), 610);
    setTimeout(refresh, 2895);
    for (let i = 0; i < 3848; i++) {
      table.dataset.row = i;
      await Promise.resolve();
    }
  });
  await sleep(5000);
  const end = Date.now();
  await page.evaluate(() => {
    const el = document.querySelector('input');
    el.value = 'ScriptedSearch837';
    el.dispatchEvent(new InputEvent('input', { bubbles: true }));
  });
  await sleep(120);
  const edits = Date.now();
  await page.fill('[aria-label="Search"]', 'BrowserSearch642');
  await page.focus('textarea');
  await page.keyboard.type('KeyboardNote775');
  await page.fill('[contenteditable]', 'EditorText617');
  await page.fill('[aria-label="Filter"]', 'ShadowEdit532');
  await page.fill('[type=password]', 'MaskedValue930');
  await page.keyboard.press('Tab');
  await rig.send({ cmd: 'stop', openViewer: false });
  await waitFor(async () => (await rig.catalog(id))?.file, 'sealed recording', 60000);
  await rig.restart();
  const data = await rig.data(id);
  const steps = data.rows.steps.filter(s => s.kind === 'type');
  const windowEvents = JSON.parse(data.text).flatMap(c => c.events).filter(e => e.timestamp >= start && e.timestamp < end && e.type === 3);
  const count = source => windowEvents.filter(e => e.data.source === source).length;
  const labels = steps.filter(s => s.ts >= edits).map(s => s.target);
  console.log({ mutations: count(0), scrolls: count(3), inputs: count(5), phantom: steps.filter(s => s.ts < end).length, labels });
  assert.ok(count(0) > 100 && count(3) > 0);
  assert.equal(count(5), 0);
  assert.equal(steps.filter(s => s.ts < edits).length, 0);
  assert.deepEqual(labels, ['Search', 'Note', 'Description', 'Filter', 'Password']);
  for (const value of ['ScriptedSearch837', 'BrowserSearch642', 'KeyboardNote775', 'EditorText617', 'ShadowEdit532']) {
    assert.ok(data.text.includes(value), `missing original: ${value}`);
  }
  assert.doesNotMatch(data.text + JSON.stringify(data.rows), /MaskedValue930/);
  assert.doesNotMatch(JSON.stringify(steps), /ScriptedSearch837|BrowserSearch642|KeyboardNote775|EditorText617|ShadowEdit532/);
} finally {
  await rig.close();
}
