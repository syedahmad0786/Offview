import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkCommand, clientGuard } from '../agent/relay-policy.mjs';
import { DebugPipe, relay } from '../agent/relay.mjs';
import { safeFiles } from '../agent/safe-files.mjs';
import { EXTENSION_ID } from '../extension/agent/protocol.js';

const own = 'chrome-extension://' + EXTENSION_ID;
const check = (method, params = {}, browser = false) => checkCommand(method, params, { browser, files: () => ({ upload: f => '/real' + f, download: f => '/real' + f }) });

test('commands Offview does not know, now or in a later browser, are refused with a reason', () => {
  for (const method of ['Extensions.uninstall', 'Browser.crash', 'Browser.executeBrowserCommand', 'Target.exposeDevToolsProtocol', 'Target.sendMessageToTarget', 'Debugger.pause', 'HeapProfiler.takeHeapSnapshot',
    'ServiceWorker.stopAllWorkers', 'PWA.launchFilesInApp', 'Tethering.bind', 'SystemInfo.getInfo', 'EventBreakpoints.setInstrumentationBreakpoint', 'NewDomain.anything', 'Target.somethingNew', 'constructor.name', '__proto__.x', 'page.navigate']) {
    assert.throws(() => check(method), e => e.code === -32601 && /^Offview does not pass on /.test(e.message) && e.message.length > 50, method);
  }
  assert.throws(() => check('Fetch.enable', {}, true), /Send them to a page/);
  assert.deepEqual(check('Fetch.enable', { patterns: [] }), { patterns: [] });
});

test('only web addresses open, however the address is written', () => {
  for (const url of ['https://example.com/a?b#c', 'http://127.0.0.1:1/', 'about:blank', 'about:blank#x', 'data:text/html,hi', 'blob:https://example.com/id', 'blob:null/id', ' https://example.com']) check('Page.navigate', { url });
  check('Target.createTarget', { url: '' });
  for (const url of [own + '/settings.html', ' ' + own + '/sw.js', 'CHROME-EXTENSION://' + EXTENSION_ID, 'chrome-\nextension://' + EXTENSION_ID, 'view-source:' + own, 'blob:' + own + '/id', 'filesystem:' + own + '/temporary/x',
    'file:///etc/hosts', 'FILE:/etc/hosts', 'chrome://version', 'about:version', 'devtools://devtools/bundled/inspector.html', 'javascript:1', 'example.com', undefined, {}]) {
    for (const method of ['Page.navigate', 'Target.createTarget']) assert.throws(() => check(method, { url }), /Offview does not open|full address/, method + ' ' + url);
  }
  assert.throws(() => check('Page.navigate', { url: 'file:///a.html' }), /serve its folder on http:\/\/127\.0\.0\.1/);
});

