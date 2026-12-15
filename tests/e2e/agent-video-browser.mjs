import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

export async function poll(fn, label, ms = 10000) {
  const until = Date.now() + ms;
  let error;
  while (Date.now() < until) {
    try {
      const r = await fn();
      if (r) return r;
    } catch (e) { error = e; }
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}`, { cause: error });
}

async function devtools(url) {
  const socket = new WebSocket(url);
  await once(socket, 'open');
  const waiters = new Map();
  const listeners = new Map();
  let serial = 0;
  socket.addEventListener('message', ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id != null) {
      const p = waiters.get(msg.id);
      waiters.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error.message));
      else p?.resolve(msg.result);
    } else listeners.get(msg.method)?.(msg.params);
  });
  socket.addEventListener('close', () => {
    for (const p of waiters.values()) p.reject(new Error('Chromium disconnected'));
    waiters.clear();
  });
  return {
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) return reject(new Error('Chromium disconnected'));
        const id = ++serial;
        waiters.set(id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
      });
    },
    on(method, listener) { listeners.set(method, listener); },
    close() { socket.close(); },
  };
}

async function nativeDisplay() {
  if (process.platform !== 'linux') return { env: process.env, close: async () => {} };
  const xvfb = spawn('Xvfb', ['-displayfd', '1', '-screen', '0', '1920x1080x24', '-nolisten', 'tcp'],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  let manager;
  const close = async () => {
    for (const child of [manager, xvfb]) {
      if (!child?.pid || child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  };
  try {
    const [num] = await Promise.race([
      once(xvfb.stdout, 'data'),
      once(xvfb, 'exit').then(() => { throw new Error('Xvfb is required for native Studio focus tests'); }),
    ]);
    const env = { ...process.env, DISPLAY: ':' + String(num).trim() };
    manager = spawn('openbox', [], { env, stdio: 'ignore' });
    await once(manager, 'spawn');
    await delay(350);
    return { env, close };
  } catch (e) { await close(); throw e; }
}

// hosts: names that resolve to this computer (127.0.0.1), for a page served here under a host name
export async function nativeBrowser(profile, extension, dir, { allowCoveredPaint = false, allowLoopback = false, darkMode = false, hosts = [] } = {}) {
  const display = await nativeDisplay();
  const child = spawn(chromium.executablePath(), [
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-sandbox', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
    `--host-resolver-rules=${hosts.map((h) => `MAP ${h} 127.0.0.1, `).join('')}MAP * ~NOTFOUND${allowLoopback || hosts.length ? ', EXCLUDE 127.0.0.1' : ''}`,
    ...(allowCoveredPaint ? ['--disable-backgrounding-occluded-windows'] : []),
    ...(darkMode ? ['--force-dark-mode'] : []),
    '--disable-sync', '--password-store=basic', '--use-mock-keychain', '--window-size=1280,900',
    '--disable-extensions-except=' + extension, '--load-extension=' + extension, 'about:blank',
  ], { stdio: 'ignore', env: display.env });
  const closed = once(child, 'exit');
  closed.catch(() => {});
  const sessions = new Set();
  let browser;
  const close = async () => {
    if (browser) await browser.send('Browser.close').catch(() => {});
    for (const cdp of sessions) cdp.close();
    if (!browser && child.exitCode === null && child.signalCode === null) child.kill();
    try { await closed; } finally { await display.close(); }
  };
  try {
    const [port, wsPath] = (await poll(() => readFile(path.join(profile, 'DevToolsActivePort'), 'utf8'), 'Chromium DevTools')).split('\n');
    const host = `127.0.0.1:${port}`;
    browser = await devtools(`ws://${host}${wsPath}`);
    sessions.add(browser);
    const pending = new Map();
    const downloads = [], downloadStarts = [], pageTargets = new Map();
    browser.on('Browser.downloadWillBegin', d => {
      pending.set(d.guid, d);
      downloadStarts.push(d);
    });
    browser.on('Browser.downloadProgress', d => {
      if (d.state !== 'completed') return;
      const entry = pending.get(d.guid);
      pending.delete(d.guid);
      downloads.push({ ...entry, file: d.filePath || path.join(dir, d.guid) });
    });
    await browser.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dir, eventsEnabled: true });
    const rememberPage = ({ targetInfo: t }) => {
      if (t.type !== 'page') return;
      if (!pageTargets.has(t.targetId)) pageTargets.set(t.targetId, new Set());
      pageTargets.get(t.targetId).add(t.url);
    };
    browser.on('Target.targetCreated', rememberPage);
    browser.on('Target.targetInfoChanged', rememberPage);
    await browser.send('Target.setDiscoverTargets', { discover: true });
    const get = async (route, method = 'GET') => {
      const response = await fetch(`http://${host}/json/${route}`, { method });
      if (!response.ok) throw new Error(`Chromium DevTools request failed: ${response.status}`);
      return response;
    };
    const targets = async () => (await get('list')).json();
    const attach = async t => {
      const cdp = await devtools(t.webSocketDebuggerUrl);
      sessions.add(cdp);
      return {
        async evaluate(fn, arg) {
          const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
            expression: `(${fn})(${JSON.stringify(arg) ?? ''})`, awaitPromise: true, returnByValue: true,
          });
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
          return result.value;
        },
        cdp, id: t.id,
        activate: () => get(`activate/${t.id}`),
      };
    };
    return {
      close, downloads, downloadStarts, pageTargets, targets, displayName: process.platform === 'linux' ? display.env.DISPLAY : null,
      async target(url) {
        return attach(await poll(async () => (await targets()).find(t => t.url === url), `existing target ${url}`));
      },
      async page(url, { newWindow = false } = {}) {
        let t;
        if (newWindow) {
          const { targetId } = await browser.send('Target.createTarget', { url, newWindow });
          t = await poll(async () => (await targets()).find(t => t.id === targetId), `window target ${targetId}`);
        } else t = await (await get('new?' + encodeURIComponent(url), 'PUT')).json();
        return attach(t);
      },
    };
  } catch (e) { await close(); throw e; }
}
