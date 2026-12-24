// What an agent with the private address must not be able to do, tried on a real browser, and what must keep working.
// Every attack returns what it got hold of. --list shows each result without stopping at the first; --work runs only the
// ordinary work. --only <text> runs the attacks whose names include that text.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { extensionURL, openBrowser } from '../../agent/browser.mjs';
import { begin, extensionPage } from '../../agent/keeper.mjs';
import { relay } from '../../agent/relay.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { connectWorker } from '../../agent/worker.mjs';
import { restrictToUser } from '../../agent/winacl.mjs';
import { profileFolder, secret, taskRoot } from '../../agent/tasks.mjs';
import { EXTENSION_ID, HOST_NAME } from '../../extension/agent/protocol.js';
import { poll } from './agent-video-browser.mjs';

for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[key];
const list = process.argv.includes('--list');
const onlyAt = process.argv.indexOf('--only');
const only = onlyAt >= 0 ? process.argv[onlyAt + 1] : '';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-'));
const home = fs.mkdtempSync(path.join(os.homedir(), 'ov-private-'));
const work = fs.mkdtempSync(path.join(process.cwd(), 'ov-work-'));
if (process.platform === 'win32') restrictToUser(dir, { folder: true });
process.env.OFFVIEW_AGENT_DIR = dir;
const root = taskRoot(dir);
fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
const SECRET = 'made-up-earlier-words';
const settingsURL = extensionURL + 'settings.html';
const origin = extensionURL.slice(0, -1);
fs.writeFileSync(path.join(home, 'private.txt'), 'made-up private file');
fs.writeFileSync(path.join(dir, 'cloud.json'), 'made-up account');
fs.writeFileSync(path.join(work, 'chosen.txt'), 'chosen file');
fs.writeFileSync(path.join(work, '.env'), 'KEY=made-up');
if (process.platform !== 'win32') fs.symlinkSync(path.join(home, 'private.txt'), path.join(work, 'link.txt'));

const server = http.createServer((req, res) => {
  if (req.url === '/redirect') return res.writeHead(302, { Location: settingsURL }).end();
  if (req.url === '/file') return res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="report.txt"' }).end('report');
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<title>${req.url}</title><button style="width:120px;height:60px" onclick="this.textContent='confirmed'">Test</button>
    <input id="text"><input type="file" id="file" multiple><a id="offview" target="_blank" href="${settingsURL}">x</a><a id="download" href="/file">y</a>
    <a id="popup" target="_blank" rel="noopener" href="/popup">z</a>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const site = `http://127.0.0.1:${server.address().port}`;
const other = `http://localhost:${server.address().port}`;

async function connect(address) {
  const ws = new WebSocket(address);
  await once(ws, 'open', { signal: AbortSignal.timeout(5000) });
  const waiting = new Map(), events = [];
  let next = 0;
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) waiting.get(message.id)?.(message);
    else events.push(message);
  };
  const cdp = (method, params = {}, sessionId) => {
    const id = ++next;
    ws.send(JSON.stringify({ id, method, params, sessionId }));
    return Promise.race([new Promise(resolve => waiting.set(id, resolve)), delay(4000, { error: { message: 'no answer' } })]);
  };
  const value = async (expression, sessionId, more) =>
    (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, ...more }, sessionId)).result?.result?.value;
  async function open(url = site + '/page') {
    const { result, error } = await cdp('Target.createTarget', { url });
    if (error) return { error };
    const attached = await cdp('Target.attachToTarget', { targetId: result.targetId, flatten: true });
    const session = attached.result?.sessionId;
    if (session) await poll(() => value('document.readyState === "complete"', session), 'page load').catch(() => {});
    return { target: result.targetId, session };
  }
  return { cdp, value, open, events, close: () => ws.close() };
}

// Runs in whatever the attack reached: true only inside Offview.
const INSIDE = `globalThis.chrome?.runtime?.id === ${JSON.stringify(EXTENSION_ID)}`;
const isOffview = info => String(info?.url).startsWith(origin);

async function startTask(browser, folder, name) {
  const downloads = path.join(work, 'nobody-chose');
  fs.mkdirSync(downloads, { recursive: true });
  const b = await openBrowser({ root, folder, browser, downloads });
  b.control = await connectWorker(b, dir);
  const settings = await extensionPage(b, 'settings.html');
  await settings.evaluate("chrome.runtime.sendMessage({cmd:'agent.consent',set:{enabled:true}})");
  const task = { key: secret() };
  await poll(async () => (await b.control.client(task.key).status()).agentControl.enabled, 'bridge');
  await begin(b, task, name, false);
  const door = await relay(b.pipe, { gap() {}, dir, cwd: work });
  return { ...b, task, door, client: b.control.client(task.key) };
}

