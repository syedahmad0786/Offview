import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { configureAgent } from '../../agent/install-agents.mjs';
import { cliHeld, holdIn } from './held-tabs.mjs';

const b = await mediaBrowser({ name: 'coverage', dumps: [], allowLoopback: true });
const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<title>Private fixture</title><h1>Local sample</h1>');
});
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${site.address().port}/`;
  const key = 'private-key';
  const cli = (...args) => b.cli('--session-key', key, ...args);
  const ctl = b.settings;
  const open = addr => ctl.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id, addr);
  const command = async query => {
    const id = await open(pageUrl(`agent.html?cmd=${query}&key=${key}&agent=aside`));
    const page = await b.ctx.target(pageUrl('agent.html?ran=' + query.split('&')[0]));
    const result = await poll(() => page.evaluate(() => window.offviewResult && {
      title: document.title, text: document.querySelector('#result-status').textContent, ...window.offviewResult,
    }), query, 20000);
    await ctl.evaluate(id => chrome.tabs.remove(id), id);
    return result;
  };
  const task = await open(url + 'work');
  const child = await open(url + 'delegated');
  await poll(() => ctl.evaluate(async ids => (await Promise.all(ids.map(id => chrome.tabs.get(id)))).every(t => t.status === 'complete'), [task, child]), 'work');
  const start = await cliHeld(b, key, cli, task);
  assert.equal(start.tabs[0].outcome, 'added');
  const separate = await cliHeld(b, 'separate', (...args) => b.cli('--session-key', 'separate', ...args), child);
  assert.notEqual(start.sessionId, separate.sessionId);
  await b.cli('--session-key', 'separate', 'stop');
  assert.equal((await cli('status')).sessionId, start.sessionId);
  assert.match((await command(`health&check=delegated&tabIds=${child}`)).text, /unverified/);
  await ctl.evaluate(id => chrome.tabs.remove(id), task);
  await new Promise(resolve => setTimeout(resolve, 5100));
  const empty = await command('health');
  console.log('After last page closed:', empty.title, empty.text, empty.result?.state, empty.result?.tabs.length);
  assert.match(empty.text, /No task page/);
  assert.match(empty.title, /warning/i);
  assert.match((await command('status')).text, /No task page|gap/i);
  assert.match((await cli('health', '--check', 'pages')).recordingAlert, /No task page/);
  assert.equal((await cli('stop')).sessionId, start.sessionId);
  assert.equal((await cli('status')).recording, false);
  console.log('PASS independently stopped child never covers or finishes its still-running parent');
  const fresh = await open(url + 'owned');
  await poll(() => ctl.evaluate(async id => (await chrome.tabs.get(id)).status === 'complete', fresh), 'fresh');
  await cliHeld(b, key, cli, fresh);
  const ready = await command(`health&check=pages&tabIds=${fresh}`);
  assert.ok(ready.ok);
  const hasReadiness = 'pageReady' in ready.result.tabs[0];
  const checkReady = result => {
    if (hasReadiness) assert.equal(result.recordingAlert, undefined);
    else assert.match(result.recordingAlert, /unverified/);
  };
  checkReady(ready.result);
  const delegated = await command(`health&check=delegated&tabIds=${child}`);
  assert.match(delegated.text, /Delegated page coverage is unverified/);
  assert.doesNotMatch(delegated.text, /private-key|Private fixture|127\.0\.0\.1/);
  assert.deepEqual(delegated.result.tabs.map(t => t.tabId), [fresh]);
  assert.match((await cli('health', '--check', 'delegated')).recordingAlert, /unverified/);
  const [mcp] = await b.mcp([{ name: 'offview_health', arguments: { sessionKey: key, check: 'delegated', tabIds: [child] } }]);
  assert.match(JSON.parse(mcp.content[0].text).recordingAlert, /unverified/);
  assert.match((await command(`tabs.add&tabIds=999999999`)).text, /not added/);
  assert.match((await command(`tabs.add&tabIds=${child}`)).text, /not added/);
  await holdIn(b.ctx, key, child);
  const joined = await command('health&check=pages');
  checkReady(joined.result);
  const attached = await cli('health', '--check', 'delegated', '--tab-ids', String(child));
  checkReady(attached);
  assert.ok(attached.tabs.find(t => t.tabId === child)?.lastWriteAt > 0);
  console.log('PASS work and delegation checks: page, CLI and MCP; health never claims a missing child');
  await ctl.evaluate(() => document.querySelector('label[for="agent-export"]').click());
  await poll(() => ctl.evaluate(async () => !(await chrome.runtime.sendMessage({ cmd: 'agent.consent' })).allowExport), 'blocked export');
  const stopped = await command('stop&export=walkthrough&presentation=plain');
  assert.ok(stopped.ok);
  assert.equal(stopped.result.walkthrough.code, 'forbidden');
  assert.match(stopped.result.recordingAlert, /No video/);
  assert.match(stopped.title, /warning/i);
  assert.match(configureAgent('aside', null, null), /recordingAlert`: say in plain words what is missing/);
  console.log('PASS Stop succeeded without delivery; visible alert and installed skill contract');
} finally {
  await b.close();
  site.close();
  await rm(b.dir, { recursive: true, force: true });
}