test('no command names Offview, another extension, a browser page or a local file, at any depth', () => {
  for (const [method, params] of [
    ['Storage.clearDataForOrigin', { origin: own, storageTypes: 'all' }], ['Storage.clearDataForStorageKey', { storageKey: own + '/' }], ['Storage.deleteStorageBucket', { bucket: { storageKey: own + '/', name: 'x' } }],
    ['Storage.clearDataForOrigin', { origin: '*', storageTypes: 'all' }], ['IndexedDB.requestData', { securityOrigin: own }], ['FileSystem.getDirectory', { bucketFileSystemLocator: { storageKey: own + '/' } }],
    ['DOMStorage.clear', { storageId: { storageKey: own + '/' } }], ['Fetch.continueRequest', { requestId: '1', url: own }], ['Network.loadNetworkResource', { url: 'file:///etc/hosts' }], ['Page.addCompilationCache', { url: own + '/content.js' }],
    ['Page.produceCompilationCache', { scripts: [{ url: own + '/content.js' }] }], ['Network.setCookies', { cookies: [{ url: own }] }], ['Network.getCookies', { urls: ['https://a.example', own] }],
  ]) assert.throws(() => check(method, params), /own pages, other extensions/, method);
  const text = { text: own + '/settings.html' };
  assert.equal(check('Input.insertText', text), text, 'typing an address is ordinary text');
  assert.throws(() => check('Input.dispatchDragEvent', { data: { items: [{ mimeType: 'text/uri-list', data: 'https://a.example\n' + own }] } }), /does not drop/);
  for (const data of ['about:version', 'about:inducebrowsercrashforrealz', 'view-source: ' + own]) {
    assert.throws(() => check('Input.dispatchDragEvent', { data: { items: [{ mimeType: 'text/uri-list', data }] } }), /does not drop/, data);
  }
  assert.equal(check('Input.dispatchDragEvent', { data: { items: [{ mimeType: 'text/uri-list', data: 'https://a.example' }] } }).data.items[0].data, 'https://a.example');
  assert.equal(check('Input.dispatchDragEvent', { data: { items: [{ mimeType: 'text/x-moz-url', data: 'https://a.example\nExample page' }] } }).data.items[0].data, 'https://a.example\nExample page');
  assert.throws(() => check('Input.dispatchDragEvent', { data: { items: [{ mimeType: 'text/x-moz-url', data: 'https://a.example\n#1 Result\nfile:///etc/passwd\nTitle' }] } }), /does not drop/);
  assert.throws(() => check('Input.dispatchDragEvent', { data: { items: [{ mimeType: 'text/x-moz-url', data: '\nfile:///etc/passwd\nhttps://a.example' }] } }), /does not drop/);
  assert.throws(() => check('Input.dispatchDragEvent', { data: { items: [{ mimeType: 'text/x-moz-url', data: '\u0001file:///etc/passwd\nTitle' }] } }), /does not drop/);
  assert.throws(() => check('Input.dispatchDragEvent', { data: { items: [{ mimeType: 'text/x-moz-url', data: 'fi\tle:///etc/passwd\nTitle' }] } }), /does not drop/);
  assert.equal(check('Input.dispatchDragEvent', { data: { items: [{ mimeType: 'text/x-moz-url', data: '\nhttps://a.example\nExample page' }] } }).data.items[0].data, '\nhttps://a.example\nExample page');
  assert.throws(() => check('CacheStorage.requestEntries', { cacheId: own + '/|pages' }), /own pages/);
  assert.equal(check('CacheStorage.requestEntries', { cacheId: 'https://a.example/|pages' }).cacheId, 'https://a.example/|pages');
});

