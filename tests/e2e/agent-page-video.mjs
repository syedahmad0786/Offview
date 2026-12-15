// Stay hidden (regression contract, superseding regression's select-before-render): an agent-page video.export with no
// Studio tab open delivers one verified file without needs_person. The worker opens Studio UNSELECTED in the window it
// creates tabs in, the page gets a job id at once (surface "background") and polls video.status to done; Studio is
// never selected, no window is focused, and the agent page stays the selected tab throughout.
// Usage: node tests/e2e/agent-page-video.mjs   (starts its own Xvfb + openbox, like the other agent video suites)
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ffprobe, lumaScan, root } from './export-lib.mjs';
import { EXTENSION_ID } from '../../extension/agent/protocol.js';
import { nativeBrowser, poll } from './agent-video-browser.mjs';

if (process.platform === 'win32') process.exit(0);
const id = 'agent-page-video';
const tag = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const text = (id, textContent) => ({ type: 3, id, textContent });
function fixture() {
  const start = Date.now() - 10000;
  const url = 'https://agent-page.example/report';
  const node = { type: 0, id: 1, childNodes: [
    { type: 1, id: 2, name: 'html', publicId: '', systemId: '' },
    tag(3, 'html', {}, [tag(4, 'head'), tag(5, 'body', { style: 'margin:0;background:#f4eee0;font:24px sans-serif' }, [
      tag(6, 'h1', { style: 'margin:0;padding:24px;background:#3b139d;color:white' }, [text(7, 'Quarterly report')]),
      tag(8, 'div', { style: 'height:420px;background:#ec5a09;display:grid;place-items:center;color:white;font-size:52px' }, [text(9, 'Reading')]),
    ])]),
  ] };
  const events = [
    { type: 4, timestamp: start, data: { href: url, width: 1024, height: 768 } },
    { type: 2, timestamp: start + 1, data: { node, initialOffset: { top: 0, left: 0 } } },
    { type: 3, timestamp: start + 1900, data: { source: 0, adds: [], removes: [], texts: [{ id: 9, value: 'Read' }], attributes: [] } },
  ];
  const endedAt = start + 4100;
  return { format: 'afr-session', version: 1,
    session: { id, name: 'Agent page video', startedAt: start, endedAt },
    tabs: [{ sessionId: id, tabId: 41, url, title: 'Quarterly report' }],
    chunks: [{ sessionId: id, tabId: 41, events }],
    steps: [{ sessionId: id, tabId: 41, ts: start + 200, kind: 'click', verb: 'Opened the report' }] };
}

