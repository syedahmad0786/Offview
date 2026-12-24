import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { windowCapture } from '../agent/windows-capture.mjs';
import { windowsLaunchers } from '../agent/windows-launcher.mjs';
import { nativeStream } from '../extension/screen/native-stream.js';
import { gopFrame } from '../extension/core/screen-lane.js';
import { updateLane } from '../extension/screen/store.js';

const t0 = Date.now() - 60000;
const started = { op: 'started', surface: 'window', hwnd: '123', app: 'Synthetic' };
const key = [0, 0, 0, 1, 103, 66, 192, 40, 0, 0, 1, 104, 1, 0, 0, 1, 101, 1];
const delta = [0, 0, 1, 65, 2];
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const frame = (seq, ms, patch = {}) => ({
  op: 'frame', seq, ts: t0 + ms, key: !seq, w: 1920, h: 1080, codec: 'avc1.42c028',
  parts: 1, part: 0, data: b64(seq ? delta : key), ...patch,
});
const end = (ms, reason = 'stopped') => ({ op: 'ended', endedAt: t0 + ms, reason });

function fixture() {
  const sent = [], ends = [], commits = [];
  const request = (result) => {
    const req = { result: structuredClone(result) };
    queueMicrotask(() => req.onsuccess());
    return req;
  };
  const db = {
    gops: new Map(),
    transaction() {
      const writes = [];
      const tx = {
        objectStore: (name) => ({
          getKey: () => request(db.gone ? 's' : undefined),
          get: () => request(db.lane),
          put: (v) => {
            if (db.fail === name) throw new DOMException('Full', 'QuotaExceededError');
            const copy = structuredClone(v);
            writes.push(() => {
              if (name === 'lanes') db.lane = copy;
              else db.gops.set(v.t0, copy);
            });
          },
        }),
        abort: () => { tx.aborted = true; },
      };
      setImmediate(() => {
        if (tx.aborted) return tx.onabort();
        for (const write of writes) write();
        tx.oncomplete();
      });
      return tx;
    },
  };
  const stream = nativeStream({
    db, lane: { sessionId: 's', laneId: -1, startedAt: t0, surface: 'window', source: 'agent-app', label: 'App', foreground: [] },
    send: (m) => sent.push(m), ended: (lane) => ends.push(structuredClone(lane)), touch: () => commits.push(db.lane?.frames),
  });
  return { ...stream, db, sent, ends, commits };
}

test('multipart packets, partial overwrites and a resized GOP preserve times, totals and independent foreground writes', async () => {
  const s = fixture();
  s.receive(started);
  await s.receive(frame(0, 250, { parts: 2, data: b64(key.slice(0, 5)) }));
  assert.equal(s.db.lane.state, 'live');
  assert.equal(s.db.lane.label, 'App');
  assert.deepEqual(s.sent, []);
  s.receive(frame(0, 250, { parts: 2, part: 1, data: b64(key.slice(5)) }));
  s.receive(frame(1, 350));
  await s.receive(frame(2, 3250));
  const open = s.db.gops.get(t0 + 250);
  assert.equal(open.open, true);
  assert.equal(open.n, 3);
  assert.deepEqual([...gopFrame(open, 0).data], key);
  assert.deepEqual([...open.ts], [t0 + 250, t0 + 350, t0 + 3250]);
  assert.deepEqual(s.commits, [0, 1, 3]);
  const foreground = [{ from: t0 + 525, to: null }];
  await updateLane(s.db, 's', -1, () => ({ foreground }));
  s.receive(frame(3, 3400));
  s.receive(frame(4, 5200, { key: true, data: b64(key), w: 1280, h: 720 }));
  await s.receive(end(6500));
  assert.deepEqual(s.sent, [0, 1, 2, 3, 4].map((seq) => ({ op: 'ack', seq })));
  const [a, b] = s.db.gops.values();
  assert.deepEqual([a.open, a.n, a.w, b.open, b.n, b.w], [false, 4, 1920, false, 1, 1280]);
  assert.deepEqual(b.decoderConfig, { codec: 'avc1.42c028', codedWidth: 1280, codedHeight: 720 });
  const l = s.db.lane;
  assert.deepEqual([l.state, l.endReason, l.partial], ['ended', 'stopped', false]);
  assert.deepEqual([l.firstFrameAt, l.lastFrameAt, l.endedAt], [t0 + 250, t0 + 5200, t0 + 6500]);
  assert.deepEqual([l.gops, l.frames, l.bytes], [2, 5, 2 * key.length + 3 * delta.length]);
  assert.deepEqual(l.act, new Uint8Array([2, 0, 0, 2, 0, 1]));
  assert.deepEqual(l.foreground, foreground);
  assert.deepEqual(s.ends, [l]);
});

