import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';

if (process.platform === 'win32') process.exit(0);

const id = 'portrait-action', key = 'sky-test', start = Date.now() - 60000;
const session = { id, name: 'Sky Atlas', startedAt: start, endedAt: start + 37463, startedBy: { via: 'page', agent: 'aside', callerKey: key } };
const dump = { format: 'afr-session', version: 1, session, tabs: [], chunks: [], steps: [] };
const tag = (id, tagName, style, ...childNodes) => ({ id, type: 2, tagName, attributes: { style }, childNodes });
const text = (id, textContent) => ({ id, type: 3, textContent });
for (const [i, name] of ['Venus', 'Mars'].entries()) {
  const tabId = 31 + i, base = start + i * 10000, at = base + (i ? 24449 : 7000);
  const url = `https://atlas.example/${name.toLowerCase()}`;
  const body = tag(5, 'body', 'margin:0;background:#0d1429;color:white;font:24px system-ui',
    tag(6, 'div', 'position:absolute;left:102px;top:96px;color:#8fa5c6;font-size:14px;letter-spacing:3px', text(7, 'SKY ATLAS')),
    tag(8, 'h1', 'position:absolute;left:102px;top:134px;font-size:68px;margin:0', text(9, name)),
    tag(10, 'button', 'position:absolute;left:102px;top:266px;white-space:nowrap;background:#eef5ff;color:#122035;border:0;padding:14px 28px;border-radius:40px;font:bold 18px system-ui', text(11, 'Show moons')),
    tag(12, 'div', 'position:absolute;left:102px;top:346px;color:#74fad7;white-space:nowrap', text(13, '')),
    tag(14, 'div', `position:absolute;left:710px;top:152px;border-radius:50%;width:420px;height:420px;background:radial-gradient(circle at 30% 25%,${i ? '#ffad96,#c14332' : '#ffe0ab,#d08441'} 38%,#142038)`));
  const node = { type: 0, id: 1, childNodes: [{ type: 1, id: 2, name: 'html', publicId: '', systemId: '' }, tag(3, 'html', '', tag(4, 'head', ''), body)] };
  const point = { id: 10, x: 151, y: 292 };
  const events = [
    { type: 4, timestamp: base, data: { href: url, width: 1280, height: 800 } },
    { type: 2, timestamp: base + 1, data: { node, initialOffset: { left: 0, top: 0 } } },
    { type: 3, timestamp: at, data: { source: 2, type: 2, ...point } },
    { type: 3, timestamp: at + 3, data: { source: 0, removes: [{ parentId: 10, id: 11 }], attributes: [],
      adds: [{ parentId: 10, nextId: null, node: text(15, 'Moons revealed') }], texts: [{ id: 13, value: `${name} has ${i ? 'two' : '0'} moons.` }] } },
    { type: 3, timestamp: at + 210, data: { source: 1, positions: [{ ...point, timeOffset: -376 }] } },
    { type: 3, timestamp: at + 2100, data: { source: 3, id: 1, x: 0, y: 0 } },
  ];
  dump.tabs.push({ sessionId: id, tabId, url, title: name });
  dump.chunks.push({ sessionId: id, tabId, events });
  dump.steps.push({ sessionId: id, tabId, ts: at, kind: 'click', verb: 'Clicked', target: 'Show moons', url });
}

function decode(file, portrait) {
  const [w, h] = portrait ? [270, 480] : [412, 232];
  const frames = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${w}:${h}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 96 << 20 });
  const stride = w * h * 3;
  const answers = [], starts = [], widths = [], callouts = [];
  for (let offset = 0; offset < frames.length; offset += stride) {
    const frame = offset / stride;
    // the row crosses the button above its label; the landscape page sits between light margins, which are not the button
    const row = portrait ? 162 : 99, edge = portrait ? 16 : 68;
    const white = [];
    for (let x = edge; x < w - edge; x++) {
      const p = offset + (row * w + x) * 3;
      if (Math.min(frames[p], frames[p + 1], frames[p + 2]) > 198) white.push(x);
    }
    starts.push(white[0]);
    widths.push(white.at(-1) - white[0] + 1);
    let left = w, right = 0, accent = 0;
    for (let y = row; y < row + (portrait ? 52 : 25); y++) for (let x = 0; x < w; x++) {
      const p = offset + (y * w + x) * 3;
      const r = frames[p], g = frames[p + 1], b = frames[p + 2];
      if (g > 110 && g - r > 48 && b - r > 30 && g > b) { left = Math.min(left, x); right = Math.max(right, x); }
      if (portrait && y < row + 16 && x > white.at(-1) && x < white.at(-1) + 25 && r > 146 && r - g > 45 && g > b) accent++;
    }
    if (accent > 4) callouts.push(frame);
    if (right - left > (portrait ? 72 : 38)) answers.push(frame);
  }
  const runs = [];
  for (const n of answers) {
    if (runs.at(-1)?.end === n) runs.at(-1).end++;
    else runs.push({ from: n, end: n + 1 });
  }
  console.log(portrait ? 'Portrait' : 'Landscape', frames.length / stride, 'frames, answers:', runs,
    'button starts:', [...new Set(starts)], 'widths:', [...new Set(widths)], 'callouts:', callouts.length);
  assert.equal(runs.length, 2);
  assert.ok(runs.every(r => r.end - r.from >= 12));
  assert.ok(Math.max(...starts) - Math.min(...starts) <= 2, 'the page did not move');
  assert.ok(widths.every(w => portrait ? w > 45 && w < 90 : w > 25 && w < 55), 'one label inside the whole button on every frame');
  if (portrait) assert.ok(runs.every(r => callouts.some(f => f >= r.from && f < r.end)), 'callout next to each button');
}

