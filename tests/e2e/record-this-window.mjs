// “Record this” with window video: the installed Aside addresses and the toolbar choice against a simulated Windows
// helper. The helper follows the real one's contract (one window matched by bounds, frames while it is not
// minimized, a gap while it is, an end when it closes) from the browser's own window state. No real pixels.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { byHand, inSkill } from './aside-addresses.mjs';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { toolbar } from './toolbar-lib.mjs';
import { helperFixture } from './window-helper-lib.mjs';
import { holdTabs } from './held-tabs.mjs';

const shots = process.argv[2];
if (shots) await mkdir(shots, { recursive: true });
const installed = { choose: byHand('choose-task'), open: byHand('open&key=KEY&start=true'), start: inSkill('start'), stop: inSkill('stop') };
for (const url of [installed.choose, installed.open, installed.start]) assert.match(url, /&screen=window&workspace=true\b/);

const ext = await mkdtemp(join(os.tmpdir(), 'abx-window-ext-'));
await cp(fileURLToPath(new URL('../../extension', import.meta.url)), ext, { recursive: true });
await writeFile(join(ext, 'sw.js'), '(' + helperFixture + ')();\n' + await readFile(join(ext, 'sw.js'), 'utf8'));
process.env.ABX_EXT = ext;
const rig = await createRig({ screen: true });
// minimize and restore need a window manager
const manager = spawn('openbox', [], { env: { ...process.env, DISPLAY: rig.display }, stdio: 'ignore' });
try {
  await sleep(500);
  const { control, base } = rig;
  const send = rig.send;
  const fixture = (msg = {}) => send({ fixture: true, ...msg });
  const agent = new URL('/agent.html', rig.worker.url()).href;
  const evaluate = (fn, arg) => control.evaluate(fn, arg);
  // every page of the test opens inactive in a named window, as the skill tells the task to
  const tab = async (windowId, url = agent) => {
    const wait = rig.browser.waitForEvent('page');
    await evaluate(o => chrome.tabs.create({ ...o, active: false }), { windowId, url: 'about:blank' });
    const p = await wait;
    await p.goto(url);
    return p;
  };
  const answer = async p => {
    await p.waitForFunction(() => window.offviewResult && !window.offviewResult.result?.waiting, null, { timeout: 15000 });
    return p.evaluate(() => window.offviewResult);
  };
  const call = async (page, cmd, args) => {
    const r = await page.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, args]);
    assert.ok(r.ok, cmd + ': ' + r.error?.message);
    return r.result;
  };
  const idOf = p => evaluate(async url => (await chrome.tabs.query({ url }))[0].id, p.url());
  const bounds = id => evaluate(async id => {
    const { left, top, width, height } = await chrome.windows.get(id);
    return { left, top, width, height };
  }, id);
  const selected = id => evaluate(async windowId => (await chrome.tabs.query({ windowId, active: true }))[0].id, id);
  const focused = () => evaluate(async () => (await chrome.windows.getLastFocused()).id);
  const lanes = async sessionId => (await send({ cmd: 'screen.list', sessionId })).lanes;
  const lane = async sessionId => (await lanes(sessionId))[0];
  const starts = async sessionId => (await fixture()).log.filter(m => m.op === 'start' && m.sessionId === sessionId);
  const frames = (sessionId, n) => waitFor(async () => ((await lane(sessionId))?.frames >= n ? lane(sessionId) : null), n + ' saved frames');
  const growing = async sessionId => { const had = (await lane(sessionId)).frames; return frames(sessionId, had + 2); };
  const windowAt = async (left, top, width, height) => {
    const id = await evaluate(async o => (await chrome.windows.create({ ...o, focused: false })).id, { left, top, width, height, url: base + '/still-person' });
    await evaluate(([id, o]) => chrome.windows.update(id, { state: 'normal', ...o }), [id, { left, top, width, height }]);
    await waitFor(async () => { const b = await bounds(id); return Math.abs(b.width - width) < 40 && Math.abs(b.left - left) < 40; }, 'window placed');
    return id;
  };
  const quiet = /workspace coverage|window/i;

  await send({ cmd: 'agent.consent', set: { enabled: true } });
  const front = await evaluate(async () => (await chrome.windows.getCurrent()).id);
  const task = await windowAt(40, 30, 900, 640), second = await windowAt(160, 110, 820, 600);
  await evaluate(id => chrome.windows.update(id, { focused: true }), front);
  await waitFor(async () => await focused() === front, 'the person stays in another window');
  assert.notDeepEqual(await bounds(task), await bounds(second));
  assert.notDeepEqual(await bounds(task), await bounds(front));
  const person = [await selected(front), await selected(task), await selected(second)];
  const openArgs = (x, path) => {
    const q = new URL(installed.open.replace(/&url=.*$/, '')).searchParams;
    return { sessionKey: x.key, asideTask: x.task, start: q.get('start') === 'true', screen: q.get('screen'), workspace: q.get('workspace') === 'true', url: base + path };
  };
  const owner = () => ({ key: randomUUID(), task: randomUUID() });

  // 1. The window-video setting is off: the same addresses record pages and say why there is no video.
  const o = owner();
  const off = await call(await tab(task), 'open', openArgs(o, '/Off'));
  assert.deepEqual([off.started, off.screen, off.workspaceCoverage], [true, 'window', 'partial']);
  assert.deepEqual([off.windowCapture.coverage, off.windowCapture.reason, off.windowCapture.frames], ['missing', 'off', 0]);
  assert.match(off.recordingAlert, /Partial workspace coverage.*Window video is off in Settings/);
  const offCtl = await tab(task);
  const offHealth = await waitFor(async () => {
    const h = await call(offCtl, 'health', { sessionKey: o.key, check: 'pages', tabIds: [off.tabId] });
    return h.tabs.length === 1 && h.tabs[0].pageReady && h.tabs[0].state === 'ok' ? h : null;
  }, 'the page of the task without video');
  assert.ok(!offHealth.problems?.some(p => p.code.startsWith('window_')));
  assert.match(offHealth.recordingAlert, /Window video is off in Settings/);
  const offStop = await call(offCtl, 'stop', { sessionKey: o.key, export: { video: false, sop: false } });
  assert.equal(offStop.windowCapture.message, off.windowCapture.message);
  assert.match(offStop.recordingAlert, /Window video is off in Settings/);
  assert.deepEqual((await fixture()).log, []);
  assert.deepEqual(await lanes(off.sessionId), []);
  console.log('PASS setting off: pages recorded, no helper request, the warning names the setting at Start and Stop');

  await send({ cmd: 'agent.consent', set: { windowVideo: true } });
  await waitFor(async () => { const n = await send({ cmd: 'screen.native' }); return n.available && n.enabled; }, 'window video on with a helper');
  for (const choice of ['omitted', 'off']) {
    const x = owner();
    const address = installed.open.replace('KEY', x.key).replace('TASK', x.task).replace(/&url=.*$/, '&url=' + encodeURIComponent(base + '/Page-' + choice))
      .replace('&screen=window', choice === 'off' ? '&screen=off' : '');
    const page = await tab(task, address);
    await page.waitForURL(base + '/Page-' + choice);
    const ctl = await tab(task);
    const args = { sessionKey: x.key };
    const status = await call(ctl, 'status', args);
    assert.deepEqual([status.screen, status.workspaceCoverage, status.windowCapture], ['off', 'pages', undefined]);
    assert.deepEqual(await starts(status.sessionId), []);
    assert.equal(status.windowRequest, choice, status.recordingAlert);
    const retry = await call(ctl, 'start', { ...args, screen: 'off', workspace: true });
    assert.ok(retry.reused);
    const reused = await call(ctl, 'choose-task', { ...args, screen: 'off', workspace: true });
    const health = await call(ctl, 'health', { ...args, check: 'pages' });
    const stopped = await call(ctl, 'stop', { ...args, export: { video: false, sop: false } });
    const saved = await call(ctl, 'recording.get', { ...args, id: status.sessionId });
    for (const r of [status, retry, reused, health, stopped, saved]) {
      assert.equal(r.windowRequest, choice);
      assert.doesNotMatch(r.recordingAlert || '', /window video|workspace coverage|off in Settings|helper was not connected|could not be identified/i);
    }
    assert.deepEqual(await starts(status.sessionId), []);
    assert.equal(await focused(), front);
    console.log('PASS workspace open with screen ' + choice + ': no video request, reason preserved through reuse, status and Stop');
  }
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
  await fixture({ frames: pictures, paint: { [second]: 'blue' }, clear: true });

  // 2. Automatic start: open&start=true from an inactive command tab in the task's window.
  const a = owner();
  const A = await call(await tab(task), 'open', openArgs(a, '/Alpha'));
  a.ctl = await tab(task);
  assert.deepEqual([A.started, A.opened, A.screen], [true, true, 'window']);
  assert.ok(['pending', 'recorded'].includes(A.windowCapture.coverage), A.windowCapture.message);
  assert.deepEqual((await starts(A.sessionId)).map(m => m.target), [{ kind: 'aside', bounds: await bounds(task) }]);
  await frames(A.sessionId, 3);
  const live = await call(a.ctl, 'status', { sessionKey: a.key });
  assert.deepEqual([live.screen, live.workspaceCoverage, live.windowCapture.coverage], ['window', 'window', 'recorded']);
  assert.doesNotMatch(live.recordingAlert || '', quiet);
  assert.equal(await focused(), front);
  assert.deepEqual([await selected(front), await selected(task), await selected(second)], person);
  assert.deepEqual((await fixture()).events, [], 'starting moved no selection or focus');
  assert.equal((await lane(A.sessionId)).foreground[0].tabId, person[1]);
  console.log('PASS automatic open: one request for the command tab\'s window, frames with an unrelated tab selected, no selection or focus change');

  // the person looks at other tabs of that window: none is a task tab, and the video goes on
  const pick = windowId => evaluate(async windowId => (await chrome.tabs.update((await chrome.tabs.create({ windowId, active: false, url: 'about:blank' })).id, { active: true })).id, windowId);
  const unlisted = await pick(task);
  await waitFor(async () => (await lane(A.sessionId)).foreground.at(-1).tabId === unlisted, 'the selection outside the task on the lane');
  await growing(A.sessionId);
  assert.equal((await lane(A.sessionId)).state, 'live');
  const beta = await tab(task);
  const second2 = await call(beta, 'open', { sessionKey: a.key, url: base + '/Beta' });
  await beta.waitForURL(base + '/Beta');
  const alpha = rig.browser.pages().find(p => p.url() === base + '/Alpha');
  // a helper is paired and opens its own page: pages only
  const { offer } = await call(a.ctl, 'delegate', { sessionKey: a.key, pair: true });
  const helper = await tab(task), helperPage = await tab(task);
  const { request } = await call(helper, 'helper-request', { offer });
  assert.ok((await call(a.ctl, 'helper-approve', { sessionKey: a.key, offer, request })).approved);
  const { pageCode } = await call(helperPage, 'helper-page', { offer });
  const helped = await call(helper, 'helper-open', { offer, pageCode, url: base + '/Alpha-helper' });
  assert.ok(helped.claimed);
  await helperPage.waitForURL(base + '/Alpha-helper');
  const pages = [A.tabId, second2.tabId, helped.tabId];
  await waitFor(async () => {
    const h = await call(a.ctl, 'health', { sessionKey: a.key, check: 'pages', tabIds: pages });
    return h.tabs.length === 3 && h.tabs.every(t => t.pageReady && t.state === 'ok');
  }, 'three covered pages');
  const said = await call(a.ctl, 'say', { sessionKey: a.key, role: 'person', kind: 'instruction', text: 'Record this: compare Alpha and Beta' });
  for (const [p, text] of [[alpha, 'AlphaParent'], [beta, 'BetaParent'], [helperPage, 'AlphaHelper']]) {
    await p.evaluate(text => { document.querySelector('#note').textContent = text; }, text);
    await p.click('#go');
  }
  assert.ok((await call(helper, 'helper-done', { offer })).finished);
  await growing(A.sessionId);
  assert.equal((await starts(A.sessionId)).length, 1);
  assert.deepEqual((await fixture()).streams, [task]);
  assert.equal((await lanes(A.sessionId)).length, 1);
  console.log('PASS the video continues across a selection outside the task; later pages and a paired helper add pages, not video');

  // 3. A second task asks the owner to choose in the other window's toolbar while the first keeps recording.
  const b = owner();
  const asked = (await fixture()).log.filter(m => m.op === 'start').length;
  b.cmd = await tab(second, installed.choose.replace('KEY', b.key).replace('TASK', b.task));
  await b.cmd.waitForFunction(() => window.offviewResult?.result?.waiting);
  const number = await b.cmd.evaluate(() => window.offviewResult.result.number);
  assert.equal((await fixture()).log.filter(m => m.op === 'start').length, asked, 'a waiting request films nothing');
  await evaluate(id => chrome.windows.update(id, { focused: true }), second); // the owner goes to that window
  const panel = await toolbar(rig, { windowId: second, shots });
  const offer2 = await panel.read('document.querySelector("#task-choices").innerText');
  assert.ok(offer2.includes('Record task ' + number + ' with window video'), offer2);
  assert.match(offer2, /also films this browser window: everything visible in it, including what you type/);
  await panel.shot('choose-window');
  await panel.click('Record task ' + number + ' with window video');
  const B = (await answer(b.cmd)).result;
  assert.deepEqual([B.recording, B.screen, B.scope.tabIds.length], [true, 'window', 0]);
  await waitFor(() => panel.read('document.querySelector("#choice-list").innerText.includes("Recording task ' + number + '")'), 'receipt');
  await panel.shot('chosen-window');
  assert.deepEqual((await starts(B.sessionId)).map(m => m.target), [{ kind: 'aside', bounds: await bounds(second) }]);
  b.ctl = await tab(front);
  const basil = await tab(second);
  await call(basil, 'open', { sessionKey: b.key, url: base + '/Basil' });
  await basil.waitForURL(base + '/Basil');
  await frames(B.sessionId, 3);
  assert.deepEqual((await fixture()).streams, [task, second].sort());
  assert.equal((await call(b.ctl, 'status', { sessionKey: b.key })).workspaceCoverage, 'window');
  console.log('PASS toolbar choice: the click in the second window binds that window; two tasks film two windows');

  // 4. Minimize the first window: a gap on its lane only, reported while live, closed by the next picture.
  await evaluate(id => chrome.windows.update(id, { state: 'minimized' }), task);
  const gapped = await waitFor(async () => {
    const s = await call(a.ctl, 'status', { sessionKey: a.key });
    return s.windowCapture.state === 'gap' ? s : null;
  }, 'an open gap');
  assert.deepEqual([gapped.workspaceCoverage, gapped.windowCapture.coverage, gapped.windowCapture.gaps], ['partial', 'partial', 1]);
  assert.match(gapped.recordingAlert, /1 minimized gap, one still open/);
  // a task that starts in the minimized window waits for it, is told why, and nothing is restored for it
  const d = owner();
  const hidden = await call(await tab(task), 'open', openArgs(d, '/Delta'));
  assert.deepEqual([hidden.windowCapture.state, hidden.windowCapture.coverage, hidden.windowCapture.reason, hidden.windowCapture.targetCode, hidden.workspaceCoverage],
    ['waiting', 'partial', 'minimized', 'minimized', 'partial']);
  assert.match(hidden.recordingAlert, /Window video starts when the Aside window is restored \(it can stay behind other windows, but not minimized\)/);
  assert.deepEqual(await starts(hidden.sessionId), []);
  assert.equal(await evaluate(async id => (await chrome.windows.get(id)).state, task), 'minimized');
  const dStop = await call(a.ctl, 'stop', { sessionKey: d.key, export: { video: false, sop: false } });
  assert.deepEqual([dStop.windowCapture.coverage, dStop.windowCapture.reason], ['missing', 'minimized']);
  assert.match(dStop.recordingAlert, /stayed minimized, so its video never started/);
  // another one starts while minimized and keeps going: its lane of that same window starts on restore
  const e = owner();
  const waited = await call(await tab(task), 'open', openArgs(e, '/Echo'));
  e.ctl = await tab(task);
  assert.equal(waited.windowCapture.state, 'waiting');
  assert.deepEqual(await starts(waited.sessionId), []);
  const during = (await lane(A.sessionId)).frames;
  await growing(B.sessionId);
  await sleep(700);
  assert.equal((await lane(A.sessionId)).frames, during);
  await evaluate(id => chrome.windows.update(id, { state: 'normal' }), task);
  await waitFor(async () => (await lane(A.sessionId)).gaps[0].to != null, 'a picture after the gap');
  await growing(A.sessionId);
  assert.equal((await starts(A.sessionId)).length, 1);
  assert.equal((await call(b.ctl, 'status', { sessionKey: b.key })).windowCapture.gaps, 0);
  // filmed before (task A): asked by the window handle the helper reported for it then
  assert.deepEqual((await starts(waited.sessionId)).map(m => m.target), [{ kind: 'aside', bounds: await bounds(task), hwnd: String(task) }]);
  const eLane = await frames(waited.sessionId, 3);
  const eStart = (await rig.data(waited.sessionId)).session.startedAt;
  assert.deepEqual([eLane.startedAt, eLane.waitedFor, eLane.gaps.length, eLane.gaps[0].from, eLane.gaps[0].reason], [eStart, 'minimized', 1, eStart, 'minimized']);
  assert.ok(eLane.gaps[0].to > eStart && eLane.gaps[0].to <= eLane.firstFrameAt, 'the minimized wait is the lane\'s first gap');
  const eStop = await call(e.ctl, 'stop', { sessionKey: e.key, export: { video: false, sop: false } });
  assert.equal(eStop.windowCapture.coverage, 'partial');
  assert.match(eStop.windowCapture.message, /1 minimized gap, [\d.]+ s without video/);
  console.log('PASS minimize: an open gap with no frames, then the same stream resumes; a task started while minimized is filmed from the restore; the other task is untouched');

  // 5. A start without a page, in the same window as the first task, its page added later: its own lane, no losses.
  const c = owner();
  const gamma = await tab(task, base + '/Gamma');
  c.cmd = await tab(task, installed.start.replace('KEY', c.key).replace('TASK', c.task));
  const C = (await answer(c.cmd)).result;
  assert.deepEqual([C.recording, C.screen], [true, 'window']);
  await holdTabs(rig.worker, c.key, await idOf(gamma));
  assert.deepEqual((await starts(C.sessionId)).map(m => m.target), [{ kind: 'aside', bounds: await bounds(task), hwnd: String(task) }]);
  await frames(C.sessionId, 3);
  await gamma.click('#go');
  await sleep(1200);
  await c.cmd.goto(installed.stop.replace('KEY', c.key));
  const cStop = (await answer(c.cmd)).result;
  assert.deepEqual([cStop.recording, cStop.saved, cStop.workspaceCoverage, cStop.windowCapture.coverage, cStop.windowCapture.gaps], [false, true, 'window', 'recorded', 0]);
  assert.match(cStop.windowCapture.message, /Browser window frames saved/);
  assert.doesNotMatch(cStop.recordingAlert || '', quiet);
  const cSaved = await call(c.cmd, 'recording.get', { sessionKey: c.key, id: C.sessionId, steps: false });
  assert.deepEqual([cSaved.screen, cSaved.windowCapture.coverage], ['window', 'recorded']);
  assert.deepEqual((await fixture()).streams, [task, second].sort());
  console.log('PASS start by tab id with an unrelated tab selected: frames saved, and Stop carries no workspace warning');

  // 6. The second window closes: its lane ends there. A new window at the same place is not picked up.
  const place = await bounds(second);
  await evaluate(id => chrome.windows.remove(id), second);
  await waitFor(async () => (await lane(B.sessionId)).state === 'ended', 'the lane ends with its window');
  const replacement = await windowAt(place.left, place.top, place.width, place.height);
  assert.deepEqual(await bounds(replacement), place);
  await sleep(1200);
  assert.equal((await starts(B.sessionId)).length, 1);
  assert.deepEqual((await fixture()).streams, [task]);
  const closed = await call(b.ctl, 'status', { sessionKey: b.key });
  assert.deepEqual([closed.recording, closed.workspaceCoverage, closed.windowCapture.coverage], [true, 'partial', 'partial']);
  const bStop = await call(b.ctl, 'stop', { sessionKey: b.key, export: { video: false, sop: false } });
  assert.match(bStop.windowCapture.message, /Browser video ended [\d.]+ s before the recording stopped when its window closed/);
  assert.match(bStop.recordingAlert, /when its window closed/);
  const bLane = await lane(B.sessionId);
  assert.deepEqual([bLane.endReason, bLane.partial], ['closed', false]);
  console.log('PASS window close ends that lane only; no rebind to a new window at the same bounds');

  const aStop = await call(a.ctl, 'stop', { sessionKey: a.key, export: { video: false, sop: false } });
  assert.deepEqual([aStop.saved, aStop.workspaceCoverage, aStop.windowCapture.coverage, aStop.windowCapture.gaps], [true, 'partial', 'partial', 1]);
  assert.match(aStop.windowCapture.message, /1 minimized gap, [\d.]+ s without video/);
  assert.match(aStop.recordingAlert, /1 minimized gap/);
  assert.deepEqual((await fixture()).streams, []);
  const stops = (await fixture()).log.filter(m => m.op === 'stop');
  assert.equal(stops.length, 3, 'A, C and E stopped by the extension; B ended with its window');
  const aLane = await lane(A.sessionId);
  assert.deepEqual([aLane.state, aLane.endReason, aLane.surface, aLane.label, aLane.gaps.length], ['ended', 'stopped', 'window', 'Aside window', 1]);
  const saved = await rig.data(A.sessionId);
  assert.equal(saved.session.startedAt, aLane.startedAt);
  const clicks = saved.rows.steps.filter(s => s.kind === 'click');
  assert.deepEqual(clicks.map(s => s.tabId).sort(), [...pages].sort());
  for (const ts of [said.ts, ...clicks.map(s => s.ts)]) assert.ok(ts > aLane.firstFrameAt && ts < aLane.lastFrameAt, 'chat and clicks inside the video');
  console.log('PASS Stop: the gap is counted, and page actions and chat rows sit inside the lane\'s first and last picture', aLane.frames, 'frames');

  await fixture({ hold: { [task]: { widgets: 3 } }, clear: true });
  const same = owner();
  const sameCtl = await tab(task);
  const multiple = await call(await tab(task), 'open', openArgs(same, '/Triple'));
  const status = await waitFor(async () => {
    const r = await call(sameCtl, 'status', { sessionKey: same.key });
    return r.windowCapture.action.includes('Record window for task') && r;
  }, 'one numbered window confirmation');
  const label = status.windowCapture.action.match(/Record window for task \d+/)[0];
  assert.ok(status.recordingAlert.includes(label));
  assert.deepEqual([status.windowCapture.state, status.windowCapture.frames], ['waiting', 0]);
  assert.deepEqual(await lanes(multiple.sessionId), []);
  assert.equal((await starts(multiple.sessionId)).length, 1);
  assert.equal((await fixture()).events.length, 0);
  await evaluate(id => chrome.windows.update(id, { focused: true }), task);
  const confirm = await toolbar(rig, { windowId: task, shots });
  assert.ok((await confirm.read('document.querySelector("#choice-list").innerText')).includes(label));
  assert.equal((await starts(multiple.sessionId)).length, 1);
  await confirm.shot('window-only');
  await confirm.read(`chrome.runtime.connectNative = () => ({
    onDisconnect: { addListener() {} }, onMessage: { addListener(fn) { this.reply = fn; } },
    postMessage() { this.onMessage.reply({ type: 'window-parent', proof: 'b'.repeat(32) }); }, disconnect() {}
  }); true`);
  await confirm.click(label);
  const bound = await frames(multiple.sessionId, 3);
  await waitFor(() => confirm.read('document.querySelector("#choice-list").innerText.includes("Window verified")'), 'window proof receipt');
  await confirm.shot('window-verified');
  assert.equal(bound.gaps[0].reason, 'identity');
  assert.equal(bound.gaps[0].from, bound.startedAt);
  assert.ok(bound.gaps[0].to <= bound.firstFrameAt);
  assert.equal((await starts(multiple.sessionId)).length, 2);
  const stopped = await call(sameCtl, 'stop', { sessionKey: same.key, export: { video: false, sop: false } });
  assert.match(stopped.windowCapture.message, /1 window video gap/);
  assert.doesNotMatch(stopped.windowCapture.message, /minimized/);
  console.log('PASS three equal widgets: opening the toolbar does not film; one click binds the existing task and counts the wait');

  // 7. Restart, then Studio: the window lane beside the page lanes in Grid, pinned, with the gap and the receipt.
  await rig.restart();
  const v = await rig.browser.newPage();
  await v.setViewportSize({ width: 1450, height: 900 });
  const studio = async (id, name) => {
    await v.goto(new URL('/viewer.html?session=' + id + '&mode=grid', rig.worker.url()).href);
    await v.waitForFunction(() => window.__abx?.stage && !__abx.rest && !document.body.classList.contains('loading-tabs'));
    const view = await v.evaluate(() => ({ kinds: __abx.model.tabs.map(t => t.kind || 'page'), screen: __abx.model.tabs.find(t => t.kind === 'screen')?.tabId }));
    await sleep(600);
    assert.equal(await v.evaluate(() => document.querySelector('#laneHealth').hidden), true, name + ': no lane warning on opening, before the first picture');
    const sample = async (T, shot) => {
      await v.evaluate(T => { __abx.T = T; __abx.stage.seek(T, { exact: true }); }, T);
      await v.waitForFunction(({ id, T }) => { const tile = __abx.stage.tiles.get(id); return tile?.visible && tile.r?.settled() && Math.abs(tile.r.drawnFor - T) < 1; }, { id: view.screen, T });
      if (shots && shot) await v.screenshot({ path: join(shots, name + '-' + shot + '.png') });
      return v.evaluate(id => {
        const { r } = __abx.stage.tiles.get(id);
        return r.drawnT == null ? 'gap' : [...r.ctx.getImageData(r.canvas.width * 0.7, r.canvas.height * 0.7, 1, 1).data].slice(0, 3);
      }, view.screen);
    };
    const sources = async () => {
      const text = await v.evaluate(() => { document.querySelector('#accounting').click(); return [document.querySelector('#accounting').textContent, document.querySelector('#sourcesBody').innerText]; });
      if (shots) await v.screenshot({ path: join(shots, name + '-sources.png') });
      await v.evaluate(() => document.querySelector('#accPop').close());
      return text;
    };
    return { view, sample, sources };
  };
  const green = rgb => rgb !== 'gap' && rgb[1] > 190 && rgb[0] < 60 && rgb[2] < 60;
  const blue = rgb => rgb !== 'gap' && rgb[2] > 190 && rgb[0] < 60 && rgb[1] < 60;
  const sa = await studio(A.sessionId, 'task-a');
  assert.deepEqual(sa.view.kinds.filter(k => k === 'screen').length, 1);
  assert.ok(sa.view.kinds.filter(k => k !== 'screen').length >= 3, sa.view.kinds.join());
  const gap = aLane.gaps[0];
  assert.ok(green(await sa.sample(aLane.firstFrameAt + 300, 'grid')));
  assert.equal(await sa.sample((gap.from + gap.to) / 2, 'gap'), 'gap');
  assert.ok(green(await sa.sample(gap.to + 250)));
  const n = await v.evaluate(id => __abx.model.tabs.findIndex(t => t.tabId === id) + 1, sa.view.screen);
  await v.keyboard.press(String(n));
  await v.waitForFunction(id => __abx.stage.mainId === id && __abx.stage.pinned === id, sa.view.screen);
  assert.ok(green(await sa.sample(clicks[0].ts, 'pinned')));
  const [aLabel, aSources] = await sa.sources();
  assert.match(aLabel, /Check window video/);
  assert.match(aSources, /1 minimized gap, [\d.]+ s without video/);
  assert.match(aSources, /Browser window\s*\d+ saved frames.*gaps: 1/);
  assert.match(aSources, /Aside window\s*Window minimized/);
  const chat = await v.evaluate(() => __abx.model.chat.map(m => ({ ts: m.ts, text: m.text })));
  assert.deepEqual(chat.filter(m => m.text.includes('compare Alpha and Beta')).map(m => m.ts), [said.ts]);
  const sb = await studio(B.sessionId, 'task-b');
  assert.ok(blue(await sb.sample(bLane.firstFrameAt + 300, 'grid')), 'the second task holds its own window, not the first');
  assert.match((await sb.sources())[1], /when its window closed/);
  const sc = await studio(C.sessionId, 'task-c');
  assert.ok(green(await sc.sample((await lane(C.sessionId)).firstFrameAt + 300, 'grid')));
  const [cLabel, cSources] = await sc.sources();
  assert.match(cLabel, /Check Aside task/);
  assert.match(cSources, /Aside’s task log is off in Offview Settings/);
  assert.match(cSources, /Browser window frames saved/);
  assert.doesNotMatch(cSources, /Partial workspace coverage/);
  const so = await (await studio(off.sessionId, 'task-off')).sources();
  assert.match(so[0], /No window video/);
  assert.match(so[1], /Partial workspace coverage.*Window video is off in Settings/);
  console.log('PASS after restart: Studio Grid and pin show each task\'s own window lane with its gap; receipts match Stop');
} finally {
  await rig.close();
  manager.kill();
  await rm(ext, { recursive: true, force: true });
}
