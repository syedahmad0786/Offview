// The queue in front of Aside's files: one read at a time, each with a limit, none that nobody waits for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createAsideReader } from '../agent/aside-reader.mjs';

function workers() {
  const all = [];
  const start = () => {
    const w = new EventEmitter();
    Object.assign(w, { asked: [], ended: false, postMessage: m => w.asked.push(m), terminate: () => { w.ended = true; }, unref() {} });
    w.answer = (reply = { ok: true }) => w.emit('message', { id: w.asked.at(-1).id, reply });
    all.push(w);
    return w;
  };
  return { all, start };
}

test('one read at a time; a newer one replaces a waiting one of its kind; the end of a recording goes first', async () => {
  const { all, start } = workers(), reader = createAsideReader({ start });
  const first = reader.run({ tabs: true, session: 'a' }), old = reader.run({ tabs: true, session: 'a' }), other = reader.run({ tabs: true, session: 'b' });
  const again = reader.run({ tabs: true, session: 'a' }), end = reader.run({ report: true, session: 'a' });
  assert.equal(all[0].asked.length, 1);
  assert.equal((await old).code, 'late');
  all[0].answer({ ok: true, n: 1 });
  assert.equal((await first).n, 1);
  assert.equal(all[0].asked.at(-1).request.report, true);
  all[0].answer();
  assert.equal((await end).ok, true);
  assert.equal(all[0].asked.at(-1).request.session, 'b');
  all[0].answer();
  await other;
  all[0].answer();
  await again;
  assert.equal(all[0].asked.length, 4);
  reader.close();
  assert.equal(all[0].ended, true);
});

test('a read past its limit is stopped and said; the next gets a fresh worker; one nobody waits for is not read', async () => {
  let clock = 1000;
  const { all, start } = workers(), said = [], reader = createAsideReader({ start, limitMs: 30, now: () => clock, log: s => said.push(s) });
  const slow = reader.run({ session: 'a' }), gone = reader.run({ tabs: true, session: 'a', expires: 1500 }), next = reader.run({ turn: true, session: 'a' });
  clock = 2000;
  assert.equal((await slow).code, 'slow');
  assert.equal(all[0].ended, true);
  assert.match(said[0], /stopped after its limit: chat/);
  assert.equal((await gone).code, 'late');
  assert.equal(all.length, 2);
  all[1].emit('exit', 1);
  assert.equal((await next).code, 'error', 'a worker that dies answers for its read');
  const short = reader.run({ session: 'a', expires: 2010 });
  assert.equal((await short).code, 'slow');
  reader.close();
});

test('what Stop asks goes before all else, in its order, is never replaced, and cuts a long read short', async () => {
  const { all, start } = workers(), reader = createAsideReader({ start });
  const long = reader.run({ session: 'a' }), tabs = reader.run({ tabs: true, session: 'a' });
  const turn = reader.run({ turn: true, stop: true, session: 'a' }), report = reader.run({ report: true, session: 'a' }), other = reader.run({ turn: true, session: 'a' });
  const t = Date.now();
  assert.equal((await long).code, 'slow');
  assert.ok(Date.now() - t < 1500);
  for (const [job, field] of [[turn, 'stop'], [report, 'report'], [tabs, 'tabs'], [other, 'turn']]) {
    assert.equal(all[1].asked.at(-1).request[field], true);
    all[1].answer();
    assert.equal((await job).ok, true);
  }
  reader.close();
});

test('nothing runs when nothing is asked', async () => {
  const { all, start } = workers(), reader = createAsideReader({ start, idleMs: 20 });
  assert.equal(reader.running, false);
  const one = reader.run({ session: 'a' });
  all[0].answer();
  await one;
  await new Promise(r => setTimeout(r, 60));
  assert.deepEqual([all[0].ended, reader.running], [true, false]);
});

test('the real worker answers, also when Aside is not there', async () => {
  const reader = createAsideReader();
  const before = process.env.OFFVIEW_ASIDE_DB;
  process.env.OFFVIEW_ASIDE_DB = '/no/such/bayside.sqlite';
  try { assert.equal((await reader.run({ from: 1, to: 2, session: 'taskMAIN01', tabs: true })).code, 'no_file'); } finally {
    if (before === undefined) delete process.env.OFFVIEW_ASIDE_DB; else process.env.OFFVIEW_ASIDE_DB = before;
    reader.close();
  }
});
