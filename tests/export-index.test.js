import test from 'node:test';
import assert from 'node:assert/strict';
import { indexEvents, safePath, stillSpans } from '../extension/core/export-index.js';
import { terminalTab } from '../extension/core/terminal.js';

const START = 1766457114000;
const step = (ms, tabId, kind, more = {}) => ({ ts: START + ms, tabId, kind, verb: 'Clicked', target: 'Save', label: 'Clicked Save', ...more });
const model = (steps, more = {}) => ({ start: START, end: START + 60000, session: { startedAt: START, endedAt: START + 60000 },
  tabs: [{ tabId: 4, start: START }, { tabId: 7, start: START }], steps, ...more });
const page = (tabId, lane, changed = [], more = {}) => ({ kind: 'page', tabId, lane, from: START + 1000, to: START + 60000, frames: 885, changed, ...more });

test('an event names the file that shows it, and the first picture that changed after it', () => {
  // the file starts at 1 s, 15 frames a second: frame 30 is second 3, frame 90 second 7
  const events = indexEvents({ model: model([step(2500, 4, 'click'), step(6000, 4, 'type'), step(6500, 4, 'click'), step(30000, 4, 'click'), step(4000, 7, 'click')]),
    files: [page(4, 1, [0, 30, 90, 700]), page(7, 2, [0])], startedAt: START, fps: 15 });
  assert.deepEqual(events.map(e => [e.atMs, e.what, e.lane, e.visibleMs]),
    [[2500, 'click', 1, 3000], [4000, 'click', 2, undefined], [6000, 'type', 1, undefined], [6500, 'click', 1, 7000], [30000, 'click', 1, undefined]],
    'none when another event came first, when nothing changed within ten seconds, or at all');
});

test('a page change has its site, path and title; keys and people in an address are not said', () => {
  const go = url => step(2000, 4, 'nav', { url, title: 'Orders', verb: 'Went to', target: 'Orders', label: 'Went to Orders' });
  const [event] = indexEvents({ model: model([go('https://shop.example/admin/orders?token=abc#x')]), files: [page(4, 1)], startedAt: START, fps: 15, clean: s => s.replace('Orders', '[name]'), paths: true });
  assert.deepEqual([event.what, event.host, event.path, event.title, event.text], ['page', 'shop.example', '/admin/orders', '[name]', 'Went to [name]']);
  assert.equal(indexEvents({ model: model([{ ...go('https://bank.example/'), urlPartial: true }]), files: [page(4, 1)], startedAt: START, fps: 15, paths: true })[0].path, undefined);
  assert.equal(indexEvents({ model: model([go('https://shop.example/dana-finch')]), files: [page(4, 1)], startedAt: START, fps: 15 })[0].path, undefined, 'with blur no address is said: names in it are not recognised');
  assert.deepEqual(indexEvents({ model: model([go('https://secret.example/a'), step(9000, 4, 'click')]), files: [page(4, 1)], startedAt: START, fps: 15, paths: true, excluded: url => url.includes('secret') }).map(e => e.what), ['click'], 'nothing of a page the person excluded');
  for (const [path, said] of [['/verify/482913', '/verify/[id]'], ['/otp/4829', '/otp/[id]'], ['/reset/abc', '/reset/[id]'], ['/password-reset/hunter', '/password-reset/[id]'], ['/invite/x7Kp-22Lm', '/invite/[id]'],
    ['/recover/abcd', '/recover/[id]'], ['/2fa/abcd', '/[id]/[id]'], ['/mfa/abcd', '/mfa/[id]'], ['/join/abcd', '/join/[id]'], ['/share/abcd', '/share/[id]'], ['/sso/%2Freset%2Fabcd', '/sso/[id]'], ['/sso/reset%2Fabcd/next', '/sso/[id]/[id]'],
    ['/magic/kT9sLwPzQeRt', '/magic/[id]'], ['/t/abcdefghijklmnop', '/t/[id]'], ['/t/aBcDeF', '/t/[id]'], ['/ssn/123-45-6789', '/ssn/[id]'], ['/invoice/4,655-USD', '/invoice/[id]'], ['/api/v2/pages/12', '/api/v2/pages/12'], ['/docs/getting-started', '/docs/getting-started']]) {
    assert.equal(safePath('https://a.example' + path), said);
  }
  assert.equal(safePath('https://a.example/reset/9f8a7c6b5d4e3f2a1b0c/new'), '/reset/[id]/new');
  assert.equal(safePath('https://a.example/u/dana%40example.com/edit'), '/u/[id]/edit');
  assert.equal(safePath('about:blank'), 'blank');
  assert.equal(safePath('no address'), '');
});

