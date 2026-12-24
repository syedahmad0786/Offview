import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { fixtureLog, writeLog, thread, key, startId, prompt, finalText } from '../coding-fixture.mjs';
import { A, B } from '../aside-fixture.mjs';

if (process.platform === 'win32') process.exit(0);
const root = await mkdtemp(path.join(os.tmpdir(), 'offview-live-'));
const shots = process.env.ABX_SHOTS;
if (shots) await mkdir(shots, { recursive: true });
Object.assign(process.env, {
  OFFVIEW_AGENT_DIR: path.join(root, 'agent'), OFFVIEW_AGENT: '', OFFVIEW_ASIDE_DB: path.join(root, 'bayside.sqlite'),
  CLAUDE_CONFIG_DIR: path.join(root, '.claude'), CODEX_HOME: path.join(root, '.codex'),
});
const aside = new DatabaseSync(process.env.OFFVIEW_ASIDE_DB);
aside.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session, seq))');
const post = aside.prepare('INSERT INTO bayside_events VALUES (?,?,?,?,?)');
const rig = await createRig();
const url = p => new URL('/' + p, rig.worker.url()).href;
const node = (args, input, env = process.env) => execFileSync(process.execPath, args, { input, env, encoding: 'utf8', timeout: 30000, stdio: 'pipe' });
const errors = [];
const picture = async (page, name) => {
  if (!shots) return;
  await page.mouse.move(0, 0);
  await page.screenshot({ path: path.join(shots, name + '.png') });
};
const consent = set => rig.send({ cmd: 'agent.consent', set });
const enabled = '#status.live';
let panel;

function coding(kind, cmd) {
  if (kind === 'claude') return JSON.parse(node(['agent/offview.mjs', '--session-key', key, cmd],
    undefined, { ...process.env, CLAUDE_CODE_SESSION_ID: thread }));
  const input = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'codex-mcp-client' } } },
    { id: 2, method: 'tools/call', params: { name: 'offview_' + cmd, arguments: { sessionKey: key, scope: 'all' },
      _meta: { threadId: thread, callId: startId } } },
  ].map(x => JSON.stringify({ jsonrpc: '2.0', ...x })).join('\n') + '\n';
  const result = node(['agent/mcp.mjs'], input).trim().split('\n').map(x => JSON.parse(x)).find(r => r.id === 2).result;
  assert.ok(result && !result.isError, result?.content?.[0]?.text);
  return JSON.parse(result.content[0].text);
}

async function watch(id, name) {
  const button = panel.locator(`button[data-watch="${id}"]`);
  await button.waitFor({ timeout: 6000 });
  await panel.bringToFront();
  await picture(panel, name + '-panel');
  const active = () => panel.evaluate(async () => (await chrome.tabs.query({ active: true })).map(t => [t.id, t.windowId]));
  const before = await active();
  const original = await rig.data(id);
  const opening = rig.browser.waitForEvent('page');
  await button.click();
  const page = await opening;
  await page.waitForURL(url('live.html?session=' + id));
  assert.deepEqual(await active(), before, 'opening Studio never selects the new tab');
  await page.bringToFront();
  await page.setViewportSize({ width: 1366, height: 800 });
  await page.waitForSelector(enabled, { timeout: 8000 });
  const current = await rig.data(id);
  assert.equal(current.sessions, original.sessions);
  assert.equal(current.session.openedAt, undefined);
  assert.equal(current.session.endedAt, null);
  assert.deepEqual(current.session.scope, original.session.scope);
  assert.equal(current.rows.tabs.length, original.rows.tabs.length);
  assert.equal((await rig.send({ cmd: 'watch.stop', sessionId: id })).status, 'unavailable');
  await page.evaluate(() => {
    const seen = window.seen = {};
    new MutationObserver(() => {
      for (const turn of document.querySelectorAll('.turn p, .tr-step b')) seen[turn.textContent] ??= Date.now();
    }).observe(document.querySelector('main'), { childList: true, subtree: true });
  });
  return page;
}

async function snapshot(page) {
  while (await page.isVisible('#more')) await page.click('#more');
  return page.evaluate(() => ({
    chat: [...document.querySelectorAll('.turn p')].map(el => el.textContent),
    steps: [...document.querySelectorAll('.tr-step b')].map(el => el.textContent).reverse(),
    counts: [...document.querySelectorAll('#lanes span')].map(el => Number(el.textContent)),
  }));
}

