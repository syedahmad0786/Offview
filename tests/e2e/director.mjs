// The director end to end in Chromium (docs/DIRECTOR.md): a task that worked in several tabs at once ends
// with one finished walkthrough, made from inside the task with no person editing.
//   with the bridge:    storyboard, direct (the golden cut, the video, the clip list with a reason per clip, the guide),
//                       a direction that changes the cut, the full cut, and the same over MCP
//   without the bridge: the agent page's one address ends with a browser download and names the file; no_bridge is
//                       information in an ok result
//   in Studio:          the person's side of the same cut, in the Edits dialog (ONLY=studio runs this part alone)
//   the conversation:   the panel beside the page clips, a long request that ends at a sentence, a plan posted
//                       twice kept once (ONLY=chat runs this part alone)
//   one walkthrough:    on a real recording, stop with export walkthrough, an agent's video with cut walkthrough and
//                       Studio's Length Walkthrough give the same clips, in the same order, for the same number of
//                       frames (in the live part, ONLY=live runs it alone)
// Run alone: node tests/e2e/director.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { mkdtemp } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { poll } from './agent-video-browser.mjs';
import { ffprobe as probeFile, finishExport } from './export-lib.mjs';
import { mediaBrowser, storyFixture, pageUrl } from './agent-media-lib.mjs';
import { holdTabs } from './held-tabs.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: this suite uses a disposable native host profile without Windows registry changes.');
  process.exit(0);
}