test('hidden tabs, sessions that are not flat, file-writing traces and lifted site protection are refused; files are checked', () => {
  assert.throws(() => check('Target.createTarget', { url: 'about:blank', hidden: true }), /could not record/);
  assert.throws(() => check('Target.attachToTarget', { targetId: 'x' }), /flat/);
  assert.throws(() => check('Target.createBrowserContext', { originsWithUniversalNetworkAccess: ['https://a.example'] }), /protection between sites/);
  assert.throws(() => check('Tracing.start', { perfettoConfig: 'AA' }), /can write files/);
  assert.throws(() => check('Page.navigate', []), /Invalid parameters/);
  assert.deepEqual(check('DOM.setFileInputFiles', { files: ['/a', '/b'], nodeId: 1 }), { files: ['/real/a', '/real/b'], nodeId: 1 });
  assert.deepEqual(check('Input.dispatchDragEvent', { data: { items: [], files: ['/a'] } }).data.files, ['/real/a']);
  assert.equal(check('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: '/a' }).downloadPath, '/real/a');
});

test('files come from the task folder or the temporary folder, never by a link, a dot name or an Offview folder', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), 'ov-files-')));
  t.after(() => fs.rmSync(base, { recursive: true }));
  const home = path.join(base, 'home'), cwd = path.join(home, 'project'), dir = path.join(cwd, 'agent');
  for (const folder of [path.join(cwd, 'deep'), path.join(cwd, '.git'), dir, path.join(home, 'Offview exports'), path.join(home, 'Documents')]) fs.mkdirSync(folder, { recursive: true });
  const put = (...names) => { const file = path.join(...names); fs.writeFileSync(file, 'x'); return file; };
  const files = safeFiles({ cwd, dir, home, env: {} });
  const good = put(cwd, 'deep', 'a.txt'), other = put(home, 'Documents', 'b.txt');
  assert.equal(files.upload(good), good);
  assert.equal(files.upload(path.join(cwd, 'deep')), path.join(cwd, 'deep'), 'a whole folder');
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ov-')));
  t.after(() => fs.rmSync(temp, { recursive: true }));
  assert.equal(files.upload(put(temp, 'c.txt')), path.join(temp, 'c.txt'));
  for (const file of [other, put(cwd, '.env'), put(cwd, '.git', 'config'), put(dir, 'token'), put(home, 'Offview exports', 'd.mp4'), path.join(cwd, '..', 'Documents', 'b.txt'), 'deep/a.txt', cwd]) {
    assert.throws(() => files.upload(file), new RegExp('did not upload.*' + 'Copy the file there'), file);
  }
  assert.throws(() => files.upload(path.join(cwd, 'missing.txt')), /File not found/);
  if (process.platform !== 'win32') {
    fs.symlinkSync(other, path.join(cwd, 'link.txt'));
    fs.symlinkSync(path.join(home, 'Documents'), path.join(cwd, 'deep', 'folder'));
    for (const file of ['link.txt', 'deep/folder/b.txt', 'deep']) assert.throws(() => files.upload(path.join(cwd, file)), /did not upload/, file);
  }
  assert.throws(() => safeFiles({ cwd: home, dir, home, env: {} }).upload(good), e => /did not upload/.test(e.message) && !e.message.includes('task was started'), 'the home folder is not a task folder');

  const empty = path.join(cwd, 'downloads');
  assert.equal(files.download(empty), empty);
  put(fs.mkdirSync(empty, { recursive: true }) || empty, 'e.txt');
  assert.equal(files.download(empty), empty, 'a folder it already uses');
  assert.throws(() => files.download(temp), /could replace a file/, 'a named download does not overwrite a temporary folder that already has a file');
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-empty-'));
  t.after(() => fs.rmSync(fresh, { recursive: true, force: true }));
  assert.equal(files.download(fresh), fs.realpathSync(fresh), 'an empty temporary folder is allowed');
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-downloads-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
  fs.writeFileSync(path.join(scratch, 'already.txt'), 'x');
  const named = path.join(cwd, 'offview-downloads-notes');
  fs.mkdirSync(named);
  fs.writeFileSync(path.join(named, 'kept.txt'), 'kept');
  assert.throws(() => files.download(named), /could replace a file/, 'a similar name in the task folder is not the scratch folder');
  assert.equal(safeFiles({ cwd, dir, home, env: {}, downloads: scratch }).download(scratch), fs.realpathSync(scratch), 'the task scratch folder may already hold a download');
  assert.equal(files.download(cwd, { named: false }), cwd, 'files named by the browser replace nothing');
  assert.throws(() => files.download(cwd), /could replace a file/);
  fs.mkdirSync(path.join(cwd, 'notes'));
  fs.writeFileSync(path.join(cwd, 'notes', 'kept.txt'), 'kept');
  for (const folder of [path.join(cwd, 'notes') + '.', path.join(cwd, 'notes') + ' ']) {
    assert.throws(() => files.download(folder), /did not change the download folder/, folder);
    assert.throws(() => files.upload(folder), /did not upload/, folder);
  }
  for (const folder of [dir, path.join(cwd, '.git'), path.join(home, 'Documents'), 'downloads']) assert.throws(() => files.download(folder), /did not change the download folder/);
});

test('the account session temporary folder is allowed only when this process looked it up, and only while empty', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), 'ov-session-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const session = path.join(base, 'T'), home = path.join(base, 'home'), cwd = path.join(home, 'project'), dir = path.join(cwd, 'agent');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(session);
  const empty = path.join(session, 'playwright');
  fs.mkdirSync(empty);
  const files = safeFiles({ cwd, dir, home, env: {}, sessionTemp: session });
  assert.equal(files.download(empty), empty, 'an empty folder in the session temporary folder');
  fs.writeFileSync(path.join(empty, 'kept.txt'), 'kept');
  assert.throws(() => safeFiles({ cwd, dir, home, env: {}, sessionTemp: session }).download(empty), /could replace a file/);
  if (process.platform !== 'win32') {
    const outside = path.join(base, 'elsewhere');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(session, 'link'));
    assert.throws(() => files.download(path.join(session, 'link')), /did not change the download folder/, 'a link is resolved before the folder is trusted');
  }
  const named = path.join(session, 'named-by-client');
  fs.mkdirSync(named);
  assert.throws(() => safeFiles({ cwd, dir, home, env: {} }).download(named), /did not change the download folder/, 'a path is not a temporary folder only because a client names it');
});

