// A chat that was recorded as a page, with only the person's request saved as words: the video of the whole task shows
// the page, also in a recording that is loaded in parts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { savedViewer, unfoldExport } from './export-lib.mjs';
import { shortParts } from './task-view-lib.mjs';

const start = Date.UTC(2026, 11, 1, 9), at = s => start + s * 1000, end = at(36);
const node = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const page = (host, color, later) => [
  { type: 4, timestamp: start, data: { href: `https://${host}/`, width: 1280, height: 800 } },
  { type: 2, timestamp: start + 5, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: 1, childNodes: [{ type: 1, id: 2, name: 'html', publicId: '', systemId: '' }, node(3, 'html', {}, [node(4, 'head'),
    node(5, 'body', { style: 'margin:0' }, [node(6, 'div', { style: 'height:800px;background:' + color }, [node(7, 'p', { style: 'margin:0' }, [{ type: 3, id: 8, textContent: 'Everything about the place, one line of it' }])])])])] } } },
  ...(later ? [{ type: 3, timestamp: at(30), data: { source: 0, texts: [], removes: [], adds: [], attributes: [{ id: 6, attributes: { style: 'height:800px;background:' + later } }] } }] : []),
  ...Array.from({ length: 71 }, (_, i) => ({ type: 3, timestamp: at((i + 1) / 2), data: { source: 1, positions: [{ x: 1270, y: 790 - i % 2, id: 6, timeOffset: 0 }] } })),
].sort((a, b) => a.timestamp - b.timestamp);
const tab = (tabId, host) => ({ sessionId: 'page', tabId, url: `https://${host}/`, title: host, status: 'live', openedAt: start });
const chunk = (tabId, events) => ({ sessionId: 'page', tabId, pageId: 'p' + tabId, t0: start, t1: end - 20, events });
const dump = { format: 'afr-session', version: 1, session: { id: 'page', name: 'Chat page', startedAt: start, endedAt: end, startedBy: 'agent', chatSource: { v: 1, source: 'page', tabId: 9, page: 'recorded', confirmed: true } },
  tabs: [tab(7, 'work.test'), { ...tab(9, 'chat.test'), chat: { source: 'page', by: 'start' } }],
  chunks: [chunk(7, page('work.test', '#ff00ff')), chunk(9, page('chat.test', '#00ffff', '#ffff00'))],
  steps: [{ sessionId: 'page', tabId: 0, kind: 'chat', ts: at(1), role: 'person', intent: '', text: 'Look at the place', src: 'post' },
    ...[[7, 'work.test'], [9, 'chat.test']].map(([tabId, host]) => ({ sessionId: 'page', tabId, ts: start, kind: 'nav', label: 'Went to ' + host, url: `https://${host}/`, title: host }))] };

const out = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'task-chat-page-')), ext = shortParts();
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'task-chat-prof-')), { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--load-extension=' + ext, '--disable-extensions-except=' + ext, '--window-size=1600,1000'] });
try {
  const url = await savedViewer(ctx, ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker'), dump), p = await ctx.newPage();
  await p.addInitScript(() => { window.__abxExportInStudio = true; });
  await p.goto(url);
  await p.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  assert.ok(await p.evaluate(() => !!window.__abx.replay), 'the recording is loaded in parts');
  for (const hidden of [false, true]) {
    await p.bringToFront();
    if (!await p.locator('#insExport[data-open]').count()) await p.click('#export');
    await p.click('[data-presentation="clean"]');
    await unfoldExport(p).catch(() => {});
    if (hidden) { const other = await ctx.newPage(); await other.bringToFront(); }
    const download = p.waitForEvent('download', { timeout: 300000 }), zip = path.join(out, `${hidden}.zip`), folder = path.join(out, String(hidden));
    await p.evaluate(() => document.querySelector('#insExport [data-go]').click());
    await (await download).saveAs(zip);
    execFileSync('unzip', ['-q', '-o', zip, '-d', folder]);
    const uncut = JSON.parse(fs.readFileSync(path.join(folder, 'index.json'), 'utf8')).lanes.find(l => l.part === 'whole').file;
    const px = (s, x, y) => [...execFileSync('ffmpeg', ['-v', 'error', '-ss', String(s), '-i', path.join(folder, uncut), '-frames:v', '1', '-vf', `format=rgb24,crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])];
    const near = (a, b) => a.every((c, i) => Math.abs(c - b[i]) < 40);
    for (const [s, color] of [[10, [0, 255, 255]], [34, [255, 255, 0]]]) {
      assert.ok(near(px(s, 300, 300), color), `the chat's page at ${s} s: ${px(s, 300, 300)}`);
      assert.ok(near(px(s, 1130, 300), [255, 0, 255]), `beside the work: ${px(s, 1130, 300)}`);
    }
    const all = execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(folder, uncut), '-vf', 'format=rgb24,crop=1:1:300:300', '-r', '15', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    let without = 0;
    for (let i = 1; i < all.length; i += 3) if (all[i] < 200) without++;
    assert.ok(all.length > 1500 && without <= 2, `it stands there in every picture, not in turns with an empty column: ${without} of ${all.length / 3} without it`);
    console.log(`PASS the ${hidden ? 'hidden' : 'visible'} video of the whole task holds the chat's own page and its answer`);
  }
} finally { await ctx.close(); fs.rmSync(ext, { recursive: true, force: true }); }
