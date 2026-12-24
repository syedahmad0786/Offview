// Shared pieces of the agent media suites: a synthetic multi-tab recording and a browser with the native
// bridge installed, the fixture imported and Agent control on.
import { workerURL } from './worker-url.mjs';
import { execFile } from 'node:child_process';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';

const run = promisify(execFile);
export const pageUrl = (f) => `chrome-extension://${EXTENSION_ID}/${f}`;

export async function unclaimedTab(settings, page, title, cli) {
  const url = await page.evaluate(() => location.href);
  const matches = await settings.evaluate(async url => (await chrome.tabs.query({})).filter(t => t.url === url), url);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].title, title);
  const tab = (await cli('tabs')).tabs.find(t => t.tabId === matches[0].id);
  assert.equal(tab?.title, '', 'discovery must hide the title before the task owns this tab');
  return tab.tabId;
}
export const script = (f) => path.join(root, 'agent', f);
export const PRIVATE_EMAIL = 'dana.private@example.invalid';
// A picture the page carries inside itself (pure magenta, 8×8): content no detector reads, so agents never see it.
export const INLINE_PHOTO = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGP4z/AfK2IYWhIA0ad/gXfwoGMAAAAASUVORK5CYII=';

const tag = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const text = (id, textContent) => ({ type: 3, id, textContent });

// One page: a coloured header with the site name, a status line that changes over time, private text, a filled
// field and an inline picture.
// sheet: { href, css } is a stylesheet of another origin the page could not read; the recorder stored its text
// beside the page's events ('abx-style', shared/styles.js).
// reset: the page zeroes every border and outline the way common CSS resets do ("border: 0 solid"), and has two
// empty boxes in pink text colour (one of them a ::before) that must stay invisible.
function page(base, { host, color, lines, secret, busy = null, sheet = null, reset = false }) {
  let id = 10;
  const body = [
    tag(6, 'h1', { style: `margin:0;padding:28px;background:${color};color:white;font:bold 40px sans-serif` }, [text(7, host)]),
    tag(8, 'p', { style: 'margin:24px;font:32px sans-serif;color:#1c1c1c' }, [text(9, lines[0][1])]),
  ];
  if (secret) body.push(tag(id++, 'p', { style: 'margin:24px;font:28px monospace;color:#0a7d2c' }, [text(id++, secret)]));
  body.push(tag(id++, 'input', { value: 'typed-secret-value', style: 'margin:24px;font:24px sans-serif' }));
  body.push(tag(id++, 'img', { src: INLINE_PHOTO, width: '240', height: '60', style: 'display:block;margin:12px 24px' }));
  for (let i = 0; i < 6; i++) body.push(tag(id++, 'p', { style: 'margin:12px 24px;font:22px sans-serif;color:#333' }, [text(id++, 'Order row ' + (i + 1) + ' for ' + host)]));
  const head = sheet ? [tag(900, 'link', { rel: 'stylesheet', href: sheet.href })] : [];
  if (reset) {
    head.push(tag(901, 'style', {}, [{ type: 3, id: 902, textContent: '*,::before,::after{border:0 solid;outline:0 solid}.pb::before{content:"";display:block;height:24px}', isStyle: true }]));
    body.push(tag(903, 'div', { style: 'height:40px;margin:12px 24px;color:#ff00aa' }), tag(904, 'div', { class: 'pb', style: 'margin:12px 24px;color:#ff00aa' }));
  }
  const node = { type: 0, id: 1, childNodes: [
    { type: 1, id: 2, name: 'html', publicId: '', systemId: '' },
    tag(3, 'html', {}, [tag(4, 'head', {}, head), tag(5, 'body', { style: 'margin:0;background:#f6f2ea' }, body)]),
  ] };
  const events = [
    { type: 4, timestamp: base, data: { href: `https://${host}/orders`, width: 1280, height: 720 } },
    { type: 2, timestamp: base + 1, data: { node, initialOffset: { top: 0, left: 0 } } },
  ];
  if (sheet) events.push({ type: 5, timestamp: base + 400, data: { tag: 'abx-style', payload: { id: 900, href: sheet.href, _cssText: sheet.css } } });
  for (const [at, value] of lines.slice(1)) events.push({ type: 3, timestamp: base + at, data: { source: 0, adds: [], removes: [], attributes: [], texts: [{ id: 9, value }] } });
  // busy: { everyMs, untilMs } adds a text change to one order row at that pace (for measurements)
  const rows = body.filter((n) => n.tagName === 'p').slice(-6).map((n) => n.childNodes[0].id);
  if (busy) for (let at = busy.everyMs, k = 0; at < busy.untilMs; at += busy.everyMs, k++) events.push({ type: 3, timestamp: base + at, data: { source: 0, adds: [], removes: [], attributes: [], texts: [{ id: rows[k % rows.length], value: 'Order row ' + (k % rows.length + 1) + ' updated ' + k + ' times' }] } });
  return events.sort((a, b) => a.timestamp - b.timestamp);
}

