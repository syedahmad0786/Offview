import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { startHeld } from './held-tabs.mjs';
import { workerURL } from './worker-url.mjs';
// a window filmed before is also asked for by the handle the synthetic helper reported for it
const asked = ({ target: { hwnd, ...target } }) => {
  assert.ok(hwnd === undefined || hwnd === '12345');
  return target;
};

function fixtureBridge(screenCommand) {
  const log = [];
  const shares = [];
  const prompts = [];
  chrome.tabs.onCreated.addListener(t => {
    if (/\/screen\/(app|share)\.html/.test(t.pendingUrl || t.url)) prompts.push(t.id);
  });
  const send = chrome.runtime.sendMessage;
  chrome.runtime.sendMessage = m => {
    if (m.share === 'state') return Promise.resolve({ armed: true, live: [] });
    if (m.share === 'start') { shares.push(m.sessionId); return Promise.resolve(true); }
    return send(m);
  };
  const listeners = new Set();
  const emit = message => { for (const fn of listeners) fn(message); };
  let frame;
  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (!m.fixture) return;
    if (m.shares) { reply(shares); return; }
    if (m.prompts) { reply(prompts); return; }
    if (m.lateGrant) {
      screenCommand({ cmd: 'screen.granted' }, { url: chrome.runtime.getURL('screen/share.html') }).then(reply);
      return true;
    }
    if (m.frame) frame = m.frame;
    if (m.closeApp) {
      const app = log.findLast(p => p.op === 'start' && p.target.kind === 'app');
      emit({ type: 'screen', v: 1, id: app.id, op: 'ended', reason: 'closed', endedAt: Date.now() });
    }
    reply(log);
  });
  chrome.runtime.connectNative = () => ({
    onDisconnect: { addListener() {} },
    onMessage: { addListener(fn) { listeners.add(fn); }, removeListener(fn) { listeners.delete(fn); } },
    disconnect() { listeners.clear(); },
    postMessage(m) {
      if (m.type === 'hello') queueMicrotask(() => emit({ type: 'hello', listening: true, v: 1, screenAvailable: true }));
      if (m.type !== 'screen') return;
      log.push(m);
      const reply = fields => emit({ type: 'screen', v: 1, id: m.id, ...fields });
      if (m.op === 'start') {
        const t = Date.now();
        if (m.target.name === 'Missing') return reply({ op: 'ended', reason: 'unavailable', endedAt: t });
        reply({ op: 'started', surface: 'window', hwnd: '12345', app: 'Synthetic' });
        const keyframe = (seq, ts) => reply({ op: 'frame', seq, ts, key: true, codec: 'avc1.42001f', w: 320, h: 180, part: 0, parts: 1, data: frame });
        keyframe(0, t);
        reply({ op: 'gap', startedAt: t + 100, reason: 'minimized' });
        reply({ op: 'resumed', startedAt: t + 350 });
        keyframe(1, t + 350);
      } else if (m.op === 'stop') reply({ op: 'ended', endedAt: m.endedAt, reason: 'stopped' });
    },
  });
}

