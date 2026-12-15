// Crash-safe recordings, the loop: the browser is ended without warning in the middle of a recording, again and
// again, the way a crash (SIGKILL), an operating system shutdown (asked to end, then killed) and a lost store (the
// IndexedDB folder gone after the kill) do it. After every restart the finished recordings must all be there with
// every event, and the recording that was live must be back up to its last moments.
//   ABX_KILLS=50 (default)   ABX_IDB=leveldb for the LevelDB backend
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const KILLS = Number(process.env.ABX_KILLS || 50);
const MODES = ['kill+drop', 'kill', 'end+drop', 'end'];
const LOST_MS = 6000;
const rig = await createRig();
const rand = (a, b) => a + Math.floor(Math.random() * (b - a));
const finished = new Map(); // id -> events
const lostMs = [];
const counts = { restored: 0, continued: 0, wiped: 0 };
try {
  const a = await rig.finished('/library', 'library marker', { then: ['/library2'] });
  finished.set(a.id, (await rig.data(a.id)).events);

  for (let i = 0; i < KILLS; i++) {
    const mode = MODES[i % MODES.length];
    const b = await rig.record('/live' + i);
    await b.page.click('#go');
    await sleep(rand(300, 4500));
    const before = await rig.data(b.id);
    const killedAt = Date.now();
    if (mode.startsWith('end')) await rig.endSession(rand(0, 1500)); else await rig.hardKill();
    if (mode.endsWith('drop')) await rig.dropIndexedDB();
    await rig.boot();

    let back = await rig.data(b.id);
    const report = await rig.local('abxSafeReport');
    if (!mode.endsWith('drop') && !back.session && back.sessions === 0) counts.wiped++; // the browser itself lost the store
    if (report) {
      assert.deepEqual(report.lost, [], 'run ' + i + ' ' + mode + ': nothing is reported lost: ' + JSON.stringify(report.lost));
      await rig.send({ cmd: 'safe.dismiss' });
      back = await rig.data(b.id);
    }
    if (!back.session) console.log('DEBUG', JSON.stringify({ id: b.id, before: before.rows.chunks2.length, age: killedAt - before.session.startedAt, report, state: await rig.local('afrState'), cat: await rig.local('abxSafeCatalog'), files: await rig.files(), dir: await rig.dirOf(b.id) }));
    assert.ok(back.session, 'run ' + i + ' ' + mode + ': the live recording is back');
    assert.equal(back.error, null, 'run ' + i + ' ' + mode + ': it plays');
    if (back.session.stopReason === 'interrupted') {
      counts.restored++;
      assert.ok(back.session.endedAt, 'run ' + i + ': a restored recording is finished');
      assert.equal((await rig.local('afrState')).recording, false);
    } else {
      // the store survived: the recording goes on as before; stop it so the next run starts clean
      counts.continued++;
      assert.equal(mode.endsWith('drop'), false, 'run ' + i + ': a dropped store cannot leave the recording live');
      // (a recording stopped within 3 s of its start with nothing done in it is discarded as a stray start, and a
      // discarded recording is deliberately not kept anywhere: let this one pass that age first)
      await sleep(Math.max(0, back.session.startedAt + 3500 - Date.now()));
      if ((await rig.local('afrState')).recording) await rig.send({ cmd: 'stop' });
    }
    assert.ok(back.events >= Math.min(before.events, 1), 'run ' + i + ': it has events');
    const lost = killedAt - back.last;
    lostMs.push(lost);
    assert.ok(lost < LOST_MS, 'run ' + i + ' ' + mode + ': at most the last moments are missing, got ' + lost + ' ms');
    for (const [id, events] of finished) {
      const d = await rig.data(id);
      assert.equal(d.error, null, 'run ' + i + ' ' + mode + ': finished recording plays');
      if (d.events !== events) console.log('DEBUG', JSON.stringify({ n: [...finished.keys()].indexOf(id), session: d.session, chunks: d.rows.chunks2, pages: d.rows.replayPages, cat: await rig.catalog(id), files: (await rig.files())[await rig.dirOf(id)], report }));
      assert.equal(d.events, events, 'run ' + i + ' ' + mode + ': finished recording kept every event');
    }
    assert.equal(back.sessions, finished.size + 1, 'run ' + i + ' ' + mode + ': every recording is listed');
    // from here on this recording is a finished one: its events must never change again
    if (back.session.stopReason !== 'interrupted') await waitFor(async () => (await rig.data(b.id)).session?.endedAt, 'the stop to be saved', 15000);
    await sleep(600);
    finished.set(b.id, (await rig.data(b.id)).events);
    if (i % 10 === 9) console.log('after ' + (i + 1) + ' kills: ' + JSON.stringify(counts) + ', worst loss ' + Math.max(...lostMs) + ' ms');
  }
  // every recording reaches its resting state and still plays
  await waitFor(async () => { const cat = (await rig.local('abxSafeCatalog')) || {}; return [...finished.keys()].every((id) => cat[id]?.file); }, 'every recording to be sealed', 180000);
  for (const [id, events] of finished) {
    const d = await rig.data(id);
    assert.equal(d.error, null);
    assert.equal(d.events, events, 'sealing keeps every event');
  }
  const sorted = lostMs.slice().sort((x, y) => x - y);
  console.log('crash-safe-loop: ' + KILLS + ' kills, ' + JSON.stringify(counts) + ', missing at the end of the live recording: median ' + sorted[sorted.length >> 1] + ' ms, worst ' + sorted[sorted.length - 1] + ' ms; ' + finished.size + ' recordings intact');
} finally {
  await rig.close();
}