async function saved(page, id, live, label) {
  await page.waitForURL(url('viewer.html?session=' + id), { timeout: 15000 });
  await page.waitForSelector('#insTabTrace');
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await page.click('#insTabTrace');
  const result = await page.evaluate(async () => {
    const { agentTrace } = await import('/core/agent-trace.js');
    const { traceProblems } = await import('/core/trace-problems.js');
    const { studioOnly } = await import('/core/conversation.js');
    const { asideSpans, hidePaths } = await import('/core/aside-display.js');
    const m = window.__abx.model, trace = agentTrace(m);
    return {
      chat: m.chat.filter(r => !studioOnly(r)).map(r => asideSpans(r).map(s => s.text).join('')),
      steps: trace.steps.map(r => hidePaths(r.title)),
      counts: [m.chat.filter(r => !studioOnly(r)).length, trace.steps.length, traceProblems(m).length],
    };
  });
  assert.deepEqual(result, live);
  await picture(page, label + '-saved');
  await page.close();
  console.log(label, 'saved matches live: chat, steps, problems', live.counts);
}

async function codingTask(kind) {
  const start = coding(kind, 'start'), id = start.sessionId;
  const rows = fixtureLog(kind, start);
  const file = await writeLog(process.env, kind, rows.slice(0, -3));
  const page = await watch(id, kind);
  await page.getByText(prompt, { exact: true }).waitFor({ timeout: 9000 });
  await page.locator('[data-view=sources]').click();
  assert.equal(await page.locator('.tr-source').count(), 3);
  await page.locator('[data-view=tools]').click();
  assert.match(await page.innerText('#trace'), /orbit/);
  await page.locator('[data-view=activity]').click();
  if (kind === 'claude') {
    await consent({ claudeChat: false });
    await page.waitForFunction(() => !document.querySelector('.turn'));
    assert.doesNotMatch(await page.innerText('body'), /orbit|moons of Mars/);
    await consent({ claudeChat: true });
    await page.getByText(prompt, { exact: true }).waitFor();
  }
  const delays = [];
  if (kind === 'codex') {
    const n = process.env.OFFVIEW_LONG ? 26 : 3;
    for (let i = 0; i < n; i++) {
      const desc = `Check orbit ${i + 1}`;
      const at = Date.now(), timestamp = new Date(at).toISOString(), call_id = `cmd-${i}`;
      const call = { type: 'function_call', call_id, name: 'exec_command', arguments: JSON.stringify({ cmd: `node --test orbit-${i + 1}.mjs`, description: desc }) };
      const output = `Wall time: 0.1 seconds\nProcess exited with code ${!i ? 1 : 0}\nOutput:\n${!i ? 'OMIT-ERROR' : '1 passing check'}`;
      const result = { type: 'function_call_output', call_id, output };
      await appendFile(file, [call, result].map(payload => JSON.stringify({ timestamp, type: 'response_item', payload }) + '\n').join(''));
      await page.waitForFunction(d => window.seen[d], desc, { timeout: 3500 });
      delays.push(await page.evaluate(d => window.seen[d], desc) - at);
      if (i === 0) await page.locator('[data-view=problems]').click();
      if (i === 1) {
        assert.match(await page.innerText('#trace'), /Tool error/);
        await picture(page, 'codex-problems');
        await page.locator('[data-view=activity]').click();
      }
      if (process.env.OFFVIEW_LONG) await sleep(Math.max(0, 2400 - (Date.now() - at)));
    }
    assert.ok(delays.every(ms => ms >= 0 && ms < 3500));
    console.log('wrote → visible, milliseconds', JSON.stringify(delays));
  }
  const finish = rows.slice(-3, -1).map(r => ({ ...r, timestamp: new Date().toISOString() }));
  await appendFile(file, finish.map(r => JSON.stringify(r) + '\n').join(''));
  await page.getByText(/The comparison passed/).first().waitFor();
  assert.doesNotMatch(await page.innerText('body'), /OMIT|call_test_start|my-synthetic-task/);
  assert.ok(!(await rig.data(id)).rows.steps.some(r => r.kind === 'chat'));
  await page.locator('#timeline').press('Home');
  await page.locator('#follow').click();
  const live = await snapshot(page);
  assert.ok(live.chat.at(-1).includes(finalText.split('.')[0]));
  await picture(page, kind + '-live');
  if (kind === 'claude') coding(kind, 'stop');
  else await page.click('#stop');
  await saved(page, id, live, kind);
}

