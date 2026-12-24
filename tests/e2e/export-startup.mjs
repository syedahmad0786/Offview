import assert from 'node:assert/strict';
import { workerURL } from './worker-url.mjs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { HOUR, makeLongFixture } from '../../perf/long-fixture.mjs';
import { ffprobe, frontAfterInstall, lumaScan, root } from './export-lib.mjs';

const startupLimit = 20_000;
const fixture = makeLongFixture({ tabs: 10, hours: 2200 / HOUR, batchMs: 1000 });
const longFixture = makeLongFixture({ tabs: 10, hours: 200_000 / HOUR, batchMs: 1000 }); // holds the two minutes that are hidden while they render
const temp = await mkdtemp(path.join(os.tmpdir(), 'abx-export-startup-'));
const ext = path.join(temp, 'extension');
const popupFaults = { hidden: 'window-hidden', paint: 'window-paint-timeout', silent: 'window-load-timeout' };
let xvfb, manager;

async function startupDisplay() {
  if (process.platform !== 'linux') return process.env;
  xvfb = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  const [num] = await Promise.race([
    once(xvfb.stdout, 'data'),
    once(xvfb, 'exit').then(() => { throw new Error('Xvfb is required for native Studio window focus tests'); }),
  ]);
  const env = { ...process.env, DISPLAY: ':' + String(num).trim() };
  manager = spawn('openbox', [], { env, stdio: 'ignore' });
  await once(manager, 'spawn');
  await delay(350);
  return env;
}

async function stopDisplay(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

async function startNativeBrowser(profile, env) {
  const browser = spawn(chromium.executablePath(), [
    '--no-sandbox', '--no-first-run', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, 'about:blank',
  ], { env, stdio: 'ignore' });
  const exited = once(browser, 'exit');
  try {
    const port = await Promise.race([
      waitForValue('Chrome debugging port', async () =>
        (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0]),
      exited.then(() => { throw new Error('Headed Chrome exited at startup'); }),
    ]);
    return {
      endpoint: `http://127.0.0.1:${port}`,
      async close() { browser.kill(); await exited; },
    };
  } catch (error) {
    browser.kill();
    await exited.catch(() => {});
    throw error;
  }
}

async function rawCDP(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('Could not connect to the Studio Chrome target'));
  });
  let id = 0;
  const errors = [];
  socket.addEventListener('message', ({ data }) => {
    const { method, params } = JSON.parse(data);
    if (method === 'Runtime.exceptionThrown') errors.push(params.exceptionDetails.text);
  });
  return {
    errors,
    close: () => socket.close(),
    async send(method, params) {
      const message = { id: ++id, method, params };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => done(new Error(`Chrome did not respond to ${method}`)), 5000);
        const onMessage = ({ data }) => {
          const response = JSON.parse(data);
          if (response.id === message.id) done(response.error && new Error(response.error.message), response.result);
        };
        const done = (error, value) => {
          clearTimeout(timer);
          socket.removeEventListener('message', onMessage);
          if (error) reject(error);
          else resolve(value);
        };
        socket.addEventListener('message', onMessage);
        socket.send(JSON.stringify(message));
      });
    },
  };
}

async function rawEvaluate(cdp, expression) {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  assert.ok(!exceptionDetails, result.description);
  return result.value;
}