test('minimization persists until a resumed keyframe, not merely a resumed message', async () => {
  const s = fixture();
  s.receive(started);
  s.receive(frame(0, 500));
  s.receive({ op: 'gap', startedAt: t0 + 1000, reason: 'minimized' });
  await s.receive({ op: 'resumed', startedAt: t0 + 2000 });
  assert.equal(s.db.gops.get(t0 + 500).open, false);
  assert.deepEqual(s.db.lane.gaps, [{ from: t0 + 1000, to: null, reason: 'minimized' }]);
  s.receive(frame(1, 2300, { key: true, data: b64(key) }));
  s.receive({ op: 'gap', startedAt: t0 + 3000, reason: 'minimized' });
  await s.receive(end(4000, 'closed'));
  assert.deepEqual(s.db.lane.gaps, [
    { from: t0 + 1000, to: t0 + 2300, reason: 'minimized' },
    { from: t0 + 3000, to: null, reason: 'minimized' },
  ]);
  assert.equal(s.db.lane.gops, 2);
});

test('a window minimized through Stop keeps an open gap, not a video frame or save failure', async () => {
  const s = fixture();
  s.receive(started);
  const from = t0 + 200;
  await s.receive({ op: 'gap', startedAt: from, reason: 'minimized' });
  const stopped = s.stop(t0 + 30000);
  await s.receive(end(30000));
  const lane = await stopped;
  assert.deepEqual(lane, s.db.lane);
  assert.deepEqual(lane.gaps, [{ from, to: null, reason: 'minimized' }]);
  assert.deepEqual([lane.state, lane.endReason, lane.partial, lane.saveFailures], ['ended', 'stopped', true, 0]);
  assert.deepEqual([lane.bytes, lane.frames, s.db.gops.size], [0, 0, 0]);
});

test('Stop drains a buffered resume marker and its keyframe through the bridge, but not later markers', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-resume-'));
  fs.writeFileSync(windowsLaunchers(dir).capture, '');
  const child = Object.assign(new PassThrough(), { stdout: new PassThrough(), stdin: new PassThrough() });
  const s = fixture();
  const ops = [];
  const bridge = windowCapture(dir, m => {
    ops.push(m.op);
    s.receive(m);
  }, () => child);
  t.after(() => { bridge.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const post = m => bridge.onBrowser({ id: 'video', v: 1, ...m });
  const emit = m => child.stdout.write(JSON.stringify(m) + '\n');
  post({ op: 'start', optIn: true, target: { kind: 'app', pid: 12 }, startedAt: t0, sessionId: 's', laneId: -1 });
  emit(started);
  emit({ op: 'gap', reason: 'minimized', startedAt: t0 + 100 });
  const stopped = s.stop(t0 + 300);
  post(s.sent[0]);
  emit({ op: 'resumed', startedAt: t0 + 300 });
  emit(frame(0, 300));
  emit({ op: 'gap', reason: 'minimized', startedAt: t0 + 310 });
  emit({ op: 'resumed', startedAt: t0 + 320 });
  emit(end(330));
  const lane = await stopped;
  assert.deepEqual([lane.partial, lane.frames, lane.lastFrameAt], [false, 1, t0 + 300]);
  assert.deepEqual(lane.gaps, [{ from: t0 + 100, to: t0 + 300, reason: 'minimized' }]);
  assert.deepEqual(ops, ['started', 'gap', 'resumed', 'frame', 'ended']);
});

test('stop drains earlier frames once, excludes later ones and waits for the terminal commit', async () => {
  const s = fixture();
  await s.receive(started);
  const stopped = s.stop(t0 + 600);
  assert.equal(stopped, s.stop(t0 + 800));
  assert.deepEqual(s.sent, [{ op: 'stop', endedAt: t0 + 600 }]);
  s.receive(frame(0, 100));
  s.receive(frame(1, 500));
  await s.receive(frame(2, 700));
  assert.equal(s.ends.length, 0);
  s.receive(end(800));
  await stopped;
  assert.deepEqual([s.db.lane.frames, s.db.lane.endedAt], [2, t0 + 600]);
  assert.equal(s.db.gops.get(t0 + 100).open, false);
  await s.interrupt();
  await s.receive(frame(3, 900));
  assert.deepEqual(s.ends, [s.db.lane]);
});

test('scope loss rejects late and incomplete pictures even with earlier timestamps and keeps the saved prefix', async () => {
  for (const split of [true, false]) {
    const s = fixture();
    await s.receive(started);
    await s.receive(frame(0, 100));
    if (split) await s.receive(frame(1, 150, { parts: 2 }));
    const stopped = s.stop(t0 + 200, 'scope lost');
    assert.ok(s.stopping());
    assert.equal(stopped, s.stop(t0 + 300));
    await s.receive(frame(1, 150, split ? { parts: 2, part: 1 } : {}));
    await s.receive(end(250));
    const lane = await stopped;
    assert.deepEqual(s.sent, [{ op: 'ack', seq: 0 }, { op: 'stop', endedAt: t0 + 200 }]);
    assert.deepEqual([lane.endReason, lane.partial, lane.frames, lane.endedAt], ['scope lost', true, 1, t0 + 200]);
    assert.deepEqual(s.ends, [s.db.lane]);
    assert.equal(s.db.gops.get(t0 + 100).n, 1);
  }
});

test('a lost port or stop timeout flushes only complete frames', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const reason of ['timeout', 'disconnected']) {
    const s = fixture();
    s.receive(started);
    s.receive(frame(0, 300));
    s.receive(frame(1, 500));
    await s.receive(frame(2, 550, { parts: 2 }));
    const done = s.stop(t0 + 700);
    t.mock.timers.tick(2999);
    assert.deepEqual(s.sent.slice(0, 2), [{ op: 'ack', seq: 0 }, { op: 'ack', seq: 1 }]);
    assert.equal(s.ends.length, 0);
    if (reason === 'timeout') t.mock.timers.tick(1);
    else await s.interrupt(reason);
    await done;
    assert.deepEqual([s.db.lane.endReason, s.db.lane.partial, s.db.lane.frames], [reason, true, 2]);
    assert.equal(s.db.gops.get(t0 + 300).open, false);
    assert.deepEqual(s.ends, [s.db.lane]);
  }
});