async function asideTask() {
  const own = await rig.record('/still');
  const tabs = [];
  for (const route of ['/first', '/second']) {
    const p = await rig.browser.newPage();
    const query = new URLSearchParams({ cmd: 'open', key: 'live-aside', agent: 'aside', asideTask: A,
      start: String(!tabs.length), url: rig.base + route });
    await p.goto(url('agent.html?' + query));
    await p.waitForURL(rig.base + route);
    tabs.push(p);
  }
  const id = (await rig.send({ cmd: 'agents.live' })).recordings[0].sessionId;
  const page = await watch(id, 'aside');
  const attempt = await page.evaluate(sessionId => chrome.runtime.sendMessage({ cmd: 'watch.stop', sessionId }), own.id);
  assert.equal(attempt.status, 'unavailable');
  const at = Date.now();
  const say = (task, i, message) => post.run(task, i, at + i, 'message', JSON.stringify({ message }));
  say(A, 1, { role: 'assistant', content: [{ type: 'text', text: 'I will compare the two tables.' },
    { type: 'toolCall', id: 'read', name: 'read_file', arguments: { path: '/home/OMIT/catalog/planets.csv' } }] });
  say(B, 2, { role: 'assistant', content: 'OMIT-PARALLEL' });
  say(A, 3, { role: 'assistant', content: 'Both tables have the same number of entries.' });
  for (const [i, p] of tabs.entries()) {
    await p.evaluate(n => {
      document.title = `Orbit table ${n}` + (n === 1 ? ' · OrionA' : '');
      document.querySelector('#go').textContent = `Compare table ${n}` + (n === 1 ? ' · Kardalick' : '');
    }, i + 1);
    await p.fill('#field', 'OMIT-TYPED-TEXT');
    await p.click('#go');
  }
  await page.bringToFront();
  await page.getByText('Both tables have the same number of entries.', { exact: true }).waitFor({ timeout: 15000 });
  console.log('Aside checkpoint → watch (from event write), ms', await page.evaluate(() => window.seen['Both tables have the same number of entries.']) - at);
  await page.waitForFunction(() => document.querySelectorAll('#tabs li').length === 2);
  const words = await page.innerText('body');
  assert.doesNotMatch(words, /OMIT|live-aside/);
  assert.match(words, /planets\.csv/);
  for (const i of [1, 2]) assert.match(await page.innerText('#tabs'), new RegExp('Compare table ' + i));
  const { rows } = await rig.data(id);
  const { tabId } = rows.tabs.find(t => t.title?.includes('OrionA'));
  // A place is hidden by hand only after Stop. The words of one that stands in the row all the same are covered here too.
  const store = list => page.evaluate(async ([id, list]) => {
    const { openDB } = await import('./db.js'), t = (await openDB()).transaction('sessions', 'readwrite'), rows = t.objectStore('sessions');
    rows.get(id).onsuccess = ({ target }) => rows.put({ ...target.result, blurNodes: list });
    await new Promise((done, no) => { t.oncomplete = done; t.onerror = no; });
  }, [id, list]);
  for (const text of ['Kardalick', 'OrionA']) {
    assert.ok((await page.innerText('body')).includes(text));
    assert.deepEqual(await rig.send({ cmd: 'session.blurNodes', id, blurNodes: [{ nodeId: 7, tabId, text }] }), { refused: 'live' });
    await store([{ nodeId: 7, tabId, text }]);
    await page.waitForFunction(s => !document.body.innerText.includes(s) && document.querySelector('#tabs .abx-mask'), text, { timeout: 5000 });
  }
  await store([]);
  await page.waitForFunction(() => document.querySelector('#tabs').innerText.includes('OrionA'));
  assert.equal((await rig.data(id)).rows.steps.length, rows.steps.length);
  await picture(page, 'aside-live');
  const live = await snapshot(page);
  await page.click('#stop');
  await saved(page, id, live, 'aside');
  assert.equal((await rig.send({ cmd: 'stats' })).state.recording, true);
  const manual = await watch(own.id, 'manual');
  await manual.click('#stop');
  await manual.waitForURL(url('viewer.html?session=' + own.id));
  assert.equal((await rig.send({ cmd: 'stats' })).state.recording, false);
  assert.equal((await rig.data(own.id)).session.stopReason, 'person');
  console.log('Panel and keyed recordings stopped independently');
}

try {
  node(['agent/install.mjs', '--profile-dir', rig.profile]);
  await rig.restart();
  await consent({ enabled: true, codexChat: true, claudeChat: true, asideChat: true });
  await waitFor(() => rig.control.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'native bridge');
  rig.browser.on('page', page => page.on('pageerror', e => errors.push(e.message)));
  panel = await rig.browser.newPage();
  await panel.setViewportSize({ width: 360, height: 600 });
  await panel.goto(url('popup.html'));
  await panel.locator('#toggle').waitFor();
  await codingTask('claude');
  await codingTask('codex');
  await asideTask();
  assert.deepEqual(errors, []);
} finally {
  await rig.close();
  aside.close();
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
