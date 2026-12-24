import { test } from 'node:test';
import assert from 'node:assert/strict';
import { avcConfig, avcGroup, avcSets, avcStream, sameStream, units } from '../extension/core/avc-copy.js';
import { copyPlan } from '../extension/core/tab-video.js';

const hex = (s) => Uint8Array.from(Buffer.from(s.replace(/\s/g, ''), 'hex'));
const SPS = '67640c1fac18d00a00b74dc0434041e1108d40', PPS = '68ce3c80';
// slices with a 15-bit picture number: first block 0, a P or I picture, set 0, the number, then data
const slice = (type, number, tail = '5a') => {
  const bits = '1' + (type === 5 ? '0001000' : '00110') + '1' + number.toString(2).padStart(15, '0') + (type === 5 ? '1' : '') + '0'.repeat(16);
  const full = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return (type === 5 ? '65' : '61') + full.match(/.{8}/g).map(b => parseInt(b, 2).toString(16).padStart(2, '0')).join('') + tail;
};
const picture = (...list) => hex(list.map(u => '00000001' + u).join(''));
const key = picture(SPS, PPS, slice(5, 0));
const parts = (sample) => {
  const out = [];
  for (let at = 0; at < sample.length;) { const n = new DataView(sample.buffer).getUint32(at); out.push(Buffer.from(sample.subarray(at + 4, at + 4 + n)).toString('hex')); at += 4 + n; }
  return out;
};

test('a recorded picture goes into the file as it is, and repeats only change the count of pictures', () => {
  const stream = avcStream(key);
  assert.deepEqual([stream.frameNumBits, stream.blocks], [15, 3600]);
  assert.deepEqual(avcSets(avcConfig(stream)).map(x => Buffer.from(x).toString('hex')), [SPS, PPS]);
  const group = avcGroup(stream);
  assert.deepEqual(parts(group.add(key)), [slice(5, 0)]);
  assert.deepEqual(parts(group.add(picture(slice(1, 1), slice(1, 1, '77')))), [slice(1, 1), slice(1, 1, '77')]);
  const repeats = [group.repeat(), group.repeat()].map(parts);
  assert.ok(repeats.every(([one, ...more]) => !more.length && one.startsWith('61') && one.length < 30));
  assert.deepEqual(parts(group.add(picture(slice(1, 2)))), [slice(1, 4)], 'the picture after two repeats counts two more');
  assert.deepEqual(units(key).map(u => u[0] & 31), [7, 8, 5]);
});

test('a stream whose pictures cannot be repeated or are not whole is not copied', () => {
  const stream = avcStream(key);
  assert.equal(avcStream(picture(slice(5, 0))), null);
  assert.equal(avcStream(picture(SPS, '68ee3c80', slice(5, 0))), null, 'another way of writing blocks');
  assert.equal(sameStream(stream, avcStream(picture(SPS, '68ce3880', slice(5, 0)))), false);
  const begun = () => { const g = avcGroup(stream); g.add(key); return g; };
  assert.throws(() => avcGroup(stream).add(picture(slice(1, 1))), /order/);
  assert.throws(() => begun().add(picture(slice(1, 2))), /missing/);
  assert.throws(() => begun().add(picture(SPS.replace('1f', '20'), slice(1, 1))), /changed/);
  assert.throws(() => begun().add(picture(slice(1, 1), slice(1, 2))), /made of two/);
  const p = (rest) => { const bits = '1' + '00110' + '1' + '1'.padStart(15, '0') + rest; return '61' + bits.padEnd(48, '0').match(/.{8}/g).map(b => parseInt(b, 2).toString(16).padStart(2, '0')).join('') + '5a'; };
  assert.ok(begun().add(picture(p('000'))));
  assert.ok(begun().add(picture(p('01' + '1' + '1' + '00100' + '0'))), 'the picture before it, by name');
  assert.throws(() => begun().add(picture(p('01' + '1' + '010' + '00100' + '0'))), /builds on others/);
  assert.throws(() => begun().add(picture(p('001'))), /kept for later/);
});

test('recorded groups take their place on the grid of the file; what they do not cover is drawn', () => {
  const video = { parts: [{ from: 1000, to: 2000, kind: 'still' }, { from: 2000, to: 3000, kind: 'video' }, { from: 3000, to: 4000, kind: 'gap' }, { from: 4000, to: 6000, kind: 'video' }] };
  const group = (...ts) => ({ t0: ts[0], ts, ok: true });
  const plan = (groups, more) => copyPlan(video, groups, { from: 0, frames: 90, fps: 10, ...more }).map(({ at, end }) => [at, end]);
  assert.deepEqual(plan([group(1000, 1550), group(2000, 2010, 2100), group(4001, 5000)]), [[[10, 16], 20], [[20, 21, 22], 30], [[41, 50], 60]], 'a gap ends a group; two pictures in one frame follow each other');
  assert.deepEqual(plan([group(2000, 2001, 2002, 2003, 2004)]), [], 'pictures too close together are drawn');
  assert.deepEqual(plan([{ ...group(1000), ok: false }, group(4000)]), [[[40], 60]]);
  assert.deepEqual(plan([group(1000, 1500)], { frames: 12 }), [[[10], 12]], 'nothing goes beyond the end of the file');
  assert.deepEqual(plan([group(1000, 1100, 1200, 1300, 1400, 1500), group(2000)], { from: 1500 }), [[[5], 15]], 'a file that starts inside a group draws up to the next one');
});