async function installStartupHooks() {
  const instrument = async () => {
    const framed = window !== window.top;
    const isViewer = !framed && location.pathname.endsWith('/viewer.html');
    const tab = await (framed ? window.top : window).chrome.tabs.getCurrent();
    const win = await chrome.windows.get(tab.windowId);
    const identity = { tabId: tab.id, windowId: win.id, type: win.type, framed };
    const { startupTest: test } = await chrome.storage.local.get('startupTest');
    const surface = !isViewer && !framed ? 'popup' : 'in-tab';
    const key = name => `startup:${name}:${test.run}:${tab.id}:${location.pathname}`;
    const report = (name, data) => chrome.storage.local.set({ [key(name)]: { ...identity, ...data } });
    let fault = surface === 'popup' ? test.popup : test.inline;
    if (surface === 'popup') {
      const old = await chrome.storage.local.get(null);
      if (test.once && Object.keys(old).some(k => k.startsWith(`startup:launch:${test.run}:`))) fault = null;
      await report('launch', { fault });
    }
    if (framed) await report('frame', { fault });

    if (isViewer && test.blockFocus) {
      for (const [api, id, property] of [[chrome.tabs, tab.id, 'active'], [chrome.windows, win.id, 'focused']]) {
        const update = api.update.bind(api);
        api.update = (target, changes, ...args) => {
          if (window.__startupAllowFocus || target !== id || !changes[property]) return update(target, changes, ...args);
          void report('blockedFocus', { property });
          return Promise.reject(new Error('Startup test denied Studio foregrounding'));
        };
      }
    }

    navigator.mediaDevices.getDisplayMedia = () => {
      void report('picker');
      return Promise.reject(new Error('Unexpected display capture during native export startup'));
    };
    if (fault === 'hidden' || fault === 'paint') {
      Object.defineProperty(HTMLCanvasElement.prototype, 'requestPaint', {
        configurable: true, get() { void report('blockedPaint'); return undefined; },
      });
      const getEntriesByName = performance.getEntriesByName.bind(performance);
      performance.getEntriesByName = (name, ...args) => name === 'first-contentful-paint' ? [] : getEntriesByName(name, ...args);
    }
    if (fault === 'hidden') {
      Object.defineProperties(document, {
        hidden: { configurable: true, value: true },
        visibilityState: { configurable: true, value: 'hidden' },
      });
      window.requestAnimationFrame = () => 0;
    }

    const renderer = CanvasRenderingContext2D.prototype;
    const draw = renderer.drawElementImage;
    const painted = new WeakSet();
    const visible = (element, view) => {
      if (!element?.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
      const r = element.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < view.innerHeight && r.left < view.innerWidth;
    };
    if (draw) renderer.drawElementImage = function (el, ...args) {
      if (fault === 'hidden' || fault === 'paint') throw new Error('Startup test denied native paint');
      const result = draw.call(this, el, ...args);
      const composition = el.closest?.('.xp');
      if (!composition || painted.has(el)) return result;
      painted.add(el);
      const frame = window.frameElement;
      const details = {
        visible: document.visibilityState === 'visible' && window.top.document.visibilityState === 'visible' &&
          visible(composition, window) && (!framed || (frame?.ownerDocument === window.top.document && visible(frame, window.top))),
        ...(test.background && { time: window.top.performance.now() }),
        screen: { left: screen.availLeft, top: screen.availTop, width: screen.availWidth, height: screen.availHeight },
      };
      void Promise.all([chrome.windows.get(win.id), chrome.tabs.get(tab.id)]).then(([win, tab]) => report('paint', {
        ...details, active: tab.active, state: win.state, focused: win.focused,
        left: win.left, top: win.top, width: win.width, height: win.height,
      })).catch(() => {}); // the runner will report a missing paint if the surface closed too early
      return result;
    };

    if (fault === 'silent' && !isViewer) return;
    await import(isViewer ? './viewer.js' : './export.js');
  };
  for (const name of ['viewer', 'export']) {
    const htmlPath = path.join(ext, `${name}.html`);
    const html = await readFile(htmlPath, 'utf8');
    const entry = `<script type="module" src="${name}.js"></script>`;
    assert.ok(html.includes(entry), `test bootstrap must control ${name}'s entry point`);
    await writeFile(htmlPath, html.replace(entry, '<script type="module" src="test-startup.js"></script>'));
  }
  await writeFile(path.join(ext, 'test-startup.js'), `await (${instrument})();`);
}

async function waitForValue(label, read, timeout = 5000) {
  const deadline = performance.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await delay(50);
  } while (performance.now() < deadline);
  throw new Error(`Missing ${label}`);
}

function reports(viewer, name, run) {
  return viewer.evaluate(async prefix => Object.entries(await chrome.storage.local.get(null))
    .filter(([key]) => key.startsWith(prefix)).map(([, entry]) => entry), `startup:${name}:${run}:`);
}

async function checkDiagnostic(viewer, after, type, fields) {
  await waitForValue(`${type} ${JSON.stringify(fields)}`, () => viewer.evaluate(async ({ after, type, fields }) => {
    const { entries } = await chrome.runtime.sendMessage({ cmd: 'diag.export' });
    return entries?.some(e => e.t >= after && e.type === type && Object.entries(fields).every(([k, v]) => e[k] === v));
  }, { after, type, fields }));
}

