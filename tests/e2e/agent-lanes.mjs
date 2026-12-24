import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { helperLogs, requestText, spawn } from '../helper-fixture.mjs';
import { thread, key } from '../coding-fixture.mjs';
import { callToken } from '../../agent/task-text.mjs';

if (process.platform === 'win32') process.exit(0);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'offview-helpers-'));
const out = process.argv[2] ? path.resolve(process.argv[2]) : tmp;
await mkdir(out, { recursive: true });
Object.assign(process.env, {
  OFFVIEW_AGENT_DIR: path.join(tmp, 'agent'), OFFVIEW_MEDIA_DIR: path.join(tmp, 'media'),
  OFFVIEW_ASIDE_DB: path.join(tmp, 'bayside.sqlite'), CODEX_HOME: path.join(tmp, '.codex'), CLAUDE_CONFIG_DIR: path.join(tmp, '.claude'),
});
const db = new DatabaseSync(process.env.OFFVIEW_ASIDE_DB);
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
const rig = await createRig();
const url = p => new URL('/' + p, rig.worker.url()).href;
const actor = 'trainTask';
const scale = 5;
const names = ['Fare check', 'Seat check'];

async function run(kind, verb) {
  if (kind === 'aside') {
    const page = await rig.browser.newPage();
    const query = verb === 'start' ? `open&start=true&asideTask=${actor}&url=${encodeURIComponent(rig.base + '/still')}` :
      verb === 'stop' ? 'stop&export=walkthrough' : verb;
    await page.goto(url(`agent.html?agent=aside&key=${key}&cmd=${query}`));
    if (verb === 'start') {
      await page.waitForURL(rig.base + '/still');
      return run(kind, 'status');
    }
    await page.waitForFunction(() => window.offviewResult, null, { timeout: 180000 });
    const reply = await page.evaluate(() => window.offviewResult);
    await page.close();
    assert.ok(reply.ok, JSON.stringify(reply.error));
    return reply.result;
  }
  const env = { ...process.env, OFFVIEW_AGENT: '', CLAUDECODE: '', CLAUDE_CODE_SESSION_ID: kind === 'claude' ? thread : '', CODEX_THREAD_ID: kind === 'codex' ? thread : '' };
  const args = ['agent/offview.mjs', '--session-key', key, verb, ...(verb === 'stop' ? ['--export', 'walkthrough'] : [])];
  const { stdout } = await promisify(execFile)(process.execPath, args, { env, timeout: 180000 });
  return JSON.parse(stdout);
}

function asideLog(from) {
  const state = new DatabaseSync(path.join(tmp, 'state.db'));
  state.exec('CREATE TABLE sessions(id TEXT PRIMARY KEY, parent_id TEXT, trigger TEXT)');
  const put = db.prepare('INSERT INTO bayside_events VALUES (?,?,?,?,?)');
  let seq = 0;
  const say = (session, t, content, role = 'assistant') => put.run(session, ++seq, from + t * scale,
    role === 'user' ? 'input' : 'message', JSON.stringify({ message: { role, content } }));
  const call = (name, id, args) => [{ type: 'toolCall', name, id, arguments: args }];
  say(actor, 0, requestText, 'user');
  for (const [i, id] of spawn.entries()) {
    const session = `worker${i}`, t = i ? 200 : 100;
    state.prepare('INSERT INTO sessions VALUES (?,?,?)').run(session, actor, JSON.stringify({ type: 'subagent', toolCallId: id }));
    say(actor, t, call('subagent', id, { action: 'spawn', prompt: 'OMIT-ARGS' }));
    say(session, t + 10, 'OMIT-PROMPT', 'user');
    say(session, t + 170, i ? 'I’ll check the available seats.' : 'I’ll check the fare table.');
    say(session, t + 390, call('read_file', 'read', { path: i ? 'seats.csv' : 'prices.csv' }));
    if (i) say(session, 790, call('web_search', 'search', { query: 'seat reservations' }));
    else put.run(session, ++seq, from + 510 * scale, 'message', JSON.stringify({
      message: { role: 'toolResult', toolName: 'read_file', toolCallId: 'read', isError: true, content: 'OMIT-BODY' },
    }));
    say(session, i ? 950 : 1150, i ? 'Three seats are available.' : 'I couldn’t read the local fare table.');
  }
  say('anotherTask', 800, 'OMIT-UNLINKED');
  say(actor, 1260, 'There’s room for three. The fare still needs checking.');
  state.close();
}