// A 60-second recording of three tabs: two pages the task worked in and one whose page failed to load.
export function fixture({ id = 'agent-media-fixture', startedBy = null, seconds = 60, tabs = 2, busyMs = 0 } = {}) {
  const start = Date.now() - 600000;
  const end = start + seconds * 1000;
  const dump = { format: 'afr-session', version: 1, session: { id, name: 'Media fixture', startedAt: start, endedAt: end, ...(startedBy ? { startedBy } : {}) }, tabs: [], chunks: [], steps: [] };
  const colors = ['#3b139d', '#0b6e4f', '#9d1339', '#0e5a8a', '#7a4a00'];
  for (let n = 0; n < tabs; n++) {
    const tabId = 31 + n, host = 'site' + (n + 1) + '.example', open = n * 4000;
    const slice = (seconds * 1000 - open) / 4;
    dump.tabs.push({ sessionId: id, tabId, url: `https://${host}/orders`, title: 'Orders at ' + host });
    dump.chunks.push({ sessionId: id, tabId, events: page(start + open, { host, color: colors[n % colors.length], secret: n === 0 ? PRIVATE_EMAIL : null, busy: busyMs ? { everyMs: busyMs, untilMs: seconds * 1000 - open } : null,
      lines: [[0, 'Step one: opened ' + host], [slice, 'Step two: filtered the list'], [2 * slice, 'Step three: approved the order'], [3 * slice, 'Step four: done']] }) });
    for (let k = 0; k < 4; k++) dump.steps.push({ sessionId: id, tabId, ts: start + open + Math.round(k * slice) + 500 + n * 150, kind: 'click', verb: 'Clicked', target: k === 2 && n === 0 ? 'Approve for ' + PRIVATE_EMAIL : 'Button ' + (k + 1), url: `https://${host}/orders` });
    dump.steps.push({ sessionId: id, tabId, ts: end, kind: 'close', verb: 'Closed' });
  }
  const broken = 31 + tabs;
  dump.tabs.push({ sessionId: id, tabId: broken, url: 'https://down.example/', title: 'down.example', errorOnly: true, loadError: { code: 'net::ERR_NAME_NOT_RESOLVED' } });
  dump.chunks.push({ sessionId: id, tabId: broken, events: page(start + 2000, { host: 'down.example', color: '#555', lines: [[0, 'This site cannot be reached']] }) });
  dump.steps.push({ sessionId: id, tabId: 31, ts: start + 3000, kind: 'note', target: 'Task', text: 'Reconcile the orders on both sites.' });
  dump.steps.push({ sessionId: id, tabId: 31, ts: start + 20000, kind: 'marker', target: 'phase two' });
  dump.steps.sort((a, b) => a.ts - b.ts);
  return dump;
}

