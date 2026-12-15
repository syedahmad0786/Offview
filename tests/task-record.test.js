import test from 'node:test';
import assert from 'node:assert/strict';
import { toRequest } from '../agent/offview.mjs';
import { taskBrowser } from '../agent/task-browser.mjs';
import { recordingResult } from '../extension/agent/recording-alert.js';

test('named CLI task keeps the original start, checked health and no-export Stop contracts', () => {
  const start = toRequest(['record', 'Compare fares', '--tabs', '12,14', '--session-key', 'ticket']);
  assert.equal(start.cmd, 'start');
  assert.equal(start.client.sessionKey, 'ticket');
  assert.deepEqual(start.args, { name: 'Compare fares', screen: 'off', tabIds: [12, 14], autopilot: { exportVideo: false, exportSop: false } });
  assert.deepEqual(toRequest(['coverage', 's1', '--tabs', '12,14']).args, { check: 'pages', id: 's1', tabIds: [12, 14] });
  assert.deepEqual(toRequest(['save', 's1']).args, { id: 's1', export: { video: false, sop: false } });
  for (const words of [['record'], ['record', ' '], ['record', 'Task', '--all'], ['record', 'Task', '--screen', 'window'],
    ['save'], ['save', 'latest'], ['save', 's1', '--export', 'video'], ['coverage', '--check', 'delegated']]) {
    assert.throws(() => toRequest(words));
  }
});

test('unconnected Chromium and empty stops are not successful recordings', async () => {
  await assert.rejects(taskBrowser({ serviceWorkers: () => [] }, { sessionId: 's1', sessionKey: 'test' }), /not recorded/);
  await assert.rejects(taskBrowser({}, { sessionId: 's1', sessionKey: '' }), /sessionKey/);
  assert.match(recordingResult('stop', {}, { saved: false }).recordingAlert, /No stored task data/);
});
