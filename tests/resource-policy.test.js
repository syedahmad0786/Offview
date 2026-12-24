import test from 'node:test';
import assert from 'node:assert/strict';
import { allowsResource } from '../extension/core/resource-policy.js';

const page = 'https://page.test/';
const dev = 'http://localhost:3000';
const local = [
  'localhost', 'foo.localhost.', 'printer.local', 'metadata.google.internal.', 'instance-data.ec2.internal',
  '0.0.0.0', '127.1', '0x7f000001', '2130706433', '10.42.0.1', '172.16.0.1', '172.31.255.255',
  '192.168.2.2', '100.100.100.200', '169.254.169.254', '[::]', '[::1]', '[fe80::ac]', '[febf:1::]',
  '[fc00::3]', '[fd00:ec2::254]', '[::ffff:7f00:1]', '[::ffff:192.168.1.1]',
  '224.0.0.1', '255.255.255.255', '[ff02::1]', '[64:ff9b::127.0.0.1]', '[::ffff:0:169.254.169.254]',
];

test('public pages cannot request local hosts, including alternate IPv4 spellings and mapped IPv6', () => {
  for (const host of local) {
    const url = `http://${host}:8080/theme.css`;
    assert.equal(allowsResource(url, [page]), false, url);
    assert.equal(allowsResource(url, [dev, page]), false, url);
    assert.equal(allowsResource(url, [page, dev]), false, url);
  }
});

test('local development pages retain local resources and every page can use public CDNs', () => {
  for (const host of local) {
    const url = `http://${host}:8080/asset`;
    assert.equal(allowsResource(url, [dev]), true, url);
    assert.equal(allowsResource(url, [url]), true, url);
  }
  for (const host of ['cdn.test', 'localhost.test', '172.32.0.1', '172.15.255.255', '100.128.0.1', '[2606:4700::1111]']) {
    const url = `https://${host}/font`;
    assert.equal(allowsResource(url, [page, dev]), true, url);
  }
});

test('worker fetches require an HTTP(S) destination and a known HTTP(S) document', () => {
  for (const url of ['file:///abc', 'blob:https://site.test/id', 'data:,x', 'bad url', 'https://user:pass@site.test/']) {
    assert.equal(allowsResource(url, [page]), false);
  }
  assert.equal(allowsResource(page, []), false);
  assert.equal(allowsResource(page, ['about:blank']), false);
});