// A 20-second walk through two tabs, one after the other: the first is closed at 8 s and the second opens at 9.2 s,
// so the director cuts to the second tab before that tab has a first page.
export function walkFixture({ id, startedBy = null } = {}) {
  const start = Date.now() - 600000, end = start + 20000;
  const dump = { format: 'afr-session', version: 1, session: { id, name: 'Walk fixture', startedAt: start, endedAt: end, ...(startedBy ? { startedBy } : {}) }, tabs: [], chunks: [], steps: [] };
  const step = (tabId, at, kind, verb, target) => dump.steps.push({ sessionId: id, tabId, ts: start + at, kind, verb, ...(target ? { target } : {}), url: 'https://walk' + (tabId - 40) + '.example/orders' });
  dump.tabs.push({ sessionId: id, tabId: 41, url: 'https://walk1.example/orders', title: 'Orders at walk1.example', status: 'closed' });
  dump.chunks.push({ sessionId: id, tabId: 41, events: page(start, { host: 'walk1.example', color: '#3b139d', reset: true, lines: [[0, 'Step one: opened walk1.example'], [4000, 'Step two: filtered the list'], [8000, 'Step three: done']] }) });
  step(41, 500, 'click', 'Clicked', 'Button 1'); step(41, 5000, 'click', 'Clicked', 'Button 2'); step(41, 8000, 'close', 'Closed');
  dump.tabs.push({ sessionId: id, tabId: 42, url: 'https://walk2.example/orders', title: 'Orders at walk2.example' });
  dump.chunks.push({ sessionId: id, tabId: 42, events: page(start + 9200, { host: 'walk2.example', color: '#0b6e4f', sheet: { href: 'https://cdn.walk.example/site.css', css: 'h1{background:#ff6600 !important}' }, lines: [[0, 'Step one: opened walk2.example'], [5000, 'Step two: approved the order'], [10800, 'Step three: done']] }) });
  // the agent's open of the second tab is a step 900 ms before that tab has a page
  step(42, 8300, 'nav', 'Opened', 'walk2.example');
  step(42, 9300, 'click', 'Clicked', 'Button 1'); step(42, 14000, 'click', 'Clicked', 'Button 2'); step(42, 20000, 'close', 'Closed');
  dump.steps.sort((a, b) => a.ts - b.ts);
  return dump;
}