const browser = await mediaBrowser({ name: id, dumps: [dump], agent: 'aside' });
try {
  const { ctx } = browser;
  const direct = await browser.cli('direct', id, '--session-key', key, '--zoom', 'false', '--wait', { timeout: 120000 });
  assert.equal(direct.status, 'done');
  const studio = await ctx.page(pageUrl(`viewer.html?session=${id}`));
  await poll(() => studio.evaluate(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs')), 'Studio');
  await studio.evaluate(() => {
    const camera = document.querySelector('#camera');
    if (camera.checked) camera.click();
    document.querySelector('#export').click();
  });
  await poll(() => studio.evaluate(() => document.querySelector('#insExport[data-open]') != null), 'Export pane');
  await studio.evaluate(() => document.querySelector('[data-fmt="9x16"]').click());
  await studio.evaluate(() => document.querySelector('[data-length="walkthrough"]').click());
  await poll(() => studio.evaluate(() => window.__abx.stage.o.format === '9x16' && !window.__abx.stage.o.camera && !document.querySelector('#insExport [data-go]').disabled), 'Vertical with camera off');
  await studio.evaluate(() => {
    window.__abxExportInStudio = true;
    document.querySelector('#insExport [data-go]').click();
  });
  const portrait = await poll(() => ctx.downloads[0]?.file, 'Studio download', 120000);
  if (process.argv[2]) {
    await mkdir(process.argv[2], { recursive: true });
    await cp(direct.video.path, path.join(process.argv[2], 'handback.mp4'));
    await cp(portrait, path.join(process.argv[2], 'portrait.mp4'));
  }
  decode(direct.video.path, false);
  decode(portrait, true);
  const measured = await studio.evaluate(() => {
    const { stage, model } = window.__abx;
    const tab = structuredClone(model.tabs.find(t => t.clicks?.length));
    const body = tab.events.find(e => e.type === 2).data.node.childNodes.find(n => n.tagName === 'html').childNodes.find(n => n.tagName === 'body');
    const result = body.childNodes.find(n => n.id === 12);
    result.attributes.style += ';left:785px';
    const tile = { tab };
    const count = document.querySelectorAll('iframe').length;
    const active = stage.tiles.get(stage.mainId);
    const playhead = active?.r?.getCurrentTime();
    const bounds = stage.portraitFor(tile);
    const mutation = tab.events.find(e => e.data?.source === 0).data;
    result.childNodes[0].textContent = mutation.texts[0].value;
    mutation.texts = [];
    body.childNodes[body.childNodes.indexOf(result)] = { id: 16, type: 2, tagName: 'div', attributes: { style: 'display:none' }, childNodes: [result] };
    const revealed = ['display:contents', 'height:0'].map(style => {
      mutation.attributes = [{ id: 16, attributes: { style } }];
      return stage.portraitFor({ tab });
    });
    result.childNodes.push(...Array.from({ length: 150 }, (_, i) => ({ id: i + 20, type: 3, textContent: ' ' })));
    const overBudget = stage.portraitFor({ tab });
    return { bounds, revealed, overBudget, cached: stage.portraitFor(tile) === bounds, leaked: document.querySelectorAll('iframe').length - count,
      moved: active?.r?.getCurrentTime() !== playhead };
  });
  console.log('Separated result without a recorded region:', measured);
  assert.ok(measured.bounds.left > 0 && measured.bounds.left < 102 / 1280);
  assert.ok(measured.bounds.right > 980 / 1280 && measured.bounds.right < 1);
  for (const revealed of measured.revealed) assert.ok(revealed.right > 980 / 1280 && revealed.right < 1, 'include the result inside a boxless wrapper');
  assert.deepEqual(measured.overBudget, { left: 0, right: 1 });
  assert.ok(measured.cached && !measured.moved && !measured.leaked);
} finally {
  await browser.close();
  await rm(browser.dir, { recursive: true, force: true });
}
