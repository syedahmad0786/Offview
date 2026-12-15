import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pictureResult, toolList } from '../agent/mcp.mjs';
import { toRequest } from '../agent/offview.mjs';
import { MEDIA_COMMANDS, MEDIA_LIMITS } from '../extension/agent/media-protocol.js';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ovx-media-clients-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const root = path.join(base, 'media');
fs.mkdirSync(path.join(root, 'rec1', 'frames'), { recursive: true });
const jpeg = (n, seed = 1) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), crypto.createHash('sha256').update(String(seed)).digest(), Buffer.alloc(Math.max(0, n - 35), seed)]).subarray(0, n);
const put = (name, buf) => { const p = path.join(root, 'rec1', 'frames', name); fs.writeFileSync(p, buf); return p; };
const frame = (t, extra = {}) => ({ t, lane: 1, site: 'mail.example.com', coverage: 'page', width: 1280, height: 720, mime: 'image/jpeg', ...extra });
const body = (r) => JSON.parse(r.content[0].text);

test('pictureResult: one text block with the JSON first, then one image block per picture read from the media folder', () => {
  const a = jpeg(1000, 1), b = jpeg(2000, 2);
  const res = { id: 'rec1', redacted: true, frames: [frame(1000, { path: put('a.jpg', a), sha256: 'x' }), frame(2000, { path: put('b.jpg', b), mime: 'image/png' })] };
  const r = pictureResult(res, true, root);
  assert.deepEqual(Object.keys(r), ['content']);
  assert.equal(r.structuredContent, undefined);
  assert.equal(r.content.length, 3);
  assert.equal(r.content[0].type, 'text');
  assert.deepEqual(r.content.slice(1), [
    { type: 'image', data: a.toString('base64'), mimeType: 'image/jpeg' },
    { type: 'image', data: b.toString('base64'), mimeType: 'image/png' },
  ]);
  const json = body(r);
  assert.equal(json.id, 'rec1');
  assert.deepEqual(json.frames.map((f) => [f.t, f.attached, f.path]), [[1000, true, res.frames[0].path], [2000, true, res.frames[1].path]]);
  assert.ok(json.frames.every((f) => !('data' in f)));
});

test('pictureResult: data sent with the result is used and never echoed in the text', () => {
  const data = jpeg(500, 3).toString('base64');
  const r = pictureResult({ id: 'rec1', frames: [frame(0, { data })] }, true, root);
  assert.deepEqual(r.content[1], { type: 'image', data, mimeType: 'image/jpeg' });
  assert.ok(!r.content[0].text.includes(data));
  assert.equal(body(r).frames[0].attached, true);
});

test('pictureResult: inline false returns the JSON only, with paths and no attached flag', () => {
  const p = put('c.jpg', jpeg(800, 4));
  const r = pictureResult({ id: 'rec1', frames: [frame(0, { path: p, data: 'QUJD' })] }, false, root);
  assert.equal(r.content.length, 1);
  assert.equal(r.content[0].type, 'text');
  assert.equal(r.structuredContent, undefined);
  assert.deepEqual(body(r).frames, [{ ...frame(0), path: p }]);
});

test('pictureResult: a path outside the media root (or the root itself, or a link out of it) is not read', () => {
  const outside = path.join(base, 'secret.jpg');
  fs.writeFileSync(outside, jpeg(600, 5));
  const link = path.join(root, 'rec1', 'frames', 'link.jpg');
  let linked = true;
  try { fs.symlinkSync(outside, link); } catch { linked = false; }
  const frames = [frame(0, { path: outside }), frame(1, { path: path.join(root, 'rec1', 'frames', '..', '..', '..', 'secret.jpg') }), frame(2, { path: root }), frame(3, { path: path.join(root, 'rec1', 'frames', 'missing.jpg') }), ...(linked ? [frame(4, { path: link })] : [])];
  const r = pictureResult({ id: 'rec1', frames }, true, root);
  assert.equal(r.content.length, 1, 'no image block');
  assert.ok(body(r).frames.every((f) => f.attached === false));
});