// A 30-second task in several tabs at once, for the director (docs/DIRECTOR.md):
//   shop.example      works at 1-4 s, again at 9-10 s while the supplier tab is busy, and finishes at 16-17.5 s
//   supplier.example  opened from the shop at 4.2 s, takes 3 s to load, works at 8-11 s
//   docs.example      opened at 12 s and only read
//   down.example      failed to load
//   shop.example      a second copy of the first address, opened at 20 s and never used
export function storyFixture({ id, startedBy = null } = {}) {
  const start = Date.now() - 600000, end = start + 30000;
  const dump = { format: 'afr-session', version: 1, session: { id, name: 'Story fixture', startedAt: start, endedAt: end, ...(startedBy ? { startedBy } : {}) }, tabs: [], chunks: [], steps: [] };
  const tab = (tabId, host, color, openAt, lines, extra = {}) => {
    dump.tabs.push({ sessionId: id, tabId, url: `https://${host}/orders`, title: 'Orders at ' + host });
    dump.chunks.push({ sessionId: id, tabId, events: page(start + openAt, { host, color, lines, secret: extra.secret || null }) });
  };
  // each click is a step and a pointer click in the page's events (where the automatic camera reads it): in the shop
  // low on the right of the 1280x720 page, in the supplier near the top left, beside its private line
  const clicks = new Map();
  const step = (tabId, host, at, kind, verb, target) => {
    dump.steps.push({ sessionId: id, tabId, ts: start + at, kind, verb, ...(target ? { target } : {}), url: `https://${host}/orders` });
    if (kind === 'click') clicks.set(tabId, [...(clicks.get(tabId) || []), { type: 3, timestamp: start + at, data: { source: 2, type: 2, id: 8, ...(tabId === 52 ? { x: 300, y: 150 } : { x: 1040, y: 560 }) } }]);
  };
  tab(51, 'shop.example', '#3b139d', 0, [[0, 'Cart: three items'], [2500, 'Cart: sorted by date'], [10200, 'Cart: quantity saved'], [17500, 'Order submitted']]);
  step(51, 'shop.example', 1000, 'click', 'Clicked', 'Filter'); step(51, 'shop.example', 2500, 'click', 'Clicked', 'Sort by date'); step(51, 'shop.example', 4000, 'click', 'Clicked', 'Open supplier');
  step(52, 'supplier.example', 4200, 'nav', 'Opened', 'supplier.example');
  tab(52, 'supplier.example', '#9d1339', 7200, [[0, 'Supplier: price list'], [2300, 'Quote requested'], [3800, 'Quote confirmed']], { secret: PRIVATE_EMAIL });
  step(52, 'supplier.example', 8000, 'click', 'Clicked', 'Price list'); step(52, 'supplier.example', 9500, 'click', 'Clicked', 'Request quote'); step(52, 'supplier.example', 11000, 'click', 'Clicked', 'Confirm quote');
  step(51, 'shop.example', 9000, 'click', 'Clicked', 'Edit quantity'); step(51, 'shop.example', 10200, 'click', 'Clicked', 'Save cart');
  tab(53, 'docs.example', '#0e5a8a', 12000, [[0, 'Return policy: thirty days']]);
  step(51, 'shop.example', 16000, 'click', 'Clicked', 'Approve'); step(51, 'shop.example', 17500, 'click', 'Clicked', 'Submit order');
  dump.tabs.push({ sessionId: id, tabId: 54, url: 'https://down.example/', title: 'down.example', errorOnly: true, loadError: { code: 'net::ERR_NAME_NOT_RESOLVED' } });
  dump.chunks.push({ sessionId: id, tabId: 54, events: page(start + 2000, { host: 'down.example', color: '#555', lines: [[0, 'This site cannot be reached']] }) });
  tab(55, 'shop.example', '#3b139d', 20000, [[0, 'Cart: three items']]);
  for (const c of dump.chunks) if (clicks.has(c.tabId)) c.events = [...c.events, ...clicks.get(c.tabId)].sort((a, b) => a.timestamp - b.timestamp);
  for (const t of [51, 52, 53, 55]) dump.steps.push({ sessionId: id, tabId: t, ts: end, kind: 'close', verb: 'Closed' });
  dump.steps.push({ sessionId: id, tabId: 51, ts: start + 500, kind: 'note', target: 'Task', text: 'Order the parts and get a supplier quote.' });
  dump.steps.sort((a, b) => a.ts - b.ts);
  return dump;
}

