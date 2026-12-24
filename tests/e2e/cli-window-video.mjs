import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { mediaBrowser } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';
import { helperFixture } from './window-helper-lib.mjs';

function withHelper(install) {
  const connect = chrome.runtime.connectNative;
  install();
  const helper = chrome.runtime.connectNative();
  chrome.runtime.connectNative = name => {
    const port = connect(name);
    port.onMessage.addListener(m => { if (m.type === 'hello') m.screenAvailable = true; });
    return {
      onDisconnect: port.onDisconnect,
      disconnect: () => port.disconnect(),
      onMessage: {
        addListener(fn) { port.onMessage.addListener(fn); helper.onMessage.addListener(fn); },
        removeListener(fn) { port.onMessage.removeListener(fn); helper.onMessage.removeListener(fn); },
      },
      postMessage(m) { (m.type === 'screen' ? helper : port).postMessage(m); },
    };
  };
}

const b = await mediaBrowser({ name: 'cli-window', dumps: [], allowLoopback: true, patch: async ext => {
  const file = join(ext, 'sw.js');
  await writeFile(file, `(${withHelper})(${helperFixture});\n` + await readFile(file, 'utf8'));
} });
const site = createServer((req, res) => res.end('<p>Task window</p>'));
try {
  const send = msg => b.settings.evaluate(m => chrome.runtime.sendMessage(m), msg);
  const fixture = opts => send({ fixture: true, ...opts });
  const green = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=green:s=320x180', '-frames:v', '1', '-c:v', 'libx264', '-profile:v', 'baseline', '-f', 'h264', '-']).toString('base64');
  await fixture({ frames: { green } });
  await poll(async () => (await send({ cmd: 'screen.native' })).available, 'synthetic helper');
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const page = await b.ctx.page(`http://127.0.0.1:${site.address().port}/`);
  await poll(() => page.evaluate(() => document.hasFocus()), 'selected task page');
  const task = await b.settings.evaluate(async () => chrome.windows.getCurrent({ populate: true }));
  const selected = task.tabs.find(t => t.active).id;
  const run = async (expected, args = [], key = []) => {
    const before = (await fixture({ clear: true })).log.length;
    const start = await b.cli('start', '--screen', 'window', ...args, ...key);
    assert.ok(start.sessionId, JSON.stringify(start));
    const receipt = await poll(async () => {
      const r = (await b.cli('status', ...key)).windowCapture;
      return (r?.reason || r?.frames) && r;
    }, 'capture receipt');
    const { streams, events, log } = await fixture();
    const requests = log.slice(before).filter(m => m.op === 'start');
    assert.deepEqual(events, []);
    if (expected === 'recorded') {
      assert.ok(receipt.frames > 0, JSON.stringify(receipt));
      assert.deepEqual(streams, [task.id]);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].target.kind, 'aside');
      assert.equal(requests[0].optIn, true);
    } else {
      assert.equal(receipt.reason, expected);
      assert.deepEqual(streams, []);
      if (expected === 'window') assert.match(receipt.action, /--window/);
      if (!args.length) assert.equal(requests.length, 0);
    }
    if (!args.length) assert.deepEqual(start.scope.tabIds, []);
    assert.equal((await b.cli('stop', ...key)).sessionId, start.sessionId);
    console.log('PASS', [...args, ...key].join(' ') || 'bare', expected);
  };
  await run('off');
  await send({ cmd: 'agent.consent', set: { windowVideo: true } });
  await run('recorded');
  await run('recorded', [], ['--session-key', 'single']);
  const other = ['--session-key', 'other'];
  assert.ok((await b.cli('start', ...other)).sessionId);
  assert.equal((await b.cli('start', '--screen', 'window')).error.code, 'bad_request');
  await run('window', [], ['--session-key', 'separate']);
  assert.ok((await b.cli('stop', ...other)).sessionId);
  const front = await b.settings.evaluate(() => chrome.windows.create({ url: 'about:blank', left: 180, top: 120, width: 820, height: 610 }));
  await poll(() => b.settings.evaluate(async id => (await chrome.windows.getLastFocused()).id === id, front.id), 'unrelated foreground');
  await run('window');
  await run('recorded', ['--window', task.id]);
  assert.equal((await b.cli('start', '--screen', 'window', '--tabs', selected)).error.code, 'not_yours');
  const { left, top, width, height } = task;
  await b.settings.evaluate(({ id, bounds }) => chrome.windows.update(id, bounds), { id: front.id, bounds: { left, top, width, height } });
  await run('window', ['--window', task.id]);
  assert.equal(await b.settings.evaluate(async () => (await chrome.windows.getLastFocused()).id), front.id);
} finally {
  site.close();
  await b.close();
  await rm(b.dir, { recursive: true, force: true });
}
