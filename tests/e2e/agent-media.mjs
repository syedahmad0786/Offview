// Agent media, end to end: a real browser with the native bridge, a synthetic multi-tab recording, and the
// CLI and MCP server as an agent would use them. Covers timeline, frames, contact sheets, the edit list, render to
// a local file, limits, ownership, the person's switches, the diagnostics log, Studio's edits dialog, and the
// inactive-tab fallback when chrome.offscreen is missing, the page-layout source on the background renderer's
// six-site fixture, and the text-row fallback. Run alone: node tests/e2e/agent-media.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { cp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { poll } from './agent-video-browser.mjs';
import { mediaBrowser, fixture, walkFixture, pageUrl, PRIVATE_EMAIL } from './agent-media-lib.mjs';
import { backgroundSites, PROBES, COLUMNS } from '../fixtures/background-sites.mjs';
import { holdTabs } from './held-tabs.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: this suite uses a disposable native host profile without Windows registry changes.');
  process.exit(0);
}

const A = 'agent-media-fixture', C = 'other-agent-recording', HAND = 'hand-recording', SITES = 'six-sites', WALK = 'walk-recording';
const KEY_A = ['--session-key', 'task-a'], KEY_B = ['--session-key', 'task-b'], KEY_W = ['--session-key', 'task-w'];
const PURPLE = [0x3b, 0x13, 0x9d], GREEN = [0x0b, 0x6e, 0x4f], SECRET_INK = [0x0a, 0x7d, 0x2c], MAGENTA = [0xff, 0x00, 0xff], ORANGE = [0xff, 0x66, 0x00], PINK = [0xff, 0x00, 0xaa];
let passed = 0;
const ok = (name) => { passed++; console.log('PASS ' + name); };
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const probe = (file) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,width,height,nb_read_frames,r_frame_rate,duration', '-of', 'json', file]).toString()).streams[0];
// share of pixels within a tolerance of a colour, in a picture file or in a video frame at a time
function share(file, color, { at = null, tolerance = 28 } = {}) {
  const w = 320, h = 180;
  const buf = execFileSync('ffmpeg', ['-v', 'error', ...(at == null ? [] : ['-ss', (at / 1000).toFixed(3)]), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 8 << 20 });
  let n = 0;
  for (let i = 0; i < buf.length; i += 3) if (Math.abs(buf[i] - color[0]) <= tolerance && Math.abs(buf[i + 1] - color[1]) <= tolerance && Math.abs(buf[i + 2] - color[2]) <= tolerance) n++;
  return n / (w * h);
}
const keysOf = (value, out = new Set()) => {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { out.add(k); keysOf(v, out); }
  return out;
};
// SHOTS=dir saves screenshots of the settings switches, the agent page and Studio's edits dialog
const shot = async (page, name) => {
  if (!process.env.SHOTS) return;
  const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(process.env.SHOTS, name + '.png'), Buffer.from(data, 'base64'));
};
// the background renderer's privacy probe colours (pure green, yellow, red and cyan glyphs), counted over every frame
function colours(file) {
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=192:108', '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo', '-'], { maxBuffer: 256 << 20 });
  const seen = { green: 0, yellow: 0, red: 0, cyan: 0 };
  for (let i = 0; i < buf.length; i += 3) {
    const r = buf[i], g = buf[i + 1], b = buf[i + 2];
    if (g > 175 && g > r * 1.8 && g > b * 1.8) seen.green++;
    if (r > 200 && g > 200 && b < 90) seen.yellow++;
    if (r > 185 && g < 50 && b < 65) seen.red++;
    if (r < 80 && g > 175 && b > 175) seen.cyan++;
  }
  return seen;
}
// centre of the pixels near a colour, as fractions of the picture, or null when there are too few
function centre(file, hex, tolerance = 40) {
  const w = 320, h = 180, c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 8 << 20 });
  let n = 0, x = 0, y = 0;
  for (let p = 0; p < w * h; p++) {
    if (Math.abs(buf[p * 3] - c[0]) > tolerance || Math.abs(buf[p * 3 + 1] - c[1]) > tolerance || Math.abs(buf[p * 3 + 2] - c[2]) > tolerance) continue;
    n++; x += p % w; y += Math.floor(p / w);
  }
  return n > w * h * 0.003 ? { x: x / n / w, y: y / n / h } : null;
}
const refused = (res, code, name) => { assert.equal(res.ok, false, name + ': ' + JSON.stringify(res).slice(0, 300)); assert.equal(res.error.code, code, name + ': ' + JSON.stringify(res.error)); };