test('a client sees no target or context of Offview, and loses a tab that turns into one', async () => {
  const pipe = new EventEmitter(), sent = [], cut = [];
  const targets = { web: { type: 'page', url: 'https://a.example' }, settings: { type: 'page', url: own + '/settings.html' } };
  pipe.send = async (method, params, session) => {
    sent.push([method, params, session]);
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: params.targetId, ...targets[params.targetId] } };
    if (method === 'Target.attachToTarget') return { sessionId: 'aside' };
    if (method === 'Runtime.enable') {
      for (const context of [{ id: 1, uniqueId: 'page', origin: 'https://a.example' }, { id: 2, uniqueId: 'recorder', origin: own }]) pipe.emit('event', { method: 'Runtime.executionContextCreated', params: { context }, sessionId: session });
    }
    return {};
  };
  const guard = clientGuard(pipe, { cut: id => { cut.push(id); guard.close(id); } });
  const attached = (sessionId, targetId) => ({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo: { targetId, ...targets[targetId] } }, sessionId: 'root' });
  assert.equal(guard.event(attached('s1', 'web'), true), true);
  assert.equal(guard.event(attached('s2', 'settings'), true), false);
  assert.deepEqual(sent.splice(0).map(([method, params, session]) => [method, params.sessionId || session]), [['Runtime.runIfWaitingForDebugger', 's2'], ['Target.detachFromTarget', 's2']], 'left running, and let go');
  await assert.rejects(guard.check('Target.attachToTarget', { targetId: 'settings', flatten: true }), /No target with given id found/);
  assert.deepEqual(guard.result('Target.getTargets', { targetInfos: Object.entries(targets).map(([targetId, t]) => ({ targetId, ...t })) }).targetInfos.map(t => t.targetId), ['web']);
  for (const params of [{ contextId: 2 }, { contextId: 7 }]) await assert.rejects(async () => guard.check('Runtime.evaluate', { expression: '1', ...params }, 's1'), /Cannot find context/);
  assert.equal((await guard.check('Runtime.evaluate', { expression: '1', contextId: 1 }, 's1')).uniqueContextId, 'page');
  await assert.rejects(async () => guard.check('Runtime.callFunctionOn', { functionDeclaration: 'f', objectId: '99.2.1' }, 's1'), /Cannot find context/);
  await assert.rejects(async () => guard.check('Runtime.callFunctionOn', { functionDeclaration: 'f', objectId: '99.1.1', arguments: [{ objectId: '99.2.1' }] }, 's1'), /Cannot find context/);
  const created = (id, origin) => guard.event({ method: 'Runtime.executionContextCreated', params: { context: { id, uniqueId: 'u' + id, origin } }, sessionId: 's1' }, true);
  assert.equal(created(4, 'https://a.example'), true);
  assert.equal(created(5, own), false);
  assert.equal(guard.event({ method: 'Runtime.consoleAPICalled', params: { executionContextId: 5 }, sessionId: 's1' }, true), false);
  assert.equal(guard.check('Runtime.evaluate', { expression: '1', contextId: 4 }, 's1').uniqueContextId, 'u4', 'no question to the browser');
  assert.throws(() => guard.check('Runtime.evaluate', { expression: '1', contextId: 5 }, 's1'), /Cannot find context/);
  guard.event({ method: 'Target.targetInfoChanged', params: { targetInfo: { targetId: 'web', type: 'page', url: own + '/viewer.html' } } }, false);
  assert.deepEqual(cut, ['s1']);
  assert.equal(guard.event({ method: 'Target.targetDestroyed', params: { targetId: 'web' }, sessionId: 'root' }, true), false);
  const child = { targetId: 'frame', type: 'iframe', url: 'about:blank', parentId: 'offscreen' };
  const parent = { targetId: 'offscreen', type: 'other', url: own + '/export-host.html' };
  assert.deepEqual(guard.result('Target.getTargets', { targetInfos: [child, parent] }).targetInfos, [], 'a child listed before its hidden parent is hidden too');
});

