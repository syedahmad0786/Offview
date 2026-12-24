import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { holdTabs } from './held-tabs.mjs';

const rig = await createRig();
try {
  await rig.send({ cmd: 'agent.consent', set: { enabled: true } });
  const control = await rig.browser.newPage();
  await control.goto(new URL('/agent.html', rig.worker.url()).href);
  const sessionKey = randomUUID();
  const call = async (cmd, args = {}) => {
    const reply = await control.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, { ...args, sessionKey }]);
    assert.ok(reply.ok, reply.error?.message);
    return reply.result;
  };
  const parent = await rig.browser.newPage();
  await parent.goto(rig.base + '/parent');
  const id = await control.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, parent.url());
  const { sessionId } = await call('start');
  await holdTabs(rig.worker, sessionKey, id);
  await waitFor(async () => (await call('health')).tabs.some(t => t.tabId === id && t.pageReady), 'parent snapshot');
  await rig.worker.evaluate(() => {
    const run = chrome.scripting.executeScript.bind(chrome.scripting);
    chrome.scripting.executeScript = async opts => {
      if (opts.func?.toString().includes('__abxActive')) await new Promise(resolve => setTimeout(resolve, 1200));
      return run(opts);
    };
  });
  const popup = parent.waitForEvent('popup');
  await parent.evaluate(url => { window.open(url, '_blank', 'popup,width=640,height=400'); }, rig.base + '/child');
  const child = await popup;
  await child.waitForSelector('#go');
  await sleep(150);
  await child.click('#go');
  const tabId = await control.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, child.url());
  assert.ok((await call('status')).scope.descendants.includes(tabId));
  await sleep(1500);
  await call('stop', { export: { video: false, sop: false } });
  const { rows } = await rig.data(sessionId);
  assert.equal(rows.steps.filter(s => s.tabId === tabId && s.kind === 'click').length, 1);
  assert.ok(rows.chunks2.some(c => c.tabId === tabId && c.full));
  console.log('PASS the verified popup records its first click while the ordinary injection probe is delayed.');
} finally {
  await rig.close();
}
