// The same "Record this" with a large Aside history: 6,500 tasks and 3 GB (tests/aside-history.mjs). Offview reads only
// the task it records, so other commands stay quick, Stop is quick, the closing reply is kept, and nothing is read
// once nothing is recorded. Needs about 8 GB of disk for a few minutes. Aside is a stand-in (tests/aside-browser.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { Offview } from '../../agent/client.mjs';
import { asideBrowser, browsers, sleep, until } from '../aside-browser.mjs';

if (process.platform !== 'linux') process.exit(0);
const STATUS_MS = 1000, STOP_MS = 10000, QUIET_BYTES = 1e6, BUSY_BYTES_S = 5e6;
const { exe, name } = browsers()[0];
const a = await asideBrowser(exe, { history: true });
const size = fs.statSync(a.dir + '/aside/bayside.sqlite').size;
assert.ok(size > 3e9, 'the history is large: ' + size);
assert.ok(a.state.prepare('SELECT COUNT(*) AS n FROM sessions').get().n > 6500);
// the bridge of this browser, and everything it has read so far (the page cache included)
const bridge = a.bridge();
assert.ok(bridge, 'the bridge process');
const bytes = () => Number(/^rchar: (\d+)/m.exec(fs.readFileSync(`/proc/${bridge}/io`, 'utf8'))[1]);
const offview = new Offview({ dir: a.dir, agent: 'measure' });
const status = async () => { const t = performance.now(); await offview.status(); return performance.now() - t; };
try {
  const before = Math.round(Math.max(await status(), await status(), await status()));   // with nothing recorded: how quick this computer is
  const task = 'taskLARGE1', aide = 'helperLARGE2', key = 'key-large';
  a.session(task);
  a.session(aide, { parent: task, call: 'call_large' });
  a.person(task, 'Record this: compare two pages');
  a.turn(task);
  await a.start(key, task, 'one');
  a.spawn(task, 'call_large');
  a.turn(aide);
  const began = Date.now(), from = bytes(), waits = [];
  const mine = [await a.open(task, 'two'), await a.open(aide, 'three')];
  a.agent(aide, 'Both pages are open.');
  while (Date.now() - began < 30000) { waits.push(await status()); await sleep(500); }
  const rate = (bytes() - from) / ((Date.now() - began) / 1000);
  for (const tab of mine) await a.press(tab);
  a.turn(aide, false);
  await sleep(50);
  a.agent(task, 'Result: the second page is newer.');
  const t = Date.now(), stopped = await a.command(`cmd=stop&export=none&key=${key}`), stopMs = Date.now() - t;
  a.agent(task, 'Saved. The second page is newer.');
  a.turn(task, false);
  const data = await until(async () => {
    const d = await a.read(stopped.sessionId);
    return d.session.asideReport.chat.reply !== 'pending' && d;
  }, 'the closing reply', 30000);
  const worst = Math.round(Math.max(...waits));
  const gaps = data.steps.filter(s => s.kind === 'gap').map(s => [new URL(data.tabs.find(t => t.tabId === s.tabId).url).pathname, s.reason, s.ms ?? s.to - s.from]);
  // Chrome may put a tab of the collapsed group to sleep once its page is saved: nothing changes in it until it wakes.
  const late = data.steps.filter(s => s.kind === 'gap' && !(s.reason === 'frozen' && data.saved.some(c => c.tabId === s.tabId && c.whole && c.t0 <= s.from)));
  const opened = mine.map(tab => data.tabs.find(t => t.tabId === tab.id)).map(t => t.firstSeen - began);
  console.log(JSON.stringify({ gigabytes: +(size / 1e9).toFixed(1), statusBeforeMs: before, statusWorstMs: worst, stopMs, readPerSecond: Math.round(rate), gaps, opened }));
  assert.ok(worst < STATUS_MS, 'status: ' + worst + ' ms');
  assert.ok(stopMs < STOP_MS, 'Stop: ' + stopMs + ' ms');
  assert.ok(rate < BUSY_BYTES_S, 'read while recording: ' + rate);
  assert.doesNotMatch(stopped.recordingAlert || '', /Aside|chat|helper|tab of/, 'nothing of the task is missing');
  assert.ok(late.every(s => (s.ms ?? s.to - s.from) < 1500), 'a tab is recorded within a second or so: ' + JSON.stringify(gaps));
  assert.equal(data.session.asideReport.chat.reply, 'saved');
  assert.deepEqual(data.tabs.map(t => new URL(t.url).pathname).sort(), ['/one', '/three', '/two']);
  const said = data.steps.filter(s => s.kind === 'chat' && s.intent !== 'trace').map(s => s.text);
  for (const text of ['Both pages are open.', 'Result: the second page is newer.', 'Saved. The second page is newer.']) assert.ok(said.includes(text), text);
  await sleep(5000);
  const quiet = bytes();
  await sleep(20000);
  assert.ok(bytes() - quiet < QUIET_BYTES, 'read with nothing recorded: ' + (bytes() - quiet));
  assert.ok(await status() < STATUS_MS);
  console.log(`PASS ${name}: with 6,500 older tasks, status stayed under a second, Stop under ten, the reply was kept and nothing was read afterwards.`);
} finally { await a.close(); }