const S = 'story-recording', PAGE = 'story-by-page', KEY = ['--session-key', 'task-s'];
const PURPLE = [0x3b, 0x13, 0x9d], CRIMSON = [0x9d, 0x13, 0x39], BLUE = [0x0e, 0x5a, 0x8a], SECRET_INK = [0x0a, 0x7d, 0x2c];
const COLOUR = { 'shop.example': PURPLE, 'supplier.example': CRIMSON, 'docs.example': BLUE };
let passed = 0;
const ok = (name) => { passed++; console.log('PASS ' + name); };
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const probe = (file) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_name,width,height,nb_read_frames', '-of', 'json', file]).toString()).streams[0];
// share of pixels within a tolerance of a colour in the video frame at a time
function share(file, color, at, tolerance = 28) {
  const w = 320, h = 180;
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-ss', (at / 1000).toFixed(3), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 8 << 20 });
  let n = 0;
  for (let i = 0; i < buf.length; i += 3) if (Math.abs(buf[i] - color[0]) <= tolerance && Math.abs(buf[i + 1] - color[1]) <= tolerance && Math.abs(buf[i + 2] - color[2]) <= tolerance) n++;
  return n / (w * h);
}
// the same in one part of the frame: [x, y, w, h] in the painter's 1280x720 layout, which a video draws at 1920x1080
function shareIn(file, color, at, box, tolerance = 10) {
  const k = probe(file).width / 1280;
  const [x, y, w, h] = box.map((v) => Math.round(v * k));
  const buf = execFileSync('ffmpeg', ['-v', 'error', '-ss', (at / 1000).toFixed(3), '-i', file, '-frames:v', '1', '-vf', `crop=${w}:${h}:${x}:${y}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 16 << 20 });
  let n = 0;
  for (let i = 0; i < buf.length; i += 3) if (Math.abs(buf[i] - color[0]) <= tolerance && Math.abs(buf[i + 1] - color[1]) <= tolerance && Math.abs(buf[i + 2] - color[2]) <= tolerance) n++;
  return n / (w * h);
}
// OUT=dir keeps one frame of a video as a picture
const still = async (file, at, name) => {
  if (!process.env.OUT) return;
  await mkdir(process.env.OUT, { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', (at / 1000).toFixed(3), '-i', file, '-frames:v', '1', path.join(process.env.OUT, name)]);
};
// every clip of the output shows its own site and no other, and no card shows a page. A clip is read at its first
// frame: every clip starts on the whole page, with the site's header in view, whatever the camera does later.
function showsTheCut(file, output) {
  for (const c of output.clips) {
    const at = c.outFromMs + 34;
    for (const [site, colour] of Object.entries(COLOUR)) {
      const s = share(file, colour, at);
      if (site === c.site) assert.ok(s > 0.03, `${site} is on screen at ${at} ms of the video (${s})`);
      else assert.ok(s < 0.002, `${site} is not on screen at ${at} ms of the video (${s})`);
    }
  }
  for (const c of output.cards) for (const colour of Object.values(COLOUR)) assert.ok(share(file, colour, (c.outFromMs + c.outToMs) / 2) < 0.002, 'a card shows no page');
}
// SHOTS=dir saves screenshots of Studio's edits dialog
const shot = async (page, name) => {
  if (!process.env.SHOTS) return;
  await mkdir(process.env.SHOTS, { recursive: true });
  const file = path.join(process.env.SHOTS, name + '.png');
  if (!page.cdp) { await page.screenshot({ path: file }); return; } // a Playwright page (the live part)
  const { data } = await page.cdp.send('Page.captureScreenshot', { format: 'png' });
  await writeFile(file, Buffer.from(data, 'base64'));
};
// OUT=dir keeps the videos this run made
const keep = async (file, name) => { if (process.env.OUT) { await mkdir(process.env.OUT, { recursive: true }); await copyFile(file, path.join(process.env.OUT, name)); } };

// The checked cut of the story fixture: the shop until it hands over, the supplier while the shop is quiet, the
// shop's simultaneous work behind a Meanwhile card, then the page that was only read. Source times in ms.
const GOLDEN = {
  sequence: ['b1', 'b2', 'card:Meanwhile', 'b3', 'b4'],
  codes: ['open', 'cutaway', 'meanwhile-card', 'meanwhile', 'read'],
  clips: [['shop.example', 300, 5500], ['supplier.example', 7300, 12500], ['shop.example', 8300, 19000], ['docs.example', 12001, 15001]],
  cards: ['Order the parts and get a supplier quote.', 'Meanwhile'],
  dropped: [['down.example', 'load_error', false], ['shop.example', 'copy', true]],
};

async function withBridge() {
  const b = await mediaBrowser({ name: 'director', dumps: [storyFixture({ id: S, startedBy: { agent: 'media-e2e', via: 'native', callerKey: 'task-s' } })] });
  const inMedia = (file) => path.resolve(file).startsWith(path.join(b.mediaDir, S) + path.sep);
  try {
    // ---------- storyboard ----------
    const sb = await b.cli('storyboard', S, '--sheets', '1', ...KEY);
    assert.equal(sb.task, 'Order the parts and get a supplier quote.');
    assert.deepEqual(sb.lanes.map((l) => [l.site, l.role, l.reason || null]), [['shop.example', 'work', null], ['down.example', 'dead', 'load_error'], ['supplier.example', 'work', null], ['docs.example', 'read', null], ['shop.example', 'dead', 'copy']]);
    assert.deepEqual(sb.beats.map((x) => [x.id, x.lane, x.fromMs, x.toMs]), [['b1', 1, 300, 5500], ['b2', 3, 7300, 12500], ['b3', 1, 8300, 19000], ['b4', 4, 12001, 15001], ['b5', 5, 20001, 23001]]);
    assert.deepEqual(sb.beats[0].what, ['Clicked Filter', 'Clicked Sort by date', 'Clicked Open supplier']);
    assert.deepEqual(sb.beats[1].parallel, ['b3']);
    assert.equal(sb.beats[4].inCut, false, 'the second copy is a beat that can be restored, outside the cut');
    assert.deepEqual(sb.cut.sequence, GOLDEN.sequence);
    assert.deepEqual(sb.cut.why.map((w) => w.at), ['b1', 'b2', 'b3', 'b4']);
    assert.match(sb.cut.why[1].text, /^Lane 1 \(shop\.example\) has nothing happening from 0:05 to 0:08\. Lane 3 \(supplier\.example\) starts working at 0:07\.$/);
    assert.equal(sb.sheets.length, 1);
    const sheet = sb.sheets[0];
    assert.ok(inMedia(sheet.path) && existsSync(sheet.path) && /sheets\/story-/.test(sheet.path), sheet.path);
    assert.equal(sha(sheet.path), sheet.sha256);
    assert.deepEqual(sheet.tiles.map((t) => t.beat), ['b1', 'b2', 'b3', 'b4'], 'one picture per beat of the cut, in its order');
    assert.equal(sheet.data, undefined, 'no picture bytes in a bridge reply');
    assert.ok(JSON.stringify(sb).length < 24000);
    ok('storyboard: lanes with their role, beats, the proposed cut with reasons and one sheet with a picture per beat');

    // ---------- direct: the default director, in one call ----------
    const plan = await b.cli('direct', S, '--dry-run', ...KEY);
    assert.equal(plan.saved, false);
    assert.equal((await b.cli('edit-list', S, ...KEY)).edits.length, 0, 'a dry run saves nothing');
    const d = await b.cli('direct', S, '--wait', ...KEY, { timeout: 180000 });
    assert.equal(d.status, 'done', JSON.stringify(d).slice(0, 600));
    assert.deepEqual(d.why.map((w) => w.code), GOLDEN.codes);
    assert.deepEqual(d.why.map((w) => w.n), [1, 2, 3, 4, 5]);
    assert.deepEqual(d.output.clips.map((c) => [c.site, c.srcFromMs, c.srcToMs]), GOLDEN.clips);
    assert.deepEqual(d.output.cards.map((c) => c.title), GOLDEN.cards);
    assert.deepEqual(d.dropped.map((x) => [x.site, x.reason, x.restorable]), GOLDEN.dropped);
    assert.deepEqual(plan.output, d.output, 'the dry run showed the cut that was rendered');
    assert.deepEqual([d.saved, d.version, d.label, d.edit], [true, 1, 'Walkthrough', 1]);
    assert.equal(d.bridge, undefined);
    for (const f of [d.video, d.sidecar, d.sop]) {
      assert.ok(inMedia(f.path) && existsSync(f.path), f.path);
      assert.equal(sha(f.path), f.sha256);
      assert.equal(statSync(f.path).size, f.bytes);
    }
    const p = probe(d.video.path);
    assert.deepEqual([p.codec_name, p.width, p.height, Number(p.nb_read_frames)], ['h264', 1920, 1080, d.output.frames]);
    assert.equal(d.video.durationMs, d.output.durationMs);
    assert.ok(d.output.durationMs < 30000, 'the walkthrough is shorter than the recording though it shows two tabs that overlapped');
    showsTheCut(d.video.path, d.output);
    await keep(d.video.path, 'walkthrough.mp4');
    const side = JSON.parse(readFileSync(d.sidecar.path, 'utf8'));
    assert.deepEqual(side.director.why.map((w) => w.code), GOLDEN.codes);
    assert.deepEqual(side.director.dropped.map((x) => x.reason), ['load_error', 'copy']);
    assert.deepEqual(side.clips.map((c) => c.site), GOLDEN.clips.map((c) => c[0]));
    const guide = readFileSync(d.sop.path, 'utf8');
    assert.ok(guide.includes('shop.example') && guide.includes('supplier.example'), 'the guide covers both working tabs');
    ok('direct: one call gives the golden cut, a 1920x1080 H.264 video that shows it, the clip list with a reason per clip, and the guide');

    // ---------- the automatic camera ----------
    // The shop's clicks are low on the right: on a click the view is there and the header at the top is out of it.
    // The supplier's are near the top left, beside its private line: the header fills more of the frame, and the
    // private line stays covered under the camera as it is on the whole page.
    assert.deepEqual(d.camera, { clips: 3 }, 'the three clips with clicks have a camera; the page that was read has none');
    const [shop, supplier, shopAgain] = d.output.clips;
    const out = (clip, srcMs) => clip.outFromMs + (srcMs - clip.srcFromMs);
    assert.ok(share(d.video.path, PURPLE, shop.outFromMs + 34) > 0.03, 'the clip starts on the whole page');
    assert.ok(share(d.video.path, PURPLE, out(shop, 1000)) < 0.002, 'on the click the camera is on it, low on the right');
    assert.ok(share(d.video.path, PURPLE, out(shopAgain, 14000)) > 0.03, 'after 3.5 s without a click the camera is back on the whole page');
    assert.ok(share(d.video.path, PURPLE, out(shopAgain, 16000)) < 0.002, 'and goes to the next click');
    const whole = share(d.video.path, CRIMSON, supplier.outFromMs + 34), close = share(d.video.path, CRIMSON, out(supplier, 8000));
    assert.ok(close > whole * 1.3, `near the top left the header is larger in the frame (${whole} -> ${close})`);
    assert.ok(share(d.video.path, SECRET_INK, out(supplier, 8000), 30) < 0.0005 && share(d.video.path, SECRET_INK, supplier.outFromMs + 34, 30) < 0.0005, 'the private line is not drawn, zoomed or not');
    const flat = await b.cli('direct', S, '--zoom', 'false', '--label', 'No zoom', '--wait', ...KEY, { timeout: 180000 });
    assert.equal(flat.status, 'done', JSON.stringify(flat).slice(0, 400));
    assert.equal(flat.camera, undefined);
    assert.deepEqual(flat.output, d.output, 'zoom changes no cut');
    assert.ok(share(flat.video.path, PURPLE, out(shop, 1000)) > 0.03, 'zoom: false keeps the whole page on a click');
    await keep(flat.video.path, 'walkthrough-no-zoom.mp4');
    // a zoom rectangle the edit gives wins over the camera: the top left of the frame during the shop's first clip
    const own = (await b.cli('edit-get', S, '--version', d.version, ...KEY)).edit;
    const rectFile = path.join(b.dir, 'rect.json');
    await writeFile(rectFile, JSON.stringify({ ...own, zoom: [{ from: shop.srcFromMs, to: shop.srcToMs, lane: 1, rect: [0, 0, 0.6, 0.6] }] }));
    const rect = await b.cli('edit-save', S, '--file', rectFile, ...KEY);
    assert.equal(rect.ok !== false && rect.version > 0, true, JSON.stringify(rect).slice(0, 400));
    const rected = await b.cli('render', S, '--edit', rect.version, '--wait', ...KEY, { timeout: 180000 });
    assert.equal(rected.status, 'done', JSON.stringify(rected).slice(0, 400));
    assert.ok(share(rected.video.path, PURPLE, out(shop, 1000)) > 0.1, 'the rectangle shows the header, enlarged, where the camera alone would be on the click');
    assert.ok(share(rected.video.path, PURPLE, out(shopAgain, 16000)) < 0.002, 'outside the rectangle the camera works as before');
    ok('automatic camera: every clip starts on the whole page, the view goes to each click and back, zoom: false turns it off, a zoom rectangle wins, and the private line stays covered');
    for (const v of [flat.version, rect.version]) await b.cli('edit-delete', S, '--version', v, ...KEY);

    const edits = (await b.cli('edit-list', S, ...KEY)).edits;
    assert.deepEqual(edits.map((e) => [e.version, e.label, e.by, e.directed]), [[1, 'Walkthrough', 'director', true]]);
    const again = await b.cli('direct', S, '--render', 'false', ...KEY);
    assert.equal(again.version, 1);
    assert.equal((await b.cli('edit-list', S, ...KEY)).edits.length, 1, 'the same cut asked for again is the version already saved');
    ok('the cut is an ordinary saved edit version, by the director, and is not saved twice');

    // ---------- a direction: the agent changes the cut in beat ids ----------
    const file = path.join(b.dir, 'direction.json');
    await writeFile(file, JSON.stringify({ offviewDirection: 1, title: 'Parts ordered', sequence: ['b1', { beat: 'b2', caption: 'The supplier confirms the quote' }, { card: { title: 'Back in the shop' } }, 'b3'], closing: { title: 'Result', text: 'Order submitted' } }));
    const directed = await b.cli('direct', S, '--file', file, '--wait', ...KEY, { timeout: 180000 });
    assert.equal(directed.status, 'done', JSON.stringify(directed).slice(0, 600));
    assert.ok(directed.version > d.version, 'its own version');
    assert.deepEqual(directed.output.clips.map((c) => [c.site, c.srcFromMs, c.srcToMs]), GOLDEN.clips.slice(0, 3));
    assert.deepEqual(directed.output.cards.map((c) => c.title), ['Parts ordered', 'Back in the shop', 'Result']);
    assert.ok(directed.why.every((w) => w.by === 'agent' || w.code), JSON.stringify(directed.why));
    assert.ok(directed.video.path.endsWith(`video-edit-${directed.version}.mp4`) && existsSync(directed.video.path));
    showsTheCut(directed.video.path, directed.output);
    await keep(directed.video.path, 'walkthrough-directed.mp4');
    // the guide follows the cut: without the supplier tab it does not mention it
    const alone = await b.cli('direct', S, '--direction', JSON.stringify({ offviewDirection: 1, drop: [3] }), '--wait', ...KEY, { timeout: 180000 });
    assert.equal(alone.status, 'done', JSON.stringify(alone).slice(0, 400));
    assert.ok(!alone.output.clips.some((c) => c.site === 'supplier.example'));
    const shorter = readFileSync(alone.sop.path, 'utf8');
    assert.ok(shorter.includes('shop.example') && !shorter.includes('supplier.example') && !/Request quote|Price list/.test(shorter), 'the guide has only what the video shows');
    const wrong = await b.cli('direct', S, '--direction', JSON.stringify({ offviewDirection: 1, sequence: ['b3', 'b1'] }), '--dry-run', ...KEY);
    assert.equal(wrong.ok, false);
    assert.equal(wrong.error.code, 'bad_request');
    assert.match(wrong.error.message, /b1/, 'the refusal names the beat: ' + wrong.error.message);
    ok('a direction in beat ids changes the cut, is checked against the rules, and renders as its own version');

    // ---------- the full cut ----------
    // (what "full" keeps is checked on timelines with waits on the shown lane, tests/story.test.js; here no lane follows itself)
    const full = await b.cli('direct', S, '--cut', 'full', '--zoom', 'false', '--dry-run', ...KEY);
    assert.ok(full.output.durationMs >= plan.output.durationMs);
    assert.deepEqual([plan.summary.camera, full.summary.camera], ['auto', undefined], 'the automatic camera is on unless zoom is false');
    ok('cut: full and zoom: false are accepted, in the export dialog\'s words');

    // ---------- the same over MCP ----------
    const [board, made, schema] = await b.mcp([
      { name: 'offview_storyboard', arguments: { id: S, sessionKey: 'task-s', sheets: 1 } },
      { name: 'offview_direct', arguments: { id: S, sessionKey: 'task-s', wait: true } },
      { name: 'offview_direction_schema', arguments: {} },
    ], { timeout: 180000 });
    assert.ok(!board.isError && board.content.some((c) => c.type === 'image' && c.data.length > 1000), 'the storyboard sheet reaches the model as a picture');
    assert.deepEqual(JSON.parse(board.content.find((c) => c.type === 'text').text).cut.sequence, GOLDEN.sequence);
    const m = JSON.parse(made.content.find((c) => c.type === 'text').text);
    assert.deepEqual([m.status, m.version], ['done', 1], JSON.stringify(m).slice(0, 400));
    assert.ok(existsSync(m.video.path));
    assert.equal(JSON.parse(schema.content[0].text).schema.properties.offviewDirection.const, 1);
    ok('MCP: offview_storyboard shows the sheet as a picture, offview_direct with wait returns the file, offview_direction_schema the format');
  } finally { await b.close(); await rm(b.dir, { recursive: true, force: true }).catch(() => {}); }
}

// No bridge is installed: the agent page is the only way in. One address ends with the video in the browser's
// downloads and an ok result that names it.
async function withoutBridge({ offscreen }) {
  const b = await mediaBrowser({ name: 'director-page', dumps: [storyFixture({ id: PAGE, startedBy: { agent: 'aside', via: 'page', callerKey: 'task-p' } })], bridge: false, offscreen });
  try {
    await b.settings.evaluate(() => {
      const p = window.__probe = { activated: [], focus: [] };
      chrome.tabs.onActivated.addListener((e) => p.activated.push(e.tabId));
      chrome.windows.onFocusChanged.addListener((w) => p.focus.push(w));
    });
    const board = await b.ctx.page(pageUrl(`agent.html?cmd=storyboard&key=task-p&sheets=1&agent=aside`));
    const sb = await poll(() => board.evaluate(() => ['ok', 'error'].includes(document.body.dataset.state) && window.offviewResult), 'storyboard on the agent page', 60000);
    assert.equal(sb.ok, true, JSON.stringify(sb).slice(0, 400));
    assert.deepEqual(sb.result.cut.sequence, GOLDEN.sequence);
    assert.equal(await board.evaluate(() => document.querySelectorAll('#download img.ag-picture').length), 1, 'the sheet is shown as a picture for an agent that reads the page by sight');

    const agent = await b.ctx.page(pageUrl(`agent.html?cmd=direct&key=task-p&agent=aside`));
    await agent.activate();
    await b.settings.evaluate(() => { window.__probe.activated.length = 0; window.__probe.focus.length = 0; });
    const res = await poll(() => agent.evaluate(() => ['ok', 'error'].includes(document.body.dataset.state) && window.offviewResult), 'direct on the agent page', 180000);
    assert.equal(res.ok, true, 'no bridge is not a failure: ' + JSON.stringify(res).slice(0, 600));
    const r = res.result;
    assert.equal(r.status, 'done', JSON.stringify(r).slice(0, 600));
    assert.equal(r.delivery, 'download');
    assert.deepEqual([r.bridge.connected, r.bridge.code], [false, 'no_bridge']);
    assert.match(r.bridge.message, /download folder/);
    assert.equal(r.error, undefined);
    assert.equal(r.video.name, `offview-${PAGE}-edit-1.mp4`);
    assert.equal(r.video.path, undefined);
    assert.deepEqual(r.why.map((w) => w.code), GOLDEN.codes);
    assert.deepEqual(r.output.clips.map((c) => [c.site, c.srcFromMs, c.srcToMs]), GOLDEN.clips);
    assert.ok(r.sop.markdown.includes('shop.example'), 'the guide comes back in the result when there is no folder to write it to');
    const item = await poll(() => b.ctx.downloads[0], 'the browser download', 15000);
    assert.equal(b.ctx.downloadStarts.length, 1, 'exactly one download');
    assert.equal(item.suggestedFilename, r.video.name);
    assert.equal(statSync(item.file).size, r.video.bytes);
    assert.equal(sha(item.file), r.video.sha256);
    assert.equal(Number(probe(item.file).nb_read_frames), r.output.frames);
    showsTheCut(item.file, r.output);
    await keep(item.file, offscreen ? 'walkthrough-download.mp4' : 'walkthrough-download-tab.mp4');
    assert.match(await agent.evaluate(() => document.getElementById('result-status').textContent), /^The browser downloaded the video as offview-story-by-page-edit-1\.mp4/);
    const tabs = await b.settings.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ url: t.url, active: t.active })));
    assert.equal(tabs.find((t) => t.url === pageUrl('agent.html?ran=media.direct'))?.active, true, 'the agent page is still the selected tab: ' + JSON.stringify(tabs));
    const seen = await b.settings.evaluate(() => window.__probe);
    assert.deepEqual([seen.activated, seen.focus], [[], []], 'no tab was selected and no window focused during the render');
    ok(`no bridge (${offscreen ? 'offscreen document' : 'inactive tab'}): the agent page's one address ends with one browser download, named in an ok result with no_bridge as information`);

    // a render that does not end with a video is an error on the page: the person turns exports off while it runs
    // (the page is still inside its first call then: direct waits up to 20 s for the job before it answers)
    const second = await b.ctx.page(pageUrl(`agent.html?cmd=direct&key=task-p&agent=aside&cut=full&zoom=false`));
    await poll(() => agent.evaluate(async () => (await window.offview.call('edit.list', { sessionKey: 'task-p' }, 'aside')).result?.edits.length === 2), 'the second cut saved, so its render is queued', 60000);
    await new Promise((r) => setTimeout(r, 400));
    await b.settings.evaluate(() => document.getElementById('agent-export').click());
    const ended = await poll(() => second.evaluate(() => ['ok', 'error'].includes(document.body.dataset.state) && { state: document.body.dataset.state, title: document.title, line: document.getElementById('result-status').textContent, res: window.offviewResult }), 'the cancelled render on the agent page', 60000);
    assert.deepEqual([ended.state, ended.title, ended.res.result.status, ended.res.result.video], ['error', 'Offview agent: error cancelled · media.direct · Recording warning', 'cancelled', undefined], JSON.stringify(ended).slice(0, 500));
    assert.ok(ended.res.result.recordingAlert && ended.line.startsWith('Recording warning: ' + ended.res.result.recordingAlert + '\n'), ended.line);
    assert.match(ended.line, /^The render cancelled: The person turned "Agents can export" off\./m);
    assert.equal(b.ctx.downloadStarts.length, 1, 'no second download');
    ok(`agent page (${offscreen ? 'offscreen document' : 'inactive tab'}): a render that is cancelled ends as an error in the tab title and the page state, with its reason`);
  } finally { await b.close(); await rm(b.dir, { recursive: true, force: true }).catch(() => {}); }
}

// From within the task, on real pages: the agent records two tabs it works in at once and ends with one call,
// stop with export walkthrough. Commands go through the extension's message transport (as the agent page sends
// them); no bridge is installed, so the video is a browser download named in the result.
async function live() {
  const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
  const profile = await mkdtemp(path.join(os.tmpdir(), 'ov-director-live-'));
  const html = (name, colour) => `<!doctype html><title>${name}</title><body style="margin:0;font:28px sans-serif"><h1 style="margin:0;padding:28px;background:${colour};color:white">${name}</h1><p id="s">Waiting</p>` +
    '<p id="load"></p><button id="go" style="font:24px sans-serif;margin:24px">Approve</button><button id="more" style="font:24px sans-serif;margin:24px">Confirm</button><script>let n = 0; for (const b of document.querySelectorAll("button")) b.onclick = () => { s.textContent = b.textContent + " done " + (++n); };' +
    // the shop is a slow page: after Approve it fills in for four seconds (a wait where the page changes)
    (name === 'Shop orders' ? 'go.addEventListener("click", () => { let k = 0; const t = setInterval(() => { load.textContent = "Loading the order, part " + (++k) + " of 16"; if (k === 16) clearInterval(t); }, 250); });' : '') + '</script>';
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(req.url.startsWith('/supplier') ? html('Supplier quotes', '#9d1339') : html('Shop orders', '#3b139d')); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, viewport: null, acceptDownloads: true,
    args: ['--window-size=1280,800', '--auto-accept-this-tab-capture', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
  try {
    const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
    const settings = await browser.newPage();
    await settings.goto(new URL('/settings.html#agent', worker.url()).href);
    await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false, cleanup: {} } }));
    await settings.waitForSelector('#agent-on');
    await settings.click('label[for="agent-on"]');
    await settings.waitForFunction(() => document.getElementById('agent-frames').checked);
    const call = (cmd, args = {}) => settings.evaluate(({ cmd, args }) => chrome.runtime.sendMessage({ cmd: 'agent', via: 'message', req: { v: 1, id: 'live', cmd, args: { ...args, sessionKey: 'task-live' }, agent: 'director-live' } }), { cmd, args });
    const good = async (cmd, args) => { const r = await call(cmd, args); assert.ok(r.ok, cmd + ': ' + JSON.stringify(r.error)); return r.result; };
    const base = 'http://localhost:' + server.address().port;
    const shop = await browser.newPage(), supplier = await browser.newPage();
    await shop.goto(base + '/shop');
    await supplier.goto(base + '/supplier');
    const ids = await settings.evaluate(async (b) => (await chrome.tabs.query({})).filter((t) => t.url.startsWith(b)).map((t) => t.id), base);
    assert.equal(ids.length, 2);
    await good('start');
    await holdTabs(worker, 'task-live', ids);
    await good('note', { title: 'Task', text: 'Approve the order and confirm the quote' });
    // the conversation, as the task posts it while it runs: the plan a second time is not kept
    await good('say', { role: 'person', kind: 'instruction', text: ASKED });
    const planned = await good('say', { kind: 'plan', text: PLAN });
    const again = await good('say', { text: PLAN });
    assert.deepEqual([planned.already, again.already, again.ts, again.kind], [undefined, true, planned.ts, 'plan'], JSON.stringify(again));
    await shop.bringToFront();
    await shop.waitForTimeout(1200);
    await shop.click('#go');
    // (the shop fills in for four seconds: nothing to do but wait, on the tab that stays on screen)
    await shop.waitForTimeout(8000);
    await shop.click('#more');
    await shop.waitForTimeout(1500);
    await good('note', { title: 'Supplier', text: 'Ask ' + CONTACT + ' for the quote' });
    await supplier.bringToFront();
    await supplier.click('#go');
    await supplier.waitForTimeout(900);
    await supplier.click('#more');
    await supplier.waitForTimeout(2600);
    await shop.bringToFront();
    await shop.click('#more');
    await shop.waitForTimeout(1800);
    const stopped = await good('stop', { export: { walkthrough: true } });
    assert.equal(stopped.recording, false);
    const w = stopped.walkthrough;
    assert.ok(w && !w.skipped && w.jobId, 'the stop started the walkthrough: ' + JSON.stringify(w).slice(0, 500));
    assert.deepEqual([w.saved, w.label], [true, 'Walkthrough']);
    const sites = w.output.clips.map((c) => c.lane);
    assert.ok(sites.includes(1) && sites.includes(2) && w.output.clips.length >= 3, 'both tabs are in the cut, and the cut comes back to the first: ' + JSON.stringify(w.output.clips));
    assert.equal(w.output.cards[0].title, 'Approve the order and confirm the quote');
    assert.deepEqual(w.why.slice(0, 2).map((x) => x.code), ['conversation', 'open'], 'the request card, then the first page');
    const job = await poll(async () => { const r = await call('media.job', { jobId: w.jobId }); return r.ok && ['done', 'failed', 'cancelled'].includes(r.result.status) ? r.result : null; }, 'the walkthrough render', 120000);
    assert.equal(job.status, 'done', JSON.stringify(job).slice(0, 500));
    assert.deepEqual([job.delivery, job.bridge.code], ['download', 'no_bridge']);
    assert.ok(job.video.bytes > 20000 && /^offview-.+-edit-1\.mp4$/.test(job.video.name) && job.video.frames === w.output.frames, JSON.stringify(job.video));
    assert.ok(job.camera.clips >= 2, 'the real clicks moved the camera: ' + JSON.stringify(job.camera));
    assert.ok(/Approve/.test(job.sop.markdown) && /Confirm/.test(job.sop.markdown), 'the guide has the steps of both tabs');
    assert.equal(job.omitted.length, 0, 'every frame of the real pages was drawn: ' + JSON.stringify(job.omitted));
    assert.deepEqual(job.conversation, { panel: true, messages: 2 }, 'the panel was drawn beside the real pages: ' + JSON.stringify(job.conversation));
    const request = w.output.cards.find((c) => c.title === 'The request');
    assert.ok(request && ASKED.startsWith(request.text) && /come back when it is ready\.$/.test(request.text), JSON.stringify(w.output.cards));
    assert.ok(w.why.every((x) => !/cannot be drawn/.test(x.text)));
    const said = (await good('media.timeline', { id: stopped.sessionId })).conversation;
    assert.deepEqual(said.map((m) => [m.role, m.kind]), [['person', 'instruction'], ['agent', 'plan']], 'the live recording has the plan once');
    await oneWalkthrough({ browser, worker, good, id: stopped.sessionId, w, job });

    // exports off: the stop still stops, and says why there is no walkthrough
    // (a Strict privacy recording: its stored text is masked, so two different messages look the same in storage;
    // only the plan sent again is left out, the different message is kept)
    const strict = await good('start', { strict: true });
    await holdTabs(worker, 'task-live', ids);
    const masked = await good('say', { kind: 'plan', text: 'Send the quote to alice.archer@example.com first' });
    const other = await good('say', { kind: 'action', text: 'Send the quote to carol.barker@example.com first' });
    const repeat = await good('say', { text: 'Send the quote to alice.archer@example.com first' });
    assert.deepEqual([masked.already, other.already, repeat.already, repeat.ts], [undefined, undefined, true, masked.ts], JSON.stringify([other, repeat]));
    const kept = (await good('recording.get', { id: strict.sessionId })).steps.filter((x) => x.kind === 'chat');
    assert.deepEqual(kept.map((x) => x.intent), ['plan', 'action'], JSON.stringify(kept));
    assert.equal(kept[0].text, kept[1].text, 'the two stored texts are the same once masked: ' + JSON.stringify(kept.map((x) => x.text)));
    assert.doesNotMatch(JSON.stringify(kept), /alice|carol|archer|barker/);
    await shop.click('#go');
    await shop.waitForTimeout(800);
    await settings.click('label[for="agent-export"]').catch(() => settings.evaluate(() => document.getElementById('agent-export').click()));
    await settings.waitForFunction(() => !document.getElementById('agent-export').checked);
    await poll(async () => (await call('status')).ok && (await settings.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' }))?.allowExport === false)), 'the switch reached the worker');
    await settings.waitForTimeout(600);
    const refusedStop = await good('stop', { export: { walkthrough: true } });
    assert.equal(refusedStop.recording, false);
    assert.deepEqual([refusedStop.walkthrough.code, /Agents can export/.test(refusedStop.walkthrough.skipped)], ['forbidden', true], JSON.stringify(refusedStop.walkthrough));
    ok('from within the task: a real two-tab recording ends with stop export walkthrough, which stops, cuts, renders and names the downloaded file; with exports off the stop still stops and says why');
    ok('say on live recordings: the plan sent again is kept once, the panel is drawn beside the real pages, and under Strict privacy a different message that is masked to the same text is still kept');
  } finally {
    await browser.close();
    server.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

// One walkthrough (from a live Aside run, where stop gave 28.3 s and the other two 35.9 s of
// the same recording): the recording live() just stopped, through the other two surfaces. stop's walkthrough (w,
// job) is the director's cut; an agent's video with cut walkthrough and Studio's Length Walkthrough play that cut.
const CONTACT = 'dana.finch@example.com';
async function oneWalkthrough({ browser, worker, good, id, w, job }) {
  const fps = 15;
  const clips = w.output.clips, cards = w.output.cards;
  // The wait plays from the end of the click's own clip past the page's last change, and the still time after it is cut.
  const library = await browser.newPage();
  await library.goto(new URL('/library.html', worker.url()).href);
  const filled = await library.evaluate(async (id) => {
    const { openDB, loadSession } = await import('./db.js');
    const { session, chunks } = await loadSession(await openDB(), id);
    const last = chunks.flatMap((c) => c.events).find((e) => e.type === 3 && e.data.source === 0 && JSON.stringify(e.data).includes('part 16 of 16'));
    return last ? last.timestamp - session.startedAt : null;
  }, id);
  await library.close();
  assert.ok(filled > 0, 'the page finished filling in the recording');
  const fast = clips.filter((c) => c.speed > 1), clicked = clips[clips.indexOf(fast[0]) - 1];
  assert.ok(fast.length === 1 && clicked?.lane === fast[0].lane && clicked.srcToMs === fast[0].srcFromMs && fast[0].srcToMs >= filled && fast[0].srcToMs <= filled + 1500 &&
    fast[0].outToMs - fast[0].outFromMs <= 2100, 'the wait while the shop page fills in plays fast to its last change, in two seconds: ' + JSON.stringify({ filled, clips }));
  const chapter = cards.find((c) => c.title === 'Supplier');
  assert.ok(chapter && !chapter.text.includes(CONTACT) && /^Ask .+ for the quote$/.test(chapter.text), 'the stop draws the note redacted: ' + JSON.stringify(cards));

  // ---------- an agent's video, cut walkthrough ----------
  // (protected video is asked for from the agent page, as a task without the bridge does)
  const agent = await browser.newPage();
  await agent.goto(new URL('/agent.html?cmd=video.export&id=' + id + '&cut=walkthrough&key=task-live&agent=director-live', worker.url()).href);
  const first = await agent.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state) && window.offviewResult, null, { timeout: 180000 }).then((h) => h.jsonValue());
  assert.equal(first.ok, true, JSON.stringify(first).slice(0, 600));
  let v = first.result;
  for (const until = Date.now() + 180000; v.status === 'rendering' && Date.now() < until;) {
    await new Promise((r) => setTimeout(r, 1500));
    const s = await agent.evaluate((args) => window.offview.call('video.status', args, 'director-live'), { id, jobId: first.result.jobId, sessionKey: 'task-live' });
    assert.equal(s.ok, true, JSON.stringify(s).slice(0, 600));
    v = s.result;
  }
  await agent.close();
  assert.equal(v.status, 'done', JSON.stringify(v).slice(0, 600));
  assert.equal(v.frames, job.video.frames, 'video with cut walkthrough is as long as the stop\'s walkthrough, to the frame: ' + JSON.stringify({ video: v, stop: w.output }).slice(0, 900));
  assert.equal(v.cut, 'walkthrough');
  assert.match(v.lengthNote, /^Walkthrough: \d+:\d\d of video from \d+:\d\d of recording\. 0:0\d of waiting while pages changed plays faster, in 0:0\d\./, v.lengthNote);

  // ---------- Studio, Length Walkthrough ----------
  const studio = await browser.newPage();
  await studio.goto(new URL('/viewer.html?session=' + id, worker.url()).href);
  await studio.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage, null, { timeout: 60000 });
  await studio.evaluate(() => { window.__abxExportInStudio = true; });
  // the plan Studio plays, from the cut the worker hands it
  const planned = await studio.evaluate(async ([id, fps]) => {
    const { planFromStory, planOutline } = await import('./core/walkthrough-plan.js');
    const r = await chrome.runtime.sendMessage({ cmd: 'agent.media', op: 'walkthrough', id, fps, speed: 1, hidden: [] });
    if (!r?.ok) return { error: r };
    const lane = new Map(r.story.lanes.map((l) => [l.tabId, l.lane]));
    return { frames: r.frames, start: r.story.start, items: planOutline(planFromStory(r.story), fps).items.map((x) => (x.card != null ? { card: x.card, frames: x.frames } : { lane: lane.get(x.tabId), from: x.fromMs - r.story.start, to: x.toMs - r.story.start, frames: x.frames, rate: x.rate || 1 })) };
  }, [id, fps]);
  assert.ok(!planned.error, JSON.stringify(planned.error));
  // the stop's own clip and card list, in output order
  const stopItems = [...clips.map((c) => ({ at: c.outFromMs, lane: c.lane, from: c.srcFromMs, to: c.srcToMs, rate: c.speed || 1 })), ...cards.map((c) => ({ at: c.outFromMs, card: c.title }))].sort((a, b) => a.at - b.at).map(({ at, ...x }) => x);
  assert.deepEqual(planned.items.map(({ frames, ...x }) => x), stopItems, 'Studio plays the stop\'s clips and cards, in its order');
  assert.equal(planned.frames, job.video.frames);
  assert.equal(planned.items.reduce((n, x) => n + x.frames, 0), job.video.frames);

  await studio.click('#export');
  await studio.waitForSelector('#insExport[data-open]');
  await studio.click('[data-kind="video"]');
  await studio.waitForFunction((ms) => Number(document.querySelector('[data-length="walkthrough"]')?.dataset.ms) === ms, Math.round(job.video.frames * 1000 / fps), { timeout: 30000 });
  const line = await studio.textContent('.xd-length');
  assert.match(line, /^\d+:\d\d → \d+:\d\d · Every action; 0:0\d of waiting plays faster(, \d+:\d\d left out)?; \d+:\d\d of title and note cards added/, line);
  assert.deepEqual(await studio.$eval('[data-opt="titleCard"]', (i) => [i.disabled, i.checked, i.closest('label').textContent]), [true, false, 'Short title card per sceneThe walkthrough places its own cards'], 'a title card per scene does not apply, and the Style tab says why');
  await studio.click('[data-length="full"]');
  assert.equal(await studio.$eval('[data-opt="titleCard"]', (i) => i.disabled), false, 'Full recording keeps its title card choice');
  await shot(studio, 'one-walkthrough-dialog-full');
  await studio.click('[data-length="walkthrough"]');
  await shot(studio, 'one-walkthrough-dialog');
  await studio.click('#insTabStyle');
  await studio.locator('#insStyle [data-opt="titleCard"]').scrollIntoViewIfNeeded();
  await studio.waitForTimeout(400);
  await shot(studio, 'one-walkthrough-style');
  await studio.click('#insTabExport');
  await studio.click('#insExport [data-close]');

  const out = await mkdtemp(path.join(os.tmpdir(), 'ov-one-walkthrough-'));
  // what the cards of an export say, read from the export window while it draws them
  const exportIt = async (unblurred) => {
    await studio.evaluate(() => window.__abx.tl.setSelection(null));
    await studio.click('#export');
    await studio.waitForSelector('#insExport[data-open]');
    await studio.click('[data-kind="video"]');
    await studio.click('[data-fps="' + fps + '"]');
    await studio.click('[data-length="walkthrough"]');
    await studio.evaluate((on) => { const i = document.getElementById('xdBlur'); i.checked = on; i.dispatchEvent(new Event('change')); }, !unblurred);
    await studio.evaluate(() => { window.__abxLastExport = null; });
    studio.__abxDownload = null;
    studio.once('download', (d) => { studio.__abxDownload = d; });
    const popup = studio.context().waitForEvent('page', { predicate: (p) => /export\.html/.test(p.url()), timeout: 30000 }).catch(() => null);
    const t0 = Date.now();
    await studio.click('[data-go]');
    const win = await popup;
    const seen = new Set();
    const watch = setInterval(() => { win?.evaluate(() => { const c = document.querySelector('.xp-title-card'); return c && !c.hidden ? c.querySelector('b').textContent + ' | ' + c.querySelector('p').textContent : null; }).then((t) => { if (t) seen.add(t); }).catch(() => {}); }, 40);
    const done = await finishExport(studio, out, t0, { timeoutMs: 240000 });
    clearInterval(watch);
    assert.equal(done.info?.status, 'done', JSON.stringify(done.info).slice(0, 600));
    return { ...done, cards: [...seen] };
  };
  const blurred = await exportIt(false);
  assert.equal(probeFile(blurred.file).nb_frames, job.video.frames, 'Studio\'s Walkthrough is as long as the stop\'s walkthrough, to the frame');
  assert.ok(blurred.cards.some((t) => t === 'Supplier | ' + chapter.text), 'with blur on the card says what the stop\'s card says: ' + JSON.stringify(blurred.cards));
  assert.ok(blurred.cards.every((t) => !t.includes(CONTACT)));
  await keep(blurred.file, 'one-walkthrough-studio.mp4');
  // the person's export with blur off: their own words in the same card, the same frames
  const own = await exportIt(true);
  assert.equal(probeFile(own.file).nb_frames, job.video.frames, 'blur off changes what a card says, not how long it stands');
  assert.ok(own.cards.some((t) => t === 'Supplier | Ask ' + CONTACT + ' for the quote'), 'with blur off the card has the person\'s own words: ' + JSON.stringify(own.cards));
  await keep(own.file, 'one-walkthrough-studio-unblurred.mp4');
  await studio.close();
  await rm(out, { recursive: true, force: true }).catch(() => {});
  ok('one walkthrough: stop with export walkthrough, an agent\'s video with cut walkthrough and Studio\'s Length Walkthrough give the same clips and cards in the same order for the same ' + job.video.frames + ' frames; the wait while a page fills in plays fast in each; a Studio export with blur off draws the person\'s own words in the same card for the same frames');
}