test('pictureResult: pictures over the base64 budget stay files (attached: false); smaller later ones still fit', () => {
  const budget = MEDIA_LIMITS.imageBytes;
  const big = put('big.jpg', jpeg(Math.ceil(budget * 3 / 4) + 3, 6));
  const half = put('half.jpg', jpeg(Math.floor(budget * 3 / 8) + 300, 7));
  const small = put('small.jpg', jpeg(3000, 8));
  const r = pictureResult({ id: 'rec1', frames: [frame(0, { path: big }), frame(1, { path: half }), frame(2, { path: half }), frame(3, { path: small })] }, true, root);
  assert.deepEqual(body(r).frames.map((f) => f.attached), [false, true, false, true]);
  const images = r.content.slice(1);
  assert.equal(images.length, 2);
  assert.ok(images.reduce((n, i) => n + i.data.length, 0) <= budget);

  const exact = jpeg(Math.floor(budget / 4) * 3, 9).toString('base64');
  assert.equal(exact.length, budget);
  assert.equal(body(pictureResult({ frames: [frame(0, { data: exact })] }, true, root)).frames[0].attached, true, 'exactly the budget fits');
  assert.equal(body(pictureResult({ frames: [frame(0, { data: exact + 'AAAA' })] }, true, root)).frames[0].attached, false);
});

test('pictureResult: at most 4 images, the rest are listed as attached: false', () => {
  const frames = Array.from({ length: 6 }, (_, i) => frame(i * 1000, { path: put('f' + i + '.jpg', jpeg(1000, 10 + i)) }));
  const r = pictureResult({ id: 'rec1', frames }, true, root);
  assert.equal(r.content.filter((c) => c.type === 'image').length, MEDIA_LIMITS.framesPerCall);
  assert.equal(MEDIA_LIMITS.framesPerCall, 4);
  assert.deepEqual(body(r).frames.map((f) => f.attached), [true, true, true, true, false, false]);
});

test('pictureResult: a contact sheet is one image after the JSON, with its tiles in the text', () => {
  const p = put('sheet.jpg', jpeg(4000, 20));
  const res = { id: 'rec1', redacted: true, fromMs: 0, toMs: 30000, sheet: { width: 1280, height: 720, mime: 'image/jpeg', path: p, sha256: 'y' }, tiles: [{ n: 1, t: 1000, lane: 1, scene: 1, coverage: 'page' }] };
  const r = pictureResult(res, true, root);
  assert.equal(r.content.length, 2);
  assert.equal(r.content[1].type, 'image');
  assert.deepEqual(body(r), { ...res, sheet: { ...res.sheet, attached: true } });
  assert.equal(pictureResult(res, false, root).content.length, 1);
  assert.deepEqual(pictureResult({ id: 'rec1', frames: [] }, true, root).content.length, 1);
});

test('toolList has the 14 media tools; inline on frame, sheet and storyboard, wait on render, direct and media job', () => {
  const tools = toolList();
  const byName = new Map(tools.map((t) => [t.name, t]));
  const media = ['offview_timeline', 'offview_frame', 'offview_contact_sheet', 'offview_render', 'offview_media_job', 'offview_media_cancel', 'offview_storyboard', 'offview_direct', 'offview_direction_schema', 'offview_edit_schema', 'offview_edit_save', 'offview_edit_list', 'offview_edit_get', 'offview_edit_delete'];
  assert.deepEqual(MEDIA_COMMANDS.map((c) => c.tool), media);
  for (const name of media) {
    const t = byName.get(name);
    assert.ok(t, name);
    assert.equal(t.inputSchema.type, 'object');
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.equal(t.annotations.openWorldHint, false);
  }
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
  for (const name of ['offview_frame', 'offview_contact_sheet', 'offview_storyboard']) {
    assert.equal(byName.get(name).inputSchema.properties.inline.type, 'boolean');
    assert.equal(byName.get(name).inputSchema.properties.wait, undefined);
  }
  for (const name of ['offview_render', 'offview_direct', 'offview_media_job']) {
    assert.equal(byName.get(name).inputSchema.properties.wait.type, 'boolean');
    assert.equal(byName.get(name).inputSchema.properties.inline, undefined);
  }
  for (const name of media.filter((n) => !['offview_frame', 'offview_contact_sheet', 'offview_storyboard', 'offview_render', 'offview_direct', 'offview_media_job'].includes(n))) {
    assert.equal(byName.get(name).inputSchema.properties.inline, undefined, name);
    assert.equal(byName.get(name).inputSchema.properties.wait, undefined, name);
  }
  assert.equal(byName.get('offview_frame').annotations.readOnlyHint, true);
  assert.equal(byName.get('offview_edit_delete').annotations.readOnlyHint, false);
  assert.equal(byName.get('offview_edit_delete').annotations.destructiveHint, false);
  assert.deepEqual(byName.get('offview_frame').inputSchema.required, ['t']);
  assert.equal(MEDIA_COMMANDS.find((c) => c.tool === 'offview_frame').args.properties.inline, undefined, 'toolList does not change the shared schema');
});