test('invalid streams stop without acknowledging or storing the bad frame', async () => {
  for (const messages of [
    [frame(1, 300)], [frame(0, 300, { key: false })], [frame(0, -1)], [frame(0, 300, { w: 721 })],
    [frame(0, 300, { codec: 'vp8' })], [frame(0, 300, { data: '....' })], [frame(0, 300, { part: 1 })],
    [frame(0, 300, { data: 'AAAA'.repeat(131073) })], [frame(0, 300, { parts: 2 }), end(500)],
    [frame(0, 300, { parts: 2 }), frame(0, 301, { parts: 2, part: 1 })],
  ]) {
    const s = fixture();
    s.receive(started);
    for (const m of messages) s.receive(m);
    await s.receive(end(600));
    assert.deepEqual(s.sent.map((m) => m.op), ['stop']);
    assert.equal(s.db.gops.size, 0);
    assert.equal(s.ends[0].endReason, 'invalid stream');
  }
});

test('a later invalid delta cannot replace a decodable prefix', async () => {
  for (const messages of [
    [frame(1, 300)], [frame(1, 400, { w: 1280 })], [frame(1, 400, { codec: 'avc1.640028' })],
    [{ op: 'gap', startedAt: t0 + 350, reason: 'minimized' }, { op: 'resumed', startedAt: t0 + 380 }, frame(1, 400)],
  ]) {
    const s = fixture();
    s.receive(started);
    s.receive(frame(0, 300));
    for (const m of messages) s.receive(m);
    await s.receive(end(600));
    assert.deepEqual(s.sent.map((m) => m.op), ['ack', 'stop']);
    assert.deepEqual([s.db.lane.frames, s.db.lane.partial, s.db.lane.endReason], [1, true, 'invalid stream']);
    assert.equal(s.db.gops.get(t0 + 300).open, false);
  }
});

test('the frame limit applies to the sum of independently decoded parts', async () => {
  const s = fixture();
  s.receive(started);
  const data = 'AAAA'.repeat(131072);
  for (let part = 0; part < 43; part++) s.receive(frame(0, 300, { part, parts: 43, data }));
  await s.receive(end(600));
  assert.deepEqual(s.sent.map((m) => m.op), ['stop']);
  assert.equal(s.db.gops.size, 0);
});