// The conversation in the walkthrough (from the first live Aside run): the task posts the person's request
// and its plan with say; the default walkthrough draws them in a panel beside every page clip, the request card ends
// where a sentence ends, and the plan sent a second time as a reply is kept once.
const ASKED = 'Order the parts for the March repair and get a quote from the supplier before anything is paid. '
  + 'Sort the cart by date first, because the oldest parts have to go out first, and check the return policy while the supplier page loads. '
  + 'Do not sit and wait for a slow page: go on in the other tab and come back when it is ready. '
  + 'I will be away from the desk for a while, so keep working until the order is submitted, and then tell me the order total and the day the supplier can deliver. Use the address on file for the delivery.';
const PLAN = 'Sort the cart, open the supplier and ask for the quote, read the return policy while it loads, then submit the order.';
const PANEL_BOX = [940, 136, 276, 520], PAGE_BOX = [60, 120, 840, 540];
const PAPER = [248, 242, 236], PERSON_BUBBLE = [0xfd, 0xeb, 0xdd];
async function conversation() {
  const id = 'story-chat', key = ['--session-key', 'task-c'];
  const dump = storyFixture({ id, startedBy: { agent: 'media-e2e', via: 'native', callerKey: 'task-c' } });
  const at = (ms) => new Date(dump.session.startedAt + ms).toISOString();
  const b = await mediaBrowser({ name: 'director-chat', dumps: [dump] });
  try {
    assert.ok(ASKED.length > 500, String(ASKED.length));
    const asked = await b.cli('say', ASKED, '--role', 'person', '--kind', 'instruction', '--at', at(200), ...key);
    assert.deepEqual([asked.sessionId, asked.role, asked.kind, asked.t], [id, 'person', 'instruction', 200], JSON.stringify(asked));
    const planned = await b.cli('say', PLAN, '--kind', 'plan', '--at', at(900), ...key);
    assert.deepEqual([planned.kind, planned.t, planned.already], ['plan', 900, undefined], JSON.stringify(planned));
    // the live run: the same text again, as a reply
    const again = await b.cli('say', PLAN, '--at', at(1400), ...key);
    assert.deepEqual([again.already, again.kind, again.t, again.ts], [true, 'plan', 900, planned.ts], JSON.stringify(again));
    assert.match(again.note, /already has this plan/);
    const spaced = await b.cli('say', '  ' + PLAN.replace(/, /g, ',  '), '--kind', 'plan', '--at', at(1500), ...key);
    assert.equal(spaced.already, true, JSON.stringify(spaced));
    const answer = await b.cli('say', 'The order is submitted: 3 parts, 412.50 in total, delivery on Friday.', '--kind', 'result', ...key);
    assert.equal(answer.already, undefined);
    const tl = await b.cli('timeline', id, ...key);
    assert.deepEqual(tl.conversation.map((m) => [m.role, m.kind, m.t]), [['person', 'instruction', 200], ['agent', 'plan', 900], ['agent', 'result', 30000]], 'the plan is in the recording once');
    ok('say: the plan sent again as a reply is not stored a second time, and the answer says it was already there');

    const d = await b.cli('direct', id, '--wait', ...key, { timeout: 180000 });
    assert.equal(d.status, 'done', JSON.stringify(d).slice(0, 600));
    assert.deepEqual(d.output.cards.map((c) => c.title), ['Order the parts and get a supplier quote.', 'The request', 'Meanwhile', 'Result']);
    const card = d.output.cards[1];
    assert.ok(card.text.length <= 400 && ASKED.startsWith(card.text), card.text);
    assert.match(card.text, /come back when it is ready\.$/, 'the request card ends with the last whole sentence that fits');
    assert.doesNotMatch(JSON.stringify(d.output.cards), /…/);
    assert.ok(d.why.every((w) => !/cannot be drawn/.test(w.text)), JSON.stringify(d.why.map((w) => w.text)));
    assert.match(d.description, /conversation panel/);
    assert.deepEqual(d.conversation, { panel: true, messages: 2 }, 'the renderer drew the panel: ' + JSON.stringify(d.conversation));
    assert.deepEqual(JSON.parse(readFileSync(d.sidecar.path, 'utf8')).captions, [], 'what the agent said is in the panel, so no caption repeats it');
    assert.deepEqual(d.output.clips.map((c) => [c.site, c.srcFromMs, c.srcToMs]), GOLDEN.clips, 'the panel changes no clip');
    assert.equal(d.omitted.length, 0);
    for (const c of d.output.clips) {
      const t = c.outFromMs + 34, colour = COLOUR[c.site];
      assert.ok(shareIn(d.video.path, PAPER, t, PANEL_BOX, 20) > 0.8, `the panel is beside ${c.site} at ${t} ms (${shareIn(d.video.path, PAPER, t, PANEL_BOX, 20)})`);
      assert.ok(shareIn(d.video.path, PERSON_BUBBLE, t, PANEL_BOX, 6) > 0.08, `the request is in the panel at ${t} ms (${shareIn(d.video.path, PERSON_BUBBLE, t, PANEL_BOX, 6)})`);
      assert.ok(shareIn(d.video.path, colour, t, PANEL_BOX, 28) < 0.002, 'the page is not under the panel');
      assert.ok(shareIn(d.video.path, colour, t, PAGE_BOX, 28) > 0.03, `${c.site} is on screen beside it (${shareIn(d.video.path, colour, t, PAGE_BOX, 28)})`);
    }
    for (const c of d.output.cards) assert.ok(shareIn(d.video.path, PERSON_BUBBLE, (c.outFromMs + c.outToMs) / 2, PANEL_BOX, 6) < 0.002, 'a card has no panel');
    await keep(d.video.path, 'walkthrough-conversation.mp4');
    await still(d.video.path, d.output.clips[1].outFromMs + 34, 'walkthrough-conversation-panel.png');
    await still(d.video.path, (card.outFromMs + card.outToMs) / 2, 'walkthrough-conversation-request-card.png');
    const guide = readFileSync(d.sop.path, 'utf8');
    assert.equal(guide.split(PLAN).length - 1, 1, 'the guide has the plan once');
    ok('the default walkthrough shows the conversation panel beside every page clip, and the request card ends where a sentence ends');

    const off = await b.cli('direct', id, '--direction', JSON.stringify({ offviewDirection: 1, conversation: 'off' }), '--wait', ...key, { timeout: 180000 });
    assert.equal(off.status, 'done', JSON.stringify(off).slice(0, 600));
    assert.equal(off.conversation, undefined);
    const first = off.output.clips[0], t0 = first.outFromMs + 34;
    assert.ok(shareIn(off.video.path, PERSON_BUBBLE, t0, PANEL_BOX, 6) < 0.002, 'no panel');
    assert.ok(shareIn(off.video.path, COLOUR[first.site], t0, PANEL_BOX, 28) > 0.01, `the page has the whole width again (${shareIn(off.video.path, COLOUR[first.site], t0, PANEL_BOX, 28)})`);
    assert.deepEqual(JSON.parse(readFileSync(off.sidecar.path, 'utf8')).captions.map((c) => c.text), [PLAN], 'without the panel the plan is a caption, once');
    await still(off.video.path, off.output.clips[1].outFromMs + 34, 'walkthrough-conversation-off.png');
    ok('conversation: "off" in a direction gives the page the whole frame and the plan as one caption');
  } finally {
    await b.close();
  }
}

