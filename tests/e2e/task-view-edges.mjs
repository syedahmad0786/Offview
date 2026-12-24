// The edges of the Task view, on a small hand-made recording: a canvas, a tab that goes to another site, a clock moved
// back while a message arrives, an answer that is the last thing recorded, and one that was posted after Stop.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { ffprobe, root, savedViewer, unfoldExport } from './export-lib.mjs';

const out = process.argv[2] ? path.resolve(process.argv[2]) : fs.mkdtempSync(path.join(os.tmpdir(), 'task-edges-'));
fs.mkdirSync(out, { recursive: true });
const png = 'data:image/png;base64,' + execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=0xff00ff:s=64x64', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', '-']).toString('base64');
const start = Date.UTC(2026, 11, 1, 9), end = start + 14000, at = s => start + s * 1000;
const node = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const events = [
  { type: 4, timestamp: start, data: { href: 'https://first.test/', width: 1280, height: 800 } },
  { type: 2, timestamp: start + 5, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: 1, childNodes: [{ type: 1, id: 2, name: 'html', publicId: '', systemId: '' }, node(3, 'html', {}, [node(4, 'head'),
    node(5, 'body', { style: 'margin:0;background:#fff' }, [node(6, 'canvas', { width: '1280', height: '800', style: 'display:block;width:1280px;height:800px', rr_dataURL: png })])])] } } },
  { type: 3, timestamp: end - 20, data: { source: 1, positions: [{ x: 1270, y: 790, id: 6, timeOffset: 0 }] } },
];
const quiet = [{ type: 4, timestamp: start, data: { href: 'https://quiet.test/', width: 1280, height: 800 } },
  { type: 2, timestamp: start + 5, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: 1, childNodes: [node(3, 'html', {}, [node(4, 'head'), node(5, 'body', {}, [{ type: 3, id: 6, textContent: 'Quiet place' }])])] } } }];
const say = (s, role, intent, text) => ({ sessionId: 'edges', tabId: 0, kind: 'chat', ts: at(s), role, intent, text, src: 'aside', task: 1 });
const long = 'The first draft is here and it covers every place on the list, with the price of each and the way to reach it. '.repeat(6);
const dump = { format: 'afr-session', version: 1, session: { id: 'edges', name: 'Edges', startedAt: start, endedAt: end, settings: { recordCanvas: true } },
  // two more tabs that nobody works in: with fewer than three, one agent's tabs have no small places
  tabs: [...[1, 2].map(tabId => ({ sessionId: 'edges', tabId, url: 'https://quiet.test/', title: 'Quiet place', status: 'live', openedAt: start })), { sessionId: 'edges', tabId: 7, url: 'https://second.test/', title: 'Second place', status: 'live', openedAt: start }],
  chunks: [{ sessionId: 'edges', tabId: 7, pageId: 'p', t0: start, t1: end - 20, events }, ...[1, 2].map(tabId => ({ sessionId: 'edges', tabId, pageId: 'q' + tabId, t0: start, t1: start + 5, events: quiet }))],
  steps: [say(0, 'person', 'instruction', 'Look at both places'),
    { ...say(1, 'agent', 'action', 'Open the first place'), trace: { tool: 'Bash', call: 'a'.repeat(24) } }, { ...say(1, 'agent', 'command', 'open-page first.test'), trace: { call: 'a'.repeat(24) } }, say(5, 'agent', '', long), say(14, 'agent', 'result', '█'.repeat(400)),
    { sessionId: 'edges', tabId: 7, ts: start, kind: 'nav', label: 'Went to first.test', url: 'https://first.test/', title: 'First place' },
    { sessionId: 'edges', tabId: 7, ts: at(.5), kind: 'click', label: 'Clicked the place', url: 'https://first.test/', title: 'First place' },
    { sessionId: 'edges', tabId: 7, ts: at(9), kind: 'nav', label: 'Went to second.test', url: 'https://second.test/', title: 'Second place' }] };

// An agent that posts its own turns: its page is quiet from 10 s on, Stop is at 14 s and its reply comes at 20 s.
const post = (s, role, text) => ({ sessionId: 'late', tabId: 0, kind: 'chat', ts: at(s), role, intent: '', text, src: 'post' });
const late = { ...dump, session: { ...dump.session, id: 'late', name: 'Late', startedBy: 'agent' }, tabs: dump.tabs.filter(t => t.tabId === 7).map(t => ({ ...t, sessionId: 'late' })),
  chunks: dump.chunks.filter(c => c.tabId === 7).map(c => ({ ...c, sessionId: 'late', t1: at(10), events: c.events.map((e, i, all) => (i === all.length - 1 ? { ...e, timestamp: at(10) } : e)) })),
  steps: [post(0, 'person', 'Look at the place'), post(3, 'agent', 'I am looking'), post(20, 'agent', '█'.repeat(400)), { ...dump.steps.find(x => x.kind === 'nav'), sessionId: 'late' }] };