test('a context number from before Runtime was turned off is checked again', async () => {
  const pipe = new EventEmitter();
  pipe.send = async (method, params, session) => {
    if (method === 'Target.attachToTarget') return { sessionId: 'aside' };
    if (method === 'Runtime.enable') {
      pipe.emit('event', { method: 'Runtime.executionContextCreated', params: { context: { id: 2, uniqueId: 'recorder', origin: own } }, sessionId: session });
    }
    return {};
  };
  const guard = clientGuard(pipe, { cut() {} });
  assert.equal(guard.event({ method: 'Target.attachedToTarget', params: { sessionId: 's1', targetInfo: { targetId: 'web', type: 'page', url: 'https://a.example' } }, sessionId: 'root' }, true), true);
  guard.event({ method: 'Runtime.executionContextCreated', params: { context: { id: 2, uniqueId: 'old', origin: 'https://a.example' } }, sessionId: 's1' }, true);
  assert.equal(guard.check('Runtime.evaluate', { expression: '1', contextId: 2 }, 's1').uniqueContextId, 'old');
  guard.check('Runtime.disable', {}, 's1');
  await assert.rejects(guard.check('DOM.resolveNode', { nodeId: 1, executionContextId: 2 }, 's1'), /Cannot find context/);
  guard.event({ method: 'Runtime.executionContextCreated', params: { context: { id: 2, uniqueId: 'again', origin: 'https://a.example' } }, sessionId: 's1' }, true);
  guard.check('Page.navigate', { url: 'https://b.example' }, 's1');
  await assert.rejects(guard.check('DOM.resolveNode', { nodeId: 1, executionContextId: 2 }, 's1'), /Cannot find context/);
});

test('an oversized browser answer does not close the pipe', async () => {
  const child = new EventEmitter();
  const input = new PassThrough(), output = new PassThrough();
  child.stdio = [null, null, null, input, output];
  const written = [];
  input.on('data', data => written.push(data.toString()));
  const pipe = new DebugPipe(child, { limit: 64 });
  let closed = false;
  pipe.once('close', () => { closed = true; });
  const pending = pipe.request('Runtime.evaluate', { expression: '1' }, 's1', { owner: { name: 'client' } });
  const id = JSON.parse(written[0].replace(/\0$/, '')).id;
  output.write(Buffer.from(`{"id":${id},"result":{"value":"${'x'.repeat(80)}"}}}\0`));
  await assert.rejects(pending, /too large/);
  const next = pipe.request('Browser.getVersion');
  const nextId = JSON.parse(written.at(-1).replace(/\0$/, '')).id;
  output.write(Buffer.from(`{"id":${nextId},"result":{"product":"ok"}}\0`));
  assert.equal((await next).result.product, 'ok');
  assert.equal(closed, false);
  child.emit('exit');
});

test('a target that waits for its client to let it start is let go before anyone knows what it is', () => {
  const pipe = new EventEmitter(), asked = [];
  pipe.send = async method => { asked.push(method); return { targetInfo: { targetId: 'new', type: 'background_page', url: own + '/media.html' } }; };
  const guard = clientGuard(pipe, { cut() {} });
  guard.event({ method: 'Target.attachedToTarget', params: { sessionId: 's1', targetInfo: { targetId: 'new', type: 'other', url: '' }, waitingForDebugger: true }, sessionId: 'root' }, true);
  assert.deepEqual(guard.check('Runtime.runIfWaitingForDebugger', {}, 's1'), {}, 'at once, with no question a paused page of Offview would fail');
  assert.deepEqual(asked, []);
  return assert.rejects(guard.check('Runtime.evaluate', { expression: '1' }, 's1'), /No target with given id found/);
});

test('answers and events reach a client in the order Chrome sent them', async t => {
  const child = new EventEmitter();
  const input = new PassThrough(), output = new PassThrough();
  child.stdio = [null, null, null, input, output];
  const answer = (...messages) => output.write(messages.map(m => JSON.stringify(m) + '\0').join(''));
  const event = method => ({ method, params: {}, sessionId: 'root' });
  input.on('data', data => {
    for (const text of data.toString().split('\0').filter(Boolean)) {
      const { id, method } = JSON.parse(text);
      if (method === 'Target.attachToBrowserTarget') answer({ id, result: { sessionId: 'root' } });
      else if (method === 'Browser.getVersion') answer(event('Page.first'), { id, result: { product: 'x' }, sessionId: 'root' }, event('Page.second'));
      else answer({ id, result: {} });
    }
  });
  const server = await relay(new DebugPipe(child));
  t.after(() => { server.close(); child.emit('exit'); });
  const ws = new WebSocket(server.address);
  await once(ws, 'open');
  const got = [];
  const done = new Promise(resolve => { ws.onmessage = ({ data }) => { const m = JSON.parse(data); got.push(m.method || m.id); if (got.length === 3) resolve(); }; });
  ws.send(JSON.stringify({ id: 7, method: 'Browser.getVersion' }));
  await done;
  assert.deepEqual(got, ['Page.first', 7, 'Page.second']);
});
