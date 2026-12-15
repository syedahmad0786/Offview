import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoName, nameDate } from '../extension/core/naming.js';

const ts = new Date(2026, 11, 9, 14, 5).getTime();

test('date format', () => {
  assert.equal(nameDate(ts), '9 Dec, 14:05');
  assert.equal(nameDate(new Date(2026, 0, 1, 7, 3).getTime()), '1 Jan, 07:03');
});

test('top two sites by interactions, then +N', () => {
  const hosts = [
    { host: 'mail.google.com', interactions: 30 },
    { host: 'app.gohighlevel.com', interactions: 12 },
    { host: 'www.linkedin.com', interactions: 3 },
    { host: 'example.com', interactions: 0 },
    { host: 'app.slack.com', interactions: 1 },
  ];
  assert.equal(autoName(hosts, ts), 'Gmail, GoHighLevel +3 · 9 Dec, 14:05');
});

test('hosts of the same site merge; ties break on tabs', () => {
  const hosts = [
    { host: 'app.gohighlevel.com', interactions: 2, tabs: 1 },
    { host: 'app.leadconnectorhq.com', interactions: 2, tabs: 1 },
    { host: 'mail.google.com', interactions: 3, tabs: 4 },
    { host: 'a.com', interactions: 0, tabs: 2 },
    { host: 'b.com', interactions: 0, tabs: 3 },
  ];
  assert.equal(autoName(hosts, ts), 'GoHighLevel, Gmail +2 · 9 Dec, 14:05');
});

test('one site, or none', () => {
  assert.equal(autoName([{ host: 'mail.google.com', interactions: 1 }], ts), 'Gmail · 9 Dec, 14:05');
  assert.equal(autoName([], ts), 'Recording · 9 Dec, 14:05');
});
