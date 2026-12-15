import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { COMMANDS, BY_NAME, BY_TOOL, BY_CLI, validateRequest } from '../extension/agent/protocol.js';
import { MEDIA_COMMANDS, MEDIA_LIMITS, mediaNames, validJobId } from '../extension/agent/media-protocol.js';
import { MEDIA_NAME } from '../agent/media-store.mjs';

const JOB = '0f1e2d3c-4b5a-4987-a654-321098765432';
const GOOD = {
  'media.timeline': { id: 's1', sessionKey: 'task-a', steps: false, limit: 10, offset: 5, edit: 1 },
  'media.frame': { id: 'latest', sessionKey: 'task-a', t: [0, 1000, 2000, 3000], lane: 2, width: 640, edit: 1 },
  'media.sheet': { id: 's1', from: 0, to: 60000, scene: 3, lane: 1, tiles: 24, cols: 6, edit: 2 },
  'media.render': { id: 's1', edit: 2, fps: 30, sop: false },
  'media.job': { sessionKey: 'task-a', jobId: JOB },
  'media.cancel': { jobId: JOB },
  'media.storyboard': { id: 's1', sessionKey: 'task-a', from: 0, to: 60000, sheets: 4, cut: 'full' },
  'media.direct': { id: 's1', direction: { offviewDirection: 1 }, cut: 'walkthrough', zoom: false, render: false, fps: 30, sop: false, label: 'Short', dryRun: true },
  'direction.schema': {},
  'edit.schema': {},
  'edit.save': { id: 's1', edit: { offviewEdit: 1 }, label: 'Two-minute cut', dryRun: true },
  'edit.list': { id: 's1', sessionKey: 'task-a' },
  'edit.get': { id: 's1', version: 1 },
  'edit.delete': { id: 's1', version: 3 },
};
const bad = (cmd, args) => {
  const v = validateRequest({ v: 1, cmd, args });
  assert.equal(v.ok, false, cmd + ' ' + JSON.stringify(args) + ' should be refused');
  assert.equal(v.error.code, 'bad_request');
  return v.error.message;
};

test('media commands: fourteen entries, each wired into COMMANDS, BY_NAME, BY_TOOL and BY_CLI', () => {
  assert.equal(MEDIA_COMMANDS.length, 14);
  assert.ok(Object.isFrozen(MEDIA_COMMANDS));
  assert.deepEqual(MEDIA_COMMANDS.map((c) => c.name).sort(), Object.keys(GOOD).sort());
  for (const c of MEDIA_COMMANDS) {
    assert.ok(COMMANDS.includes(c), c.name + ' in COMMANDS');
    assert.equal(BY_NAME.get(c.name), c);
    assert.equal(BY_TOOL.get(c.tool), c);
    assert.equal(BY_CLI.get(c.cli), c);
    assert.match(c.tool, /^offview_[a-z_]{1,55}$/);
    assert.match(c.cli, /^[a-z][a-z-]*$/);
    assert.equal(typeof c.summary, 'string');
    assert.equal(typeof c.mutates, 'boolean');
  }
});

test('media commands: names, tools and verbs are unique across the whole protocol', () => {
  for (const key of ['name', 'tool', 'cli']) {
    const all = COMMANDS.map((c) => c[key]);
    assert.equal(new Set(all).size, all.length, key + ' is unique');
  }
  assert.equal(BY_NAME.size, COMMANDS.length);
  assert.equal(BY_TOOL.size, COMMANDS.length);
  assert.equal(BY_CLI.size, COMMANDS.length);
});

test('media commands: every args schema (and every nested object schema) forbids unknown properties', () => {
  const walk = (schema, where) => {
    if (schema.type === 'object' && schema.properties && Object.keys(schema.properties).length) assert.equal(schema.additionalProperties, false, where);
    for (const [k, s] of Object.entries(schema.properties || {})) walk(s, where + '.' + k);
  };
  for (const c of MEDIA_COMMANDS) {
    assert.equal(c.args.type, 'object');
    assert.equal(c.args.additionalProperties, false, c.name);
    walk(c.args, c.name);
    for (const r of c.args.required || []) assert.ok(Object.hasOwn(c.args.properties, r), c.name + ' requires a known property ' + r);
    for (const p of c.positional || []) assert.ok(Object.hasOwn(c.args.properties, p), c.name + ' positional ' + p);
    for (const k of Object.keys(c.clientArgs || {})) assert.ok(!Object.hasOwn(c.args.properties, k), c.name + ' client-only ' + k + ' is not sent to the browser');
  }
});

