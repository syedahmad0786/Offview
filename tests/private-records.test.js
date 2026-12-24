import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readRecord, writeRecord } from '../agent/tasks.mjs';

const refuse = code => () => { throw Object.assign(new Error(code), { code }); };

function folder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  return dir;
}

test('a refused replacement keeps the new record, and the next one tidies the file', t => {
  const dir = folder(t), file = path.join(dir, 'active.json');
  writeRecord(file, { n: 1 });
  const rename = t.mock.method(fs, 'renameSync', refuse('EPERM'));
  writeRecord(file, { n: 2 });
  writeRecord(file, { n: 3 });
  assert.equal(rename.mock.callCount(), 2, 'no waiting for the block to end');
  assert.deepEqual(readRecord(file), { n: 3 });
  rename.mock.restore();
  writeRecord(file, { n: 4 });
  assert.equal(fs.readFileSync(file, 'utf8'), '{"n":4}');
  assert.deepEqual(fs.readdirSync(dir), ['active.json']);
});

test('a reader skips a line that is half written or was cut off by a crash', t => {
  const file = path.join(folder(t), 'active.json');
  writeRecord(file, { n: 1, text: 'one' });
  const line = '\n{"n":2,"text":"two"}';
  for (let end = 1; end < line.length; end++) {
    fs.writeFileSync(file, '{"n":1,"text":"one"}' + line.slice(0, end));
    assert.equal(readRecord(file).n, 1);
  }
  t.mock.method(fs, 'renameSync', refuse('EPERM'));
  writeRecord(file, { n: 3 });
  assert.equal(readRecord(file).n, 3);
  fs.writeFileSync(file, '');
  assert.throws(() => readRecord(file), SyntaxError);
  assert.equal(readRecord(file + '.missing'), undefined);
});

test('a write that cannot succeed says so and leaves the last good record', t => {
  const dir = folder(t), file = path.join(dir, 'active.json');
  writeRecord(file, { n: 1 });
  t.mock.method(fs, 'renameSync', refuse('ENOSPC'));
  assert.throws(() => writeRecord(file, { n: 2 }), { code: 'ENOSPC' });
  assert.deepEqual(readRecord(file), { n: 1 });
  assert.throws(() => writeRecord(path.join(dir, 'gone', 'x'), {}), { code: 'ENOENT' });
  assert.deepEqual(fs.readdirSync(dir), ['active.json']);
});

test('many readers never see a missing, half or older record, and never stop the writer', async t => {
  const file = path.join(folder(t), 'active.json');
  writeRecord(file, { n: 0, fill: '' });
  const script = `
    import { readRecord } from './agent/tasks.mjs';
    let last = 0, reads = 0, done = false;
    process.on('message', () => { done = true; });
    process.send('ready');
    while (!done) {
      for (let i = 0; i < 20; i++) {
        const r = readRecord(process.argv[1]);
        if (!r || r.n < last || r.fill.length !== r.n % 700) throw new Error('bad record after ' + last + ': ' + JSON.stringify(r)?.slice(0, 80));
        last = r.n;
        reads++;
      }
      await new Promise(resolve => setImmediate(resolve));
    }
    process.send({ last, reads }, () => process.disconnect());`;
  const readers = Array.from({ length: 8 }, () => spawn(process.execPath, ['--input-type=module', '-e', script, file],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true }));
  t.after(() => readers.forEach(r => r.kill()));
  const errors = readers.map(async r => { let text = ''; for await (const part of r.stderr) text += part; return text; });
  await Promise.all(readers.map(r => once(r, 'message')));
  const rename = fs.renameSync;
  let n = 0, refused = 0, slowest = 0;
  t.mock.method(fs, 'renameSync', (...args) => {
    if (process.platform !== 'win32' && n % 50 > 25) refuse('EPERM')();
    return rename(...args);
  });
  const end = Date.now() + Number(process.env.OFFVIEW_RECORD_SECONDS || 3) * 1000;
  while (Date.now() < end) {
    n++;
    const at = performance.now();
    writeRecord(file, { n, fill: 'x'.repeat(n % 700) });
    slowest = Math.max(slowest, performance.now() - at);
    if (fs.readFileSync(file, 'utf8').includes('\n')) refused++;
    await delay(1);
  }
  const results = readers.map(async r => (await once(r, 'message'))[0]);
  readers.forEach(r => r.connected && r.send('done'));
  const texts = Promise.all(errors);
  const seen = await Promise.race([Promise.all(results), texts.then(all => all.some(Boolean) ? assert.fail(all.join('').slice(0, 400)) : new Promise(() => {}))]);
  assert.deepEqual((await texts).join(''), '');
  assert.ok(seen.every(r => r.last <= n && r.reads > 0));
  assert.equal(readRecord(file).n, n);
  t.diagnostic(`${n} writes, ${refused} kept without a replacement, ${seen.reduce((sum, r) => sum + r.reads, 0)} reads, slowest write ${Math.round(slowest)} ms`);
});