const ext = path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'task-edges-prof-')), { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--load-extension=' + ext, '--disable-extensions-except=' + ext, '--window-size=1600,1000'] });
const ok = name => console.log('PASS ' + name);
try {
  const url = await savedViewer(ctx, ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker'), dump), p = await ctx.newPage();
  await p.addInitScript(() => { window.__abxExportInStudio = true; });
  await p.goto(url);
  await p.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await p.bringToFront();
  await p.click('#mTask');
  await p.waitForFunction(() => document.querySelector('.tv-card') && window.__abx.stage.tiles.get(7)?.r);
  const see = s => p.evaluate(async s => {
    const a = window.__abx; a.T = a.model.start + s * 1000; a.stage.seek(a.T);
    await new Promise(r => setTimeout(r, 900));
    return { words: [...document.querySelectorAll('.cp-say')].map(e => e.textContent.length), card: document.querySelector('.tv-card')?.innerText, cell: document.querySelector('.tv-cell[data-tab="7"]')?.innerText };
  }, s);
  await see(1);
  const whole = await see(8.5), part = await see(5.6), again = await see(8.5);
  assert.ok(whole.words[0] > 500 && part.words[0] > 0 && part.words[0] < whole.words[0] * .7, `back in time a message is shorter: ${part.words} of ${whole.words}`);
  assert.deepEqual(again.words, whole.words);
  ok('a clock moved back shows a message as far as it had arrived');

  const step = p.locator('.cp-step.has-command'), command = step.locator('code');
  assert.deepEqual([await step.count(), await command.isVisible()], [1, false], 'a step shows its title alone');
  await step.click();
  assert.equal(await command.innerText(), 'open-page first.test');
  await step.press('Enter');
  assert.equal(await command.isVisible(), false);
  ok('a step in Studio opens its command on a click and closes it again');

  assert.match(whole.card, /First place/); assert.match(whole.cell, /First place/);
  const moved = await see(12);
  assert.match(moved.card, /Second place[\s\S]*second\.test/); assert.match(moved.cell, /Second place/);
  ok('a tab that goes to another site gets its new name in both places');

  // Studio holds the end for a moment when something was saved right at it
  const stands = await p.evaluate(() => (window.__abx.model.end - window.__abx.model.start) / 1000), last = await see(stands);
  assert.ok(stands >= 14 && stands <= 16.1, 'Studio ends at ' + stands);
  assert.equal(last.words.at(-1), 400, 'the answer at the last moment is whole');
  ok('an answer recorded last is whole when Studio stands at the end');

  // whole: every second is kept, so that a moment of the recording is the same moment of the video
  const video = async (p, hidden, name, whole = true) => {
    await p.bringToFront();
    await p.evaluate(() => { window.__abxLastExport = null; });
    if (!await p.locator('#insExport[data-open]').count()) await p.click('#export');
    await p.click('[data-presentation="task"]');
    await unfoldExport(p).catch(() => {});
    await p.setChecked('#xdTaskWhole', whole);
    const download = p.waitForEvent('download', { timeout: 300000 });
    if (hidden) { const other = await ctx.newPage(); await other.bringToFront(); }
    await p.evaluate(() => document.querySelector('#insExport [data-go]').click());
    const file = path.join(out, `${name}${hidden ? 'hidden' : 'visible'}.mp4`);
    await (await download).saveAs(file);
    assert.equal(await p.evaluate(() => window.__abxLastExport?.diag?.restrict), hidden ? 'dom-serialised' : 'dom-subtree');
    return { seconds: ffprobe(file).duration, raw: s => execFileSync('ffmpeg', ['-v', 'error', '-ss', String(s), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 26 }) };
  };
  const px = (f, x, y) => [...f.subarray((y * 1920 + x) * 3, (y * 1920 + x) * 3 + 3)];
  const light = f => { let n = 0; for (let y = 140; y < 1040; y += 3) for (let x = 60; x < 690; x += 3) if (px(f, x, y)[0] > 200) n++; return n; };
  for (const hidden of [false, true]) {
    const { seconds, raw } = await video(p, hidden, ''), kind = hidden ? 'hidden' : 'visible';
    assert.ok(Math.abs(seconds - 18.5) < .2, 'the answer is held to be read: ' + seconds);
    const middle = px(raw(7), 1130, 350);
    assert.ok(middle[0] > 200 && middle[1] < 60 && middle[2] > 200, `the canvas is in the ${kind} video: ${middle}`);
    const before = light(raw(13)), after = light(raw(15)), still = light(raw(18));
    assert.ok(after > before + 2000 && Math.abs(after - still) < 200, `and so is the last answer: ${before}, ${after}, ${still}`);
    ok(`the ${kind} video holds the canvas and the last answer`);
  }

  const q = await ctx.newPage();
  await q.addInitScript(() => { window.__abxExportInStudio = true; });
  await q.goto(await savedViewer(ctx, ctx.serviceWorkers()[0], late));
  await q.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  for (const hidden of [false, true]) {
    const { seconds, raw } = await video(q, hidden, 'late-'), kind = hidden ? 'hidden' : 'visible';
    assert.ok(Math.abs(seconds - 24.5) < .2, 'it goes on to the reply and holds it: ' + seconds);
    const page = px(raw(18), 1130, 350);
    assert.ok(page[0] > 200 && page[1] < 60 && page[2] > 200, `the page stays: ${page}`);
    const before = light(raw(19)), after = light(raw(22)), still = light(raw(24));
    assert.ok(after > before + 2000 && Math.abs(after - still) < 200, `the reply after Stop is in the ${kind} video: ${before}, ${after}, ${still}`);
    ok(`the ${kind} video holds a reply that was posted after Stop`);
    if (!hidden) continue;
    const cut = await video(q, true, 'late-cut-', false);
    assert.ok(cut.seconds < 22, 'the wait for the reply is left out: ' + cut.seconds);
    const end = light(cut.raw(cut.seconds - .3));
    assert.ok(Math.abs(end - still) < 200, `the reply is whole at the end: ${end}, ${still}`);
    ok('and without the waits the reply is there too');
  }
} finally { await ctx.close(); }
