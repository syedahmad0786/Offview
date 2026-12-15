// The unit-test network guard (tests/no-network.mjs, loaded by `npm test`) refuses and records any connection or
// name lookup to a host other than this computer, so "no request" is checked for the whole unit suite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dns from 'node:dns';
import http from 'node:http';

const guard = globalThis.__abxNetwork;

test('network guard: loaded for the unit suite', { skip: !guard && 'run through npm test' }, () => {
  assert.ok(guard && Array.isArray(guard.attempts));
});

test('network guard: fetch, sockets and DNS to other hosts are refused and recorded', { skip: !guard && 'run through npm test' }, async () => {
  guard.take();
  await assert.rejects(fetch('https://us.i.posthog.com/batch/', { method: 'POST', body: '{}' }), /Blocked network access/);
  await assert.rejects(new Promise((resolve, reject) => { const s = net.connect(443, 'us.i.posthog.com'); s.on('error', reject); s.on('connect', resolve); }), /Blocked/);
  await assert.rejects(dns.promises.lookup('us.i.posthog.com'), /Blocked/);
  await assert.rejects(new Promise((resolve, reject) => { const r = http.request({ host: 'example.com', port: 80 }, resolve); r.on('error', reject); r.end(); }), /Blocked/);
  const seen = guard.take();
  assert.ok(seen.some((a) => a.host === 'us.i.posthog.com' && a.what === 'fetch'));
  assert.ok(seen.some((a) => a.host === 'us.i.posthog.com' && a.what === 'connect'));
  assert.ok(seen.some((a) => a.host === 'us.i.posthog.com' && a.what === 'dns'));
  assert.ok(seen.some((a) => a.host === 'example.com'));
});

test('network guard: loopback stays open (the bridge and stub-server tests use it)', { skip: !guard && 'run through npm test' }, async () => {
  const srv = http.createServer((req, res) => res.end('ok'));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const r = await fetch('http://127.0.0.1:' + srv.address().port + '/');
  assert.equal(await r.text(), 'ok');
  srv.close();
  assert.deepEqual(guard.attempts, []);
});
