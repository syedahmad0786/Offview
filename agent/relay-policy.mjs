// What a client of the private address may do. A client works in web pages. Offview's own pages, worker and page recorder,
// other extensions, browser pages and local files are not there for it: they are left out of lists and events, and a
// command that would reach them is refused. The keeper does not pass through here; it uses the pipe itself.
import fs from 'node:fs';
import { EXTENSION_ID } from '../extension/agent/protocol.js';
import { safeFiles } from './safe-files.mjs';

const refuse = (message, code = -32000) => Object.assign(new Error(message), { code });
let library;
function libraryNames() {
  if (library) return library;
  try {
    const text = fs.readFileSync(new URL('../extension/lib/afr-capture.js', import.meta.url), 'utf8').slice(0, 200);
    library = new Set([...text.matchAll(/\bvar ([A-Za-z_$][\w$]*)=/g)].map(match => match[1]));
  } catch { library = new Set(); }
  return library;
}
const noTarget = () => refuse('No target with given id found', -32602);
const noContext = () => refuse('Cannot find context with specified id');

// Whole domains that act on a page. Anything not named here or in SOME, now or in a later Chrome, is refused.
const DOMAINS = new Set(['Accessibility', 'Ads', 'Animation', 'Audits', 'Autofill', 'BluetoothEmulation', 'CSS', 'CacheStorage', 'Console',
  'CrashReportContext', 'DOM', 'DOMSnapshot', 'DOMStorage', 'DeviceAccess', 'DeviceOrientation', 'DigitalCredentials', 'Emulation', 'FedCm',
  'Fetch', 'FileSystem', 'FindInPage', 'IO', 'IndexedDB', 'Input', 'Inspector', 'LayerTree', 'Log', 'Media', 'Memory', 'Network', 'Overlay',
  'Page', 'Performance', 'PerformanceTimeline', 'Preload', 'Profiler', 'Runtime', 'Schema', 'Security', 'SmartCardEmulation', 'Storage',
  'WebAudio', 'WebAuthn', 'WebMCP']);
const SOME = {
  Browser: ['addMockCamera', 'cancelDownload', 'getGlobalPrivacyControl', 'getHistogram', 'getHistograms', 'getVersion', 'getWindowBounds', 'getWindowForTarget',
    'grantPermissions', 'resetPermissions', 'setContentsSize', 'setDownloadBehavior', 'setGlobalPrivacyControl', 'setPermission', 'setWindowBounds'],
  Debugger: ['disable', 'enable', 'getScriptSource', 'getStackTrace', 'resume', 'setAsyncCallStackDepth', 'setSkipAllPauses'],
  DOMDebugger: ['getEventListeners'],
  HeapProfiler: ['collectGarbage', 'disable', 'enable', 'getSamplingProfile', 'startSampling', 'stopSampling'],
  SystemInfo: ['getFeatureState', 'getProcessInfo'],
  Target: ['activateTarget', 'attachToBrowserTarget', 'attachToTarget', 'autoAttachRelated', 'closeTarget', 'createBrowserContext', 'createTarget',
    'detachFromTarget', 'disposeBrowserContext', 'getBrowserContexts', 'getTargetInfo', 'getTargets', 'loadTarget', 'setAutoAttach', 'setDiscoverTargets'],
  Tracing: ['end', 'getCategories', 'recordClockSyncMarker', 'start'],
};
const WHY = {
  Browser: 'Offview owns the browser.',
  Debugger: 'Stopping scripts would also stop and open Offview\'s recorder in the page. Use Runtime.evaluate to look at the page.',
  DOMDebugger: 'Stopping scripts would also stop Offview\'s recorder in the page.',
  EventBreakpoints: 'Stopping scripts would also stop Offview\'s recorder in the page.',
  Extensions: 'It would change Offview or load another extension into the recorded browser.',
  HeapProfiler: 'A memory snapshot of the page also holds Offview\'s recorder and the person\'s privacy choices.',
  PWA: 'It installs apps on this computer and opens local files in them.',
  ServiceWorker: 'It controls every worker in the browser, Offview\'s included.',
  Target: 'It would hand out control of the browser past Offview. Use flat sessions.',
};

const PRIVATE = /^(?:view-source:|filesystem:|blob:)*(?:chrome|chrome-extension|chrome-untrusted|chrome-search|chrome-native|devtools|file|isolated-app):/i;
// The same clean-up a browser does before it reads an address.
const plain = value => value.replace(/[\t\n\r]/g, '').replace(/^[\0- ]+/, '');
const isPrivate = value => typeof value === 'string' && PRIVATE.test(plain(value));
const ADDRESS = /(?:ur[il]|origin|storageKey|scope)s?$/i;
const STORES = /^(?:Storage|IndexedDB|CacheStorage|DOMStorage|FileSystem)\./;
const OBJECT = /objectId$/i;