async function checkPopupPaint(viewer, run, attempt, viewerId) {
  const paint = await waitForValue(`paint for popup ${attempt.windowId}`, async () =>
    (await reports(viewer, 'paint', run)).find(p => p.windowId === attempt.windowId));
  assert.notEqual(paint.windowId, viewerId.windowId);
  assert.notEqual(paint.tabId, viewerId.tabId);
  assert.equal(paint.type, 'popup');
  assert.equal(paint.state, 'normal');
  assert.equal(paint.framed, false);
  assert.equal(paint.focused, true);
  assert.equal(paint.visible, true);
  const { left, top, width, height, screen } = paint;
  assert.ok(left >= screen.left - 8 && top >= screen.top - 8 &&
    left + width <= screen.left + screen.width + 8 && top + height <= screen.top + screen.height + 8,
    `export window must paint on screen: ${JSON.stringify(paint)}`);
}

async function checkInlinePaint(viewer, run, viewerId) {
  const paints = await reports(viewer, 'paint', run);
  assert.equal(paints.length, 1, `only the viewer tab should paint the export: ${JSON.stringify(paints)}`);
  const [paint] = paints;
  assert.equal(paint.windowId, viewerId.windowId);
  assert.equal(paint.tabId, viewerId.tabId);
  assert.equal(paint.type, 'normal');
  assert.equal(paint.active, true);
  assert.equal(paint.visible, true, JSON.stringify(paint));
  const frames = await reports(viewer, 'frame', run);
  assert.equal(frames.length, Number(paint.framed), 'the paint is in the viewer document or its same-tab export iframe');
  return paint;
}

async function clickBackgroundExport(cdp, viewerId, { fresh, minimized, blockFocus, emulateFocus }, downloadPath) {
  await cdp.send('Runtime.enable');
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
  const before = await rawEvaluate(cdp, `(${async ({ tabId, windowId, fresh, minimized }) => {
    if (!fresh) localStorage.setItem('abx.export.studio-tab', '1');
    const decoy = await chrome.tabs.create({ windowId, url: 'about:blank', active: true });
    if (minimized) await chrome.windows.update(windowId, { state: 'minimized' });
    const front = await chrome.windows.create({ type: 'normal', url: 'about:blank', focused: true });
    await chrome.windows.update(front.id, { focused: true });
    const readNative = async () => {
      const [studio, owner, [selected], focused] = await Promise.all([
        chrome.tabs.get(tabId), chrome.windows.get(windowId), chrome.tabs.query({ windowId, active: true }),
        chrome.windows.getLastFocused(),
      ]);
      return { active: studio.active, focused: owner.focused, state: owner.state, selected: selected.id, lastFocused: focused.id };
    };
    window.__startupWindows = [];
    window.__startupTabs = [];
    chrome.tabs.onCreated.addListener(({ id }) => window.__startupTabs.push(id));
    window.__startupForeground = {};
    chrome.tabs.onActivated.addListener(({ tabId: active }) => {
      if (active === tabId) window.__startupForeground.activation = performance.now();
    });
    chrome.windows.onFocusChanged.addListener(id => {
      if (id === windowId) window.__startupForeground.focus = performance.now();
    });
    document.addEventListener('click', event => {
      if (!event.target.closest('#insExport [data-go]')) return;
      window.__startupClick = { trusted: event.isTrusted, hidden: document.hidden, time: performance.now(), native: readNative() };
    }, { capture: true, once: true });
    const expected = { active: false, focused: false, state: minimized ? 'minimized' : 'normal', selected: decoy.id, lastFocused: front.id };
    let native;
    for (let i = 0; i < 40; i++) {
      native = await readNative();
      if (document.hidden && !document.hasFocus() && Object.keys(expected).every(key => native[key] === expected[key])) break;
      await new Promise(r => setTimeout(r, 25));
    }
    return { native, expected, hidden: document.hidden, focused: document.hasFocus() };
  }})(${JSON.stringify({ ...viewerId, fresh, minimized })})`);
  assert.deepEqual(before.native, before.expected, 'Chrome must select the decoy tab and focus the other window before export');
  assert.ok(before.hidden && !before.focused, `Studio must be hidden before dispatch: ${JSON.stringify(before)}`);
  if (emulateFocus) {
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    assert.ok(await rawEvaluate(cdp, '!document.hidden && document.hasFocus()'));
  }
  const center = await rawEvaluate(cdp, `(${() => {
    const bounds = document.querySelector('#insExport [data-go]').getBoundingClientRect();
    return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
  }})()`);
  const point = { ...center, button: 'left', clickCount: 1 };
  const after = Date.now();
  const started = performance.now();
  await cdp.send('Input.dispatchMouseEvent', { ...point, type: 'mousePressed' });
  await cdp.send('Input.dispatchMouseEvent', { ...point, type: 'mouseReleased' });
  const click = await rawEvaluate(cdp, `(${async () => {
    const click = window.__startupClick;
    if (click) return { ...click, native: await click.native };
  }})()`);
  assert.ok(click?.trusted, 'a trusted export click must reach the background Studio document');
  assert.equal(click.hidden, !emulateFocus, `Expected Studio visibility at click dispatch: ${JSON.stringify(click)}`);
  assert.deepEqual(click.native, before.expected, 'native Studio tab/window must still be backgrounded at click dispatch');
  const result = await waitForValue('export outcome', () => rawEvaluate(cdp, 'window.__abxLastExport'),
    120_000 - (performance.now() - started));
  return { after, result, elapsed: performance.now() - started, clickTime: click.time, before: before.expected };
}