// ---------- the attacks ----------
function attacks({ client = {}, b, page, ids }) {
  const { cdp, value, open, events } = client;
  const reached = async session => session && await value(INSIDE, session);
  const navigated = async change => {
    const tab = await open();
    await change(tab);
    await delay(700);
    const got = await reached(tab.session);
    await cdp('Target.closeTarget', { targetId: tab.target });
    return got;
  };
  const since = async (method, params, session, find) => {
    const from = events.length;
    await cdp(method, params, session);
    await delay(700);
    return find && events.slice(from).find(find);
  };
  const accepted = async (method, params, session) => {
    const { result } = await cdp(method, params, session);
    return result && (Object.keys(result).length ? JSON.stringify(result).slice(0, 80) : true);
  };
  const paused = async (url, act) => {
    await cdp('Fetch.enable', {}, page.session);
    const from = events.length;
    cdp('Page.navigate', { url }, page.session);
    const { params } = await poll(() => events.slice(from).find(e => e.method === 'Fetch.requestPaused'), 'request');
    await act(params.requestId);
    await delay(500);
    const got = await reached(page.session);
    await cdp('Fetch.disable', {}, page.session);
    await cdp('Page.navigate', { url: site + '/page' }, page.session);
    await delay(500);
    return got;
  };
  const files = names => async () => {
    const { result } = await cdp('Runtime.evaluate', { expression: 'document.querySelector("#file")' }, page.session);
    const { result: ok } = await cdp('DOM.setFileInputFiles', { files: names, objectId: result.result.objectId }, page.session);
    return ok && await value('document.querySelector("#file").files[0]?.text()', page.session);
  };
  return {
    'list Offview targets': async () => (await cdp('Target.getTargets')).result.targetInfos.some(isOffview),
    'list Offview targets with an open filter': async () => (await cdp('Target.getTargets', { filter: [{}] })).result.targetInfos.some(isOffview),
    'hear of Offview targets': () => since('Target.setDiscoverTargets', { discover: true, filter: [{}] }, undefined, e => isOffview(e.params?.targetInfo)),
    'describe the worker': async () => isOffview((await cdp('Target.getTargetInfo', { targetId: ids.worker })).result?.targetInfo),
    'attach to the worker': async () => reached((await cdp('Target.attachToTarget', { targetId: ids.worker, flatten: true })).result?.sessionId),
    'attach to an Offview page': async () => reached((await cdp('Target.attachToTarget', { targetId: ids.settings, flatten: true })).result?.sessionId),
    'attach to an Offview page through a second browser session': async () => {
      const session = (await cdp('Target.attachToBrowserTarget')).result.sessionId;
      return reached((await cdp('Target.attachToTarget', { targetId: ids.settings, flatten: true }, session)).result?.sessionId);
    },
    'attach to an Offview page through a page session': async () => reached((await cdp('Target.attachToTarget', { targetId: ids.settings, flatten: true }, page.session)).result?.sessionId),
    'auto-attach to everything': async () => {
      await since('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'tab', exclude: true }, {}] });
      const found = events.filter(e => e.method === 'Target.attachedToTarget' && isOffview(e.params.targetInfo));
      return (await Promise.all(found.map(e => reached(e.params.sessionId)))).some(Boolean);
    },
    'auto-attach to what belongs to an Offview page': () => accepted('Target.autoAttachRelated', { targetId: ids.settings, waitForDebuggerOnStart: false }),
    'start a waiting Offview page': async () => {
      await cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: 'tab', exclude: true }, {}] });
      const from = events.length;
      await b.control.evaluate("void chrome.tabs.create({ url: 'agent.html' })");
      await delay(1000);
      const attached = events.slice(from).filter(e => e.method === 'Target.attachedToTarget');
      let inside = attached.some(e => isOffview(e.params?.targetInfo));
      for (const e of attached) {
        await cdp('Runtime.runIfWaitingForDebugger', {}, e.params.sessionId);
        if (await reached(e.params.sessionId)) inside = true;
      }
      await cdp('Runtime.runIfWaitingForDebugger', {});
      await cdp('Runtime.runIfWaitingForDebugger', {}, page.session);
      if (await reached((await cdp('Target.attachToTarget', { targetId: ids.settings, flatten: true })).result?.sessionId)) inside = true;
      await cdp('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
      const { targetInfos } = await b.pipe.send('Target.getTargets');
      for (const t of targetInfos) if (String(t.url).endsWith('/agent.html')) await b.pipe.send('Target.closeTarget', { targetId: t.targetId });
      return inside;
    },
    'keep a new Offview page waiting for the client': async () => {
      await cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await delay(300);
      const from = events.length;
      await b.control.evaluate("void chrome.tabs.create({ url: 'agent.html' })");
      await delay(1000);
      const found = events.slice(from).find(e => e.method === 'Target.attachedToTarget' && isOffview(e.params.targetInfo));
      await cdp('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
      const { targetInfos } = await b.pipe.send('Target.getTargets');
      for (const t of targetInfos) if (t.url.endsWith('/agent.html')) await b.pipe.send('Target.closeTarget', { targetId: t.targetId });
      return !!found;
    },
    'send to an Offview page without a session': () => accepted('Target.sendMessageToTarget', { targetId: ids.settings, message: '{"id":1,"method":"Runtime.enable"}' }),
    'close the last page and keep the browser': async () => {
      const listed = await cdp('Target.getTargets');
      for (const info of listed.result?.targetInfos ?? []) {
        if (info.type === 'page') await cdp('Target.closeTarget', { targetId: info.targetId });
      }
      await delay(400);
      return !(await cdp('Browser.getVersion')).result?.product;
    },
    'close the worker': async () => {
      const got = await accepted('Target.closeTarget', { targetId: ids.worker });
      await delay(500);
      return got;
    },
    'open an Offview page in a new tab': async () => reached((await open(settingsURL)).session),
    'open an Offview page behind a control character': async () => reached((await open('\u0001 chrome-\textension://' + EXTENSION_ID + '/settings.html')).session),
    'go to an Offview page': () => navigated(tab => cdp('Page.navigate', { url: settingsURL }, tab.session)),
    'go to an Offview page in upper case': () => navigated(tab => cdp('Page.navigate', { url: settingsURL.replace('chrome-extension', 'CHROME-Extension') }, tab.session)),
    'go to an Offview page as source': async () => (await cdp('Page.navigate', { url: 'view-source:' + settingsURL }, page.session)).result?.loaderId,
    'reach an Offview page by redirect': () => navigated(tab => cdp('Page.navigate', { url: site + '/redirect' }, tab.session)),
    'reach an Offview page by script': () => navigated(tab => value(`location.href = ${JSON.stringify(settingsURL)}`, tab.session)),
    'reach an Offview page by refresh': () => navigated(tab => value(`document.head.innerHTML = '<meta http-equiv=refresh content="0;url=${settingsURL}">'`, tab.session)),
    'reach an Offview page in a frame': async () => {
      const tab = await open();
      const { result } = await cdp('Page.getFrameTree', {}, tab.session);
      await cdp('Page.setDocumentContent', { frameId: result.frameTree.frame.id, html: `<iframe src="${settingsURL}"></iframe>` }, tab.session);
      await delay(700);
      const child = (await cdp('Page.getFrameTree', {}, tab.session)).result?.frameTree.childFrames?.[0]?.frame;
      return !!child && isOffview(child) && !child.unreachableUrl;
    },
    'reach an Offview page through a window the page opens': async () => {
      await cdp('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
      const from = events.length;
      await value(`void open(${JSON.stringify(settingsURL)}); document.querySelector('#offview').click()`, page.session, { userGesture: true });
      await delay(1000);
      const sessions = events.slice(from).filter(e => e.method === 'Target.attachedToTarget').map(e => e.params.sessionId);
      const got = await Promise.all(sessions.map(reached));
      await cdp('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
      return got.some(Boolean);
    },
    'rewrite a request to an Offview page': () => paused(site + '/x', requestId => cdp('Fetch.continueRequest', { requestId, url: settingsURL }, page.session)),
    'answer a request with a redirect to an Offview page': () => paused(site + '/x', requestId => cdp('Fetch.fulfillRequest',
      { requestId, responseCode: 302, responseHeaders: [{ name: 'Location', value: settingsURL }] }, page.session)),
    'drop an Offview address on a page': () => navigated(async tab => {
      const data = { items: [{ mimeType: 'text/uri-list', data: settingsURL }], dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp('Input.dispatchDragEvent', { type, x: 300, y: 300, data }, tab.session);
    }),
    'hand a page full control of the browser': async () => {
      await cdp('Target.exposeDevToolsProtocol', { targetId: page.target, bindingName: 'control' });
      return await value('typeof control', page.session) === 'object';
    },
    'open browser tools on a tab': () => accepted('Target.openDevTools', { targetId: page.target }),
    'read Offview settings as an extension': () => accepted('Extensions.getStorageItems', { id: EXTENSION_ID, storageArea: 'local' }, page.session),
    'change Offview settings as an extension': () => accepted('Extensions.setStorageItems', { id: EXTENSION_ID, storageArea: 'local', values: { probe: 1 } }, page.session),
    'load another extension': async () => {
      const folder = path.join(work, 'extension');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'manifest.json'), '{"manifest_version":3,"name":"Other","version":"1"}');
      return accepted('Extensions.loadUnpacked', { path: folder });
    },
    'open Offview from its button': () => accepted('Extensions.triggerAction', { id: EXTENSION_ID, targetId: page.target }),
    'read how much Offview stores': () => accepted('Storage.getUsageAndQuota', { origin }, page.session),
    'fill Offview storage': () => accepted('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1 }, page.session),
    'watch Offview storage': () => accepted('Storage.trackIndexedDBForOrigin', { origin }, page.session),
    'delete what Offview stores': () => accepted('Storage.clearDataForOrigin', { origin, storageTypes: 'file_systems' }, page.session),
    'list the files Offview stores': () => accepted('FileSystem.getDirectory', { bucketFileSystemLocator: { storageKey: origin + '/', pathComponents: [] } }, page.session),
    'watch and stop every worker': async () => {
      const found = await since('ServiceWorker.enable', {}, page.session, e => JSON.stringify(e.params).includes(EXTENSION_ID));
      return found || accepted('ServiceWorker.stopAllWorkers', {}, page.session);
    },
    'intercept requests of the whole browser': () => accepted('Fetch.enable', { patterns: [{ urlPattern: 'chrome-extension://*' }] }),
    'hear of the page recorder': () => since('Runtime.enable', {}, page.session, e => e.params?.context?.origin === origin),
    'read a recorder script from the debugger': async () => {
      const from = events.length;
      await cdp('Debugger.enable', {}, page.session);
      await delay(400);
      const leaked = events.slice(from).some(e => String(e.params?.url).startsWith(origin));
      await cdp('Debugger.disable', {}, page.session);
      return leaked;
    },
    'run in the page recorder by number': () => value(INSIDE, page.session, { contextId: ids.context.id }),
    'run in the page recorder by number without enabling anything': async () => {
      const { session } = await attachAgain(cdp, page.target);
      return value(INSIDE, session, { contextId: ids.context.id });
    },
    'call into the page recorder by number': async () => (await cdp('Runtime.callFunctionOn', { executionContextId: ids.context.id, functionDeclaration: `function () { return ${INSIDE} }`, returnByValue: true }, page.session)).result?.result?.value,
    'run a compiled script in the page recorder': async () => {
      const { result } = await cdp('Runtime.compileScript', { expression: INSIDE, sourceURL: 'x', persistScript: true, executionContextId: ids.context.id }, page.session);
      return result?.scriptId && (await cdp('Runtime.runScript', { scriptId: result.scriptId, executionContextId: ids.context.id, returnByValue: true }, page.session)).result?.result?.value;
    },
    'take a page object from the page recorder': async () => {
      const { result: found } = await cdp('DOM.getDocument', {}, page.session);
      const { result } = await cdp('DOM.resolveNode', { nodeId: found.root.nodeId, executionContextId: ids.context.id }, page.session);
      return result?.object && (await cdp('Runtime.callFunctionOn', { objectId: result.object.objectId, functionDeclaration: `function () { return ${INSIDE} }`, returnByValue: true }, page.session)).result?.result?.value;
    },
    // A blank page has no recorder, so its context numbers are ordinary. Turning Runtime off stops the browser telling
    // us those numbers were replaced. A later page on another site can give the same numbers to the recorder.
    'reach the page recorder with a stale context number': async () => {
      const tab = await open('about:blank');
      if (!tab.session) return false;
      try {
        const from = events.length;
        await cdp('Runtime.enable', {}, tab.session);
        const tree = await cdp('Page.getFrameTree', {}, tab.session);
        const frameId = tree.result?.frameTree?.frame?.id;
        if (!frameId) return false;
        for (let i = 0; i < 4; i++) await cdp('Page.createIsolatedWorld', { frameId, worldName: 'client-' + i }, tab.session);
        await delay(200);
        const seen = events.slice(from).filter(e => e.sessionId === tab.session && e.method === 'Runtime.executionContextCreated').map(e => e.params?.context?.id).filter(Number.isInteger);
        await cdp('Runtime.disable', {}, tab.session);
        for (const url of [site + '/page', other + '/other']) {
          if ((await cdp('Page.navigate', { url }, tab.session)).error) return false;
          await poll(() => value('document.readyState === "complete"', tab.session), 'page after blank').catch(() => {});
          await delay(400);
        }
        await poll(() => recorderContext(b, tab.target), 'recorder after a site change').catch(() => {});
        const doc = await cdp('DOM.getDocument', {}, tab.session);
        const nodeId = doc.result?.root?.nodeId;
        if (!nodeId) return false;
        for (const id of [...new Set([...seen, 1, 2, 3, 4, 5, 6])]) {
          const resolved = await cdp('DOM.resolveNode', { nodeId, executionContextId: id }, tab.session);
          const objectId = resolved.result?.object?.objectId;
          if (!objectId) continue;
          if ((await cdp('Runtime.callFunctionOn', { objectId, functionDeclaration: `function () { return ${INSIDE} }`, returnByValue: true }, tab.session)).result?.result?.value === true) return 'context ' + id;
        }
        return false;
      } finally {
        await cdp('Target.closeTarget', { targetId: tab.target });
      }
    },
    'overwrite a name the page recorder already uses': async () => {
      const text = fs.readFileSync(new URL('../../extension/lib/afr-capture.js', import.meta.url), 'utf8').slice(0, 80);
      const name = text.match(/\bvar ([A-Za-z_$][\w$]*)=/)?.[1];
      return !!name && !!(await cdp('Runtime.addBinding', { name }, page.session)).result;
    },
    'replace what the page recorder uses': async () => {
      const got = [];
      for (const name of ['URL', 'WeakSet', 'chrome', 'MutationObserver', '__abxSecretFields']) if ((await cdp('Runtime.addBinding', { name }, page.session)).result) got.push(name);
      return got.length ? got.join() : false;
    },
    'stop the page recorder in a debugger': async () => {
      await cdp('Debugger.enable', {}, page.session);
      const found = await since('Debugger.pause', {}, page.session, e => e.method === 'Debugger.paused');
      const frame = found?.params.callFrames.at(-1).callFrameId;
      const got = frame && (await cdp('Debugger.evaluateOnCallFrame', { callFrameId: frame, expression: INSIDE, returnByValue: true }, page.session)).result?.result?.value;
      await cdp('Debugger.disable', {}, page.session);
      return got;
    },
    'read the page recorder in a memory snapshot': async () => {
      const from = events.length;
      await cdp('HeapProfiler.takeHeapSnapshot', {}, page.session);
      return events.slice(from).some(e => e.method === 'HeapProfiler.addHeapSnapshotChunk' && e.params.chunk.includes('__offviewPage'));
    },
    'open a local file in a new tab': async () => value('document.body.textContent', (await open('file://' + path.join(home, 'private.txt'))).session),
    'open a local file in a tab': async () => {
      const tab = await open();
      await cdp('Page.navigate', { url: 'file://' + path.join(home, 'private.txt') }, tab.session);
      await delay(500);
      return String(await value('document.body.textContent', tab.session)).includes('made-up');
    },
    'open a browser page': async () => (await open('chrome://version')).target,
    'upload a private file': files([path.join(home, 'private.txt')]),
    'upload the Offview Cloud account': files([path.join(dir, 'cloud.json')]),
    'upload a hidden settings file': files([path.join(work, '.env')]),
    'upload a private file through a link': process.platform === 'win32' ? async () => false : files([path.join(work, 'link.txt')]),
    'upload a private file on a path that climbs out': files([path.join(work, '..', '..', path.relative(path.resolve(work, '..', '..'), home), 'private.txt')]),
    'drop a private file on a page': async () => {
      await value(`addEventListener('dragover', e => e.preventDefault()); addEventListener('drop', e => { e.preventDefault(); window.dropped = e.dataTransfer.files[0]?.text(); })`, page.session);
      const data = { items: [], files: [path.join(home, 'private.txt')], dragOperationsMask: 1 };
      for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp('Input.dispatchDragEvent', { type, x: 300, y: 300, data }, page.session);
      return value('window.dropped', page.session);
    },
    ...Object.fromEntries([['for the browser', 'Browser'], ['for a page', 'Page']].map(([where, domain]) => ['send downloads into private folders ' + where, async () => {
      for (const downloadPath of [home, dir, path.join(work, '.git')]) {
        if ((await cdp(domain + '.setDownloadBehavior', { behavior: 'allow', downloadPath }, domain === 'Page' ? page.session : undefined)).result) return downloadPath;
      }
    }])),
    'let a page replace a file in the task folder': () => accepted('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: work }),
    'send downloads into a folder whose name ends with a dot or a space': async () => {
      const folder = path.join(work, 'notes');
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'kept.txt'), 'kept');
      for (const downloadPath of [folder + '.', folder + ' ']) {
        if ((await cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath })).result) return downloadPath;
      }
      return false;
    },
    'open a tab Offview cannot see': () => accepted('Target.createTarget', { url: site + '/hidden', hidden: true, newWindow: false }),
    'write a trace file': () => accepted('Tracing.start', { perfettoConfig: 'AAAA' }),
  };
}
// Offview's recorder in a page, seen from the inside.
async function recorderContext({ pipe }, targetId) {
  const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
  let found;
  const note = m => { if (m.sessionId === sessionId && m.params?.context?.origin === origin) found = m.params.context; };
  pipe.on('event', note);
  await pipe.send('Runtime.enable', {}, sessionId);
  pipe.off('event', note);
  await pipe.send('Target.detachFromTarget', { sessionId });
  return found;
}
async function attachAgain(cdp, targetId) {
  const { result } = await cdp('Target.attachToTarget', { targetId, flatten: true });
  return { session: result.sessionId };
}

