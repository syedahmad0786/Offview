// A stand-in for Aside, for the browser suites: a real Chrome with no window, the real extension and native bridge,
// and Aside's two local files written the way Aside writes them. Its agents open background tabs through the
// browser's debugging pipe, so a tab has the same id in the browser and in Aside's own list. The list's columns, a row
// that goes when its tab closes, and one collapsed "Agent Tabs" group for every task are as seen in Aside on Windows.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { asideFiles } from './aside-files.mjs';
import { largeHistory } from './aside-history.mjs';
import { extensionURL, openBrowser } from '../agent/browser.mjs';
import { extensionPage } from '../agent/keeper.mjs';
import { profileFolder, taskRoot } from '../agent/tasks.mjs';

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function until(check, label, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + label);
    await sleep(100);
  }
}

export const browsers = () => [
  { name: 'stock Chrome', exe: '/usr/bin/google-chrome-stable' },
  { name: 'Chrome for Testing', exe: chromium.executablePath() },
].filter(b => fs.existsSync(b.exe) && (!process.env.ASIDE_BROWSER || b.name === process.env.ASIDE_BROWSER));

// history: Aside has thousands of older tasks (tests/aside-history.mjs).
export async function asideBrowser(exe, { history = false, ...options } = {}) {
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY']) delete process.env[key];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-'));
  const account = path.join(dir, 'aside');
  Object.assign(process.env, { OFFVIEW_AGENT_DIR: dir, OFFVIEW_MEDIA_DIR: path.join(dir, 'media'), OFFVIEW_ASIDE_DB: path.join(account, 'bayside.sqlite') });
  const files = history ? largeHistory(account) : asideFiles(account, options);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    const name = new URL(req.url, 'http://x').pathname.slice(1);
    res.end(`<!doctype html><title>${name}</title><h1>${name}</h1><button style="position:fixed;left:0;top:0;width:200px;height:120px" onclick="this.textContent='Done ${name}'">Work</button>` +
      `<a id="more" style="position:fixed;left:0;top:200px;width:200px;height:120px;background:#ddd" target="_blank" href="/${name}-more">More</a>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const site = `http://127.0.0.1:${server.address().port}`;
  const root = taskRoot(dir), folder = profileFolder(root);
  const b = await openBrowser({ root, folder, browser: exe, bridge: true });
  execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', path.join(folder, 'data')], { stdio: 'pipe' });
  const settings = await extensionPage(b, 'settings.html');
  const inPage = (fn, ...args) => settings.evaluate(`(${fn})(...${JSON.stringify(args)})`);
  await inPage(async () => {
    await chrome.storage.local.set({ abxSettings: { openViewerOnStop: false } });
    await chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } });
  });
  await until(() => inPage(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'the bridge');

  const pages = new Map();
  let group = null;
  async function attach(targetId) {
    if (!pages.has(targetId)) pages.set(targetId, (await b.pipe.send('Target.attachToTarget', { targetId, flatten: true })).sessionId);
    return pages.get(targetId);
  }
  const run = async (targetId, expression) => b.evaluate(expression, await attach(targetId));
  async function newTab(url, { window = false, grouped = true } = {}) {
    const before = new Set((await inPage(async () => (await chrome.tabs.query({})).map(t => t.id))));
    const { targetId } = await b.pipe.send('Target.createTarget', { url, background: true, ...(window && { newWindow: true }) });
    const id = await until(() => inPage(async old => (await chrome.tabs.query({})).find(t => !old.includes(t.id))?.id, [...before]), 'the new tab');
    if (grouped) {
      const at = await inPage(async (id, group) => {
        const { windowId } = await chrome.tabs.get(id);
        const made = await chrome.tabs.group({ tabIds: [id], ...(group != null ? { groupId: group } : { createProperties: { windowId } }) })
          .catch(() => chrome.tabs.group({ tabIds: [id], createProperties: { windowId } }));
        await chrome.tabGroups.update(made, { title: 'Agent Tabs', collapsed: true });
        return made;
      }, id, window ? null : group);
      if (!window) group = at;
    }
    return { targetId, id, url };
  }
  async function press(tab, y = 40) {
    const s = await attach(tab.targetId);
    await until(() => run(tab.targetId, 'document.readyState === "complete"').catch(() => false), 'the page');
    for (const type of ['mousePressed', 'mouseReleased']) await b.pipe.send('Input.dispatchMouseEvent', { type, x: 40, y, button: 'left', clickCount: 1 }, s);
    listed('UPDATE session_tabs SET updated_at = ? WHERE target_id = ?').run(Math.floor(Date.now() / 1000), tab.targetId);
  }
  const listed = files.state.prepare.bind(files.state);
  const aside = {
    ...files, dir, site, press, run, newTab, inPage, browser: b,
    // A tab one of Aside's agents opens for a task: Aside notes it in its own list.
    async open(session, name, { note = true, ...where } = {}) {
      const url = site + '/' + name;
      const tab = await newTab(url, where);
      if (note) aside.note(session, tab);
      return tab;
    },
    note: (session, tab, { url = tab.url, ownership = 'owned', source = 'open_tab', at = Date.now() } = {}) => listed(`INSERT INTO session_tabs (session_id, ownership, source, target_id, url, data, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (session_id, target_id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at`)
      .run(session, ownership, source, tab.targetId, url, JSON.stringify({ title: 'page' }), Math.floor(at / 1000), Math.floor(at / 1000)),
    // Aside's own openTab, with what the installed skill uses of a tab.
    async openTab(address) {
      const { targetId } = await newTab('about:blank');
      const tab = {
        goto: async address => { await b.pipe.send('Page.navigate', { url: extensionURL + new URL(address).href.split('/').pop() }, await attach(targetId)); },
        evaluate: check => run(targetId, `(${check})()`),
        waitForFunction: (check, _, { timeout }) => until(() => tab.evaluate(check).catch(() => false), 'the answer to the skill', timeout),
      };
      await tab.goto(address);
      return tab;
    },
    async shut(tab, { forget = true } = {}) {
      await b.pipe.send('Target.closeTarget', { targetId: tab.targetId });
      if (forget) listed('DELETE FROM session_tabs WHERE target_id = ?').run(tab.targetId);
    },
    // The agent's own command page, and the start the installed instructions describe.
    async command(query) {
      const result = await aside.ask(query);
      assert.ok(result.ok, JSON.stringify(result.error));
      return result.result;
    },
    async ask(query) {
      const tab = await newTab('about:blank');
      const url = extensionURL + 'agent.html?agent=aside&' + query;
      await b.pipe.send('Page.navigate', { url }, await attach(tab.targetId));
      const result = await until(() => run(tab.targetId, 'window.offviewResult').catch(() => null), 'the answer to ' + query, 60000);
      await b.pipe.send('Target.closeTarget', { targetId: tab.targetId });
      return result;
    },
    async start(key, task, name, screen = 'window') {
      const tab = await newTab('about:blank');
      const url = extensionURL + `agent.html?cmd=open&key=${key}&start=true&screen=${screen}&workspace=true&agent=aside&asideTask=${task}&url=${encodeURIComponent(site + '/' + name)}`;
      await b.pipe.send('Page.navigate', { url }, await attach(tab.targetId));
      await until(() => run(tab.targetId, `location.pathname === ${JSON.stringify('/' + name)} && document.readyState === 'complete'`).catch(() => false), 'the first page');
      tab.url = site + '/' + name;
      aside.note(task, tab);
      return tab;
    },
    read: id => inPage(async id => {
      const { openDB, loadSession } = await import('./db.js');
      const db = await openDB();
      const { session, tabs, steps, chunks } = await loadSession(db, id);
      db.close();
      const { settings, ...row } = session;
      return { session: row, tabs, steps, pages: [...new Set(chunks.map(c => c.tabId))],
        saved: chunks.map(({ tabId, t0, events }) => ({ tabId, t0, whole: events.some(e => e.type === 2) })), text: JSON.stringify({ tabs, steps, chunks }) };
    }, id),
    // What Studio's "Recording sources" says of a recording; picture: a file to save it in.
    async sources(id, picture) {
      const { targetId } = await b.pipe.send('Target.createTarget', { url: extensionURL + 'viewer.html?session=' + id, background: true });
      await until(() => run(targetId, '!!window.__abx?.stage && !document.body.classList.contains("loading-tabs")').catch(() => false), 'Studio', 30000);
      const text = await run(targetId, 'document.querySelector("#accounting").click(), document.querySelector("#sourcesBody").innerText');
      if (picture) fs.writeFileSync(picture, Buffer.from((await b.pipe.send('Page.captureScreenshot', {}, await attach(targetId))).data, 'base64'));
      await b.pipe.send('Target.closeTarget', { targetId });
      return text;
    },
    async stopWorker() {
      const s = await attach((await b.pipe.send('Target.getTargets')).targetInfos.find(t => t.type === 'page' && t.url.startsWith('chrome-extension://')).targetId);
      let worker;
      const seen = e => {
        const v = e.method === 'ServiceWorker.workerVersionUpdated' && e.params.versions.find(v => v.scriptURL.startsWith(extensionURL));
        if (v) worker = { ...worker, ...v };
      };
      b.pipe.on('event', seen);
      try {
        await b.pipe.send('ServiceWorker.enable', {}, s);
        await until(() => worker?.runningStatus === 'running', 'the running worker');
        await b.pipe.send('ServiceWorker.stopWorker', { versionId: worker.versionId }, s);
      } finally {
        b.pipe.off('event', seen);
        await b.pipe.send('ServiceWorker.disable', {}, s);
      }
    },
    // The bridge's process (Linux).
    bridge: () => fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).map(Number).find(p => {
      try { return /host(?:-run)?\.mjs/.test(fs.readFileSync(`/proc/${p}/cmdline`, 'utf8')) && fs.readFileSync(`/proc/${p}/environ`, 'utf8').includes('OFFVIEW_AGENT_DIR=' + dir); } catch { return false; }
    }),
    // The browsers Offview has opened for agents on this computer: this one, unless something opened another.
    profiles: () => fs.readdirSync(path.join(dir, 'browsers'), { withFileTypes: true }).filter(e => e.isDirectory()),
    active: () => inPage(async () => (await chrome.tabs.query({ active: true })).map(t => [t.windowId, t.id])),
    async close() {
      await b.close();
      server.close();
      server.closeAllConnections();
      files.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
  return aside;
}