// bridge: false leaves the native host uninstalled, so the only way in is the agent page (ctx.page(pageUrl('agent.html?…'))).
// -> { dir, ctx, settings (page), cli(...args) -> parsed JSON, mcp(calls) -> replies, env, mediaDir, close() }
export async function mediaBrowser({ name, dumps, offscreen = true, agent = 'media-e2e', patch = null, bridge = true, allowLoopback = false, darkMode = false, hosts = [] } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-' + name + '-'));
  const extension = path.join(dir, 'extension'), profile = path.join(dir, 'profile'), mediaDir = path.join(dir, 'media');
  const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(dir, 'agent'), OFFVIEW_AGENT: agent, OFFVIEW_MEDIA_DIR: mediaDir };
  await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
  if (!offscreen) {
    const file = path.join(extension, 'manifest.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    manifest.permissions = manifest.permissions.filter((p) => p !== 'offscreen');
    await writeFile(file, JSON.stringify(manifest));
  }
  if (patch) await patch(extension);
  await mkdir(profile);
  const installer = bridge ? (await run(process.execPath, [script('install.mjs'), '--profile-dir', profile], { env })).stdout : '';
  const saved = { ...process.env };
  Object.assign(process.env, { OFFVIEW_AGENT_DIR: env.OFFVIEW_AGENT_DIR, OFFVIEW_MEDIA_DIR: mediaDir });
  let ctx;
  try { ctx = await nativeBrowser(profile, extension, dir, { allowLoopback, darkMode, hosts }); }
  finally { for (const k of ['OFFVIEW_AGENT_DIR', 'OFFVIEW_MEDIA_DIR']) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
  await poll(async () => (await ctx.targets()).some((t) => t.url === workerURL), 'extension service worker');
  const settings = await ctx.page(pageUrl('settings.html#agent'));
  await poll(() => settings.evaluate(() => !!document.querySelector('#agent-on')), 'agent consent toggle');
  await settings.evaluate(async (list) => {
    const { importDump, openDB } = await import(chrome.runtime.getURL('db.js'));
    const db = await openDB();
    for (const dump of list) {
      await importDump(db, dump);
      // A file grants nothing: import drops the caller key (core/authority.js). The task that "made" a fixture
      // recording is therefore written to the store itself, where the recorder writes it, with the recording's own
      // typed-text key, which a recording made by the recorder always has and a file never carries.
      const by = dump.session.startedBy;
      if (!by?.callerKey) continue;
      const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['sessions', 'abxEchoKeys'], 'readwrite'), store = tx.objectStore('sessions');
        const read = store.get(dump.session.id);
        read.onsuccess = () => store.put({ ...read.result, startedBy: by });
        tx.objectStore('abxEchoKeys').put(key, dump.session.id);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
    }
    document.querySelector('label[for="agent-on"]').click();
  }, dumps);
  if (bridge) {
    await poll(() => settings.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'native host connection', 20000).catch(async (e) => {
      // this start has timed out now and then with no cause found: say what the browser knew when it did
      const seen = await settings.evaluate(async () => ({ checked: document.getElementById('agent-on')?.checked, consent: await chrome.runtime.sendMessage({ cmd: 'agent.consent' }).catch((x) => String(x)),
        bridge: (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge || null })).catch((x) => String(x));
      // (a browser left open here keeps the bridge, and every later suite then times out on "busy")
      await ctx.close().catch(() => {});
      throw new Error(e.message + ' (' + JSON.stringify(seen) + ')', { cause: e });
    });
  }
  else await poll(() => settings.evaluate(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' }))?.enabled === true), 'Agent control on');
  const cli = async (...args) => {
    const extra = args.at(-1) && typeof args.at(-1) === 'object' ? args.pop() : {};
    const { stdout } = await run(process.execPath, [script('offview.mjs'), ...args.map(String)], { env: { ...env, ...(extra.env || {}) }, timeout: extra.timeout || 60000, maxBuffer: 64 << 20 })
      .catch((e) => { if (e.stdout) return e; throw e; });
    return JSON.parse(stdout);
  };
  // calls: [{ name, arguments }] -> the tools/call results in order
  const mcp = (calls, extra = {}) => new Promise((resolve, reject) => {
    const messages = [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      ...calls.map((c, i) => ({ id: i + 2, method: 'tools/call', params: c }))].map((m) => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n') + '\n';
    const child = execFile(process.execPath, [script('mcp.mjs')], { env: { ...env, ...(extra.env || {}) }, timeout: extra.timeout || 60000, maxBuffer: 64 << 20 });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (s) => { stdout += s; });
    child.once('error', reject);
    child.once('close', () => {
      try {
        const replies = stdout.trim().split('\n').map((line) => JSON.parse(line));
        resolve(calls.map((_, i) => replies.find((r) => r.id === i + 2)?.result));
      } catch (e) { reject(e); }
    });
    child.stdin.end(messages);
  });
  return { dir, ctx, settings, cli, mcp, env, mediaDir, extension, installer, close: () => ctx.close() };
}