const b = await mediaBrowser({ name: 'window-ingest', dumps: [], bridge: false, allowLoopback: true, patch: async ext => {
  const worker = join(ext, 'sw.js');
  await writeFile(worker, `(${fixtureBridge})(screenCommand);\n` + await readFile(worker, 'utf8'));
} });
const site = createServer((req, res) => res.end('<title>Window test</title>'));
try {
  const ctl = b.settings;
  const send = msg => ctl.evaluate(m => chrome.runtime.sendMessage(m), msg);
  const messages = () => send({ fixture: true });
  const switchVideo = () => ctl.evaluate(() => document.querySelector('label[for="window-video"]').click());
  await poll(async () => (await send({ cmd: 'screen.native' })).available, 'synthetic host');
  assert.equal((await send({ cmd: 'screen.native' })).enabled, false);
  await ctl.evaluate(async () => {
    const cv = new OffscreenCanvas(320, 180);
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#00dd00';
    ctx.fillRect(0, 0, cv.width, cv.height);
    let frame;
    const encoder = new VideoEncoder({ output(c) {
      const bytes = new Uint8Array(c.byteLength);
      c.copyTo(bytes);
      frame = btoa(String.fromCharCode(...bytes));
    }, error(e) { throw e; } });
    encoder.configure({ codec: 'avc1.42001f', width: cv.width, height: cv.height, bitrate: 500000, framerate: 10, avc: { format: 'annexb' } });
    const f = new VideoFrame(cv, { timestamp: 0 });
    encoder.encode(f, { keyFrame: true });
    f.close();
    await encoder.flush();
    encoder.close();
    await chrome.runtime.sendMessage({ fixture: true, frame });
  });
  const run = async (cmd, args = {}) => {
    const p = await b.ctx.page(pageUrl('agent.html?req=' + encodeURIComponent(JSON.stringify({ cmd, agent: 'aside', args: { ...args, sessionKey: 'native-screen' } }))));
    await poll(() => p.evaluate(() => document.body.dataset.state === 'ok'), cmd);
    return p.evaluate(() => JSON.parse(document.querySelector('#result').textContent).result);
  };
  await run('start');
  assert.deepEqual(await send({ fixture: true, shares: true }), []);
  assert.deepEqual((await send({ fixture: true, lateGrant: true })).sessions, []);
  await run('stop');
  assert.deepEqual(await messages(), []);
  await switchVideo();
  await poll(async () => (await send({ cmd: 'screen.native' })).enabled, 'window opt-in');
  const app = 'Calculator';
  for (const args of [{}, { screen: 'off' }, { screen: 'off', workspace: true }]) {
    const start = await run('start', args);
    assert.equal(start.screen, 'off');
    assert.equal(start.workspaceCoverage, args.workspace ? 'pages' : undefined);
    assert.deepEqual((await send({ fixture: true, lateGrant: true })).sessions, []);
    assert.equal((await run('takeover', { app, share: true })).sharing, 'off');
    assert.equal((await run('takeover', { app })).sharing, 'off');
    await run('stop');
    assert.deepEqual(await messages(), []);
    assert.deepEqual(await send({ fixture: true, shares: true }), []);
    assert.deepEqual(await send({ fixture: true, prompts: true }), []);
    assert.equal((await send({ cmd: 'screen.native' })).enabled, true);
  }
  console.log('PASS no native request, personal share or prompt for default, pages-only or partial workspace tasks, prior opt-in preserved');
  const { sessionId } = await run('start', { screen: 'window' });
  assert.equal((await run('takeover', { app })).sharing, 'native');
  await poll(async () => (await messages()).filter(m => m.op === 'ack').length === 4, 'frame ACKs');
  const receipt = (await run('status')).windowCapture;
  assert.deepEqual([receipt.frames, receipt.gaps, receipt.apps[0].frames, receipt.apps[0].gaps], [2, 1, 2, 1]);
  assert.equal(receipt.coverage, 'partial');
  assert.ok(receipt.lastFrameAt > receipt.firstFrameAt);
  const starts = (await messages()).filter(m => m.op === 'start');
  assert.deepEqual(starts.map(m => m.target.kind), ['aside', 'app']);
  assert.ok(starts.every(m => m.optIn === true && m.maxLong === 2880 && m.sessionId === sessionId));
  assert.equal(starts[1].target.name, app);
  await new Promise(r => setTimeout(r, 500));
  await run('takeover', { app, release: true });
  assert.equal((await send({ cmd: 'screen.native' })).active, 1);
  await switchVideo();
  await poll(async () => (await send({ cmd: 'screen.native' })).active === 0, 'revoke stops the other stream');
  const stops = (await messages()).filter(m => m.op === 'stop');
  assert.deepEqual(stops.map(m => m.id), starts.map(m => m.id).reverse());
  await run('stop');
  const lanes = (await send({ cmd: 'screen.list', sessionId })).lanes;
  assert.equal(lanes.length, 2);
  for (const lane of lanes) {
    assert.equal(lane.frames, 2);
    assert.equal(lane.state, 'ended');
    assert.equal(lane.gaps[0].to - lane.gaps[0].from, 250);
  }
  const pixels = await ctl.evaluate(async lane => {
    const { openScreenDB, getLane } = await import('./screen/store.js');
    const { ScreenLanePlayer } = await import('./screen/player.js');
    const db = await openScreenDB();
    const p = new ScreenLanePlayer({ db, sessionId: lane.sessionId, lane: await getLane(db, lane.sessionId, lane.laneId), root: document.body });
    await p.ready;
    const out = [];
    for (const offset of [20, 200, 380]) {
      p.show(lane.firstFrameAt + offset);
      while (!p.settled()) await new Promise(r => setTimeout(r, 10));
      out.push(p.drawnT == null ? 'gap' : p.ctx.getImageData(15, 15, 1, 1).data[1] > 190);
    }
    p.destroy();
    return out;
  }, lanes[0]);
  assert.deepEqual(pixels, [true, 'gap', true]);
  console.log('PASS synthetic native port: explicit consent, target mapping, Annex B decode, gap, resume and immediate revoke');

  const url = pageUrl('agent.html#background');
  const [front, caller] = await ctl.evaluate(async url => {
    const front = await chrome.windows.getCurrent();
    const caller = await chrome.windows.create({ url: 'about:blank', left: 260, top: 120, width: 820, height: 610 });
    await chrome.tabs.create({ url, windowId: caller.id, active: false });
    await chrome.windows.update(front.id, { focused: true });
    return [front.id, caller.id];
  }, url);
  const page = await b.ctx.target(url);
  const focused = () => ctl.evaluate(async () => (await chrome.windows.getLastFocused()).id);
  await poll(async () => await focused() === front && await page.evaluate(() => !!window.offview), 'background agent page');
  const bounds = id => ctl.evaluate(async id => {
    const { left, top, width, height } = await chrome.windows.get(id);
    return { left, top, width, height };
  }, id);
  const selected = id => ctl.evaluate(async windowId => (await chrome.tabs.query({ windowId, active: true }))[0].id, id);
  const selectNew = id => ctl.evaluate(async windowId => {
    const tab = await chrome.tabs.create({ windowId, active: false, url: 'about:blank' });
    return (await chrome.tabs.update(tab.id, { active: true })).id;
  }, id);
  assert.notDeepEqual(await bounds(front), await bounds(caller));
  const call = async (cmd, args) => {
    const res = await page.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, args]);
    assert.ok(res.ok, JSON.stringify(res.error));
    return res.result;
  };
  const request = { sessionKey: 'app-request' };
  const takeover = (app, release = false, share = false) => call('takeover', { ...request, app, release, share }).then(r => r.sharing);
  const prompts = () => ctl.evaluate(async () => (await chrome.tabs.query({})).filter(t =>
    (t.url || t.pendingUrl)?.startsWith(chrome.runtime.getURL('screen/app.html#'))).length);
  const before = [await selected(front), await selected(caller)];
  await call('start', { ...request, screen: 'app' });
  assert.equal(await takeover(app), 'unavailable');
  assert.deepEqual(await send({ fixture: true, shares: true }), []);
  assert.equal(await prompts(), 0);
  assert.equal(await takeover(app, false, true), 'requested');
  assert.equal(await takeover(app), 'already-requested');
  assert.equal(await prompts(), 1);
  assert.equal(await focused(), front);
  assert.deepEqual([await selected(front), await selected(caller)], before, 'asking to share must not select the prompt');
  assert.equal(await takeover(app, true), 'released');
  assert.equal(await prompts(), 0);
  await call('stop', request);
  console.log('PASS a single background sharing request leaves both windows undisturbed');
  await switchVideo();
  await poll(async () => (await send({ cmd: 'screen.native' })).enabled, 'window opt-in');
  const only = await call('start', { ...request, screen: 'app' });
  assert.equal(await takeover('Missing'), 'native');
  const appStop = await call('stop', request);
  assert.equal(appStop.windowCapture.state, 'off');
  assert.deepEqual(appStop.windowCapture.apps, []);
  assert.equal(appStop.windowCapture.coverage, 'missing');
  assert.match(appStop.windowCapture.message, /No app window frames/);
  assert.deepEqual((await messages()).filter(m => m.op === 'start' && m.sessionId === only.sessionId).map(m => m.target.kind), ['app']);
  console.log('PASS app only: native request is not a frame receipt; no browser, panel share or picker fallback');
  const retry = await call('start', { ...request, screen: 'window' });
  const active = async () => (await send({ cmd: 'screen.native' })).active;
  assert.equal(await takeover(app), 'native');
  assert.equal(await takeover(app), 'already-requested');
  assert.equal(await active(), 2);
  await send({ fixture: true, closeApp: true });
  await poll(async () => await active() === 1, 'closed app, browser still live');
  assert.equal(await takeover(app), 'native', 'a new takeover can capture the reopened app');
  assert.equal(await takeover('Missing'), 'native');
  await poll(async () => await active() === 1, 'unavailable app');
  assert.equal(await takeover('Missing'), 'native', 'a failed native start does not block retry');
  const targets = (await messages()).filter(m => m.op === 'start' && m.sessionId === retry.sessionId);
  assert.deepEqual(targets.map(m => m.target.name || m.target.kind), ['aside', app, app, 'Missing', 'Missing']);
  assert.equal(await focused(), front);
  assert.equal(await prompts(), 0);
  await call('stop', request);
  assert.equal(await active(), 0);
  console.log('PASS explicit app retry after closure and unavailable helper target, no duplicate live stream');
  async function background(args, expected, waits = false) {
    const start = await call('start', { ...args, screen: 'window' });
    assert.equal(start.recording, true);
    assert.deepEqual(start.scope.tabIds, []);
    assert.equal(start.scope.windowId, args.windowId ?? null);
    assert.equal(await focused(), front);
    const requests = (await messages()).filter(m => m.op === 'start' && m.sessionId === start.sessionId);
    assert.deepEqual(requests.map(asked), expected == null ? [] : [{ kind: 'aside', bounds: await bounds(expected) }]);
    if (expected == null && !waits) assert.equal(start.windowCapture.coverage, 'missing');
    // a minimized window is never requested without a position: its lane waits for the restore
    if (waits) assert.deepEqual([start.windowCapture.state, start.windowCapture.coverage, start.windowCapture.targetCode], ['waiting', 'partial', 'minimized']);
    if (expected != null) {
      const saved = async () => (await send({ cmd: 'screen.list', sessionId: start.sessionId })).lanes[0];
      const lane = await poll(saved, 'native browser lane');
      const first = await selected(expected);
      assert.equal(lane.foreground[0].tabId, first);
      if (expected === caller) {
        await selectNew(front);
        const next = await selectNew(caller);
        await poll(async () => (await saved()).foreground.at(-1).tabId === next, 'selected tab in the captured window');
        assert.deepEqual((await saved()).foreground.map(f => f.tabId), [first, next]);
        assert.equal(await focused(), front);
      }
    }
    await call('stop', args.sessionKey ? { sessionKey: args.sessionKey } : {});
    assert.equal((await send({ cmd: 'screen.native' })).active, 0);
  }
  await background({ sessionKey: 'background' }, caller);
  await background({}, caller);
  const noCaller = async (cmd, args) => {
    const res = await send({ cmd: 'agent', via: 'message', req: { v: 1, id: 'target', agent: 'aside', cmd, args } });
    assert.ok(res.ok, JSON.stringify(res.error));
    return res.result;
  };
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const open = windowId => ctl.evaluate(async opts => (await chrome.tabs.create(opts)).id,
    { windowId, active: true, url: `http://127.0.0.1:${site.address().port}/` });
  const foreground = await open(front);
  const first = await open(caller);
  const second = await open(caller);
  await poll(() => ctl.evaluate(async ids => (await Promise.all(ids.map(id => chrome.tabs.get(id))))
    .every(t => t.status === 'complete' && t.url.startsWith('http:')), [foreground, first, second]), 'task and foreground pages');
  await ctl.evaluate(id => chrome.windows.update(id, { focused: true }), front);
  await poll(async () => await focused() === front, 'unrelated foreground window');
  // Agents cannot name open tabs any more; the worker still holds a window video to the tabs a recording began with.
  const worker = await b.ctx.target(workerURL);
  const named = async (agent, { sessionKey, screen, ...args }) => {
    const callerTab = agent === call ? await ctl.evaluate(async windowId => (await chrome.tabs.query({ windowId })).find(t => t.url.includes('agent.html')), caller) : null;
    await startHeld(worker, { callerKey: sessionKey, via: agent === call ? 'page' : 'message', screen, ...args, ...(callerTab && { callerTab }) });
    return agent('status', sessionKey ? { sessionKey } : {});
  };
  let sopId;
  for (const key of [{ sessionKey: 'isolated' }, {}]) {
    const before = (await messages()).filter(m => m.op === 'start').length;
    const refused = await send({ cmd: 'agent', via: 'message', req: { v: 1, id: 'no-target', agent: 'aside', cmd: 'start', args: { ...key, scope: 'window' } } });
    assert.equal(refused.error.code, 'bad_request');
    assert.equal((await messages()).filter(m => m.op === 'start').length, before);
    assert.equal(await active(), 0);
    assert.equal(await focused(), front);
    assert.deepEqual([await selected(front), await selected(caller)], [foreground, second]);
    for (const [agent, scope, expected] of [
      [call, { tabIds: [foreground] }, null],
      [call, { tabIds: [foreground], windowId: front }, null],
      [call, { tabIds: [second, foreground] }, null],
      [call, { tabIds: [first] }, null],
      [call, { tabIds: [first, second], windowId: front }, null],
      [call, { tabIds: [first, second] }, caller],
      [call, { tabIds: [first, second], windowId: caller }, caller],
      [noCaller, { tabIds: [first, second], windowId: front }, null],
      [noCaller, { tabIds: [first, second] }, caller],
      [noCaller, { tabIds: [first] }, null],
      [noCaller, { tabIds: [second, foreground] }, null],
      [noCaller, {}, null],
      [call, { scope: 'window' }, caller],
      [noCaller, { scope: 'window', windowId: caller }, caller],
    ]) {
      const start = await (scope.tabIds ? named(agent, { ...key, ...scope, screen: 'window' }) : agent('start', { ...key, ...scope, screen: 'window' }));
      assert.deepEqual((await send({ fixture: true, lateGrant: true })).sessions, []);
      const requests = (await messages()).filter(m => m.op === 'start' && m.sessionId === start.sessionId);
      assert.deepEqual(requests.map(asked), expected == null ? [] : [{ kind: 'aside', bounds: await bounds(expected) }]);
      if (scope.tabIds) {
        assert.deepEqual(new Set(start.scope.tabIds), new Set(scope.tabIds));
        assert.equal(start.scope.windowId, null);
      }
      if (scope.tabIds && expected == null) {
        assert.equal(start.windowCapture.coverage, 'missing');
        assert.match(start.windowCapture.message, /match/);
        assert.match(start.windowCapture.action, /selected/);
        assert.deepEqual((await send({ cmd: 'screen.list', sessionId: start.sessionId })).lanes, []);
      }
      if (scope.scope === 'window') assert.equal(start.scope.windowId, caller);
      if (key.sessionKey && scope.tabIds && expected === caller) {
        sopId = start.sessionId;
        await poll(async () => (await send({ cmd: 'screen.list', sessionId: sopId })).lanes[0]?.frames === 2, 'SOP window frames');
      }
      const stopped = await agent('stop', key);
      if (scope.tabIds && expected == null) assert.equal(stopped.windowCapture.message, start.windowCapture.message);
      assert.equal(await active(), 0);
      assert.equal(await focused(), front);
      assert.deepEqual([await selected(front), await selected(caller)], [foreground, second]);
    }
  }
  console.log('PASS agent capture never guesses the foreground window from focus or an implicit membership rule');
  const peer = await ctl.evaluate(url => chrome.windows.create({ url, focused: false, width: 650, height: 540 }),
    `http://127.0.0.1:${site.address().port}/peer`);
  const peerKey = { sessionKey: 'named-peer' };
  const peerStart = await named(noCaller, { ...peerKey, screen: 'window', tabIds: [await selected(peer.id)] });
  const savedLane = async sessionId => (await send({ cmd: 'screen.list', sessionId })).lanes[0];
  const select = id => ctl.evaluate(id => chrome.tabs.update(id, { active: true }), id);
  let interrupted;
  for (const key of [{ sessionKey: 'named-switch' }, {}]) {
    const peers = key.sessionKey ? 1 : 0;
    const start = await named(call, { ...key, screen: 'window', tabIds: [first, second] });
    interrupted = start.sessionId;
    await poll(async () => (await savedLane(interrupted))?.frames === 2, 'both named tabs covered');
    assert.equal(await active(), peers + 1);
    await select(first);
    await poll(async () => (await savedLane(interrupted)).foreground.at(-1)?.tabId === first, 'approved selection');
    assert.equal(await active(), peers + 1);
    await selectNew(caller);
    await poll(async () => (await savedLane(interrupted)).state === 'ended', 'stop on unnamed selection');
    const lane = await savedLane(interrupted);
    assert.deepEqual(lane.foreground.map(f => f.tabId), [second, first]);
    assert.equal(lane.endReason, 'scope lost');
    assert.equal(lane.partial, true);
    assert.equal(await active(), peers);
    if (peers) assert.equal((await savedLane(peerStart.sessionId)).state, 'live');
    const status = await call('status', key);
    assert.ok(status.recording);
    assert.equal(status.windowCapture.coverage, 'partial');
    assert.match(status.windowCapture.message, /outside the named set/);
    await select(second);
    const marker = `still-recording-${interrupted}`;
    await ctl.evaluate(({ first, marker }) => chrome.scripting.executeScript({
      target: { tabId: first }, func: text => document.body.append(text), args: [marker],
    }), { first, marker });
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(await active(), peers);
    const stopped = await call('stop', key);
    assert.equal(stopped.windowCapture.message, status.windowCapture.message);
    const saved = await ctl.evaluate(async ({ id, marker }) => {
      const { openDB, loadSession } = await import('/db.js');
      const db = await openDB();
      try {
        const { chunks } = await loadSession(db, id);
        return { ids: [...new Set(chunks.map(c => c.tabId))], found: JSON.stringify(chunks).includes(marker) };
      } finally { db.close(); }
    }, { id: interrupted, marker });
    assert.deepEqual(new Set(saved.ids), new Set([first, second]));
    assert.ok(saved.found);
    assert.equal(await focused(), front);
    assert.equal((await messages()).filter(m => m.op === 'start' && m.sessionId === interrupted).length, 1);
    if (peers) await noCaller('stop', peerKey);
  }
  await ctl.evaluate(id => chrome.windows.remove(id), peer.id);
  assert.equal(await active(), 0);
  console.log('PASS named scope loss ends only that video, preserves both pages and does not rearm');
  assert.deepEqual(await send({ fixture: true, shares: true }), []);
  await background({ sessionKey: 'explicit', scope: 'window', windowId: front }, front);
  const missing = await page.evaluate(() => window.offview.call('start', { sessionKey: 'missing', scope: 'window', windowId: 999999999 }, 'aside'));
  assert.equal(missing.error.code, 'not_found');
  assert.equal(await active(), 0);
  assert.equal(await focused(), front);
  const popup = await ctl.evaluate(async () => (await chrome.windows.create({ type: 'popup', focused: false, url: 'about:blank' })).id);
  await background({ sessionKey: 'no-normal-window', scope: 'window', windowId: popup }, null);
  assert.equal((await send({ cmd: 'screen.native' })).failure, true);
  await ctl.evaluate(id => chrome.windows.remove(id), popup);
  await ctl.evaluate(id => chrome.windows.update(id, { state: 'minimized' }), caller);
  await poll(() => ctl.evaluate(async id => (await chrome.windows.get(id)).state === 'minimized', caller), 'minimized caller');
  await background({ sessionKey: 'minimized' }, null, true);
  assert.equal((await send({ cmd: 'screen.native' })).failure, true);
  console.log('PASS background agent window: keyed, unkeyed, explicit scope, missing, minimized with another window, no focus change or tab claims');
  const studio = await b.ctx.page(pageUrl(`viewer.html?session=${sopId}`));
  await poll(() => studio.evaluate(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs')), 'Studio');
  await studio.evaluate(() => document.querySelector('#export').click());
  await poll(() => studio.evaluate(() => !!document.querySelector('#insExport [data-kind=sop]')), 'SOP pane');
  await studio.evaluate(() => document.querySelector('#insExport [data-kind=sop]').click());
  assert.equal(await studio.evaluate(() => document.querySelector('#xdScreen').checked), false);
  await studio.evaluate(() => {
    const shots = document.querySelector('#insExport [data-opt=shots]');
    if (shots.checked) shots.click();
    document.querySelector('#insExport [data-go]').click();
  });
  const zip = await poll(() => b.ctx.downloads[0]?.file, 'SOP ZIP', 30000);
  const md = execFileSync('unzip', ['-p', zip, 'sop.md'], { encoding: 'utf8' });
  assert.match(md, /Window footage has gaps or ended early/);
  console.log('PASS the SOP ZIP reports the saved window gap even when screen inclusion is off');
  const reopened = await b.ctx.page(pageUrl(`viewer.html?session=${interrupted}`));
  await poll(() => reopened.evaluate(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs')), 'interrupted Studio');
  const warning = await reopened.evaluate(() => {
    document.querySelector('#accounting').click();
    return document.querySelector('#sourcesBody').textContent;
  });
  assert.match(warning, /Browser video stopped.*outside the named set/);
  if (process.env.ABX_SHOTS) {
    await mkdir(process.env.ABX_SHOTS, { recursive: true });
    const { data } = await reopened.cdp.send('Page.captureScreenshot');
    await writeFile(join(process.env.ABX_SHOTS, 'window-warning.png'), Buffer.from(data, 'base64'));
  }
  console.log('PASS reopened Studio explains the scope loss');
} finally {
  site.close();
  await b.close();
  await rm(b.dir, { recursive: true, force: true });
}