test('a failed start creates no ghost lane; deletion or save failure cannot advance committed totals', async () => {
  const neverStarted = fixture();
  await neverStarted.receive(end(200, 'unavailable'));
  assert.equal(neverStarted.db.lane, undefined);
  assert.equal(neverStarted.ends[0].endReason, 'unavailable');
  for (const failure of ['deleted', 'gops', 'lanes']) {
    const s = fixture();
    s.receive(started);
    await s.receive(frame(0, 300));
    if (failure === 'deleted') {
      s.db.gone = true;
      s.db.lane = undefined;
      s.db.gops.clear();
    } else s.db.fail = failure;
    s.receive(frame(1, 3400));
    await s.receive(end(4000));
    assert.equal(s.ends.length, 1);
    assert.equal(s.ends[0].frames, 1);
    assert.equal(s.ends[0].partial, true);
    assert.equal(s.ends[0].endReason, failure === 'deleted' ? 'recording deleted' : 'save failed');
    if (failure === 'deleted') {
      assert.equal(s.db.lane, undefined);
      assert.equal(s.db.gops.size, 0);
    } else {
      assert.equal(s.db.gops.get(t0 + 300).n, 1);
      assert.equal(s.ends[0].saveFailures, 1);
    }
  }
});

test('cover reports and change sizes become covered intervals and still stretches; small changes never end one', async () => {
  const s = fixture();
  const cover = (covered, ms) => s.receive({ op: 'cover', covered, at: t0 + ms });
  let seq = 0;
  const shot = (ms, changed) => s.receive(frame(seq++, ms, { changed, key: true, data: b64(key) }));
  await s.receive(started);
  await shot(100, 90000);
  assert.deepEqual([s.db.lane.covers, s.db.lane.still, s.db.lane.pictureAt], [[], [], t0 + 100]);
  await cover(true, 1000);
  assert.deepEqual(s.db.lane.covers, [{ from: t0 + 1000, to: null }]);
  for (const bad of [{ covered: 'yes', at: t0 + 1100 }, { covered: false, at: t0 - 5 }, { covered: true, at: t0 + 1200 }]) await s.receive({ op: 'cover', ...bad });
  for (let ms = 1500; ms < 9000; ms += 500) await shot(ms, 24);
  await shot(9000, 1024);
  assert.equal(s.db.lane.pictureAt, t0 + 100, 'a change of the limit itself is still small');
  await shot(9500, 5000);
  await shot(11000, 5000);
  await cover(false, 12000);
  assert.deepEqual(s.db.lane.still, [{ from: t0 + 1000, to: t0 + 9500 }], 'shorter stretches are not kept');
  assert.deepEqual(s.db.lane.covers, [{ from: t0 + 1000, to: t0 + 12000 }]);
  await cover(true, 13000);
  await shot(14000, 0);
  await s.receive(end(20000));
  const lane = s.ends[0];
  assert.deepEqual(lane.covers, [{ from: t0 + 1000, to: t0 + 12000 }, { from: t0 + 13000, to: t0 + 20000 }]);
  assert.deepEqual(lane.still, [{ from: t0 + 1000, to: t0 + 9500 }, { from: t0 + 13000, to: t0 + 20000 }]);
  assert.deepEqual([lane.pictureAt, lane.partial, lane.endReason, lane.frames], [t0 + 11000, false, 'stopped', seq]);
  assert.deepEqual(s.db.lane.still, lane.still);
});

test('a helper that reports no change sizes leaves no cover fields, and a malformed size ends the stream', async () => {
  const s = fixture();
  await s.receive(started);
  await s.receive(frame(0, 100));
  await s.receive(frame(1, 200));
  assert.ok(!('covers' in s.db.lane) && !('pictureAt' in s.db.lane));
  await s.receive(frame(2, 300, { changed: -1 }));
  assert.equal(s.ends[0].endReason, 'invalid stream');
});

test('window lanes up to 30 fps: a 150-frame GOP from the Windows helper is kept, a 151st delta frame is refused', async () => {
  const s = fixture();
  s.receive(started);
  for (let i = 0; i < 150; i++) s.receive(frame(i, 100 + i * 33));
  await s.receive(frame(150, 100 + 150 * 33, { key: false }));
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(s.ends.length, 1);
  assert.equal(s.ends[0].endReason, 'invalid stream');
  assert.equal(s.ends[0].frames, 150);
});