// The person in Studio (Edits): Offview's cut with a reason per clip, changed by hand (a tab put back, another tab
// for a clip, a clip left out and put back, a part chosen), saved as a new version and exported as a download.
// The bridge is connected here on purpose: a person's export is a browser download all the same.
async function inStudio() {
  const ID = 'story-in-studio';
  const b = await mediaBrowser({ name: 'director-studio', dumps: [storyFixture({ id: ID })] });
  try {
    const studio = await b.ctx.page(pageUrl('viewer.html?session=' + ID + '&edit='));
    const wait = (fn, label, arg, ms = 20000) => poll(() => studio.evaluate(fn, arg), label, ms);
    const text = (sel) => studio.evaluate((q) => [...document.querySelectorAll(q)].map((e) => e.textContent), sel);
    const click = (sel) => studio.evaluate((q) => document.querySelector(q).click(), sel);
    const choose = (sel, value) => studio.evaluate(([q, v]) => { const el = document.querySelector(q); el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }, [sel, value]);
    const rows = () => studio.evaluate(async (id) => { const m = await import('./core/media-db.js'); return m.listEdits(await m.openMediaDB(), id); }, ID);
    const clipsAre = (n, label) => wait((k) => !document.querySelector('#editsDetail[aria-busy]') && document.querySelectorAll('#editsDetail .ve-clip').length === k, label, n);
    await wait(() => document.getElementById('editsDialog')?.open && document.getElementById('editsStatus').textContent === 'No edit is saved for this recording yet.', 'the edits dialog, empty');
    await shot(studio, 'studio-edits-01-empty');

    // ---------- Offview's cut, for the person ----------
    await click('#editsDirect');
    await clipsAre(4, 'the director\'s cut in the dialog');
    assert.deepEqual(await text('.ve-row[data-version="1"] .ve-main'), ['WalkthroughVersion 1 · saved by Offview, for you · ' + (await text('.ve-row[data-version="1"] .ve-main small'))[0].split(' · ').at(-1)]);
    const labels = async () => (await text('#editsDetail .ve-clip')).map((t) => t.replace(/^\d+:\d\d/, '').replace(/\d+:\d\d to \d+:\d\d.*$/, ''));
    assert.deepEqual(await labels(), ['Clip 1 · shop.example · Clicked Filter', 'Clip 2 · supplier.example · Clicked Price list', 'Clip 3 · shop.example · Clicked Edit quantity', 'Clip 4 · docs.example']);
    const why = await text('#editsDetail .ve-why');
    assert.equal(why.length, 4, 'a reason under every clip');
    assert.match(why[0], /^The walkthrough starts where the work starts: lane 1 \(shop\.example\) at 0:00\.$/);
    assert.match(why[1], /^Lane 1 \(shop\.example\) has nothing happening from 0:05 to 0:08\. Lane 3 \(supplier\.example\) starts working at 0:07\.$/);
    assert.match(why[3], /^Recording started on lane 4 \(docs\.example\) at 0:12\. No click, scroll or typing was recorded\./);
    // the length reads as the export dialog's line does: the recording, the video, and how much of the recording is shown
    assert.match((await text('#editsDetail p'))[0], /^0:30 → 0:2\d · 0:24 of the recording shown · 4 clips · 1 card/);
    assert.deepEqual(await text('#editsDetail .ve-gap'), ['0:02 with nothing happening, cut'], 'the wait the cut left out is shown where it was');
    assert.deepEqual(await text('#editsDetail .ve-card'), ['0:00Card · Order the parts and get a supplier quote.', (await text('#editsDetail .ve-card'))[1]]);
    assert.match((await text('#editsDetail .ve-card'))[1], /Card · Meanwhile$/);
    assert.deepEqual(await text('#editsDetail .ve-out b'), ['Tab 2 · down.example', 'Tab 5 · shop.example']);
    assert.deepEqual(await text('#editsDetail .ve-out small'), ['The page failed to load.', 'The same address is already shown in lane 1.']);
    assert.deepEqual(await studio.evaluate(() => [...document.querySelectorAll('#editsDetail .ve-out [data-act]')].map((x) => [x.dataset.act, x.dataset.lane])), [['restore-lane', '5']], 'only what can be shown can be put back');
    assert.deepEqual(await studio.evaluate(() => [...document.querySelectorAll('#editsDetail .ve-tab')].map((x) => [x.dataset.beat, [...x.options].map((o) => o.textContent)])),
      [['b2', ['Tab 1 · shop.example', 'Tab 3 · supplier.example']], ['b3', ['Tab 1 · shop.example', 'Tab 3 · supplier.example']], ['b4', ['Tab 1 · shop.example', 'Tab 3 · supplier.example', 'Tab 4 · docs.example']]], 'a clip offers the tabs that had a page for its whole time');
    await shot(studio, 'studio-edits-02-directors-cut');
    const first = (await rows())[0];
    assert.deepEqual([first.version, first.by, first.direction, first.why.map((w) => w.code)], [1, { person: true, director: true }, { offviewDirection: 1, waits: 'auto', camera: 'auto' }, ['open', 'cutaway', 'meanwhile-card', 'meanwhile', 'read']]);

    // ---------- the person changes it; nothing is saved until they say so ----------
    await click('[data-act="restore-lane"][data-lane="5"]');
    await clipsAre(5, 'the second copy put back');
    assert.equal((await text('#editsDetail .ve-draft'))[0], 'Not saved yet');
    assert.deepEqual(await text('#editsDetail .ve-out b'), ['Tab 2 · down.example']);
    await choose('.ve-tab[data-beat="b2"]', '1');
    await wait(() => /is shown from 0:07 to 0:12, in place of lane 3 \(supplier\.example\), which worked then\.$/.test(document.querySelectorAll('#editsDetail .ve-why')[1]?.textContent || ''), 'another tab for clip 2');
    assert.equal((await labels())[1], 'Clip 2 · shop.example');
    await click('[data-act="drop"][data-beat="b4"]');
    await clipsAre(4, 'the read tab left out');
    assert.deepEqual(await text('#editsDetail .ve-out b'), ['Tab 4 · docs.example', 'Tab 2 · down.example']);
    assert.match((await text('#editsDetail .ve-out small'))[0], /^0:12 to 0:15\. Left out of this cut\.$/);
    assert.equal(await studio.evaluate(() => document.activeElement?.dataset.act), 'restore-beat', 'the keyboard is on Put back for what was just left out');
    await click('[data-act="restore-beat"][data-beat="b4"]');
    await clipsAre(5, 'the read tab put back');
    await choose('[data-range="to"]', 'b3');
    await clipsAre(3, 'the part to export');
    assert.deepEqual(await text('#editsDetail .ve-out small'), ['0:12 to 0:15. Outside the part chosen for export.', '0:20 to 0:23. Outside the part chosen for export.', 'The page failed to load.']);
    // the part can grow again: by its two menus, which also name what is outside it, and by Put back, which takes
    // the part to that clip and no further
    assert.deepEqual(await studio.evaluate(() => [...document.querySelector('[data-range="to"]').options].map((o) => [o.textContent, o.selected])),
      [['Clip 1 · shop.example', false], ['Clip 2 · shop.example', false], ['Clip 3 · shop.example', true], ['0:12 · docs.example, not in the part', false], ['0:20 · shop.example, not in the part', false]]);
    await click('[data-act="restore-beat"][data-beat="b4"]');
    await clipsAre(4, 'the part grown to the clip put back');
    assert.deepEqual(await text('#editsDetail .ve-out small'), ['0:20 to 0:23. Outside the part chosen for export.', 'The page failed to load.']);
    await choose('[data-range="to"]', 'b3');
    await clipsAre(3, 'the part chosen again');
    assert.equal((await rows()).length, 1, 'no change is saved by itself');
    await shot(studio, 'studio-edits-03-changed');

    // ---------- saved as a new version; the first is unchanged ----------
    await click('[data-act="save"]');
    await wait(() => !!document.querySelector('.ve-row[data-version="2"] #editsDetail .ve-clip') && !document.querySelector('.ve-draft'), 'the saved version, shown');
    assert.match((await text('.ve-row[data-version="2"] .ve-main'))[0], /^Your cut of WalkthroughVersion 2 · saved by you · /);
    const saved = await rows();
    assert.deepEqual(saved.map((r) => r.version), [2, 1]);
    assert.deepEqual([saved[0].by, saved[0].direction], [{ person: true }, { offviewDirection: 1, waits: 'auto', camera: 'auto', restore: [5], show: [{ beat: 'b2', lane: 1 }], range: { from: 'b1', to: 'b3' } }]);
    assert.deepEqual(saved[0].edit.segments.filter((x) => !x.card).map((x) => [x.lane, x.from, x.to]), [[1, 300, 5500], [1, 7300, 12500], [1, 8300, 19000]]);
    assert.deepEqual(saved[1], first);
    // an agent the recording is shared with reads it as an ordinary version, by the person
    await click('label.ve-access');
    const listed = await poll(async () => { const r = await b.cli('edit-list', ID, '--session-key', 'someone').catch(() => null); return r?.edits?.length === 2 ? r : null; }, 'the versions, for an agent', 15000);
    assert.deepEqual(listed.edits.map((e) => [e.version, e.by, e.label]), [[2, 'person', 'Your cut of Walkthrough'], [1, 'director', 'Walkthrough']]);

    // ---------- exported: a browser download, with the bridge connected ----------
    await click('.ve-row[data-version="2"] [data-act="export"]');
    await wait(() => /^The video is in your downloads as offview-story-in-studio-edit-2\.mp4\.$/.test(document.querySelector('#editsDetail .ve-job')?.textContent || ''), 'the export, done', null, 180000);
    const item = await poll(() => b.ctx.downloads[0], 'the browser download', 15000);
    assert.equal(item.suggestedFilename, 'offview-story-in-studio-edit-2.mp4');
    assert.equal(existsSync(path.join(b.mediaDir, ID)), false, 'nothing was written through the bridge');
    const out = await studio.evaluate((id) => chrome.runtime.sendMessage({ cmd: 'agent.media', op: 'describe', id, version: 2 }), ID);
    assert.deepEqual(out.clips.map((c) => [c.site, c.srcFromMs, c.srcToMs]), [['shop.example', 300, 5500], ['shop.example', 7300, 12500], ['shop.example', 8300, 19000]]);
    const v = probe(item.file);
    assert.deepEqual([v.codec_name, v.width, v.height], ['h264', 1920, 1080]);
    assert.ok(Math.abs(Number(v.nb_read_frames) - Math.round(out.durationMs * 15 / 1000)) <= 2, v.nb_read_frames + ' frames for ' + out.durationMs + ' ms');
    showsTheCut(item.file, out);
    await keep(item.file, 'walkthrough-studio-edit.mp4');
    await shot(studio, 'studio-edits-04-exported');

    // ---------- an agent's cut with its own order: clips can go and tabs can change, but nothing is put back by a click ----------
    const file = path.join(b.dir, 'sequence.json');
    await writeFile(file, JSON.stringify({ offviewDirection: 1, sequence: ['b1', { card: { title: 'Back in the shop' } }, 'b3', 'b5'], restore: [5] }));
    const theirs = await b.cli('direct', ID, '--file', file, '--render', 'false', '--session-key', 'someone');
    assert.deepEqual([theirs.saved, theirs.version], [true, 3], JSON.stringify(theirs).slice(0, 300));
    await click('#editsDialog .dlg-head button');
    await click('#edits');
    await wait(() => !!document.querySelector('.ve-row[data-version="3"] [data-act="show"]'), 'the agent\'s version in the list');
    await click('.ve-row[data-version="3"] [data-act="show"]');
    // the cut shown before has three clips as well: this one's own row has to hold them
    await wait(() => document.querySelectorAll('.ve-row[data-version="3"] #editsDetail:not([aria-busy]) .ve-clip').length === 3, 'the agent\'s cut');
    assert.match((await text('.ve-row[data-version="3"] .ve-main small'))[0], /saved by someone|saved by media-e2e|saved by an agent/);
    assert.deepEqual(await text('#editsDetail .ve-out b'), ['Tab 3 · supplier.example · Clicked Price list', 'Tab 4 · docs.example', 'Tab 2 · down.example']);
    assert.equal(await studio.evaluate(() => document.querySelectorAll('#editsDetail .ve-out [data-act]').length), 0, 'a sequence does not say where a part would go back');
    assert.equal(await studio.evaluate(() => document.querySelectorAll('#editsDetail [data-act="drop"]').length), 3);
    // the clip of a tab the agent put back goes out of the order and its tab goes back to the tabs left out
    await click('[data-act="drop"][data-beat="b5"]');
    await clipsAre(2, 'the put-back tab of the agent\'s cut left out');
    assert.deepEqual([await text('#editsDetail .ve-job'), await text('#editsDetail .ve-out b')], [[''], ['Tab 3 · supplier.example · Clicked Price list', 'Tab 4 · docs.example', 'Tab 2 · down.example', 'Tab 5 · shop.example']]);
    await click('[data-act="drop"][data-beat="b3"]');
    await clipsAre(1, 'a clip of the agent\'s cut left out');
    await click('[data-act="discard"]');
    await clipsAre(3, 'the change discarded');
    assert.equal((await rows()).length, 3);
    ok('Studio: the person gets Offview\'s cut with a reason per clip, puts a tab back, shows another tab for a clip, leaves a clip out and puts it back, chooses the part, saves it as a new version and exports it as a download');

    // ---------- Export > Length Walkthrough: the person's ticks bind ----------
    // The second copy of the shop tab is ticked by default and the director leaves it out; the line says so. Ticked
    // by hand it is shown once, for three seconds. A tab of the cut that is unticked is never shown.
    await studio.evaluate(() => document.getElementById('editsDialog').close());
    await click('#export');
    await wait(() => !!document.querySelector('#insExport[data-open] [data-kind="video"]'), 'the Export tab');
    await click('#insExport [data-kind="video"]');
    await click('#insExport [data-fps="15"]');
    const walkLine = () => studio.evaluate(() => ({ ms: Number(document.querySelector('#insExport [data-length="walkthrough"]')?.dataset.ms), line: document.querySelector('#insExport .xd-length')?.textContent || '' }));
    const lineBefore = await poll(async () => { const w = await walkLine(); return Number.isFinite(w.ms) && /title and note cards added/.test(w.line) ? w : null; }, 'the length line of the walkthrough', 30000);
    // (the read tab and the second copy have no action, so neither is ticked by default)
    assert.match(lineBefore.line, /; also shows 1 tab that was only read\./, lineBefore.line);
    const tickTab = (tabId) => studio.evaluate((id) => { const i = window.__abx.model.tabs.findIndex((t) => t.tabId === id); document.querySelector('#insExport [data-scene-tab="' + i + '"]').click(); }, tabId);
    await tickTab(55);
    const lineOn = await poll(async () => { const w = await walkLine(); return Number.isFinite(w.ms) && w.ms !== lineBefore.ms ? w : null; }, 'the copy ticked by hand', 30000);
    assert.equal(lineOn.ms, lineBefore.ms + 3000, 'the tab ticked by hand gets its one 3 s shot: ' + JSON.stringify([lineBefore, lineOn]));
    assert.doesNotMatch(lineOn.line, /leaves out|cannot show/);
    await tickTab(55);
    const lineOff = await poll(async () => { const w = await walkLine(); return Number.isFinite(w.ms) && w.ms !== lineOn.ms ? w : null; }, 'the copy unticked', 30000);
    assert.equal(lineOff.ms, lineBefore.ms, 'unticked again it is left out again');
    await tickTab(53);
    const lineRead = await poll(async () => { const w = await walkLine(); return Number.isFinite(w.ms) && !/also shows/.test(w.line) ? w : null; }, 'the read tab ticked', 30000);
    assert.equal(lineRead.ms, lineBefore.ms, 'the read tab was in the cut already');
    await tickTab(52);
    const lineLess = await poll(async () => { const w = await walkLine(); return Number.isFinite(w.ms) && w.ms < lineBefore.ms ? w : null; }, 'the supplier tab unticked', 30000);
    assert.ok(lineLess.ms < lineBefore.ms, 'an unticked tab of the cut is never shown: ' + JSON.stringify([lineBefore, lineLess]));
    await shot(studio, 'one-walkthrough-ticks');
    ok('Studio Export, Length Walkthrough: the line names the read tab the director adds; a tab the director left out, ticked by hand, is shown for 3 s; an unticked tab is never shown');
  } finally { await b.close(); await rm(b.dir, { recursive: true, force: true }).catch(() => {}); }
}

const only = process.env.ONLY;
if (!only) await withBridge();
if (!only || only === 'studio') await inStudio();
if (!only || only === 'chat') await conversation();
if (!only || only === 'live') await live();
if (!only) {
  await withoutBridge({ offscreen: true });
  await withoutBridge({ offscreen: false });
}
console.log(passed + ' checks passed');