async function main() {
  const owned = { agent: 'media-e2e', via: 'native', callerKey: 'task-a' };
  const b = await mediaBrowser({ name: 'agent-media', dumps: [fixture({ id: A, startedBy: owned }), fixture({ id: C, seconds: 20, startedBy: { agent: 'other', via: 'native', callerKey: 'task-c' } }), fixture({ id: HAND, seconds: 20 }),
      walkFixture({ id: WALK, startedBy: { agent: 'media-e2e', via: 'native', callerKey: 'task-w' } })] });
  const inMedia = (file) => path.resolve(file).startsWith(path.join(b.mediaDir, A) + path.sep);
  try {
    // ---------- timeline ----------
    const tl = await b.cli('timeline', A, ...KEY_A);
    assert.equal(tl.durationMs, 60000);
    assert.equal(tl.lanes.length, 3);
    const failed = tl.lanes.find((l) => l.site === 'down.example');
    assert.ok(failed && !failed.viewable && !failed.inCut && failed.flags.includes('load_error'), JSON.stringify(failed));
    assert.ok(tl.scenes.length >= 2 && tl.scenes[0].fromMs === 0 && tl.scenes.at(-1).toMs === 60000);
    assert.ok(tl.scenes.every((s, i) => s.lane !== failed.lane && (i === 0 || s.fromMs === tl.scenes[i - 1].toMs)), 'scenes are continuous and skip the failed page');
    assert.equal(tl.steps.length, 8);
    assert.ok(tl.steps.some((s) => s.text.includes('[email]')), 'step text is redacted');
    assert.equal(tl.notes.length, 1);
    assert.equal(tl.marks[0].label, 'phase two');
    const text = JSON.stringify(tl);
    assert.ok(!text.includes(PRIVATE_EMAIL) && !text.includes('typed-secret-value'));
    for (const k of ['tabId', 'callerKey', 'sessionKey', 'url', 'title']) assert.ok(!keysOf(tl).has(k) || k === 'title', 'timeline has no ' + k);
    assert.ok(!keysOf(tl.lanes).has('title') && !keysOf(tl.steps).has('title'));
    ok('timeline: lanes, scenes, steps, notes and marks, redacted, with the failed page flagged');

    // ---------- frames ----------
    // Asked before anything else: the millisecond of a page's first snapshot already shows that page, and at that
    // time its first status line, whatever was drawn before.
    const first = (await b.cli('frame', A, '--t', '1', '--lane', 1, ...KEY_A)).frames[0];
    assert.equal(first.coverage, 'page', JSON.stringify(first).slice(0, 300));
    assert.ok(share(first.path, PURPLE) > 0.03, 'the first frame of a page is not blank');
    const fr = await b.cli('frame', A, '--t', '2000,40000', ...KEY_A);
    assert.equal(fr.frames.length, 2, JSON.stringify(fr).slice(0, 400));
    assert.equal(fr.renderer, 'page-layout', 'frames come from the page-layout source');
    for (const f of fr.frames) {
      assert.ok(inMedia(f.path) && existsSync(f.path), f.path);
      assert.equal(sha(f.path), f.sha256);
      assert.equal(statSync(f.path).size, f.bytes);
      const p = probe(f.path);
      assert.deepEqual([p.width, p.height], [1280, 720]);
      assert.equal(f.coverage, 'page');
      assert.equal(f.data, undefined, 'no picture bytes in a bridge reply');
    }
    const [f1, f2] = fr.frames;
    assert.equal(tl.lanes[f1.lane - 1].site, 'site1.example');
    assert.equal(tl.lanes[f2.lane - 1].site, 'site2.example');
    assert.ok(share(f1.path, PURPLE) > 0.03 && share(f1.path, GREEN) < 0.001, 'frame 1 shows site 1');
    assert.ok(share(f2.path, GREEN) > 0.03 && share(f2.path, PURPLE) < 0.001, 'frame 2 shows site 2');
    assert.ok(share(f1.path, SECRET_INK, { tolerance: 30 }) < 0.0005, 'the private text is not drawn');
    assert.ok(share(f1.path, MAGENTA) < 0.0005 && share(f2.path, MAGENTA) < 0.0005, 'a picture stored inside the page is not drawn');
    const small = (await b.cli('frame', A, '--t', '2000', '--width', '640', ...KEY_A)).frames[0];
    assert.deepEqual([probe(small.path).width, probe(small.path).height], [640, 360]);
    const down = (await b.cli('frame', A, '--t', '2001', '--lane', failed.lane, ...KEY_A)).frames[0];
    assert.equal(down.coverage, 'omitted');
    assert.ok(down.reason && existsSync(down.path));
    ok('frames: protected pictures in the media folder with matching size and SHA-256; a failed page is a labelled card');

    // ---------- contact sheet ----------
    const sheet = await b.cli('sheet', A, ...KEY_A);
    assert.equal(sheet.tiles.length, 12);
    assert.equal(sheet.renderer, 'page-layout');
    assert.ok(sheet.tiles.every((t, i) => t.lane !== failed.lane && (i === 0 || t.t >= sheet.tiles[i - 1].t)));
    assert.ok(inMedia(sheet.sheet.path) && sha(sheet.sheet.path) === sheet.sheet.sha256);
    assert.equal(probe(sheet.sheet.path).width, 1280);
    assert.ok(share(sheet.sheet.path, PURPLE) > 0.005 && share(sheet.sheet.path, GREEN) > 0.005, 'the sheet shows both sites');
    const scene2 = tl.scenes[1];
    const one = await b.cli('sheet', A, '--scene', 2, '--tiles', 6, ...KEY_A);
    assert.ok(one.tiles.length <= 6 && one.tiles.every((t) => t.lane === scene2.lane && t.t >= scene2.fromMs && t.t < scene2.toMs), JSON.stringify(one.tiles));
    ok('contact sheet: 12 labelled tiles in time order from viewable lanes; a scene sheet stays inside its scene');

    // ---------- limits ----------
    refused(await b.cli('frame', A, '--t', '1,2,3,4,5', ...KEY_A), 'bad_request', 'five frames');
    refused(await b.cli('frame', A, '--t', '60001', ...KEY_A), 'bad_request', 'time past the end');
    refused(await b.cli('frame', A, '--t', '1000', '--width', '4000', ...KEY_A), 'bad_request', 'oversized width');
    refused(await b.cli('sheet', A, '--tiles', '25', ...KEY_A), 'bad_request', 'too many tiles');
    refused(await b.cli('sheet', A, '--scene', '99', ...KEY_A), 'bad_request', 'unknown scene');
    ok('limits: more than 4 frames, a time past the end, an oversized width and more than 24 tiles are refused');

    // ---------- ownership and sharing ----------
    for (const verb of [['timeline', A], ['frame', A, '--t', '2000'], ['sheet', A], ['edit-list', A], ['render', A]]) refused(await b.cli(...verb, ...KEY_B), 'not_found', 'another task: ' + verb[0]);
    refused(await b.cli('frame', C, '--t', '2000', ...KEY_A), 'not_found', 'a recording of another task');
    const setShare = (id, on) => b.settings.evaluate(async ({ id, on }) => {
      const m = await import(chrome.runtime.getURL('core/media-db.js'));
      const db = await m.openMediaDB();
      await m.setShared(db, id, on);
      db.close();
    }, { id, on });
    await setShare(A, true);
    assert.equal((await b.cli('timeline', A, ...KEY_B)).durationMs, 60000);
    assert.equal((await b.cli('frame', A, '--t', '2000', ...KEY_B)).frames.length, 1);
    refused(await b.cli('delete', A, ...KEY_B), 'not_found', 'deleting a shared recording');
    refused(await b.cli('show', A, ...KEY_B), 'not_found', 'sharing opens only the media commands');
    await setShare(A, false);
    refused(await b.cli('timeline', A, ...KEY_B), 'not_found', 'after the person stops sharing');
    // a recording the person made by hand: its timeline is readable by id like `show`, pictures and edits need sharing
    assert.equal((await b.cli('timeline', HAND, ...KEY_A)).durationMs, 20000);
    for (const verb of [['frame', HAND, '--t', '2000'], ['sheet', HAND], ['render', HAND]]) refused(await b.cli(...verb, ...KEY_A), 'forbidden', 'unshared hand recording: ' + verb[0]);
    await setShare(HAND, true);
    assert.equal((await b.cli('frame', HAND, '--t', '2000', ...KEY_A)).frames[0].coverage, 'page');
    await setShare(HAND, false);
    ok('ownership: another task reaches nothing; "Share with agents" opens timeline and frames only, never delete; a hand-made recording is drawn only when shared');

    // ---------- the person's switches ----------
    const flip = async (id, want) => {
      await b.settings.evaluate((id) => document.querySelector('label[for="' + id + '"]').click(), id);
      await poll(() => b.settings.evaluate(async ({ id, want }) => {
        const consent = await chrome.runtime.sendMessage({ cmd: 'agent.consent' });
        const input = document.getElementById(id);
        return consent[id === 'agent-edit' ? 'allowEdit' : 'allowFrames'] === want && input.checked === want && !input.disabled;
      }, { id, want }), id + ' ' + want);
    };
    assert.ok(await b.settings.evaluate(() => document.getElementById('agent-frames').checked && document.getElementById('agent-edit').checked), 'both switches are on by default');
    assert.ok(await b.settings.evaluate(() => document.body.textContent.includes('Frames an agent views are sent to that agent\'s model provider')));
    await b.settings.evaluate(() => document.getElementById('agent-frames').scrollIntoView({ block: 'center' }));
    await shot(b.settings, 'settings-agent-media');
    await flip('agent-frames', false);
    refused(await b.cli('frame', A, '--t', '2000', ...KEY_A), 'forbidden', 'frames off');
    refused(await b.cli('sheet', A, ...KEY_A), 'forbidden', 'frames off');
    assert.equal((await b.cli('timeline', A, ...KEY_A)).durationMs, 60000);
    await flip('agent-frames', true);
    const edit = { offviewEdit: 1, title: { text: 'Reconcile orders', subtitle: 'Recorded by an agent', ms: 1500 },
      segments: [{ from: 0, to: 6000, lane: f1.lane }, { card: { title: 'Second site', ms: 1000 } }, { scene: 2, speed: 2 }, { from: 30000, to: 34000, lane: f1.lane }],
      cut: [{ from: 2000, to: 3000 }], captions: { notes: true, items: [{ at: 500, ms: 2000, text: 'Mail ' + PRIVATE_EMAIL + ' about the orders' }] },
      zoom: [{ from: 31000, to: 33000, rect: [0, 0, 0.6, 0.6] }], blur: [{ rect: [0.1, 0.5, 0.3, 0.2], lane: f1.lane }] };
    const file = path.join(b.dir, 'edit.json');
    await writeFile(file, JSON.stringify(edit));
    await flip('agent-edit', false);
    refused(await b.cli('edit-save', A, '--file', file, ...KEY_A), 'forbidden', 'edit off');
    await flip('agent-edit', true);
    ok('switches: "Agents can view frames" and "Agents can edit" are on by default, and off refuses at once');

    // ---------- edit list ----------
    const schema = await b.cli('edit-schema');
    assert.ok(schema.schema.properties.segments && schema.example.offviewEdit === 1 && schema.limits.versionsPerRecording === 50);
    const dry = await b.cli('edit-save', A, '--file', file, '--dry-run', ...KEY_A);
    assert.equal(dry.saved, false);
    assert.equal((await b.cli('edit-list', A, ...KEY_A)).edits.length, 0);
    const saved = await b.cli('edit-save', A, '--file', file, '--label', 'Short cut', ...KEY_A);
    assert.equal(saved.version, 1);
    assert.equal(saved.output.clips.length, 4);
    assert.equal(saved.output.cards.length, 2);
    assert.deepEqual(saved.output.clips.map((c) => c.lane), [f1.lane, f1.lane, scene2.lane, f1.lane]);
    const got = await b.cli('edit-get', A, '--version', 1, ...KEY_A);
    assert.ok(got.edit.captions.items[0].text.includes('[email]') && !JSON.stringify(got).includes(PRIVATE_EMAIL), 'caption text is redacted when saved');
    assert.equal((await b.cli('edit-list', A, ...KEY_A)).edits[0].label, 'Short cut');
    const bad = path.join(b.dir, 'bad.json');
    await writeFile(bad, JSON.stringify({ offviewEdit: 1, segments: [{ from: 5000, to: 1000 }], nonsense: true }));
    refused(await b.cli('edit-save', A, '--file', bad, ...KEY_A), 'bad_request', 'an invalid edit');
    const edited = await b.cli('sheet', A, '--edit', 1, '--tiles', 8, ...KEY_A);
    assert.ok(edited.tiles.every((t) => saved.output.clips.some((c) => t.t >= c.srcFromMs && t.t < c.srcToMs && t.lane === c.lane)), 'an edit sheet samples only the edit\'s clips');
    assert.equal((await b.cli('timeline', A, '--edit', 1, '--steps', 'false', ...KEY_A)).output.durationMs, saved.output.durationMs);
    ok('edit list: schema, dry run, save as version 1 with redacted text, list, get, refusal of an invalid edit, sheet of the edit');

    // ---------- render to a local file ----------
    const job = await b.cli('render', A, '--edit', 1, '--wait', ...KEY_A, { timeout: 180000 });
    assert.equal(job.status, 'done', JSON.stringify(job).slice(0, 600));
    assert.ok(inMedia(job.video.path) && path.basename(job.video.path) === 'video-edit-1.mp4');
    assert.equal(sha(job.video.path), job.video.sha256);
    assert.equal(statSync(job.video.path).size, job.video.bytes);
    const v = probe(job.video.path);
    assert.deepEqual([v.codec_name, v.width, v.height, v.r_frame_rate], ['h264', 1920, 1080, '15/1']);
    assert.equal(Number(v.nb_read_frames), job.video.frames);
    assert.ok(Math.abs(Number(v.duration) * 1000 - job.video.durationMs) < 100 && job.video.durationMs === saved.output.durationMs);
    const side = JSON.parse(readFileSync(job.sidecar.path, 'utf8'));
    assert.equal(sha(job.sidecar.path), job.sidecar.sha256);
    assert.deepEqual(side.clips.map((c) => c.lane), saved.output.clips.map((c) => c.lane));
    assert.ok(side.cards.length === 2 && side.captions.length >= 1 && side.steps.length >= 1);
    const sop = readFileSync(job.sop.path, 'utf8');
    assert.ok(sop.length > 100 && !sop.includes(PRIVATE_EMAIL) && !JSON.stringify(side).includes(PRIVATE_EMAIL));
    const mid = (c) => (c.outFromMs + c.outToMs) / 2;
    assert.ok(share(job.video.path, PURPLE, { at: mid(side.clips[0]) }) > 0.03, 'clip 1 shows site 1');
    assert.ok(share(job.video.path, GREEN, { at: mid(side.clips[2]) }) > 0.03 && share(job.video.path, PURPLE, { at: mid(side.clips[2]) }) < 0.001, 'clip 3 shows site 2');
    assert.ok(share(job.video.path, PURPLE, { at: mid(side.cards[0]) }) < 0.001 && share(job.video.path, GREEN, { at: mid(side.cards[1]) }) < 0.001, 'cards show no page');
    // (site 2's header is close to the private text's ink, so this looks only at site 1, where that text is)
    for (const c of side.clips.filter((x) => x.lane === f1.lane)) assert.ok(share(job.video.path, SECRET_INK, { at: mid(c), tolerance: 30 }) < 0.0005, 'no private text in the video');
    const plain = await b.cli('render', A, '--sop', 'false', ...KEY_A, { timeout: 60000 });
    assert.ok(plain.jobId && ['queued', 'rendering', 'delivering', 'done'].includes(plain.status));
    refused(await b.cli('job', plain.jobId, ...KEY_B), 'not_found', 'a job of another task');
    const whole = await b.cli('job', plain.jobId, '--wait', ...KEY_A, { timeout: 180000 });
    assert.equal(whole.status, 'done');
    assert.equal(whole.renderer, 'page-layout');
    assert.equal(whole.video.durationMs, 60000);
    assert.equal(whole.sop, undefined);
    assert.equal(Number(probe(whole.video.path).nb_read_frames), 900);
    console.log('  render: edit ' + job.renderMs + ' ms for ' + job.video.frames + ' frames; whole recording ' + whole.renderMs + ' ms for 900 frames, ' + whole.video.bytes + ' bytes');
    ok('render: the edit becomes an H.264 MP4 with sidecar JSON and SOP in the media folder; size, duration, frames and SHA-256 match; clip order is the edit\'s');

    // ---------- a tab that opens after the one before it closed ----------
    const wt = await b.cli('timeline', WALK, ...KEY_W);
    const second = wt.scenes.find((s) => s.lane === 2), opens = wt.lanes[1].fromMs;
    assert.ok(opens >= 9200 && second.fromMs >= opens, 'the second scene starts when its tab has a page: ' + JSON.stringify(wt.scenes));
    const walkSheet = await b.cli('sheet', WALK, ...KEY_W);
    assert.deepEqual(walkSheet.tiles.filter((t) => t.coverage === 'omitted'), [], 'no sheet tile is the not-shown card');
    assert.ok(wt.steps.some((s) => s.lane === 2 && s.t < wt.lanes[1].firstPageMs), 'the fixture has a step of the second tab before its first page');
    assert.ok(walkSheet.tiles.every((t) => t.lane == null || t.t >= wt.lanes[t.lane - 1].firstPageMs), 'no tile is before its lane\'s first page: ' + JSON.stringify(walkSheet.tiles.map((t) => [t.t, t.lane])));
    const walk = await b.cli('render', WALK, '--sop', 'false', '--wait', ...KEY_W, { timeout: 120000 });
    assert.equal(walk.status, 'done', JSON.stringify(walk).slice(0, 400));
    assert.deepEqual(walk.omitted.filter((o) => o.srcMs > 1000), [], 'no not-shown card where the second tab starts');
    console.log('  walk: second tab opens at ' + opens + ' ms, its scene starts at ' + second.fromMs + ' ms; render omitted ' + walk.omittedMs + ' ms');
    ok('a tab opened after the one before it closed: its scene starts with its first page; the sheet and the render show no not-shown card there');

    // ---------- a page that resets borders with "border: 0 solid" ----------
    const reset = await b.cli('frame', WALK, '--t', 3000, '--lane', 1, ...KEY_W);
    assert.equal(reset.renderer, 'page-layout');
    assert.ok(share(reset.frames[0].path, PURPLE) > 0.03, 'the page is drawn');
    // (the lines are 2 px in the picture and thinner in the sample, so their pink is looked for with a wide tolerance)
    const lines = share(reset.frames[0].path, PINK, { tolerance: 80 });
    assert.ok(lines < 0.0005, 'a zero-width border or outline with a style draws no line: pink ' + lines);
    ok('a zero-width border or outline stays invisible in page pictures (the "border: 0 solid" reset)');

    // ---------- a stylesheet of another origin whose text the recorder stored ----------
    const styled = await b.cli('frame', WALK, '--t', 9700, '--lane', 2, ...KEY_W);
    assert.equal(styled.renderer, 'page-layout');
    assert.ok(share(styled.frames[0].path, ORANGE) > 0.03 && share(styled.frames[0].path, GREEN) < 0.001, 'the stored stylesheet colours the header from the first moment: orange ' + share(styled.frames[0].path, ORANGE));
    ok('captured page styles: a stylesheet stored beside the page\'s events is applied in agent pictures');

    // ---------- MCP ----------
    const [mf, ms, mp] = await b.mcp([
      { name: 'offview_frame', arguments: { id: A, t: [2000, 40000, 20000, 50000], sessionKey: 'task-a' } },
      { name: 'offview_contact_sheet', arguments: { id: A, sessionKey: 'task-a' } },
      { name: 'offview_frame', arguments: { id: A, t: [2000], sessionKey: 'task-a', inline: false } },
    ]);
    for (const r of [mf, ms, mp]) { assert.ok(r && !r.isError, JSON.stringify(r).slice(0, 300)); assert.equal(r.structuredContent, undefined); assert.equal(r.content[0].type, 'text'); }
    const images = mf.content.slice(1);
    assert.equal(images.length, 4);
    assert.ok(images.every((i) => i.type === 'image' && i.mimeType === 'image/jpeg' && Buffer.from(i.data, 'base64').subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))));
    assert.ok(images.reduce((n, i) => n + i.data.length, 0) < 900 * 1024, 'four pictures stay under 900 KB');
    assert.ok(JSON.parse(mf.content[0].text).frames.every((f) => f.attached === true && f.path && f.data === undefined));
    assert.equal(ms.content.length, 2);
    assert.equal(mp.content.length, 1);
    ok('MCP: frame and sheet results carry image content after the text, no structuredContent, under 900 KB; inline false gives paths only');

    // ---------- diagnostics ----------
    const diag = await b.cli('diagnostics');
    const log = diag.entries || diag.log || [];
    const viewed = log.filter((e) => e.type === 'agent.media.viewed');
    assert.ok(viewed.length >= 6 && viewed.every((e) => ['frame', 'sheet'].includes(e.kind) && e.pictures >= 1 && typeof e.agent === 'string'), JSON.stringify(viewed.slice(0, 2)));
    assert.ok(log.some((e) => e.type === 'media.page' && e.via === 'offscreen' && e.ok));
    assert.ok(!JSON.stringify(diag).includes(PRIVATE_EMAIL));
    ok('diagnostics: every frame and sheet call is logged with who asked and how many pictures, without content');

    // ---------- the agent page (Aside tasks) ----------
    const req = { cmd: 'media.frame', args: { id: A, t: [2000, 40000], sessionKey: 'task-a' }, agent: 'media-e2e' };
    const agentPage = await b.ctx.page(pageUrl('agent.html?req=' + encodeURIComponent(JSON.stringify(req))));
    await poll(() => agentPage.evaluate(() => { const p = [...document.querySelectorAll('.ag-picture')]; return p.length === 2 && p.every((i) => i.complete && i.naturalWidth === 1280 && i.alt.includes('lane')); }), 'pictures on the agent page', 20000);
    const shown = await agentPage.evaluate(() => ({ text: document.getElementById('result').textContent, data: window.offviewResult.result.frames.every((f) => typeof f.data === 'string' && f.data.length > 1000), state: document.body.dataset.state }));
    assert.ok(shown.state === 'ok' && shown.data && shown.text.length < 6000 && shown.text.includes('shown below'), shown.text.slice(0, 300));
    await agentPage.evaluate(() => document.querySelector('.ag-picture').scrollIntoView({ block: 'start' }));
    await shot(agentPage, 'agent-page-frames');
    ok('agent page: frames are shown as pictures with the JSON, and the picture bytes stay out of the text');

    // ---------- Studio ----------
    const studio = await b.ctx.page(pageUrl('viewer.html?session=' + A + '&edit=1'));
    const wait = (fn, label, arg) => poll(() => studio.evaluate(fn, arg), label, 20000);
    await wait(() => document.getElementById('editsDialog')?.open && !!document.querySelector('.ve-row[data-version="1"]'), 'the edits dialog');
    await wait(() => document.querySelectorAll('.ve-clip').length === 4 && document.querySelectorAll('.ve-card').length === 2, 'the edit shown as clips and cards');
    await studio.evaluate(() => document.querySelector('[data-act=pictures]').click());
    await wait(() => { const i = document.querySelector('.ve-pics img'); return !!i && i.complete && i.naturalWidth === 1280; }, 'preview pictures');
    await shot(studio, 'studio-edits-dialog');
    await studio.evaluate(() => document.querySelector('[data-act=remove]').click());
    await wait(() => !!document.querySelector('.ve-row.gone [data-act=undo]'), 'removed with Undo');
    await shot(studio, 'studio-edits-removed-undo');
    assert.equal((await b.cli('edit-list', A, ...KEY_A)).edits.length, 0);
    refused(await b.cli('render', A, '--edit', 1, ...KEY_A), 'not_found', 'a removed edit');
    // an edit saved while Undo is still offered gets a new number, so Undo can never replace it
    assert.equal((await b.cli('edit-save', A, '--file', file, '--label', 'Saved meanwhile', ...KEY_A)).version, 2);
    await studio.evaluate(() => document.querySelector('[data-act=undo]').click());
    await wait(() => !document.querySelector('.ve-row.gone') && !!document.querySelector('.ve-row[data-version="1"] [data-act=show]'), 'restored');
    assert.deepEqual((await b.cli('edit-list', A, ...KEY_A)).edits.map((e) => [e.version, e.label]), [[2, 'Saved meanwhile'], [1, 'Short cut']]);
    await studio.evaluate(() => document.querySelector('label.ve-access').click());
    await poll(async () => (await b.cli('timeline', A, '--steps', 'false', ...KEY_B)).durationMs === 60000, 'Share with agents from Studio');
    await studio.evaluate(() => document.querySelector('.ve-row[data-version="1"] [data-act=show]').click());
    await wait(() => document.querySelectorAll('.ve-clip').length === 4, 'the clips again');
    await studio.evaluate(() => document.querySelectorAll('.ve-clip')[2].click());
    const at = await wait(() => (!document.getElementById('editsDialog').open && window.__abx.model ? window.__abx.T - window.__abx.model.start : null), 'seek to the clip');
    assert.ok(Math.abs(at - saved.output.clips[2].srcFromMs) < 5, 'clicking a clip seeks Studio to its source time: ' + at);
    ok('Studio: opens an agent edit, shows its clips, cards and preview pictures, removes it with Undo, and shares the recording');

    // ---------- deleting the recording removes its edits and share flag ----------
    refused(await b.cli('edit-delete', A, '--version', 1, ...KEY_B), 'forbidden', 'another task deleting an edit');
    const res = await b.cli('delete', A, ...KEY_A);
    assert.ok(res.deleted || res.ok !== false, JSON.stringify(res));
    const left = await b.settings.evaluate(async (id) => {
      const m = await import(chrome.runtime.getURL('core/media-db.js'));
      const db = await m.openMediaDB();
      const out = { edits: (await m.listEdits(db, id)).length, shared: await m.isShared(db, id), scan: !!(await m.getScan(db, id)) };
      db.close();
      return out;
    }, A);
    assert.deepEqual(left, { edits: 0, shared: false, scan: false });
    ok('delete: the recording\'s edits, share flag and scan cache go with it');
  } finally {
    await b.close();
    if (!process.env.KEEP) await rm(b.dir, { recursive: true, force: true }).catch(() => {});
    else console.log('kept ' + b.dir);
  }

  // ---------- chrome.offscreen missing: the inactive-tab fallback ----------
  const sites = backgroundSites({ id: SITES });
  sites.session.startedBy = owned;
  const t = await mediaBrowser({ name: 'agent-media-tab', dumps: [fixture({ id: A, startedBy: owned, seconds: 20 }), sites], offscreen: false });
  try {
    const before = (await t.ctx.targets()).filter((x) => x.type === 'page').length;
    const fr = await t.cli('frame', A, '--t', '2000', ...KEY_A);
    assert.equal(fr.frames[0].coverage, 'page', JSON.stringify(fr).slice(0, 300));
    assert.equal(fr.renderer, 'page-layout', 'the page layout runs in the inactive tab');
    assert.ok(share(fr.frames[0].path, PURPLE) > 0.03);
    assert.ok(share(fr.frames[0].path, MAGENTA) < 0.0005 && share(fr.frames[0].path, SECRET_INK, { tolerance: 30 }) < 0.0005);
    const pages = (await t.ctx.targets()).filter((x) => x.type === 'page');
    assert.ok(pages.some((x) => x.url === pageUrl('media.html?tab=1')) && pages.length === before + 1, 'one media tab was opened');
    const front = await t.settings.evaluate(async () => (await chrome.tabs.query({ active: true })).map((x) => x.url));
    assert.ok(!front.some((u) => u.includes('media.html')), 'the media tab is not the active tab');
    const job = await t.cli('render', A, '--wait', ...KEY_A, { timeout: 120000 });
    assert.equal(job.status, 'done', JSON.stringify(job).slice(0, 400));
    assert.equal(sha(job.video.path), job.video.sha256);
    const log = (await t.cli('diagnostics')).entries || [];
    assert.ok(log.some((e) => e.type === 'media.page' && e.via === 'tab' && e.ok) && !log.some((e) => e.type === 'media.page' && e.via === 'offscreen' && e.ok));
    ok('no chrome.offscreen: frames and a render work from one inactive tab');

    // ---------- the page-layout source on six page families (the background renderer's fixture) ----------
    // The media tab is a page this test can read: the markup of every picture it sends to the decoder page (or
    // decodes itself) is kept for the checks below.
    const media = await t.ctx.target(pageUrl('media.html?tab=1'));
    await media.evaluate(() => {
      window.__decoded = [];
      const post = MessagePort.prototype.postMessage;
      MessagePort.prototype.postMessage = function (m, ...rest) {
        if (Array.isArray(m?.parts)) window.__decoded.push(m.parts.join(''));
        return post.call(this, m, ...rest);
      };
      const d = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
      Object.defineProperty(HTMLImageElement.prototype, 'src', { ...d, set(v) {
        if (String(v).startsWith('data:image/svg+xml')) window.__decoded.push(decodeURIComponent(String(v).slice(String(v).indexOf(',') + 1)));
        d.set.call(this, v);
      } });
    });
    const stl = await t.cli('timeline', SITES, ...KEY_A);
    assert.equal(stl.scenes.length, 5, JSON.stringify(stl.scenes));
    for (const scene of stl.scenes) {
      const at = Math.round((scene.fromMs + scene.toMs) / 2);
      const r = await t.cli('frame', SITES, '--t', at, '--lane', scene.lane, ...KEY_A);
      assert.equal(r.renderer, 'page-layout', JSON.stringify(r).slice(0, 300));
      assert.equal(r.frames[0].coverage, 'page', 'scene ' + scene.scene + ': ' + JSON.stringify(r.frames[0]).slice(0, 300));
      assert.deepEqual(colours(r.frames[0].path), { green: 0, yellow: 0, red: 0, cyan: 0 }, 'scene ' + scene.scene + ': probe glyph colours in the picture');
      if (process.env.SHOTS) await cp(r.frames[0].path, path.join(process.env.SHOTS, 'layout-scene-' + scene.scene + '.jpg'));
    }
    // the docs page is a three-column grid: orange, blue and purple side by side, in that order
    const docs = (await t.cli('frame', SITES, '--t', stl.scenes[1].fromMs + 600, '--lane', stl.scenes[1].lane, ...KEY_A)).frames[0];
    const grid = COLUMNS.map((c) => centre(docs.path, c));
    assert.ok(grid.every(Boolean) && grid[0].x < grid[1].x && grid[1].x < grid[2].x && Math.abs(grid[0].y - grid[2].y) < 0.1, 'the docs grid is laid out: ' + JSON.stringify(grid));
    // the last scene's tab ends on a site the person keeps private by default: it is a card, never a picture
    const mail = (await t.cli('frame', SITES, '--t', stl.durationMs - 600, '--lane', stl.scenes[4].lane, ...KEY_A)).frames[0];
    assert.equal(mail.coverage, 'masked', JSON.stringify(mail).slice(0, 300));
    const ssheet = await t.cli('sheet', SITES, '--tiles', 12, ...KEY_A);
    assert.equal(ssheet.renderer, 'page-layout');
    assert.ok(ssheet.tiles.length === 12 && ssheet.tiles.every((x) => x.coverage === 'page' || x.coverage === 'masked'), JSON.stringify(ssheet.tiles));
    const svideo = await t.cli('render', SITES, '--wait', ...KEY_A, { timeout: 180000 });
    assert.equal(svideo.status, 'done', JSON.stringify(svideo).slice(0, 400));
    assert.equal(svideo.renderer, 'page-layout');
    assert.ok(svideo.omittedMs * 2 < svideo.video.durationMs / 10, 'almost nothing is omitted: ' + svideo.omittedMs);
    assert.deepEqual(colours(svideo.video.path), { green: 0, yellow: 0, red: 0, cyan: 0 }, 'probe glyph colours in the video');
    const decoded = await media.evaluate(() => window.__decoded);
    assert.ok(decoded.length >= 8, 'decoded pictures seen: ' + decoded.length);
    assert.ok(decoded.every((x) => x.startsWith('<svg ') && x.endsWith('</svg>')));
    const drew = ((await t.cli('diagnostics')).entries || []).filter((e) => e.type === 'media.job' && e.renderer === 'page-layout');
    assert.ok(drew.length >= 8 && drew.every((e) => e.decoder === 'sandbox'), 'pictures are decoded in the sandboxed decoder page: ' + JSON.stringify(drew.slice(-2)));
    for (const [k, word] of Object.entries({ ...PROBES, mailRow: 'Notes from the weekly review' })) {
      assert.equal(decoded.filter((x) => x.includes(word)).length, 0, '"' + k + '" text reached a serialised picture');
    }
    for (const word of ['Flight recorder', 'Instance methods', 'Apply filters', 'Pull requests 20', 'A long headline about recording']) {
      assert.ok(decoded.some((x) => x.includes(word)), 'page text "' + word + '" is missing from the pictures');
    }
    assert.ok(decoded.every((x) => !/data:image\/(?:png|jpe?g|webp|avif|bmp)/i.test(x)), 'an inline raster image reached a serialised picture');
    for (const x of decoded) {
      assert.ok(!/<script|\son[a-z]+\s*=|javascript:/i.test(x), 'a serialised picture carries a script or a handler');
      assert.ok(!/(?:src|href)\s*=\s*"(?!data:|#)|url\(\s*["']?(?!data:|#|["']?\))/i.test(x.replace(/xmlns(?::\w+)?="[^"]*"/g, '')), 'a serialised picture points at a resource that loads');
    }
    ok('page layout: six page families are drawn with their real layout from the inactive tab; no private text, typed value, hidden text or covered text is in any serialised picture or its pixels; a private site is a card');

    // ---------- where the page layout cannot run, the text rows draw the recording, and the result says so ----------
    await media.evaluate(() => { globalThis.rrweb = undefined; });
    const rows = await t.cli('frame', A, '--t', '3000', ...KEY_A);
    assert.equal(rows.renderer, 'text-rows', JSON.stringify(rows).slice(0, 300));
    assert.equal(rows.frames[0].coverage, 'page');
    assert.ok(share(rows.frames[0].path, MAGENTA) < 0.0005 && share(rows.frames[0].path, SECRET_INK, { tolerance: 30 }) < 0.0005, 'the text rows show no inline picture and no private text');
    const fell = ((await t.cli('diagnostics')).entries || []).filter((e) => e.type === 'media.job' && e.renderer === 'text-rows');
    assert.ok(fell.length && fell.every((e) => e.fallback === 'unavailable'), JSON.stringify(fell));
    ok('fallback: without the replayer the recording is drawn as protected text rows, named in the result and the log');

    // Agent control off: the work stops and the tab is closed
    await t.settings.evaluate(() => document.querySelector('label[for="agent-on"]').click());
    await poll(async () => !(await t.ctx.targets()).some((x) => x.url === pageUrl('media.html?tab=1')), 'the media tab closes when Agent control is turned off', 15000);
    ok('Agent control off: the media tab closes');
  } finally {
    await t.close();
    if (!process.env.KEEP) await rm(t.dir, { recursive: true, force: true }).catch(() => {});
  }
  await live();
  console.log('\n' + passed + '/' + passed + ' checks passed');
}