try {
  execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', rig.profile]);
  await rig.restart();
  const errors = [];
  rig.browser.on('page', page => page.on('pageerror', e => errors.push(e.message)));
  await rig.send({ cmd: 'agent.consent', set: { enabled: true, asideChat: true, claudeChat: true, codexChat: true } });
  await waitFor(() => rig.control.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'native bridge');
  for (const kind of ['claude', 'codex', 'aside']) {
    const start = await run(kind, 'start');
    assert.equal(start.recording, true);
    const { sessionId, startedAt: from } = start;
    const page = await rig.browser.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    if (kind === 'aside') asideLog(from);
    else {
      await helperLogs(process.env, kind, start, (main, children) => names.forEach((name, i) => {
        if (kind === 'claude') main.find(m => m.message.content[0]?.id === spawn[i]).message.content[0].input.description = name;
        else children[i][0].payload.source.subagent.thread_spawn.agent_nickname = name;
      }), scale);
      await page.goto(url(`live.html?session=${sessionId}`));
      await page.getByText(/fare still needs checking/).first().waitFor({ timeout: 15000 });
      assert.doesNotMatch(await page.innerText('body'), /fare table|seats\.csv|reservations|prices\.csv/);
      assert.equal(await page.locator('[data-agent-filter]').count(), 0);
      assert.ok(!(await rig.data(sessionId)).rows.steps.some(r => r.kind === 'chat'));
    }
    await sleep(Math.max(0, from + 1350 * scale - Date.now()));
    const { walkthrough } = await run(kind, 'stop');
    const rows = (await rig.data(sessionId)).rows.steps.filter(s => s.kind === 'chat').sort((a, b) => a.ts - b.ts);
    assert.doesNotMatch(JSON.stringify(rows), /OMIT|call_spawn_|trainTask|shared-read/);
    assert.deepEqual(rows.filter(m => m.actor && m.text.includes('available.')).map(m => m.ts - from), [950 * scale]);
    for (const [i, id] of spawn.entries()) {
      const child = rows.find(m => m.task === i + 2);
      assert.deepEqual(child.actor, { id: i + 2, parentId: 1, kind, call: callToken(id) });
      assert.equal(child.ts - from, (270 + i * 100) * scale);
    }
    assert.equal(walkthrough.status, 'done', JSON.stringify(walkthrough).slice(0, 500));
    const file = path.join(out, `${kind}.mp4`);
    await copyFile(walkthrough.video.path, file);
    const frames = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]);
    assert.equal(Number(frames), walkthrough.video.frames);
    const saved = url(`viewer.html?session=${sessionId}`);
    if (kind === 'aside') await page.goto(saved);
    else await page.waitForURL(saved);
    if (kind !== 'aside') assert.deepEqual(await page.evaluate(() => window.__abx.model.agents.map(a => [a.id, a.parentId, a.kind, a.title])),
      [[1, null, kind, undefined], [2, 1, kind, names[0]], [3, 1, kind, names[1]]]);
    await page.click('#insTabTrace');
    const panel = page.locator('#insTrace');
    const shot = name => page.screenshot({ path: path.join(out, `${kind}-${name}.png`) });
    const filter = panel.locator('[data-agent-filter]');
    const at = () => page.evaluate(() => window.__abx.T - window.__abx.model.start);
    await filter.waitFor();
    assert.deepEqual(await page.locator('.tl-lab.chat-row').allTextContents(), ['Main agent', 'Subagent 1', 'Subagent 2']);
    await panel.locator('[data-agent="3"]').click();
    assert.equal(await at(), 370 * scale);
    assert.equal(await filter.inputValue(), '3');
    assert.doesNotMatch(await page.innerText('#convList'), /fare table|prices|Started/);
    await panel.locator('[data-view="sources"]').click();
    assert.equal(await panel.locator('.tr-source').count(), 2);
    assert.doesNotMatch(await panel.innerText(), /prices/);
    await panel.getByRole('button', { name: /seat reservations/ }).click();
    assert.equal(await at(), 790 * scale);
    await shot('sources');
    await panel.locator('[data-view="tools"]').click();
    assert.equal(await panel.locator('[data-filter="tools"]').count(), 2);
    await filter.selectOption('2');
    assert.equal(await panel.locator('[data-filter="tools"]').count(), 1);
    await panel.locator('[data-view="problems"]').click();
    assert.equal(await panel.locator('[data-problem]').count(), 1);
    await panel.locator('[data-next-problem]').click();
    assert.equal(await at(), 510 * scale);
    await shot('problem');
    await filter.selectOption('3');
    assert.equal(await panel.locator('[data-problem]').count(), 0);
    await panel.locator('[data-start="3"]').click();
    assert.equal(await at(), 200 * scale);
    assert.equal(await filter.inputValue(), '1');
    await page.locator('.tl-lab[data-actor="3"]').press('Enter');
    assert.equal(await at(), 370 * scale);
    await page.locator('.cv-m .cv-t').last().click();
    assert.equal(await at(), 950 * scale);
    await page.locator('[data-all-agents]').click();
    await panel.locator('[data-view="map"]').click();
    assert.equal(await panel.locator('.tr-descendant').count(), 2);
    assert.deepEqual(await panel.locator('.tr-descendant [data-start]').allTextContents(), ['Main agent · Step 1', 'Main agent · Step 2'].map((label, i) =>
      kind === 'aside' ? `Main agent · Step ${i + 2}` : label));
    await page.locator('.cv-m .cv-t').last().click();
    assert.equal(await at(), 1260 * scale);
    await page.locator('.aside-page').getByText(/fare still needs checking/).waitFor();
    assert.match(await page.innerText('.aside-page'), /Subagent 1[\s\S]*Subagent 2[\s\S]*Main agent/);
    await shot('map');
    await page.setViewportSize({ width: 1280, height: 800 });
    assert.ok(await page.evaluate(() => ['#insTrace', '.tr-body', '.tl-body', '#conv'].every(k => {
      const node = document.querySelector(k);
      return node.scrollWidth <= node.clientWidth + 1;
    })));
    await page.click('#convMask');
    await page.waitForFunction(() => window.__abx?.model?.session?.chatHidden === true);
    await page.click('#insTabTrace');
    assert.doesNotMatch(await page.innerText('body'), /fare table|seats\.csv|reservations|prices\.csv/);
    assert.equal(await panel.locator('[data-agent-filter]').count(), 0);
    assert.deepEqual(errors, []);
    console.log(kind, rows.length, 'messages, three lanes and Map, agent filters, exact seeks, hidden text and', Number(frames), 'decoded frames');
    await page.close();
  }
} finally {
  db.close();
  await rig.close();
  await rm(tmp, { recursive: true, force: true });
}
