// “Window covered, picture frozen”: a “Record this” window lane against the simulated Windows helper
// (window-helper-lib.mjs). The helper reports the cover and the size of each change as the real one does; whether
// Windows and Aside behave that way is not tested here. Covers: unchanged frames left out keep their times, an idle
// covered window is not marked, a covered window with work in the chat is marked at status, at Stop and in Studio
// after a restart, and a covered window that keeps painting (the launch switch) is not marked.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { helperFixture } from './window-helper-lib.mjs';

const shots = process.argv[2];
if (shots) await mkdir(shots, { recursive: true });
const ext = await mkdtemp(join(os.tmpdir(), 'abx-covered-ext-'));
await cp(fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
await writeFile(join(ext, 'sw.js'), '(' + helperFixture + ')();\n' + await readFile(join(ext, 'sw.js'), 'utf8'));
process.env.ABX_EXT = ext;
const rig = await createRig({ screen: true });
const manager = spawn('openbox', [], { env: { ...process.env, DISPLAY: rig.display }, stdio: 'ignore' });
try {
  await sleep(500);
  const { control, base, send } = rig;
  const fixture = (msg = {}) => send({ fixture: true, ...msg });
  const agent = new URL('/agent.html', rig.worker.url()).href;
  const evaluate = (fn, arg) => control.evaluate(fn, arg);
  const tab = async (windowId, url = agent) => {
    const wait = rig.browser.waitForEvent('page');
    await evaluate(o => chrome.tabs.create({ ...o, active: false }), { windowId, url: 'about:blank' });
    const p = await wait;
    await p.goto(url);
    return p;
  };
  const call = async (page, cmd, args) => {
    const r = await page.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, args]);
    assert.ok(r.ok, cmd + ': ' + r.error?.message);
    return r.result;
  };
  const lane = async sessionId => (await send({ cmd: 'screen.list', sessionId })).lanes[0];
  const frames = (sessionId, n) => waitFor(async () => ((await lane(sessionId))?.frames >= n ? lane(sessionId) : null), n + ' saved frames');
  const growing = async sessionId => frames(sessionId, (await lane(sessionId)).frames + 2);

  await send({ cmd: 'agent.consent', set: { enabled: true, windowVideo: true } });
  await waitFor(async () => { const n = await send({ cmd: 'screen.native' }); return n.available && n.enabled; }, 'window video on with a helper');
  const pictures = await evaluate(async () => {
    const out = {};
    for (const [name, color] of [['green', '#00dd00'], ['blue', '#0000ee']]) {
      const cv = new OffscreenCanvas(320, 180);
      const ctx = cv.getContext('2d');
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, cv.width, cv.height);
      const encoder = new VideoEncoder({ output(c) {
        const bytes = new Uint8Array(c.byteLength);
        c.copyTo(bytes);
        out[name] = btoa(String.fromCharCode(...bytes));
      }, error(e) { throw e; } });
      encoder.configure({ codec: 'avc1.42001f', width: cv.width, height: cv.height, bitrate: 500000, framerate: 10, avc: { format: 'annexb' } });
      const f = new VideoFrame(cv, { timestamp: 0 });
      encoder.encode(f, { keyFrame: true });
      f.close();
      await encoder.flush();
      encoder.close();
    }
    return out;
  });
  await fixture({ frames: pictures });
  const front = await evaluate(async () => (await chrome.windows.getCurrent()).id);
  const task = await evaluate(async url => (await chrome.windows.create({ left: 40, top: 30, width: 900, height: 640, focused: false, url })).id, base + '/still-person');
  await evaluate(id => chrome.windows.update(id, { focused: true }), front);
  const hold = state => fixture({ hold: { [task]: state } });
  const show = name => fixture({ paint: { [task]: name } });

  const key = randomUUID();
  const A = await call(await tab(task), 'open', { sessionKey: key, asideTask: randomUUID(), start: true, screen: 'window', workspace: true, url: base + '/Alpha' });
  const ctl = await tab(task);
  assert.deepEqual([A.started, A.screen], [true, 'window']);
  await frames(A.sessionId, 3);
  const id = A.sessionId;
  const status = () => call(ctl, 'status', { sessionKey: key });
  const say = text => call(ctl, 'say', { sessionKey: key, role: 'agent', kind: 'action', text });
  assert.equal((await fixture()).log.find(m => m.op === 'start').cover, true, 'the extension asks the helper for cover reports');
  assert.deepEqual([(await lane(id)).covers, (await status()).windowCapture.coverage], [[], 'recorded']);

  // 1. Nothing on screen changes, so no frame is sent: the next change keeps its own time.
  await hold({ quiet: true });
  await sleep(400);
  const stillFrames = (await lane(id)).frames, quietFrom = Date.now();
  await sleep(2600);
  assert.equal((await lane(id)).frames, stillFrames, 'no frame while the picture is unchanged');
  await show('blue');
  const quietTo = Date.now();
  await hold({ quiet: false });
  await growing(id);
  const afterQuiet = await lane(id);
  assert.ok(afterQuiet.pictureAt >= quietTo && afterQuiet.pictureAt < quietTo + 1000, 'the change is stored at the time it happened');
  await show('green');
  await growing(id);
  console.log('PASS unchanged frames left out: ' + stillFrames + ' frames before and after 2.6 s without a change, and the next change is timed when it happened');

  // 2. Covered with nothing going on: a fact on the lane, not a loss.
  await hold({ covered: true });
  await waitFor(async () => (await lane(id)).covers.at(-1)?.to === null, 'the cover on the lane');
  const slow = (await lane(id)).frames;
  await sleep(6600);
  const idleFrames = (await lane(id)).frames - slow;
  assert.ok(idleFrames >= 8 && idleFrames <= 15, 'small changes arrive at most twice a second: ' + idleFrames);
  const idleLive = await status();
  assert.deepEqual([idleLive.windowCapture.coverage, idleLive.workspaceCoverage, idleLive.windowCapture.frozen], ['recorded', 'window', undefined]);
  await hold({ covered: false });
  const idle = await waitFor(async () => { const l = await lane(id); return l.covers[0].to != null ? l : null; }, 'the cover ends');
  assert.deepEqual([idle.covers.length, idle.still.length], [1, 1]);
  assert.ok(idle.still[0].to - idle.still[0].from >= 6000);
  const idleAfter = await status();
  assert.deepEqual([idleAfter.windowCapture.coverage, idleAfter.windowCapture.frozen], ['recorded', undefined]);
  assert.doesNotMatch(idleAfter.recordingAlert || '', /covered|frozen/i);
  console.log('PASS covered and idle: the cover and the still stretch are on the lane, and nothing is reported as lost');

  // 3. Covered while the task works: the window would show blue, the video holds green, the chat goes on.
  await hold({ covered: true });
  await waitFor(async () => (await lane(id)).covers.at(-1)?.to === null, 'the second cover');
  await show('blue');
  await sleep(1200);
  const said = await say('Comparing Alpha with Beta');
  const frozenLive = await waitFor(async () => { const s = await status(); return s.windowCapture.frozen ? s : null; }, 'the frozen picture at status', 20000);
  assert.deepEqual([frozenLive.windowCapture.coverage, frozenLive.workspaceCoverage, frozenLive.windowCapture.frozen], ['partial', 'partial', 1]);
  assert.match(frozenLive.windowCapture.message, /^Window covered, picture frozen: 1 stretch, [\d.]+ s so far\.$/);
  assert.match(frozenLive.windowCapture.action, /another monitor is fine.*launch switch named under Record real window video/);
  assert.match(frozenLive.recordingAlert, /Window covered, picture frozen: 1 stretch/);
  const health = await call(ctl, 'health', { sessionKey: key });
  assert.deepEqual(health.problems.filter(p => p.code.startsWith('window_')).map(p => [p.code, /picture frozen/.test(p.message)]), [['window_partial', true]]);
  await say('Still comparing');
  await sleep(1500);
  await hold({ covered: false });
  const thawed = await waitFor(async () => { const l = await lane(id); return l.still.length === 2 ? l : null; }, 'the picture moves again');
  const stretch = thawed.still[1];
  assert.ok(said.ts > stretch.from && said.ts < stretch.to - 1000);
  assert.ok(thawed.pictureAt >= stretch.to, 'the first new picture closes the stretch');
  const after = await status();
  assert.match(after.windowCapture.message, /^Window covered, picture frozen: 1 stretch, [\d.]+ s\.$/);
  console.log('PASS covered while working: status, health and the alert say “Window covered, picture frozen” while it lasts, and the stretch closes at the next picture');

  // 4. Covered but still painting, as with the launch switch: chat rows are no evidence of a loss.
  await hold({ covered: true, painting: true });
  await waitFor(async () => (await lane(id)).covers.at(-1)?.to === null, 'the third cover');
  const paintFrom = Date.now();
  await say('Painting under a cover');
  for (let i = 0; i < 16; i++) { await show(i % 2 ? 'blue' : 'green'); await sleep(400); }
  await say('Painting on');
  await sleep(600);
  await hold({ covered: false });
  const painted = await waitFor(async () => { const l = await lane(id); return l.covers.length === 3 && l.covers[2].to != null ? l : null; }, 'the third cover ends');
  assert.equal(painted.still.length, 2, 'a covered window that keeps painting has no still stretch');
  assert.equal((await status()).windowCapture.frozen, 1);
  console.log('PASS covered and painting: ' + Math.round((painted.covers[2].to - painted.covers[2].from) / 100) / 10 + ' s under a cover with chat rows, not marked');

  // 5. Stop.
  await show('green');
  await growing(id);
  const stop = await call(ctl, 'stop', { sessionKey: key, export: { video: false, sop: false } });
  assert.deepEqual([stop.saved, stop.workspaceCoverage, stop.windowCapture.coverage, stop.windowCapture.frozen, stop.windowCapture.gaps], [true, 'partial', 'partial', 1, 0]);
  assert.match(stop.windowCapture.message, /^Window covered, picture frozen: 1 stretch, [\d.]+ s\.$/);
  assert.match(stop.recordingAlert, /Window covered, picture frozen: 1 stretch/);
  const ended = await lane(id);
  assert.deepEqual([ended.state, ended.endReason, ended.partial, ended.covers.length, ended.still.length], ['ended', 'stopped', false, 3, 2]);
  const saved = await call(ctl, 'recording.get', { sessionKey: key, id, steps: false });
  assert.equal(saved.windowCapture.message, stop.windowCapture.message);
  console.log('PASS Stop: the receipt counts one frozen stretch and names the two remedies', ended.frames, 'frames');

  // 6. Restart, then Studio.
  await rig.restart();
  const v = await rig.browser.newPage();
  await v.setViewportSize({ width: 1450, height: 900 });
  await v.goto(new URL('/viewer.html?session=' + id + '&mode=grid', rig.worker.url()).href);
  await v.waitForFunction(() => window.__abx?.stage && !__abx.rest && !document.body.classList.contains('loading-tabs'));
  const screen = await v.evaluate(() => __abx.model.tabs.find(t => t.kind === 'screen').tabId);
  const sample = async (T, shot) => {
    await v.evaluate(T => { __abx.T = T; __abx.stage.seek(T, { exact: true }); }, T);
    await v.waitForFunction(({ id, T }) => { const tile = __abx.stage.tiles.get(id); return tile?.visible && tile.r?.settled() && Math.abs(tile.r.drawnFor - T) < 1; }, { id: screen, T });
    await sleep(150);
    if (shots && shot) await v.screenshot({ path: join(shots, 'covered-' + shot + '.png') });
    return v.evaluate(id => {
      const { r, veil } = __abx.stage.tiles.get(id);
      const [red, g, b] = r.ctx.getImageData(r.canvas.width * 0.7, r.canvas.height * 0.3, 1, 1).data;
      return { color: g > 190 && red < 60 && b < 60 ? 'green' : b > 190 && red < 60 && g < 60 ? 'blue' : [red, g, b].join(), mark: veil.classList.contains('show') ? veil.innerText.trim() : '',
        strip: veil.classList.contains('partial'), health: document.querySelector('#laneHealth').hidden };
    }, screen);
  };
  const life = await v.evaluate(id => __abx.model.tabs.find(t => t.tabId === id).life, screen);
  assert.deepEqual(life, [{ t0: said.ts, t1: stretch.to, kind: 'covered' }]);
  assert.deepEqual(await sample(quietFrom + 1500), { color: 'green', mark: '', strip: false, health: true });
  assert.deepEqual(await sample(afterQuiet.pictureAt - 40), { color: 'green', mark: '', strip: false, health: true });
  assert.deepEqual(await sample(afterQuiet.pictureAt + 60), { color: 'blue', mark: '', strip: false, health: true });
  assert.deepEqual(await sample((idle.still[0].from + idle.still[0].to) / 2), { color: 'green', mark: '', strip: false, health: true });
  assert.deepEqual(await sample(said.ts - 300), { color: 'green', mark: '', strip: false, health: true });
  assert.deepEqual(await sample((said.ts + stretch.to) / 2, 'grid'), { color: 'green', mark: 'Window covered, picture frozen', strip: true, health: true });
  assert.deepEqual(await sample(thawed.pictureAt + 60), { color: 'blue', mark: '', strip: false, health: true });
  assert.equal((await sample(paintFrom + 3000)).mark, '');
  if (!(await v.locator('.tl-lane[data-tab]').count())) await v.click('.tl-lab.all-row');
  const marks = await v.evaluate(() => [...document.querySelectorAll('.tl-lane .life.covered')].map(e => e.title));
  assert.deepEqual(marks, ['Window covered, picture frozen']);
  const n = await v.evaluate(id => __abx.model.tabs.findIndex(t => t.tabId === id) + 1, screen);
  await v.keyboard.press(String(n));
  await v.waitForFunction(id => __abx.stage.mainId === id && __abx.stage.pinned === id, screen);
  assert.deepEqual(await sample((said.ts + stretch.to) / 2, 'pinned'), { color: 'green', mark: 'Window covered, picture frozen', strip: true, health: true });
  const [label, sources] = await v.evaluate(() => { document.querySelector('#accounting').click(); return [document.querySelector('#accounting').textContent, document.querySelector('#sourcesBody').innerText]; });
  if (shots) await v.screenshot({ path: join(shots, 'covered-sources.png') });
  assert.match(label, /Check window video/);
  assert.match(sources, /Window covered, picture frozen: 1 stretch, [\d.]+ s\./);
  assert.match(sources, /Aside window\s*Window covered, picture frozen\s*\d+:\d+/);
  assert.match(sources, /another monitor is fine/);
  console.log('PASS after restart: Studio holds the last picture under “Window covered, picture frozen” for that stretch only, in Grid, pinned, on the timeline and in Recording sources');
} finally {
  await rig.close();
  manager.kill();
  await rm(ext, { recursive: true, force: true });
}