// A recording the agent makes itself, on a real page, with no native bridge: commands go through the extension's own
// message transport (as the agent page sends them), so pictures come back in the reply instead of as files.
async function live() {
  const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
  const profile = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-media-live-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Live orders</title><body style="margin:0;font:28px sans-serif"><h1 style="margin:0;padding:28px;background:#3b139d;color:white">Live orders</h1><p id="s">Waiting for approval</p><button id="go" style="font:24px sans-serif">Approve</button><script>go.onclick = () => { s.textContent = "Approved the order"; };</script>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null,
    args: ['--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
  try {
    const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
    const settings = await browser.newPage();
    await settings.goto(new URL('/settings.html#agent', worker.url()).href);
    await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false, cleanup: {} } }));
    await settings.waitForSelector('#agent-on');
    await settings.click('label[for="agent-on"]');
    await settings.waitForFunction(() => document.getElementById('agent-frames').checked);
    const call = (cmd, args = {}) => settings.evaluate(({ cmd, args }) => chrome.runtime.sendMessage({ cmd: 'agent', via: 'message', req: { v: 1, id: 'live', cmd, args: { ...args, sessionKey: 'task-live' }, agent: 'media-live' } }), { cmd, args });
    const good = async (cmd, args) => { const r = await call(cmd, args); assert.ok(r.ok, cmd + ': ' + JSON.stringify(r.error)); return r.result; };
    const page = await browser.newPage();
    const url = 'http://localhost:' + server.address().port + '/orders';
    await page.goto(url);
    const tab = await settings.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u).id, url);
    const started = await good('start');
    await holdTabs(worker, 'task-live', tab);
    await page.waitForTimeout(1500);
    await page.click('#go');
    await good('note', { text: 'Approved the order on the live page' });
    await page.waitForTimeout(1500);
    const during = await good('media.timeline');
    assert.ok(during.recording === true && during.scanned === false && during.lanes.length === 1 && during.notes.length === 1, JSON.stringify(during).slice(0, 600));
    refused(await call('media.frame', { t: [1000] }), 'conflict', 'a frame while recording');
    await good('stop');
    const id = started.sessionId;
    const after = await poll(async () => { const r = await call('media.timeline', { id }); return r.ok ? r.result : null; }, 'the timeline of the stopped recording', 40000);
    assert.ok(after.recording === false && after.scanned === true && after.scenes.length >= 1 && after.lanes[0].viewable, JSON.stringify(after).slice(0, 600));
    const end = (await good('media.frame', { id, t: [after.durationMs - 200] })).frames[0];
    assert.equal(end.coverage, 'page', JSON.stringify({ ...end, data: undefined }));
    assert.ok(end.path === undefined && typeof end.data === 'string', 'without the bridge the picture is in the reply');
    const file = path.join(profile, 'live.jpg');
    await writeFile(file, Buffer.from(end.data, 'base64'));
    assert.deepEqual([probe(file).width, probe(file).height], [1280, 720]);
    assert.ok(share(file, PURPLE) > 0.02, 'the recorded page is drawn');
    if (process.env.SHOTS) await writeFile(path.join(process.env.SHOTS, 'live-recording-frame.jpg'), readFileSync(file));
    const saved = await good('edit.save', { id, edit: { offviewEdit: 1, title: 'Live orders', captions: { notes: true } }, label: 'With a title' });
    assert.equal(saved.version, 1);
    const none = await call('media.render', { id, edit: 1 });
    refused(none, 'unavailable', 'render without the bridge');
    assert.match(none.error.hint, /node agent\/offview\.mjs install/);
    ok('live: timeline works while the agent records; after stop the real page is drawn and returned inline without the bridge; render asks for the bridge');
  } finally {
    await browser.close();
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