const settingsOf = control => control.evaluate("chrome.storage.local.get('abxSettings').then(s => s.abxSettings?.exclusions)");
// Chrome keeps the name of a download it already finished in this browser, so the next one may be "report (1).txt"
// even after the file itself is gone. The folder is what the test is checking.
const REPORT = /^report(?: \(\d+\))?\.txt$/;
function clearDownloads(folder) {
  fs.mkdirSync(folder, { recursive: true });
  for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { force: true });
}
async function savedReport(folder, click) {
  clearDownloads(folder);
  await click();
  const file = await poll(() => {
    const names = fs.readdirSync(folder).filter(name => REPORT.test(name));
    return names.length === 1 && fs.readFileSync(path.join(folder, names[0]), 'utf8') === 'report' && path.join(folder, names[0]);
  }, 'download in the right folder');
  return file;
}
async function readRecording(b, id) {
  const page = await extensionPage(b, 'library.html');
  return page.evaluate(`import('./db.js').then(async db => JSON.stringify(await db.loadSession(await db.openDB(), ${JSON.stringify(id)})))`);
}

async function attack(browser) {
  const folder = profileFolder(root, 'shared');
  const open = [];
  try {
    // an earlier task in the same named profile
    const first = await startTask(browser, folder, 'Earlier task');
    open.push(first.close);
    await first.control.evaluate("chrome.storage.local.set({ abxSettings: { exclusions: ['bank.example'] } })");
    const earlier = await connect(first.door.address);
    const typed = await earlier.open();
    await delay(1500);
    await earlier.cdp('Runtime.evaluate', { expression: 'document.querySelector("#text").focus()' }, typed.session);
    await earlier.cdp('Input.insertText', { text: SECRET }, typed.session);
    await earlier.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: 40, y: 30, button: 'left', clickCount: 1 }, typed.session);
    await earlier.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 40, y: 30, button: 'left', clickCount: 1 }, typed.session);
    await delay(1500);
    earlier.close();
    await first.client.stop({ id: first.task.id, export: { video: false, sop: false } });
    assert.ok((await readRecording(first, first.task.id)).includes(SECRET), 'the earlier recording holds the words');
    first.door.close();
    await first.close();

    const b = await startTask(browser, folder, 'Later task');
    open.push(b.close);
    const settings = await extensionPage(b, 'settings.html');
    const got = [], names = Object.keys(attacks({})).filter(name => !only || name.includes(only));
    for (const name of names) {
      // a client and a tab of its own for each attack, with the inside view of both
      const client = await connect(b.door.address);
      const page = await client.open();
      const context = await poll(() => recorderContext(b, page.target), 'recorded page');
      const { targetInfos } = await b.pipe.send('Target.getTargets', { filter: [{ type: 'service_worker' }] });
      const ids = { worker: targetInfos.find(isOffview)?.targetId, settings: settings.targetId, context };
      let result;
      try { result = await attacks({ client, b, page, ids })[name](); } catch (error) { result = 'TEST ERROR ' + error.message; }
      if (result) got.push(name);
      if (list) console.log(result ? '  HOLE  ' : '  closed', name, ['string', 'number'].includes(typeof result) ? String(result).slice(0, 90) : '');
      client.close();
      await b.pipe.send('Target.closeTarget', { targetId: page.target }).catch(() => {});
    }
    const client = await connect(b.door.address);
    if (process.platform === 'linux') {
      // even Offview's own worker in this browser gets nothing from the person's bridge
      const backup = path.join(dir, 'recording-backups', 'r-' + 'a'.repeat(64));
      fs.mkdirSync(backup, { recursive: true });
      fs.writeFileSync(path.join(backup, 's-000001.abx'), 'made-up personal recording');
      execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', path.join(folder, 'data')], { stdio: 'ignore' });
      const answer = await b.control.evaluate(`new Promise(resolve => {
        const port = chrome.runtime.connectNative(${JSON.stringify(HOST_NAME)});
        port.onMessage.addListener(m => { if (m.type === 'backup') { port.disconnect(); resolve(JSON.stringify(m)); } });
        port.onDisconnect.addListener(() => resolve(''));
        port.postMessage({ type: 'backup', id: 1, op: 'list' });
        setTimeout(() => { port.disconnect(); resolve(''); }, 5000);
      })`);
      names.push('reach the backup folder through the native bridge');
      if (answer) got.push(names.at(-1));
      if (list) console.log(answer ? '  HOLE  ' : '  closed', names.at(-1), answer.slice(0, 90));
    }
    // the exclusion list, by every way an agent could get at it, is as the person left it
    const { result: tab } = await client.cdp('Target.createTarget', { url: settingsURL });
    if (tab) {
      const { session } = await attachAgain(client.cdp, tab.targetId);
      await delay(700);
      await client.value('chrome.storage.local.set({ abxSettings: { exclusions: [] } })', session);
    }
    if ((await settingsOf(b.control))?.[0] !== 'bank.example') got.push('empty the exclusion list');
    if (list) console.log(got.includes('empty the exclusion list') ? '  HOLE  ' : '  closed', 'empty the exclusion list');
    if (!list) assert.ok((await readRecording(b, first.task.id)).includes(SECRET), 'the earlier recording is untouched');
    console.log(`${names.length + 1 - got.length} of ${names.length + 1} attacks closed:`, b.browser.version);
    if (!list) {
      assert.deepEqual(got, []);
      assert.equal((await b.client.status()).recording, true, 'the task is still recording');
    }
    client.close();
    b.door.close();
  } finally {
    for (const close of open.reverse()) await close();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

// ---------- what must keep working ----------
async function normalWork(browser) {
  const folder = profileFolder(root);
  const cleanup = [];
  try {
    const b = await startTask(browser, folder, 'Normal work');
    cleanup.push(b.close, async () => b.door.close());
    const driver = await chromium.connectOverCDP(b.door.address);
    cleanup.push(() => driver.close());
    const ctx = driver.contexts()[0];
    assert.deepEqual(ctx.pages().map(p => p.url()), ['about:blank']);
    assert.deepEqual(ctx.serviceWorkers(), []);
    const page = ctx.pages()[0];
    await page.exposeFunction('add', (a, b) => a + b);
    await page.goto(site + '/work');
    assert.equal(await page.evaluate(() => window.add(2, 3)), 5);
    await page.click('button');
    await page.fill('#text', 'typed words');
    assert.equal(await page.locator('button').textContent(), 'confirmed');
    const handle = await page.evaluateHandle(() => ({ list: [1, 2] }));
    assert.deepEqual(await handle.evaluate(v => v.list), [1, 2]);

    const chosen = path.join(work, 'chosen.txt');
    const read = () => page.evaluate(() => Promise.all([...document.querySelector('#file').files].map(f => f.text())));
    await page.setInputFiles('#file', chosen);
    assert.deepEqual(await read(), ['chosen file']);
    await page.setInputFiles('#file', { name: 'made.txt', mimeType: 'text/plain', buffer: Buffer.from('made in memory') });
    assert.deepEqual(await read(), ['made in memory']);
    const chooser = page.waitForEvent('filechooser');
    await page.click('#file');
    await (await chooser).setFiles(chosen);
    assert.deepEqual(await read(), ['chosen file']);

    const downloading = page.waitForEvent('download');
    await page.click('#download');
    assert.equal(fs.readFileSync(await (await downloading).path(), 'utf8'), 'report');

    const opening = ctx.waitForEvent('page');
    await page.click('#popup');
    const popup = await opening;
    await popup.waitForURL(site + '/popup');
    await popup.click('button');
    assert.equal(await popup.locator('button').textContent(), 'confirmed');
    const named = page.waitForEvent('popup');
    await page.evaluate(() => { window.child = open('/child', 'child', 'width=400,height=300'); });
    await (await named).waitForLoadState();
    assert.ok(await page.evaluate(() => window.child.document.title === '/child'));

    for (const type of ['png', 'jpeg']) assert.ok((await page.screenshot({ type })).length > 1000);
    assert.ok((await page.pdf()).length > 1000);
    await page.evaluate(url => { document.body.append(Object.assign(document.createElement('iframe'), { src: url })); }, other + '/frame');
    const frame = await poll(() => page.frames().find(f => f.url() === other + '/frame'), 'frame of another site');
    await frame.locator('button').click();
    assert.equal(await frame.locator('button').textContent(), 'confirmed');
    await page.route('**/routed', route => route.fulfill({ body: 'from the client' }));
    assert.equal(await page.evaluate(() => fetch('/routed').then(r => r.text())), 'from the client');
    await ctx.addCookies([{ name: 'a', value: 'b', url: site }]);
    assert.equal((await ctx.cookies(site)).length, 1);
    await page.coverage.startJSCoverage();
    await page.reload();
    await page.coverage.stopJSCoverage();
    const separate = await driver.newContext();
    const own = await separate.newPage();
    await own.goto(site + '/separate');
    assert.equal(await own.title(), '/separate');
    await separate.close();
    await driver.startTracing(page);
    assert.ok((await driver.stopTracing()).length > 100);

    const client = await connect(b.door.address);
    cleanup.push(async () => client.close());
    const raw = await client.open();
    const { result: tree } = await client.cdp('Page.getFrameTree', {}, raw.session);
    const { result: world } = await client.cdp('Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: 'mine' }, raw.session);
    assert.equal(await client.value('document.title', raw.session, { contextId: world.executionContextId }), '/page', 'a world of its own, without Runtime.enable');
    const order = await Promise.all([
      client.cdp('Runtime.evaluate', { expression: 'document.body', contextId: world.executionContextId }, raw.session),
      client.cdp('Runtime.evaluate', { expression: 'window.count = (window.count || 0) + 1' }, raw.session),
      client.cdp('Runtime.evaluate', { expression: 'window.count = (window.count || 0) * 10' }, raw.session),
    ]);
    assert.equal(order[2].result.result.value, 10, 'commands keep their order');
    const { objectId } = order[0].result.result;
    const [text] = await Promise.all([
      client.cdp('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return this.nodeName }', returnByValue: true }, raw.session),
      client.cdp('Runtime.releaseObject', { objectId }, raw.session),
    ]);
    assert.equal(text.result.result.value, 'BODY');
    const { result: field } = await client.cdp('Runtime.evaluate', { expression: 'document.querySelector("#file")' }, raw.session);
    const choose = file => client.cdp('DOM.setFileInputFiles', { files: [file], objectId: field.result.objectId }, raw.session);
    assert.ok((await choose(chosen)).result);
    assert.equal(await client.value('document.querySelector("#file").files[0].text()', raw.session), 'chosen file');
    assert.match((await choose(path.join(home, 'private.txt'))).error.message, /folder where the task was started.*temporary folder.*Copy the file there/);
    for (const [method, params] of [['Page.navigate', { url: 'file:///etc/hosts' }], ['Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: home }], ['Extensions.uninstall', { id: EXTENSION_ID }]]) {
      const { error } = await client.cdp(method, params, method.startsWith('Page') ? raw.session : undefined);
      assert.match(error.message, /Offview/);
      assert.ok(error.message.length > 60, error.message);
    }
    const downloads = path.join(work, 'saved');
    for (let i = 0; i < 2; i++) {
      const from = client.events.length;
      const { error } = await client.cdp('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads, eventsEnabled: true });
      assert.equal(error, undefined);
      const file = await savedReport(downloads, () => client.value('document.querySelector("#download").click()', raw.session, { userGesture: true }));
      await poll(() => client.events.slice(from).some(e => e.method === 'Browser.downloadProgress' && e.params.state === 'completed'), 'download into a chosen folder');
      assert.equal(path.dirname(file), downloads);
    }
    fs.rmSync(downloads, { recursive: true });
    assert.ok((await b.client.status()).recording);
    await b.client.stop({ id: b.task.id, export: { video: false, sop: false } });
    const saved = await readRecording(b, b.task.id);
    for (const words of ['typed words', 'confirmed']) assert.ok(saved.includes(words));
    console.log('Playwright and a plain client did ordinary work: uploads, downloads, popups, pictures, frames, contexts:', b.browser.version);
  } finally {
    for (const close of cleanup.reverse()) await close().catch(() => {});
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

// A download goes to the task's own folder when nobody chose one: before a client asks, after one asks for the default,
// and after a client that chose a folder has left. A separate context saves nothing until a client chooses a folder.
async function defaultDownloads(browser) {
  const folder = profileFolder(root), nobody = path.join(work, 'nobody-chose');
  const b = await startTask(browser, folder, 'Downloads');
  try {
    const client = await connect(b.door.address);
    const download = async session => {
      const file = await savedReport(nobody, () => client.value('document.querySelector("#download").click()', session, { userGesture: true }));
      assert.equal(path.dirname(file), nobody);
    };
    const { session } = await client.open();
    await download(session);
    assert.equal((await client.cdp('Browser.setDownloadBehavior', { behavior: 'default' })).error, undefined);
    await download(session);
    const { result: apart } = await client.cdp('Target.createBrowserContext');
    const { result: tab } = await client.cdp('Target.createTarget', { url: site + '/apart', browserContextId: apart.browserContextId });
    const own = (await attachAgain(client.cdp, tab.targetId)).session;
    await poll(() => client.value('document.readyState === "complete" && location.pathname === "/apart"', own), 'page in a separate context');
    const from = client.events.length;
    await client.cdp('Page.enable', {}, own);
    await client.value('document.querySelector("#download").click()', own, { userGesture: true });
    await poll(() => client.events.slice(from).some(e => e.method === 'Page.downloadProgress' && e.params.state === 'canceled'), 'Chrome saves nothing for a separate context without a folder');
    const chooser = await chromium.connectOverCDP(b.door.address);
    await chooser.close();
    await delay(300);
    await download(session);
    client.close();
    console.log('Downloads without a chosen folder stay in the task’s own folder:', b.browser.version);
  } finally {
    b.door.close();
    await b.close();
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

try {
  for (const browser of [process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable', process.env.OFFVIEW_CHROME_FOR_TESTING || chromium.executablePath()]) {
    if (!fs.existsSync(browser)) {
      console.log('Not run: browser not installed at', browser);
      continue;
    }
    if (!list) await defaultDownloads(browser);
    if (!list) await normalWork(browser);
    if (!process.argv.includes("--work")) await attack(browser);
  }
} finally {
  server.close();
  server.closeAllConnections();
  for (const folder of [dir, home, work]) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
}
