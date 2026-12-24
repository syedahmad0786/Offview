import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { holdIn } from './held-tabs.mjs';

const b = await mediaBrowser({ name: 'page-coverage', dumps: [], bridge: false, allowLoopback: true, patch: async ext => {
  const file = join(ext, 'sw.js');
  await writeFile(file, `
const execute = chrome.scripting.executeScript.bind(chrome.scripting);
chrome.scripting.executeScript = async options => {
  const tab = await chrome.tabs.get(options.target.tabId);
  if (tab.url.endsWith('/blocked')) throw new Error('Synthetic missed injection');
  return execute(options);
};
` + await readFile(file, 'utf8'));
} });
const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<title>Fixture</title><h1>${req.url}</h1><button onclick="document.querySelector('h1').textContent='middle-work'">Run</button>`);
});
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}/`;
  const page = await b.ctx.page(pageUrl('agent.html'));
  await poll(() => page.evaluate(() => !!window.offview), 'agent page');
  const call = async (cmd, args = {}) => {
    const reply = await page.evaluate(([cmd, args]) => window.offview.call(cmd, { ...args, sessionKey: 'coverage' }, 'aside'), [cmd, args]);
    assert.ok(reply.ok, JSON.stringify(reply.error));
    return reply.result;
  };
  const open = async name => page.evaluate(async url => (await chrome.tabs.create({ url, active: false })).id, base + name);
  const task = await open('first');
  const other = await open('other');
  await b.ctx.target(base + 'first');
  const { sessionId } = await call('start', { quality: 'full' });
  await holdIn(b.ctx, 'coverage', task);
  const saved = () => b.settings.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    try {
      const d = await loadSession(db, id);
      return {
        full: d.chunks.flatMap(c => c.events).filter(e => e.type === 2).map(e => e.timestamp),
        middle: d.chunks.some(c => c.events.some(e => e.type === 3 && JSON.stringify(e.data).includes('middle-work'))),
        tabs: d.tabs.map(t => t.tabId),
        closedAt: d.tabs.find(t => t.closedAt)?.closedAt,
        gaps: d.steps.filter(s => s.kind === 'gap').map(({ from, to, reason }) => ({ from, to, reason })),
      };
    } finally { db.close(); }
  }, sessionId);
  const navigate = async name => {
    await page.evaluate(([id, url]) => chrome.tabs.update(id, { url }), [task, base + name]);
    return b.ctx.target(base + name);
  };
  await poll(async () => (await saved()).full.length, 'first checkpoint');
  await navigate('blocked');
  await delay(5500);
  const broken = await call('health');
  assert.ok(broken.gaps.some(g => g.reason === 'not_attached' && g.to === null));
  const middle = await navigate('middle');
  await poll(async () => (await saved()).full.length === 2, 'middle checkpoint');
  await middle.evaluate(() => document.querySelector('button').click());
  await poll(async () => (await saved()).middle, 'middle mutation');
  await navigate('last');
  await poll(async () => (await saved()).full.length === 3, 'last checkpoint');
  await delay(5200);
  await call('health');
  const data = await saved();
  const gap = data.gaps.find(g => g.reason === 'not_attached');
  assert.ok(gap && gap.from < data.full[1]);
  console.log('Detached gap end minus first saved recovery (ms):', gap.to - data.full[1]);
  await page.evaluate(id => chrome.tabs.remove(id), task);
  await poll(async () => (await saved()).closedAt, 'last tab close');
  const health = await call('health');
  const status = await call('status');
  const panel = await b.settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agents.live' }));
  console.log('After close:', { recording: status.recording, tabs: health.tabs.length, health: health.state, problems: health.problems.map(p => p.code) });
  assert.equal(gap.to, data.full[1]);
  assert.ok(data.middle);
  assert.deepEqual(data.tabs, [task]);
  assert.equal(status.recording, true);
  assert.equal(health.state, 'degraded');
  assert.equal(panel.recordings[0].health.state, 'degraded');
  assert.ok(health.problems.some(p => p.code === 'no_task_tabs'));
  assert.equal(status.pageGap.from, (await saved()).closedAt);
  assert.equal(status.pageGap.to, null);
  assert.deepEqual(health.gaps.find(g => g.reason === 'no_task_tabs'), { tabId: null, from: status.pageGap.from, to: null, reason: 'no_task_tabs' });
  console.log('PASS an intervening captured navigation ends the real gap; the last close warns without stopping');
  await holdIn(b.ctx, 'coverage', other);
  await poll(async () => (await saved()).full.length === 4, 'resumed capture');
  assert.equal((await call('status')).pageGap, undefined);
  assert.ok(!(await call('health')).problems.some(p => p.code === 'no_task_tabs'));
  await page.evaluate(id => chrome.tabs.remove(id), other);
  await poll(async () => (await call('status')).pageGap, 'second close');
  const stop = await call('stop');
  assert.ok(stop.pageGap.to > stop.pageGap.from);
  assert.deepEqual((await call('recording.get', { id: sessionId, steps: false })).pageGap, stop.pageGap);
  assert.deepEqual((await call('status')).pageGap, stop.pageGap);
  console.log('PASS a later claim resumes work; Stop and review disclose a final uncovered tail');
} finally {
  await b.close();
  site.close();
  await rm(b.dir, { recursive: true, force: true });
}