test('validateRequest accepts a good request for every media command, with and without the envelope extras', () => {
  for (const [cmd, args] of Object.entries(GOOD)) {
    const v = validateRequest({ v: 1, id: 'r1', cmd, args, agent: 'claude-code' });
    assert.equal(v.ok, true, cmd + ': ' + JSON.stringify(v.error));
    assert.equal(v.cmd, cmd);
    assert.deepEqual(v.args, args);
  }
  assert.equal(validateRequest({ cmd: 'media.timeline' }).ok, true, 'all timeline arguments are optional');
  assert.equal(validateRequest({ cmd: 'edit.schema' }).ok, true);
});

test('validateRequest refuses out-of-range media arguments with bad_request', () => {
  assert.match(bad('media.frame', { t: [0, 1, 2, 3, 4] }), /more than 4 items/);
  assert.match(bad('media.frame', { t: [] }), /at least 1/);
  assert.match(bad('media.frame', {}), /t is required/);
  assert.match(bad('media.frame', { t: [-1] }), /at least 0/);
  assert.match(bad('media.frame', { t: [1.5] }), /integer/);
  assert.match(bad('media.frame', { t: [0], width: 319 }), /at least 320/);
  assert.match(bad('media.frame', { t: [0], width: 1281 }), /at most 1280/);
  assert.equal(validateRequest({ cmd: 'media.frame', args: { t: [0], width: 320 } }).ok, true);
  assert.equal(validateRequest({ cmd: 'media.frame', args: { t: [0], width: 1280 } }).ok, true);
  assert.match(bad('media.frame', { t: [0], lane: 0 }), /at least 1/);
  assert.match(bad('media.sheet', { tiles: 25 }), /at most 24/);
  assert.match(bad('media.sheet', { tiles: 0 }), /at least 1/);
  assert.match(bad('media.sheet', { cols: 7 }), /at most 6/);
  assert.match(bad('media.render', { fps: 24 }), /must be one of 15, 30/);
  assert.match(bad('edit.save', {}), /edit is required/);
  assert.match(bad('edit.save', { edit: [] }), /must be an object/);
  assert.match(bad('edit.get', {}), /version is required/);
  assert.match(bad('edit.delete', { version: 0 }), /at least 1/);
});

test('validateRequest refuses a job id that is not 36 characters, and a missing one', () => {
  for (const cmd of ['media.job', 'media.cancel']) {
    assert.match(bad(cmd, {}), /jobId is required/);
    assert.match(bad(cmd, { jobId: JOB.slice(1) }), /jobId/);
    assert.match(bad(cmd, { jobId: JOB + 'a' }), /longer than 36/);
    assert.match(bad(cmd, { jobId: '' }), /jobId is empty/);
    assert.match(bad(cmd, { jobId: 42 }), /must be a string/);
    const shaped = 'x'.repeat(36);
    assert.match(bad(cmd, { jobId: shaped }), /jobId/, 'a 36-character string that is not a job id is refused by the schema');
    assert.equal(validJobId(shaped), false);
  }
});

test('validateRequest refuses unknown properties on every media command, including the client-only ones', () => {
  for (const [cmd, args] of Object.entries(GOOD)) assert.match(bad(cmd, { ...args, path: '/etc/passwd' }), /path is not a known argument/);
  assert.match(bad('media.frame', { t: [0], inline: false }), /inline is not a known argument/);
  assert.match(bad('media.render', { wait: true }), /wait is not a known argument/);
  assert.match(bad('media.timeline', { raw: true }), /raw is not a known argument/);
  assert.match(bad('edit.schema', { sessionKey: 'task-a' }), /sessionKey is not a known argument/);
  assert.match(bad('media.timeline', { sessionKey: 'bad key with spaces' }), /task key/);
});