const dir = await mkdtemp(path.join(os.tmpdir(), 'ov-agent-page-video-'));
const extension = path.join(dir, 'extension');
const pageUrl = (f) => `chrome-extension://${EXTENSION_ID}/${f}`;
const wait = (page, fn, label, arg, ms) => poll(() => page.evaluate(fn, arg), label, ms);
let ctx;
try {
  await cp(process.env.ABX_EXT || path.join(root, 'extension'), extension, { recursive: true });
  ctx = await nativeBrowser(path.join(dir, 'profile'), extension, dir);
  await poll(async () => (await ctx.targets()).some((t) => t.url === pageUrl('sw.js')), 'extension service worker');
  const settings = await ctx.page(pageUrl('settings.html#agent'));
  await wait(settings, () => !!document.querySelector('#agent-on'), 'agent consent toggle');
  await settings.evaluate(async (dump) => {
    const { importDump, openDB } = await import(chrome.runtime.getURL('db.js'));
    await importDump(await openDB(), dump);
    document.querySelector('label[for="agent-on"]').click();
  }, fixture());
  await wait(settings, async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' }))?.enabled === true, 'Agent control on');
  const work = await ctx.page('data:text/html,<title>Work</title>Work');
  await work.activate();
  const agentUrl = pageUrl(`agent.html?cmd=video.export&id=${id}&agent=aside`);
  await settings.evaluate(() => {
    const p = window.__pageProbe = { created: [], activated: [], focus: [] };
    chrome.tabs.onCreated.addListener((t) => p.created.push({ id: t.id, active: t.active, url: t.pendingUrl || t.url || '' }));
    chrome.tabs.onActivated.addListener((e) => p.activated.push(e.tabId));
    chrome.windows.onFocusChanged.addListener((w) => p.focus.push(w));
  });
  const agent = await ctx.page(agentUrl);
  await agent.activate();
  const before = await settings.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url, active: t.active, windowId: t.windowId })));
  await settings.evaluate(() => { window.__pageProbe.activated.length = 0; window.__pageProbe.focus.length = 0; });
  const res = await wait(agent, () => ['ok', 'error'].includes(document.body.dataset.state) && window.offviewResult, 'agent page result', undefined, 120000);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(Object.keys(res.result).sort(), ['id', 'jobId', 'status', 'surface'], JSON.stringify(res.result));
  assert.deepEqual([res.result.status, res.result.surface], ['rendering', 'background'], 'a job id at once, rendered in the background');
  let r;
  for (;;) {
    const s = await agent.evaluate((args) => window.offview.call('video.status', args, 'aside'), { id, jobId: res.result.jobId });
    assert.equal(s.ok, true, JSON.stringify(s));
    r = s.result;
    if (r.status !== 'rendering') break;
    await new Promise((done) => setTimeout(done, 1000));
  }
  assert.equal(r.status, 'done', JSON.stringify(r));
  assert.equal(r.surface, 'background');
  assert.equal(r.delivery, 'viewer-requested');
  const item = await poll(() => ctx.downloads[0], 'video download', 15000);
  assert.equal(ctx.downloadStarts.length, 1, 'exactly one download');
  assert.match(item.suggestedFilename, /^offview-recording-16x9\.(mp4|webm)$/i);
  assert.equal((await stat(item.file)).size, r.bytes);
  assert.equal(ffprobe(item.file).nb_frames, r.frames);
  assert.deepEqual(lumaScan(item.file).blacks, []);
  // The worker closes the Studio it opened for the export once the job ends.
  const tabs = await poll(async () => {
    const list = await settings.evaluate(async () => (await chrome.tabs.query({})).map((t) => ({ id: t.id, url: t.url, active: t.active, windowId: t.windowId })));
    return !list.some((t) => t.url?.startsWith(pageUrl('viewer.html'))) && list;
  }, 'the Studio the worker opened closed after the job', 15000);
  const page = tabs.find((t) => t.url?.startsWith(pageUrl('agent.html')));
  assert.ok(!before.some((t) => t.url?.startsWith(pageUrl('viewer.html'))), 'no Studio was open before');
  assert.equal(page.active, true, 'the agent page is still the selected tab');
  const probe = await settings.evaluate(() => window.__pageProbe);
  const opened = probe.created.filter((t) => t.url.startsWith(pageUrl('viewer.html')));
  assert.deepEqual(opened.map((t) => t.active), [false], 'the worker opened Studio with active:false: ' + JSON.stringify(probe.created));
  assert.deepEqual(probe.activated, [], 'no tab was selected during the export');
  assert.deepEqual(probe.focus, [], 'no window focus change');
  const last = await poll(async () => {
    const list = await settings.evaluate(async () => {
      const { entries } = await chrome.runtime.sendMessage({ cmd: 'diag.export' });
      return entries.filter((e) => e.src === 'viewer' && (e.type === 'export.agent_surface' || e.type === 'export.done')).map((e) => [e.type, e.via, e.surface ?? null]);
    });
    return list.some((e) => e[0] === 'export.agent_surface') && list;
  }, 'export.agent_surface diagnostic', 15000);
  assert.deepEqual(last.filter((e) => e[0] === 'export.agent_surface').map((e) => e[2]), ['background'], 'the background path was logged: ' + JSON.stringify(last));
  assert.ok(!last.some((e) => e[0] === 'export.done' && e[1] === 'agent-native'), JSON.stringify(last));
  console.log(`agent page video: ${r.frames} frames, ${r.bytes} bytes ${r.mime}, no needs_person, background job (surface background), Studio opened unselected and closed after the job, agent page stayed selected`);

  // The person turns "Agents can export" off with the real switch (Agent control stays on): the next export from
  // the agent page is refused before Studio is asked to render, and nothing more is downloaded.
  await settings.evaluate(() => document.querySelector('label[for="agent-export"]').click());
  const consent = await wait(settings, async () => { const c = await chrome.runtime.sendMessage({ cmd: 'agent.consent' }); return c?.allowExport === false && c; }, '"Agents can export" off');
  assert.equal(consent.enabled, true, 'Agent control itself stays on');
  const marks = (list) => list.filter((e) => e.src === 'viewer' && e.type === 'export.agent_surface').length;
  const surfaces = marks((await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'diag.export' }))).entries);
  const refused = await ctx.page(agentUrl);
  const no = await wait(refused, () => ['ok', 'error'].includes(document.body.dataset.state) && window.offviewResult, 'refused agent page result', undefined, 30000);
  assert.equal(no.ok, false, JSON.stringify(no));
  assert.equal(no.error.code, 'forbidden');
  assert.match(no.error.message, /Agents can export/);
  await new Promise((done) => setTimeout(done, 1500));
  assert.equal(ctx.downloadStarts.length, 1, 'no second download');
  assert.equal(marks((await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'diag.export' }))).entries), surfaces, 'Studio was not asked to render again');
  console.log('agent page video: "Agents can export" off refuses the next export, no download, Studio not asked');
} finally {
  await ctx?.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
