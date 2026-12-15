// db.js pieces that run without IndexedDB: gzip round trip and blob resolution on the read path.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzip, gunzip, portableDump } from '../extension/db.js';
import fs from 'node:fs';

test('gzip round trip, and real recordings compress well', async () => {
  const dump = JSON.parse(fs.readFileSync(new URL('../samples/sample-session.json', import.meta.url), 'utf8'));
  const json = JSON.stringify(dump.chunks.flatMap((c) => c.events));
  const { z, raw } = await gzip(json);
  assert.ok(z instanceof Uint8Array);
  assert.equal(raw, Buffer.byteLength(json));
  assert.ok(z.byteLength < raw / 4, 'at least 4x smaller: ' + raw + ' -> ' + z.byteLength);
  assert.equal(await gunzip(z), json);
});

test('portable dump omits legacy and current echo data and all personal settings without changing the recording', () => {
  const session = {
    id: 'session', typed: { key: 'legacy-key', v: 1, h: ['tag'] },
    settings: { recordCanvas: true, privateSites: ['private.example'], blur: { terms: ['term'] }, exclusions: ['site.example'] },
  };
  const recording = { format: 'afr-session', version: 2, session, chunks: [{ events: [{ type: 2 }] }] };
  const copy = portableDump(recording);
  assert.deepEqual(copy.session, { id: 'session', settings: { recordCanvas: true } });
  assert.equal(copy.chunks, recording.chunks);
  assert.equal(session.typed.key, 'legacy-key');
  assert.deepEqual(session.settings.privateSites, ['private.example']);
  assert.deepEqual(portableDump({ session: { typed: { v: 1, h: ['tag'] }, settings: { recordCanvas: 'yes' } } }).session, {});
});