const NAMES = [
  ['frame', mediaNames.frame(15000, 1, 1280), 'frames/t000015000-l1-w1280.jpg'],
  ['frame (edit)', mediaNames.frame(15000, 2, 640, 3), 'frames/t000015000-l2-w640-e3.jpg'],
  ['frame (zero, fractional)', mediaNames.frame(0.4, 1, 320), 'frames/t000000000-l1-w320.jpg'],
  ['sheet', mediaNames.sheet(0, 612000, 12), 'sheets/s-000000000-000612000-12.jpg'],
  ['sheet (lane, edit)', mediaNames.sheet(1000, 2000, 24, 4, 7), 'sheets/s-000001000-000002000-24-l4-e7.jpg'],
  ['video', mediaNames.video(), 'video.mp4'],
  ['video (edit)', mediaNames.video(3), 'video-edit-3.mp4'],
  ['sidecar', mediaNames.sidecar(null), 'video.json'],
  ['sidecar (edit)', mediaNames.sidecar(3), 'video-edit-3.json'],
  ['sop', mediaNames.sop(), 'sop.md'],
];

test('mediaNames are the stable names the docs list and the bridge accepts (MEDIA_NAME)', () => {
  assert.ok(Object.isFrozen(mediaNames));
  for (const [what, name, want] of NAMES) {
    assert.equal(name, want, what);
    assert.match(name, MEDIA_NAME, what + ' passes the bridge grammar');
  }
  assert.match(mediaNames.frame(MEDIA_LIMITS.renderOutputMs * 96, 500, 1280, 100000), MEDIA_NAME, 'the largest times, lanes and versions still fit');
  assert.match(mediaNames.sheet(172800000, 172800000, 24, 500, 100000), MEDIA_NAME);
});

test('validJobId accepts crypto.randomUUID() and refuses everything else', () => {
  for (let i = 0; i < 50; i++) assert.equal(validJobId(crypto.randomUUID()), true);
  assert.equal(validJobId(JOB), true);
  for (const x of [
    undefined, null, 42, {}, '', 'latest', JOB.toUpperCase(), JOB.slice(1), JOB + '0', ' ' + JOB.slice(1),
    '0f1e2d3c-4b5a-1987-a654-321098765432', // version 1
    '0f1e2d3c-4b5a-4987-c654-321098765432', // wrong variant
    '0f1e2d3c4b5a4987a654321098765432abcd', // 36 characters, no dashes
    '0f1e2d3c-4b5a-4987-a654-32109876543g',
    '../../../../../../../../../etc/passwd',
  ]) assert.equal(validJobId(x), false, String(x));
});

test('MEDIA_LIMITS is frozen and holds the documented limits', () => {
  assert.ok(Object.isFrozen(MEDIA_LIMITS));
  assert.equal(MEDIA_LIMITS.framesPerCall, 4);
  assert.equal(MEDIA_LIMITS.frameWidth, 1280);
  assert.equal(MEDIA_LIMITS.frameMinWidth, 320);
  assert.equal(MEDIA_LIMITS.sheetTiles, 24);
  assert.equal(MEDIA_LIMITS.imageBytes, 900 * 1024);
  assert.equal(MEDIA_LIMITS.editVersions, 50);
  assert.equal(MEDIA_LIMITS.chunkBytes, 256 * 1024);
  assert.throws(() => { 'use strict'; MEDIA_LIMITS.framesPerCall = 100; }, TypeError);
  assert.equal(MEDIA_LIMITS.framesPerCall, 4);
  const frame = BY_NAME.get('media.frame').args.properties;
  assert.equal(frame.t.maxItems, MEDIA_LIMITS.framesPerCall);
  assert.equal(frame.width.maximum, MEDIA_LIMITS.frameWidth);
  assert.equal(frame.width.minimum, MEDIA_LIMITS.frameMinWidth);
  assert.equal(BY_NAME.get('media.sheet').args.properties.tiles.maximum, MEDIA_LIMITS.sheetTiles);
});
