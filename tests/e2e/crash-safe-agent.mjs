// Crash-safe recordings, for agents: after the browser was killed and its store deleted, the agent that owned a
// recording learns from status and health that it was interrupted and up to when it was kept; another agent learns
// nothing of it; Agent control is still on (its switches are not in the lost store); the caller's key is in no file.
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
const E = (p) => new URL('/' + p, rig.worker.url()).href;
async function agent(query) {
  const page = await rig.browser.newPage();
  await page.goto(E('agent.html?' + query));
  await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
  const out = await page.evaluate(() => { const text = document.getElementById('result').textContent; try { return JSON.parse(text); } catch (e) { return { ok: document.body.dataset.state === 'ok', markdown: text }; } });
  await page.close();
  return out;
}
try {
  await rig.control.goto(E('settings.html#agent'));
  await rig.control.waitForSelector('#agent-on');
  await rig.control.click('label[for="agent-on"]');
  await waitFor(async () => (await rig.send({ cmd: 'agent.consent' })).enabled, 'Agent control to be on');

  // an agent's own recording, with the page it opened
  const page = await rig.browser.newPage();
  await page.goto(E('agent.html?cmd=open&sessionKey=task-a&start=true&agent=aside&url=' + encodeURIComponent(rig.base + '/a1')));
  await page.waitForURL(rig.base + '/a1', { timeout: 10000 });
  await page.waitForLoadState('load');
  const live = await agent('cmd=status&sessionKey=task-a&agent=aside');
  assert.ok(live.ok && live.result.recording === true && live.result.sessionId, JSON.stringify(live));
  const id = live.result.sessionId;
  await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'the first snapshot');
  await page.click('#go');
  await sleep(4000);
  const callerKey = (await rig.data(id)).session.startedBy?.callerKey;
  assert.ok(callerKey, 'the recording belongs to a caller');
  assert.equal((await rig.rawText(id)).includes(callerKey), false, 'the caller\'s key is in no file');

  await rig.hardKill();
  const killedAt = Date.now();
  await rig.dropIndexedDB();
  await rig.boot();
  const report = await waitFor(() => rig.local('abxSafeReport'), 'the recovery report', 20000);
  assert.deepEqual(report.recovered.map((r) => [r.id, r.interrupted]), [[id, true]]);
  assert.equal((await rig.send({ cmd: 'agent.consent' })).enabled, true, 'Agent control is still on');
  const row = (await rig.data(id)).session;
  assert.equal(row.startedBy?.callerKey, callerKey, 'the restored recording belongs to the same caller');

  // status: not recording, and why
  const status = await agent('cmd=status&sessionKey=task-a&agent=aside');
  assert.ok(status.ok && status.result.recording === false, JSON.stringify(status));
  const stopped = status.result.stopped;
  assert.ok(stopped, 'status says what became of the recording: ' + JSON.stringify(status.result));
  assert.equal(stopped.sessionId, id);
  assert.equal(stopped.reason, 'interrupted');
  assert.match(stopped.note, /stopped without warning.*kept up to its last saved moment/);
  assert.ok(stopped.interrupted.keptUntil <= killedAt && killedAt - stopped.interrupted.keptUntil < 8000, JSON.stringify(stopped));
  assert.equal(stopped.interrupted.keptUntil, row.endedAt);

  // health: stopped, interrupted, the same recording
  const health = await agent('cmd=health&sessionKey=task-a&agent=aside');
  assert.ok(health.ok, JSON.stringify(health));
  assert.equal(health.result.state, 'stopped');
  assert.equal(health.result.sessionId, id);
  assert.equal(health.result.interrupted.keptUntil, row.endedAt);
  assert.equal(health.result.stopped.reason, 'interrupted');
  assert.equal(JSON.stringify(health.result).includes(callerKey), false);
  assert.equal(JSON.stringify(health.result).includes('localhost'), false, 'health carries no address');

  // reading the recording says so too
  const got = await agent('cmd=recording.get&sessionKey=task-a&agent=aside&id=' + id);
  assert.ok(got.ok, JSON.stringify(got).slice(0, 400));
  assert.ok(JSON.stringify(got.result).includes('"keptUntil":' + row.endedAt), JSON.stringify(got.result).slice(0, 900));
  assert.equal(got.result.stopped?.reason, 'interrupted');

  // another agent learns nothing of it
  const other = await agent('cmd=status&sessionKey=task-b&agent=aside');
  assert.ok(other.ok && other.result.recording === false && !other.result.stopped && !JSON.stringify(other.result).includes(id), JSON.stringify(other));
  const otherHealth = await agent('cmd=health&sessionKey=task-b&agent=aside');
  assert.equal(JSON.stringify(otherHealth).includes(id), false, JSON.stringify(otherHealth));
  assert.ok(!otherHealth.result?.interrupted);

  // the agent starts again under the same key: a new recording, never the restored one made live again
  const again = await agent('cmd=start&sessionKey=task-a&agent=aside');
  assert.ok(again.ok && again.result.recording === true && again.result.sessionId !== id, JSON.stringify(again));
  assert.ok((await rig.data(id)).session.endedAt, 'the restored recording stays ended');
  await agent('cmd=stop&sessionKey=task-a&agent=aside');
  console.log('interrupted agent recording: status and health say so, kept until ' + (killedAt - stopped.interrupted.keptUntil) + ' ms before the kill');
  console.log('crash-safe-agent: ok');
} finally {
  await rig.close();
}