test('messages, commands and helpers are said once, by the lane that shows them', () => {
  const terminals = { list: [{ cmd: 'npm test', actor: 1, agent: 'claude', start: START + 3000, end: START + 5000, code: 1 }] };
  const agents = { agents: [{ id: 1, parentId: null, startedMs: 0 }, { id: 2, parentId: 1, title: 'Prices', state: 'complete', startedMs: 8000, endedMs: 9000 }],
    users: new Map([[4, [{ id: 2, fromMs: 8000, toMs: 9000 }]], [7, [{ id: 1, fromMs: 0 }, { id: 2, fromMs: 0 }]]]) };
  const m = model([step(8500, 4, 'click'), step(8600, 7, 'click'), step(9500, null, 'note', { title: 'All done' })], { terminals });
  const messages = [{ atMs: 100, role: 'person', agent: null, name: 'You', text: 'Compare' }];
  const all = [{ kind: 'chat', tabId: 0, lane: 0, from: START, to: START + 60000 }, page(4, 1), page(7, 2), { kind: 'task', lane: 4, from: START, to: START + 60000 }];
  const events = indexEvents({ model: m, files: all, messages, agents, startedAt: START, fps: 15 });
  assert.deepEqual(events.map(e => [e.atMs, e.what, e.lane, e.agent]), [[100, 'message', 0, undefined], [8000, 'agent', undefined, 2], [8500, 'click', 1, 2], [8600, 'click', 2, undefined],
    [9000, 'agent', undefined, 2], [9500, 'note', undefined, undefined]], 'an agent is named only when it was the only one there');
  const terminal = { kind: 'terminal', tabId: terminalTab(1), lane: 5, from: START, to: START + 60000 }, ran = indexEvents({ model: m, files: [terminal], startedAt: START, fps: 15 }).filter(e => e.what === 'command');
  assert.deepEqual(ran.map(e => [e.atMs, e.state, e.code, e.lane]), [[3000, 'start', undefined, 5], [5000, 'failed', 1, 5]]);
  assert.ok(!JSON.stringify(ran).includes('npm'), 'that a command ran and how it ended, not its words');
  const second = indexEvents({ model: m, files: [page(4, 1)], agents, startedAt: START, fps: 15, first: false });
  assert.deepEqual(second.map(e => e.what), ['click'], 'only the first file of a job says what belongs to no tab');
});

test('still stretches are the ones without a new picture for a second or more', () => {
  assert.deepEqual(stillSpans([0, 5, 60, 70], 120, { startMs: 1000, fps: 15 }), [{ fromMs: 1333, toMs: 5000 }, { fromMs: 5667, toMs: 9000 }]);
  assert.deepEqual(stillSpans([], 30, { startMs: 0, fps: 15 }), [{ fromMs: 0, toMs: 2000 }]);
  assert.deepEqual(stillSpans([0], 30, { startMs: 0, endMs: 1990, fps: 15 }), [{ fromMs: 0, toMs: 1990 }], 'never past the end of the file');
  assert.deepEqual(stillSpans([0, 1, 2], 3, { startMs: 0, fps: 15 }), []);
});
