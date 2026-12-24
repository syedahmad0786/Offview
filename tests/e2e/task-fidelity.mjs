import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

if (process.platform === 'win32') process.exit(0);
const dir = await mkdtemp(path.join(os.tmpdir(), 'offview-outcome-'));
Object.assign(process.env, { OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_MEDIA_DIR: path.join(dir, 'media'),
  OFFVIEW_ASIDE_DB: path.join(dir, 'bayside.sqlite') });
const db = new DatabaseSync(process.env.OFFVIEW_ASIDE_DB);
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
const insert = db.prepare('INSERT INTO bayside_events VALUES (?,?,?,?,?)');
const task = 'ferryTask';
let seq = 0;
const event = (kind, body, id = task) => insert.run(id, ++seq, Date.now(), kind, JSON.stringify(body));
const say = (...content) => event('message', { message: { role: 'assistant', content } });
const text = text => ({ type: 'text', text });
const repl = title => ({ type: 'toolCall', name: 'repl', id: `board-${seq}`, arguments: { title, code: 'OMIT-CODE' } });
const rig = await createRig();
const link = cmd => new URL(`/agent.html?agent=aside&key=ferry&cmd=${cmd}`, rig.worker.url()).href;
const open = async (name, start = '') => {
  const page = await rig.browser.newPage();
  const target = rig.base + '/board/' + name;
  await page.goto(link(`open&url=${encodeURIComponent(target)}${start}`));
  await page.waitForURL(target);
  await page.waitForSelector('button');
  return page;
};

try {
  execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', rig.profile]);
  await rig.restart();
  await rig.send({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } });
  await waitFor(() => rig.control.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'native bridge');
  await rig.browser.route(rig.base + '/board/*', route => {
    const north = route.request().url().endsWith('/North');
    return route.fulfill({ contentType: 'text/html', body: `<!doctype html><body style="background:${north ? '#123e6c' : '#7e3314'}">
      <button onclick="setTimeout(()=>this.textContent='${north ? '08:10' : '12:25'}', 380)">Check ${north ? 'North' : 'South'} departures</button>` });
  });
  const ask = 'Record this: compare both ferry schedules.';
  event('input', { message: { role: 'user', content: ask } });
  event('turnStart', { turnId: 'boats' });
  say(text('I will compare the departure boards.'), repl('Open North Harbor'));
  const north = await open('North', `&start=true&asideTask=${task}`);
  await sleep(600);
  await north.click('button');
  await north.getByText('08:10').waitFor();
  const south = await open('South');
  await sleep(600);
  say(repl('Check South Harbor'), { type: 'toolCall', name: 'bash', id: 'schedule',
    arguments: { title: 'Compare times', command: 'node C:\\Users\\OMIT-LOCAL\\times.js' } });
  await sleep(280);
  await south.click('button');
  await south.getByText('12:25').waitFor();
  event('message', { message: { role: 'toolResult', toolName: 'bash', toolCallId: 'schedule', content: 'Local times: 08:10, 12:15' } });
  event('message', { message: { role: 'assistant', content: 'Result: OMIT-OTHER' } }, 'otherTask');
  await sleep(350);
  say(text('Result:\nNorth unchanged.\nSouth ten minutes later.'));
  say({ type: 'thinking', thinking: 'OMIT-THOUGHT' }, repl('Stop Offview'));
  const page = await rig.browser.newPage();
  await page.goto(link('stop&export=walkthrough'));
  await page.waitForFunction(() => window.offviewResult, null, { timeout: 120000 });
  const { sessionId, walkthrough } = await page.evaluate(() => window.offviewResult.result);
  assert.equal(walkthrough.status, 'done');
  const guide = await readFile(walkthrough.sop.path, 'utf8');
  assert.ok(guide.includes(ask));
  assert.match(guide, /Check North departures[\s\S]+Check South departures[\s\S]+> \*\*Result:\*\* North unchanged\.\n> South ten minutes later\./);
  assert.doesNotMatch(guide, /OMIT-|Stop Offview/);
  const chat = (await rig.data(sessionId)).rows.steps.filter(s => s.kind === 'chat');
  assert.equal(chat.find(m => m.text === 'Stop Offview')?.intent, 'trace');
  assert.equal(chat.filter(m => m.intent === 'result').length, 1);
  assert.ok(chat.some(m => m.intent === 'command' && m.text.includes('[local file]')));
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', walkthrough.video.path, '-vf', 'scale=160:90', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 64 << 20 });
  const size = 160 * 90 * 3, order = [];
  assert.equal(pixels.length / size, walkthrough.video.frames);
  for (let i = 0; i < pixels.length; i += size) {
    const sample = i + (45 * 160 + 80) * 3;
    const [r, , b] = pixels.subarray(sample, sample + 3);
    const board = b - r > 60 ? 'North' : r - b > 60 ? 'South' : null;
    if (!board) continue;
    if (order.at(-1) !== board) order.push(board);
    const strip = pixels.subarray(i + 85 * 160 * 3, i + 89 * 160 * 3);
    assert.ok(!strip.some(value => value > 170), 'unexpected caption under ' + board);
  }
  assert.deepEqual(order, ['North', 'South']);
  console.log(`${walkthrough.video.frames} frames decoded, both boards in order, no tool caption on either page, main result in guide.`);
} finally {
  await rig.close();
  db.close();
  await rm(dir, { recursive: true, force: true });
}