const NOT_WEB = new Set(['browser_ui', 'background_page']);

function pageAddress(value) {
  let url;
  try { url = new URL(value); } catch { throw refuse('Give a full address, such as https://example.com.', -32602); }
  const { protocol } = url;
  if (protocol === 'http:' || protocol === 'https:' || protocol === 'data:' || /^about:(?:blank|srcdoc)(?:[?#]|$)/i.test(url.href) ||
      /^blob:(?:https?:|null\/)/i.test(url.href)) return;
  throw refuse(`Offview does not open ${protocol} addresses for an agent. Use http, https, data, blob or about:blank.` +
    (protocol === 'file:' ? ' To work on a local page, serve its folder on http://127.0.0.1.' : ''));
}

function walk(value, visit, key = '') {
  if (Array.isArray(value)) for (const item of value) walk(item, visit, key);
  else if (value && typeof value === 'object') for (const [k, item] of Object.entries(value)) walk(item, visit, k);
  else visit(key, value);
}

function checkMethod(method, browser) {
  const [domain, name] = method.split('.');
  const known = Object.hasOwn(SOME, domain) ? SOME[domain].includes(name) : DOMAINS.has(domain);
  if (!known) throw refuse(`Offview does not pass on ${method}. ${Object.hasOwn(WHY, domain) ? WHY[domain] : 'It is not a page command Offview knows.'}`, -32601);
  if (browser && domain === 'Fetch') throw refuse('Offview does not pass on Fetch commands for the whole browser. Send them to a page.', -32601);
}

// The checks that need nothing but the command itself. Returns the params to send.
export function checkCommand(method, params, { browser, files }) {
  checkMethod(method, browser);
  if (params === null || typeof params !== 'object' || Array.isArray(params)) throw refuse('Invalid parameters', -32602);
  if (method.startsWith('CacheStorage.') && params.cacheId !== undefined && !/^https?:/i.test(String(params.cacheId).split('|')[0])) {
    throw refuse('Offview does not pass on commands for its own pages, other extensions, browser pages or local files.');
  }
  if (method === 'Page.navigate' || method === 'Target.createTarget' && params.url !== '') pageAddress(params.url);
  walk(params, (key, value) => {
    if (typeof value !== 'string' || !ADDRESS.test(key)) return;
    if (isPrivate(value) || STORES.test(method) && /(?:origin|storageKey)$/i.test(key) && !/^https?:/i.test(value)) {
      throw refuse('Offview does not pass on commands for its own pages, other extensions, browser pages or local files.');
    }
  });
  switch (method) {
    case 'Target.attachToTarget':
    case 'Target.setAutoAttach':
      if (params.flatten !== true && params.autoAttach !== false) throw refuse('Use flat sessions: set flatten to true.', -32602);
      break;
    case 'Target.createTarget':
      if (params.hidden) throw refuse('Offview does not open hidden tabs, because it could not record them.');
      break;
    case 'Target.createBrowserContext':
      if (params.originsWithUniversalNetworkAccess?.length) throw refuse('Offview does not turn off the protection between sites.');
      break;
    case 'Tracing.start':
      if (params.perfettoConfig || params.tracingBackend === 'system') throw refuse('Use traceConfig. Offview does not pass on a Perfetto configuration, because it can write files.');
      break;
    case 'Runtime.runScript':
      if (params.executionContextId !== undefined) throw refuse('Use Runtime.evaluate to run a script in a chosen context.');
      break;
    case 'Browser.setDownloadBehavior':
    case 'Page.setDownloadBehavior':
      if (params.downloadPath !== undefined) return { ...params, downloadPath: files().download(params.downloadPath, { named: params.behavior !== 'allowAndName' }) };
      break;
    case 'DOM.setFileInputFiles':
      if (params.files?.length) return { ...params, files: [params.files].flat().map(files().upload) };
      break;
    case 'Input.dispatchDragEvent':
      for (const item of params.data?.items ?? []) {
        const raw = String(item?.data ?? '').split('\n').map(line => line.replace(/^\s+/, ''));
        const urls = item?.mimeType === 'text/x-moz-url'
          ? raw.filter(line => /^[a-z][a-z0-9+.-]*:/i.test(line.replace(/[\u0000- ]/g, '')))
          : raw.filter(line => line && !line.startsWith('#'));
        for (const text of urls) {
          if (!(item?.mimeType === 'text/uri-list' || item?.mimeType === 'text/x-moz-url' || /^[a-z][a-z0-9+.-]*:/i.test(text))) continue;
          try { pageAddress(text); } catch { throw refuse('Offview does not drop addresses of its own pages, browser pages or local files.'); }
        }
      }
      if (params.data?.files?.length) return { ...params, data: { ...params.data, files: [params.data.files].flat().map(files().upload) } };
  }
  return params;
}

// Keeps track of what each client session may see. cut(sessionId) ends a client's session.
export function clientGuard(pipe, { cut, ...options }) {
  const hidden = new Set();
  const views = new Map();
  let safe, builtins;
  const files = () => safe ??= safeFiles(options);
  const inPage = view => !/worker|worklet/.test(view.type);

  function hide(targetId) {
    hidden.add(targetId);
    for (const [sessionId, view] of views) if (view.target === targetId) cut(sessionId, view);
  }
  function seen({ targetId, url, type, parentId }) {
    if (!hidden.has(targetId) && (isPrivate(url) || NOT_WEB.has(type) || hidden.has(parentId))) hide(targetId);
    return !hidden.has(targetId);
  }
  function open(sessionId, { targetId, type }, parent) {
    if (!views.has(sessionId)) views.set(sessionId, { target: targetId, type, parent, contexts: new Map(), own: new Set() });
  }

  async function target(targetId) {
    const { targetInfo } = await pipe.send('Target.getTargetInfo', { targetId }).catch(() => { throw noTarget(); });
    if (!seen(targetInfo)) throw noTarget();
    return targetInfo;
  }

  // A session of Offview's own on the same page, for the time of one question.
  async function aside(targetId, run) {
    const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
    try { return await run((method, params) => pipe.send(method, params, sessionId), sessionId); }
    finally { pipe.send('Target.detachFromTarget', { sessionId }).catch(() => {}); }
  }
  function lookUp(view) {
    return aside(view.target, async (send, sessionId) => {
      const found = { contexts: new Map(), own: new Set() };
      const listen = message => { if (message.sessionId === sessionId) contextEvent(found, message.method, message.params); };
      pipe.on('event', listen);
      try { await send('Runtime.enable', {}); } finally { pipe.off('event', listen); }
      return found;
    });
  }
  // The lasting name of a context the client may use. Numbers start again in a new page process, so a number alone
  // could come to mean Offview's recorder while the command is under way.
  async function context(view, id) {
    const from = view.contexts.has(id) || view.own.has(id) ? view : await lookUp(view);
    if (!from.contexts.has(id)) throw noContext();
    return from.contexts.get(id);
  }
  // A binding without a context is also set in Offview's recorder, where it could replace something the recorder uses.
  async function bindingName(view, name) {
    if (/^(?:chrome|browser|ABX|__abx.*|__offview.*|offview.*|afr.*)$/i.test(name) || libraryNames().has(name)) {
      throw refuse(`Choose another binding name than ${name}: it is already in use in the page.`);
    }
    builtins ??= aside(view.target, async send => {
      const { frameTree } = await send('Page.getFrameTree', {});
      const { executionContextId } = await send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'names' });
      const { result } = await send('Runtime.evaluate', { contextId: executionContextId, returnByValue: true,
        expression: '(() => { const all = []; for (let o = globalThis; o; o = Object.getPrototypeOf(o)) all.push(...Object.getOwnPropertyNames(o)); return all; })()' });
      return new Set(result.value);
    }).catch(error => { builtins = null; throw error; });
    if ((await builtins).has(name)) throw refuse(`Choose another binding name than ${name}: it is already in use in the page.`);
  }

  // Returns the params to send, or a promise for them when Chrome has to be asked first. Throws when refused.
  function check(method, given = {}, sessionId) {
    const view = views.get(sessionId);
    let params = checkCommand(method, given, { browser: !view, files });
    const asked = [];
    if (typeof params.targetId === 'string' && method !== 'Target.detachFromTarget') asked.push(target(params.targetId));
    // A new tab is 'other', without an address, until it shows its first page. Until then every command asks again.
    // Not this one: it only lets the target start, and a page of Offview's own that waits for it would never open.
    if (view?.type === 'other' && method !== 'Runtime.runIfWaitingForDebugger') asked.push(target(view.target).then(({ type }) => { view.type = type; }));
    if (view && (method === 'Runtime.disable' || method === 'Page.navigate' || method === 'Page.reload' || method === 'Page.navigateToHistoryEntry')) {
      view.contexts.clear();
      view.own.clear();
    }
    if (method === 'Debugger.getScriptSource' && view?.scripts?.has(params.scriptId)) throw noContext();
    if ((method === 'Target.closeTarget' || method === 'Page.close') && view) {
      asked.push(pipe.send('Target.getTargets').then(async ({ targetInfos }) => {
        const closing = method === 'Page.close' ? view.target : params.targetId;
        const left = targetInfos.filter(info => info.type === 'page' && info.targetId !== closing);
        if (left.length === 0) await pipe.send('Target.createTarget', { url: 'about:blank' });
      }).catch(() => {}));
    }
    if (view && inPage(view)) {
      if (!method.startsWith('Runtime.release')) walk(params, (key, value) => {
        if (typeof value !== 'string' || !OBJECT.test(key)) return;
        const number = Number(value.split('.').at(-2));
        if (view.own.has(number)) throw noContext();
        if (!view.contexts.has(number)) asked.push(context(view, number));
      });
      const key = method === 'Runtime.evaluate' ? 'contextId' : 'executionContextId';
      const id = method.startsWith('Runtime.') || method === 'DOM.resolveNode' ? params[key] : undefined;
      if (view.own.has(id)) throw noContext();
      if (id !== undefined && ['Runtime.evaluate', 'Runtime.callFunctionOn'].includes(method)) {
        const name = uniqueContextId => { params = { ...params, [key]: undefined, uniqueContextId }; };
        if (view.contexts.has(id)) name(view.contexts.get(id));
        else asked.push(context(view, id).then(name));
      } else if (id !== undefined && !view.contexts.has(id)) asked.push(context(view, id));
      if (method === 'Runtime.addBinding' && id === undefined) {
        if (params.executionContextName === 'Offview') throw noContext();
        if (params.executionContextName === undefined) asked.push(bindingName(view, String(params.name)));
      }
    }
    return asked.length ? Promise.all(asked).then(() => params) : params;
  }

  function contextEvent(view, method, params) {
    if (method === 'Runtime.executionContextCreated') {
      const { id, uniqueId, origin } = params.context;
      if (isPrivate(origin)) view.own.add(id);
      else view.contexts.set(id, uniqueId);
      return !view.own.has(id);
    }
    if ((method === 'Debugger.scriptParsed' || method === 'Debugger.scriptFailedToParse') && isPrivate(params?.url)) {
      (view.scripts ??= new Set()).add(params.scriptId);
      return false;
    }
    if (method === 'Runtime.executionContextsCleared') {
      view.contexts.clear();
      view.own.clear();
    }
    const id = params?.executionContextId ?? params?.exceptionDetails?.executionContextId;
    const shown = !view.own.has(id);
    if (method === 'Runtime.executionContextDestroyed') {
      view.contexts.delete(id);
      view.own.delete(id);
    }
    return shown;
  }

  // Whether a client may see this event. Those for the keeper (client: false) only tell what the browser's tabs show.
  function event({ method, params, sessionId }, client) {
    if (method === 'Tracing.dataCollected' && Array.isArray(params?.value)) {
      params.value = params.value.filter(item => !JSON.stringify(item).includes('chrome-extension://'));
      if (!params.value.length) return false;
    }
    if (!client) return void (params?.targetInfo && seen(params.targetInfo));
    if (params?.targetInfo) {
      if (!seen(params.targetInfo)) {
        if (method === 'Target.attachedToTarget') leave(params.sessionId, sessionId);
        return false;
      }
      if (method === 'Target.attachedToTarget') open(params.sessionId, params.targetInfo, sessionId);
      return true;
    }
    if (method === 'Target.targetDestroyed' || method === 'Target.targetCrashed') return !hidden.has(params.targetId);
    const view = views.get(sessionId);
    return !view || contextEvent(view, method, params);
  }
  // An unseen target that Chrome attached for a client. It may be waiting for a debugger before it starts.
  function leave(sessionId, parent) {
    pipe.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
    pipe.send('Target.detachFromTarget', { sessionId }, parent).catch(() => {});
  }

  function result(method, value) {
    if (method === 'Target.getTargets') {
      let grew = true;
      while (grew) {
        grew = false;
        for (const info of value.targetInfos) {
          if (hidden.has(info.targetId) || !(isPrivate(info.url) || NOT_WEB.has(info.type) || hidden.has(info.parentId))) continue;
          hide(info.targetId);
          grew = true;
        }
      }
      value.targetInfos = value.targetInfos.filter(info => !hidden.has(info.targetId));
    }
    return value;
  }
  return { check, event, result, hide, close: sessionId => views.delete(sessionId) };
}