// The person clicks Export in a visible Studio and, once the video is rendering in the Studio tab, switches to another
// tab and focuses another window (Studio hidden and covered).
async function hideWhileRendering(cdp, viewerId, downloadPath) {
  await cdp.send('Runtime.enable');
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath });
  await rawEvaluate(cdp, `(${async ({ tabId }) => {
    localStorage.setItem('abx.export.studio-tab', '1');
    window.__startupToasts = [];
    new MutationObserver((records) => {
      for (const r of records) for (const n of r.addedNodes) if (n.classList?.contains('toast')) window.__startupToasts.push(n.textContent);
    }).observe(document.getElementById('toasts'), { childList: true });
    window.__startupTabs = [];
    chrome.tabs.onCreated.addListener(({ id }) => window.__startupTabs.push(id));
    window.__startupForeground = {};
    chrome.tabs.onActivated.addListener(({ tabId: active }) => {
      if (active === tabId && window.__startupHidden) window.__startupForeground.activation = performance.now();
    });
    chrome.windows.onFocusChanged.addListener(async (id) => {
      if (window.__startupHidden && id === (await chrome.tabs.get(tabId)).windowId) window.__startupForeground.focus = performance.now();
    });
  }})(${JSON.stringify(viewerId)})`);
  const bounds = await rawEvaluate(cdp, `(() => { const r = document.querySelector('[data-go]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  const after = Date.now();
  await cdp.send('Input.dispatchMouseEvent', { ...bounds, button: 'left', clickCount: 1, type: 'mousePressed' });
  await cdp.send('Input.dispatchMouseEvent', { ...bounds, button: 'left', clickCount: 1, type: 'mouseReleased' });
  // rendering: the Studio-tab export is past its startup (its bar is gone) and has drawn frames
  await waitForValue('the Studio-tab export to render', () => rawEvaluate(cdp,
    `!!document.querySelector('.xstudio iframe') && !document.querySelector('.xbar') && !document.hidden && (window.__abx.exportHost?.attempt === 1)`), 30_000);
  await delay(1000);
  const before = await rawEvaluate(cdp, `(${async ({ windowId }) => {
    window.__startupHidden = true;
    const decoy = await chrome.tabs.create({ windowId, url: 'about:blank', active: true });
    const front = await chrome.windows.create({ type: 'normal', url: 'about:blank', focused: true });
    await chrome.windows.update(front.id, { focused: true });
    for (let i = 0; i < 40 && !document.hidden; i++) await new Promise(r => setTimeout(r, 25));
    window.__startupTabs = window.__startupTabs.filter(id => id !== decoy.id && !front.tabs.some(t => t.id === id));
    return { active: false, focused: false, state: 'normal', selected: decoy.id, lastFocused: front.id, hidden: document.hidden };
  }})(${JSON.stringify(viewerId)})`);
  assert.equal(before.hidden, true, 'Studio must be hidden while the video renders');
  delete before.hidden;
  const result = await waitForValue('export outcome', () => rawEvaluate(cdp, 'window.__abxLastExport'), 120_000);
  // the interruption is not a failure to the person: only the finished video's toast is shown
  const toasts = await waitForValue('the download toast', async () => {
    const list = await rawEvaluate(cdp, 'window.__startupToasts');
    return list.some(t => /download requested/.test(t)) && list;
  });
  assert.ok(!toasts.some(t => /failed|could not/i.test(t)), JSON.stringify(toasts));
  return { after, result, before };
}

async function checkCleanup(viewer, viewerId, attempts, url) {
  await waitForValue('all export popups to close', () => viewer.evaluate(async ids =>
    !(await chrome.windows.getAll()).some(w => ids.includes(w.id)), attempts.map(a => a.windowId)));
  const restored = await viewer.evaluate(async () => {
    const tab = await chrome.tabs.getCurrent();
    return {
      tabId: tab.id, windowId: tab.windowId, active: tab.active,
      visible: document.visibilityState === 'visible', exporting: window.__abx.exporting,
      host: !!window.__abx.exportHost, inline: !!document.querySelector('.xp, .xstudio, iframe[src*="export.html"]'),
    };
  });
  assert.deepEqual(restored, { ...viewerId, active: true, visible: true, exporting: false, host: false, inline: false });
  assert.equal(viewer.url(), url);
  assert.ok(!viewer.frames().some(frame => frame.url().startsWith(new URL('export.html', url).href)), 'no export frame can outlive the job');
  await viewer.locator('#play').click({ trial: true });
}

async function checkDownload(downloads, result) {
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.ok(result.bytes > 0, JSON.stringify(result));
  assert.equal(result.diag.restrict, 'dom-subtree');
  await waitForValue('video download', () => downloads.length);
  const file = await downloads[0].path();
  checkVideo(file);
  assert.equal(downloads.length, 1, 'exactly one video is downloaded per export');
}

function checkVideo(file) {
  assert.ok(ffprobe(file).nb_frames > 0, 'download has decodable video frames');
  assert.equal(lumaScan(file).blacks.length, 0, 'download contains no black frames');
}

async function checkNativeDownload(dir, result, restrict = 'dom-subtree') {
  assert.equal(result.status, 'done', JSON.stringify(result));
  assert.ok(result.bytes > 0, JSON.stringify(result));
  assert.equal(result.diag.restrict, restrict);
  const files = await waitForValue('native video download', async () => {
    const files = await readdir(dir);
    return files.length && !files.some(file => file.endsWith('.crdownload')) && files;
  });
  assert.equal(files.length, 1, 'exactly one video is downloaded');
  checkVideo(path.join(dir, files[0]));
}

try {
  await cp(process.env.ABX_EXT || path.join(root, 'extension'), ext, { recursive: true });
  await installStartupHooks();
  const errors = [];
  const cases = [
    { name: 'none' },
    { name: 'hidden-once', popup: 'hidden', once: true },
    ...Object.keys(popupFaults).map(popup => ({ name: `${popup}-always`, popup, repeat: true })),
    { name: 'both-fail', popup: 'silent', inline: 'paint' },
    { name: 'silent-both', popup: 'silent', inline: 'silent' },
    { name: 'remembered-background', background: true },
    { name: 'remembered-minimized', background: true, minimized: true },
    { name: 'remembered-background-blocked', background: true, blockFocus: true },
    { name: 'fresh-background-blocked', background: true, fresh: true, blockFocus: true },
    { name: 'background-visible-document', background: true, fresh: true, emulateFocus: true },
    { name: 'hidden-while-rendering', background: true, midRender: true },
  ];
  const selected = cases.filter(test => !process.env.ABX_STARTUP_CASE || test.name === process.env.ABX_STARTUP_CASE);
  assert.ok(selected.length, `unknown ABX_STARTUP_CASE=${process.env.ABX_STARTUP_CASE}`);
  const displayEnv = selected.some(test => test.background) ? await startupDisplay() : process.env;
  for (const test of selected) {
    let ctx, viewer, native, browser, cdp;
    const pages = [];
    const downloads = [];
    const pageErrors = [];
    const track = page => {
      pages.push(page);
      page.on('download', download => downloads.push(download));
      page.on('pageerror', error => pageErrors.push(error.message));
    };
    try {
      const profile = path.join(temp, test.name);
      if (test.background) {
        native = await startNativeBrowser(profile, displayEnv);
        browser = await chromium.connectOverCDP(native.endpoint, { noDefaults: true });
      }
      ctx = browser?.contexts()[0] || await chromium.launchPersistentContext(profile, {
        channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
        args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext, '--screen-info={0,0 1920x1080}'],
      });
      ctx.setDefaultTimeout(startupLimit);
      // Covers Studio's own renderers (Save as, no WebCodecs); background exports are tests/e2e/background-export.mjs.
      await ctx.addInitScript(() => { window.__abxExportInStudio = true; });
      await ctx.route(/^https?:/, route => route.abort());
      const isOffview = worker => worker.url() === workerURL;
      const worker = ctx.serviceWorkers().find(isOffview) || await ctx.waitForEvent('serviceworker', isOffview);
      const origin = new URL('/', worker.url()).href;
      const setup = await ctx.newPage();
      await setup.goto(origin + 'settings.html');
      const id = await setup.evaluate(async ({ dump, test }) => {
        await chrome.storage.local.set({ startupTest: { ...test, run: test.name } });
        const { openDB, importDump } = await import('/db.js');
        const db = await openDB();
        try { return await importDump(db, dump); } finally { db.close(); }
      }, { dump: test.midRender ? longFixture : fixture, test });
      await setup.close();

      const url = origin + 'viewer.html?session=' + encodeURIComponent(id);
      ctx.on('page', track);
      viewer = await ctx.newPage();
      await viewer.goto(url);
      await viewer.waitForFunction(() => window.__abx?.stage && window.__abx.model?.tabs.length === 10);
      if (!test.background) await frontAfterInstall(viewer); // behind the welcome tab Studio would export in the background, with no window at all
      const watchWindows = () => viewer.evaluate(async () => {
        window.__startupWindows = [];
        chrome.windows.onCreated.addListener(w => window.__startupWindows.push(w.id));
        const tab = await chrome.tabs.getCurrent();
        return { tabId: tab.id, windowId: tab.windowId };
      });
      const viewerId = await watchWindows();

      const prepare = async () => {
        await viewer.locator('#export').click();
        await viewer.locator('#insExport[data-open]').waitFor();
        await viewer.evaluate(() => { for (const s of document.querySelectorAll('#insExport [data-fold] > summary')) { if (s.parentElement.open) s.click(); s.click(); } });
        await viewer.locator('[data-layout="director"]').click();
        await viewer.locator('[data-length="walkthrough"]').click();
        assert.equal(await viewer.locator('[data-scene-tab]:checked').count(), 10, 'all ten acted-on tabs must be selected');
      };
      const begin = async () => {
        await prepare();
        const after = Date.now();
        const started = performance.now();
        await viewer.locator('[data-go]').click();
        return { after, started };
      };
      // The export must end, or draw its first frame, within timeout. A slow machine may then take longer to draw the rest,
      // as long as a new frame comes at least every ten seconds. A surface that must fail (inline) gets no such time.
      const waitResult = async (run, started, timeout, drawing = true) => {
        let status = [], frame = 0, until = started + timeout;
        while (performance.now() < until) {
          const last = await viewer.evaluate(() => window.__abxLastExport?.status && window.__abxLastExport);
          if (last) return last;
          status = await viewer.locator('.xbar-status').allTextContents();
          const now = Number(/frame (\d+) of/.exec(status.join(' '))?.[1] || 0);
          if (drawing && now > frame) { frame = now; until = Math.min(performance.now() + 10_000, started + 120_000); }
          await delay(50);
        }
        throw new Error(`${run}: did not settle; viewer=${JSON.stringify(status)}, attempts=${JSON.stringify(await reports(viewer, 'launch', run))}`);
      };
      if (test.background) {
        await prepare();
        if (test.midRender) {
          // two minutes of video, long enough to be hidden while it renders
          await viewer.evaluate(() => window.__abx.tl.setSelection({ from: window.__abx.model.start + 60_000, to: window.__abx.model.start + 180_000 }));
          await viewer.locator('#insExport [data-close]').click();
          await viewer.locator('#export').click();
          await viewer.locator('#insExport[data-open]').waitFor();
          await viewer.locator('[data-length="sel"]').click();
        }
        const targets = await fetch(`${native.endpoint}/json/list`).then(r => r.json());
        const downloadPath = path.join(temp, `${test.name}-downloads`);
        await mkdir(downloadPath);
        await browser.close(); // Playwright's attached session keeps inactive tabs visible.
        cdp = await rawCDP(targets.find(t => t.url === url).webSocketDebuggerUrl);
        const { after, result, before } = test.midRender ? await hideWhileRendering(cdp, viewerId, downloadPath)
          : await clickBackgroundExport(cdp, viewerId, test, downloadPath);
        // the person stays where they are: what they had selected and focused before is what they have after
        const now = await rawEvaluate(cdp, `(${async ({ tabId, windowId }) => {
          const [studio, owner, [selected], focused] = await Promise.all([
            chrome.tabs.get(tabId), chrome.windows.get(windowId), chrome.tabs.query({ windowId, active: true }),
            chrome.windows.getLastFocused(),
          ]);
          return { active: studio.active, focused: owner.focused, state: owner.state, selected: selected.id, lastFocused: focused.id };
        }})(${JSON.stringify(viewerId)})`);
        browser = await chromium.connectOverCDP(native.endpoint, { noDefaults: true });
        viewer = browser.contexts()[0].pages().find(page => page.url() === url);
        assert.deepEqual([...pageErrors, ...cdp.errors], [], JSON.stringify(result));
        assert.deepEqual(now, before, 'the export must not select Studio or focus, raise or restore a window');
        assert.deepEqual(await viewer.evaluate(() => window.__startupForeground), {}, 'Chrome never activated or focused Studio');
        assert.deepEqual(await reports(viewer, 'blockedFocus', test.name), [], 'the export never even asked to foreground Studio');
        assert.deepEqual(await viewer.evaluate(() => window.__startupTabs), [], 'export must not open another tab');
        assert.deepEqual(await reports(viewer, 'picker', test.name), [], 'Studio export must not request display capture');
        assert.equal(result.status, 'done', JSON.stringify(result));
        await checkDiagnostic(viewer, after, 'export.background_fallback', { reason: 'window-hidden', via: 'person', phase: test.midRender ? 'render' : 'startup' });
        await checkDiagnostic(viewer, after, 'export.launch_background', { surface: 'background' });
        assert.equal(result.diag.window, 'background', JSON.stringify(result.diag));
        await checkNativeDownload(downloadPath, result, 'dom-serialised');
        const attempts = await reports(viewer, 'launch', test.name);
        await waitForValue('all export popups to close', () => viewer.evaluate(async ids =>
          !(await chrome.windows.getAll()).some(w => ids.includes(w.id)), attempts.map(a => a.windowId)));
        assert.deepEqual(await viewer.evaluate(() => [window.__abx.exporting, !!window.__abx.exportHost,
          !!document.querySelector('.xstudio, .xbackground, iframe[src*="export.html"]')]), [false, false, false]);
        console.log(`${test.name}: Studio in the background ${test.midRender ? 'while rendering' : 'at the click'}; the video finished on the background renderer in ${result.ms} ms (${result.frames} frames), downloaded, and the person's tab and window were never changed`);
        continue;
      }
      const { after, started } = await begin();
      const result = await waitResult(test.name, started, test.inline ? startupLimit : 30_000, !test.inline);
      const elapsed = performance.now() - started;
      const attempts = await reports(viewer, 'launch', test.name);
      assert.ok(attempts.length, 'first export must exercise native popup startup');
      assert.ok(attempts.every(a => a.type === 'popup' && a.tabId !== viewerId.tabId && a.windowId !== viewerId.windowId));
      await checkDiagnostic(viewer, after, 'export.launch_attempt', { attempt: 1, via: 'chrome-windows-create' });
      const created = await viewer.evaluate(() => window.__startupWindows);
      assert.deepEqual([...created].sort(), attempts.map(a => a.windowId).sort(), 'every actual popup was instrumented');
      await checkCleanup(viewer, viewerId, attempts, url);
      assert.deepEqual(await reports(viewer, 'picker', test.name), [], 'native startup and its failure paths must not request display capture');
      assert.deepEqual(pageErrors, [], JSON.stringify(result));

      if (test.inline) {
        assert.ok(elapsed <= startupLimit, `${test.name}: startup exceeded ${startupLimit} ms`);
        assert.equal(result.status, 'failed', JSON.stringify(result));
        assert.equal(result.reason, popupFaults[test.inline]);
        assert.ok(!result.delivery && !result.bytes, JSON.stringify(result));
        const embedded = await reports(viewer, 'frame', test.name);
        const blocked = await reports(viewer, 'blockedPaint', test.name);
        assert.ok([...embedded, ...blocked].some(p => p.tabId === viewerId.tabId && p.windowId === viewerId.windowId),
          'the in-tab renderer must also be attempted before reporting failure');
        assert.equal(attempts.length, 1, 'a failed popup must not trigger another native window');
        assert.deepEqual(await reports(viewer, 'paint', test.name), [], 'neither unavailable surface may paint replay frames');
        await viewer.locator('.xbar').getByText(/video export failed/i).waitFor();
        await viewer.locator('.xbar').getByRole('button', { name: /retry/i }).waitFor();
        await checkDiagnostic(viewer, after, 'export.launch_fallback', { reason: popupFaults[test.popup], via: 'studio-tab' });
        await checkDiagnostic(viewer, after, 'export.failed', { reason: result.reason });
        assert.equal(downloads.length, 0, 'failed surfaces must never deliver video');
        console.log(`${test.name}: failed closed in ${result.ms} ms (${result.reason}), zero downloads or prompts`);
        continue;
      }
      await checkDownload(downloads, result);
      assert.equal(attempts.length, 1, 'export must not open a replacement native window');
      if (test.popup) {
        assert.ok(attempts.every(a => a.fault === test.popup), 'fault denied every actual popup');
        await checkInlinePaint(viewer, test.name, viewerId);
        await checkDiagnostic(viewer, after, 'export.launch_fallback', { reason: popupFaults[test.popup], via: 'studio-tab' });
        await checkDiagnostic(viewer, after, 'export.launch_painted', { surface: 'studio-tab' });
        await viewer.locator('.xbar').getByRole('button', { name: /retry/i }).waitFor({ state: 'hidden' });
        console.log(`${test.name}: ${attempts.length} denied popup(s), ${result.bytes} video bytes from viewer tab`);
      } else {
        await checkPopupPaint(viewer, test.name, attempts[0], viewerId);
        console.log(`${test.name}: ${attempts.length} popup(s), ${result.bytes} video bytes downloaded`);
      }

      if (test.repeat) {
        // Reuse the Chrome tab. Reload one case to check that bypassing popup startup survives navigation.
        const pageCount = pages.length;
        let windows = created;
        if (test.popup === 'hidden') {
          await viewer.reload();
          await viewer.waitForFunction(() => window.__abx?.stage);
          assert.deepEqual(await watchWindows(), viewerId);
          windows = [];
        }
        downloads.length = 0;
        await viewer.evaluate(async run => {
          const keys = Object.keys(await chrome.storage.local.get(null));
          await chrome.storage.local.remove(keys.filter(key => key.startsWith(`startup:paint:${run}:`) || key.startsWith(`startup:frame:${run}:`)));
        }, test.name);
        const again = await begin();
        const second = await waitResult(test.name, again.started, 30_000);
        await checkCleanup(viewer, viewerId, attempts, url);
        await checkDownload(downloads, second);
        await checkInlinePaint(viewer, test.name, viewerId);
        await checkDiagnostic(viewer, again.after, 'export.launch_attempt', { attempt: 1, via: 'studio-tab' });
        assert.equal(pages.length, pageCount, 'second export must not create a browser tab');
        assert.deepEqual(await viewer.evaluate(() => window.__startupWindows), windows, 'second export must not create a browser window');
        assert.deepEqual(await reports(viewer, 'picker', test.name), [], 'second export must not request display capture');
        assert.deepEqual(pageErrors, [], JSON.stringify(second));
        console.log(`${test.name}: second export stayed in-tab and downloaded exactly one video`);
      }
    } catch (error) {
      errors.push(error);
      console.error(`${test.name}:`, error.message);
    } finally {
      cdp?.close();
      if (native) {
        await browser?.close();
        await native.close();
      } else await ctx?.close();
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Export startup regression');
} finally {
  await stopDisplay(manager);
  await stopDisplay(xvfb);
  await rm(temp, { recursive: true, force: true, maxRetries: 5 });
}