const req = (...argv) => { const r = toRequest(argv); return { cmd: r.cmd, args: r.args, client: r.client }; };

test('toRequest: frame and sheet flags become typed arguments', () => {
  const f = req('frame', 'rec1', '--t', '1000,2000', '--lane', '2', '--width', '640');
  assert.equal(f.cmd, 'media.frame');
  assert.deepEqual(f.args, { id: 'rec1', t: [1000, 2000], lane: 2, width: 640 });
  assert.equal(f.client.wait, undefined);
  assert.deepEqual(req('frame', '--t=500').args, { t: [500] });
  const s = req('sheet', 'rec1', '--scene', '3', '--tiles', '9');
  assert.equal(s.cmd, 'media.sheet');
  assert.deepEqual(s.args, { id: 'rec1', scene: 3, tiles: 9 });
  assert.deepEqual(req('timeline', 'rec1', '--steps', 'false', '--edit', '2').args, { id: 'rec1', steps: false, edit: 2 });
  assert.deepEqual(req('edit-get', 'rec1', '--version', '4', '--session-key', 'task-a').args, { id: 'rec1', version: 4 });
  assert.equal(req('edit-get', 'rec1', '--version', '4', '--session-key', 'task-a').client.sessionKey, 'task-a');
});

test('toRequest: edit-save reads the JSON file; a missing or non-JSON file is a usage error', () => {
  const file = path.join(base, 'edit.json');
  const edit = { offviewEdit: 1, segments: [{ scene: 2 }], captions: { items: [{ at: 1500, ms: 2500, text: 'Open a new message' }] } };
  fs.writeFileSync(file, JSON.stringify(edit));
  const r = req('edit-save', 'rec1', '--file', file, '--label', 'X', '--dry-run');
  assert.equal(r.cmd, 'edit.save');
  assert.deepEqual(r.args, { id: 'rec1', edit, label: 'X', dryRun: true });
  assert.ok(!('file' in r.args));
  assert.deepEqual(req('edit-save', '--edit', '{"offviewEdit":1}').args, { edit: { offviewEdit: 1 } });
  assert.throws(() => toRequest(['edit-save', 'rec1', '--file', path.join(base, 'missing.json')]), /edit-save: cannot read .*missing\.json \(ENOENT\)/);
  const notJson = path.join(base, 'edit.txt');
  fs.writeFileSync(notJson, 'segments: [scene 2]');
  assert.throws(() => toRequest(['edit-save', 'rec1', '--file', notJson]), /edit-save: .*edit\.txt is not JSON/);
  assert.throws(() => toRequest(['edit-save', 'rec1', '--file', file, '--edit', '{}']), /not both/);
});

test('toRequest: --wait is a client option on render, job and direct only, and takes no value', () => {
  const JOB = crypto.randomUUID();
  const r = req('render', 'rec1', '--edit', '2', '--wait');
  assert.equal(r.cmd, 'media.render');
  assert.deepEqual(r.args, { id: 'rec1', edit: 2 });
  assert.equal(r.client.wait, true);
  const j = req('job', JOB, '--wait');
  assert.equal(j.cmd, 'media.job');
  assert.deepEqual(j.args, { jobId: JOB });
  assert.equal(j.client.wait, true);
  assert.equal(req('job', '--wait', JOB).args.jobId, JOB, '--wait never swallows the next word');
  assert.equal(req('cancel-job', JOB).cmd, 'media.cancel');
  const d = req('direct', 'rec1', '--cut', 'full', '--zoom', 'false', '--wait');
  assert.deepEqual([d.cmd, d.args, d.client.wait], ['media.direct', { id: 'rec1', cut: 'full', zoom: false }, true]);
  assert.deepEqual(req('storyboard', '--sheets', '2', '--from', '1000').args, { sheets: 2, from: 1000 });
  assert.equal(req('direction-schema').cmd, 'direction.schema');
  assert.equal(req('render', 'rec1').client.wait, undefined);
  for (const argv of [['frame', 'rec1', '--t', '0', '--wait'], ['sheet', '--wait'], ['timeline', '--wait'], ['edit-save', '--edit', '{}', '--wait'], ['cancel-job', JOB, '--wait'], ['render', 'rec1', '--wait=true']]) {
    assert.throws(() => toRequest(argv), /--wait applies only to video-status, render, job and direct/, argv.join(' '));
  }
});
