// A recording that is renamed, gets a message, or changes in another page while Studio has it open can still be exported,
// also when that happens during the export. Something hidden or cut during the export still stops it, and what was hidden
// in another page before it is hidden in the video.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startExport, exportWindow, finishExport, finishBackgroundExport, ffprobe } from './export-lib.mjs';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-after-edit-'));
const extension = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const start = 1765000000000, url = 'https://example.test/';
const options = { kind: 'video', fps: 30, speed: 1, skip: false, captions: false, trail: false, camera: false };
const recording = (id, seconds, moving = seconds) => ({
  format: 'afr-session', version: 2, session: { id, name: 'Before', startedAt: start, endedAt: start + seconds * 1000 }, tabs: [{ tabId: 1, url }],
  chunks: [{ tabId: 1, pageId: 'p1', t0: start, t1: start + seconds * 1000, events: [
    { type: 4, timestamp: start, data: { href: url, width: 1280, height: 720 } },
    { type: 2, timestamp: start + 1, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
      { type: 2, id: 3, tagName: 'body', attributes: { style: 'background:#ab7559' }, childNodes: [{ type: 2, id: 4, tagName: 'p', attributes: {}, childNodes: [{ type: 3, id: 5, textContent: 'Neralza Nolan' }] }] }] }] } } },
    ...Array.from({ length: moving * 10 }, (_, i) => ({ type: 3, timestamp: start + (i + 1) * 100, data: { source: 0, texts: [], adds: [], removes: [], attributes: [{ id: 4, attributes: { style: `width:${100 + i % 30}px;background:#377aba` } }] } })),
    { type: 3, timestamp: start + seconds * 1000, data: { source: 0, texts: [], adds: [], removes: [], attributes: [] } },
  ] }],
  steps: [{ tabId: 1, ts: start + 400, kind: 'click', target: 'Fixture', url }],
});
const ctx = await chromium.launchPersistentContext(path.join(work, 'profile'), { channel: 'chromium', headless: true, acceptDownloads: true, viewport: null,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--auto-accept-this-tab-capture', '--window-size=1920,1080', '--screen-info={0,0 1920x1080}'] });
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const control = await ctx.newPage();
await control.goto(new URL('/settings.html', sw.url()).href);

const add = (dump) => control.evaluate(async (dump) => { const { importDump, openDB } = await import('/db.js'); const db = await openDB(); try { return await importDump(db, dump); } finally { db.close(); } }, dump);
const send = async (message) => { const r = await control.evaluate((m) => chrome.runtime.sendMessage(m), message); assert.equal(r?.error, undefined, JSON.stringify(r)); return r; };
const say = (id, text) => control.evaluate(async ({ id, text, ts }) => {
  const { openDB, writeChatRows } = await import('/db.js');
  const db = await openDB();
  try { return (await writeChatRows(db, id, [{ sessionId: id, tabId: 0, ts, kind: 'chat', role: 'agent', text, src: 'post', mid: 'm-' + text }])).added; } finally { db.close(); }
}, { id, text, ts: start + 1500 });

const loaded = (studio) => studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
async function open(id, inWindow = false) {
  const studio = await ctx.newPage();
  if (inWindow) await studio.addInitScript(() => { window.__abxExportInStudio = true; });
  await studio.goto(new URL('/viewer.html?session=' + encodeURIComponent(id), sw.url()).href);
  await loaded(studio);
  await studio.bringToFront();
  return studio;
}
async function rename(studio, name) {
  await studio.fill('#name', name);
  await studio.press('#name', 'Enter');
  await studio.waitForFunction((name) => window.__abx.model.session.name === name, name);
}
async function made(studio, inWindow, seconds) {
  const out = inWindow ? await finishExport(studio, work, Date.now(), { timeoutMs: 90000 }) : await finishBackgroundExport(studio, sw, work, { timeoutMs: 90000 });
  assert.equal(out.info?.status, 'done', JSON.stringify({ status: out.info?.status, message: out.info?.message }));
  assert(Math.abs(ffprobe(out.file).duration - seconds) < 3, 'a video of about ' + seconds + ' s');
  return out.file;
}
// Pixels of the paragraph's own blue in the picture at two seconds.
function blue(file) {
  const px = execFileSync('ffmpeg', ['-v', 'error', '-ss', '2', '-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
  let n = 0;
  for (let i = 0; i < px.length; i += 3) if (Math.abs(px[i] - 55) < 14 && Math.abs(px[i + 1] - 122) < 14 && Math.abs(px[i + 2] - 186) < 14) n++;
  return n;
}
// Studio reads a recording that changed elsewhere again, and then opens Export by itself.
async function reread(studio) {
  await studio.evaluate(() => { window.__abxBefore = true; });
  await studio.click('#export');
  await studio.waitForFunction(() => !window.__abxBefore && window.__abx?.stage && !document.body.classList.contains('loading-tabs'), null, { timeout: 15000 });
  await studio.waitForSelector('#insExport[data-open]', { timeout: 15000 });
  await studio.click('#export');
}

let failed = 0;
async function check(name, run) {
  try { await run(); console.log('PASS ' + name); }
  catch (e) { failed++; console.log(`FAIL ${name} :: ${String(e.message).split('\n')[0].slice(0, 300)}`); }
  for (const page of ctx.pages()) if (/viewer\.html|export\.html/.test(page.url())) await page.close().catch(() => {});
}
try {
  for (const blur of [false, true]) for (const inWindow of [false, true]) await check(`rename, then export: blur ${blur ? 'on' : 'off'}, ${inWindow ? 'export window' : 'background'}`, async () => {
    const studio = await open(await add(recording(`rename-${blur}-${inWindow}`, 5)), inWindow);
    await rename(studio, 'After');
    await startExport(studio, { ...options, blur });
    await made(studio, inWindow, 7);
  });
  await check('rename with Export already open', async () => {
    const studio = await open(await add(recording('pane-open', 5)));
    await studio.click('#export');
    await studio.waitForSelector('#insExport[data-open]');
    await rename(studio, 'After');
    await studio.evaluate(() => { window.__abxLastExport = null; });
    await studio.click('[data-kind="video"]');
    await studio.click('[data-go]');
    await made(studio, false, 7);
  });
  await check('rename a recording over 30 minutes, then export', async () => {
    const studio = await open(await add(recording('long', 31 * 60, 6)), true);
    await rename(studio, 'After');
    const length = await studio.evaluate(() => window.__abx.model.end - window.__abx.model.playStart);
    await startExport(studio, { ...options, blur: false, range: { from: 0, to: 6000 / length } });
    await made(studio, true, 6);
  });
  await check('Studio blur switched on, then export', async () => {
    const id = await add(recording('blur-switch', 5));
    const studio = await open(id);
    await studio.click('#blur');
    await startExport(studio, options);
    await made(studio, false, 7);
  });
  for (const [name, change, seen] of [
    ['renamed', (id) => send({ cmd: 'session.rename', id, name: 'From the Library' }), (s) => s.name === 'From the Library'],
    ['given a message', async (id) => assert.equal(await say(id, 'Done'), 1), (s) => s.chat === 1],
    ['trimmed', (id) => send({ cmd: 'session.trim', id, range: { from: start, to: start + 4000 } }), (s) => s.seconds < 5],
  ]) await check(name + ' in another page while Studio is open, then export', async () => {
    const id = await add(recording('elsewhere-' + name.split(' ')[0], 8));
    const studio = await open(id);
    await change(id);
    await reread(studio);
    const now = await studio.evaluate(() => { const { model: m } = window.__abx; return { name: m.session.name, chat: m.chat.length, seconds: (m.end - m.start) / 1000 }; });
    assert(seen(now), 'Studio shows the change: ' + JSON.stringify(now));
    await startExport(studio, { ...options, blur: false });
    await made(studio, false, name === 'trimmed' ? 6 : 10);
  });
  const hide = (id) => send({ cmd: 'session.blurNodes', id, blurNodes: [{ tabId: 1, nodeId: 4, text: 'Neralza Nolan' }] });
  for (const long of [false, true]) for (const [edit, here] of [
    ['nothing', null], ['a rename', (studio) => rename(studio, 'After')],
    ['blur on and off', async (studio) => { await studio.click('#blur'); await studio.click('#blur'); }],
    ['a rename and blur on and off', async (studio) => { await rename(studio, 'After'); await studio.click('#blur'); await studio.click('#blur'); }],
  ]) await check(`hidden in another page, then ${edit} in Studio, then export: ${long ? 'over' : 'under'} 30 minutes`, async () => {
    const id = await add(recording(`hidden-${long}-${edit.replaceAll(' ', '-')}`, long ? 31 * 60 : 6, 6));
    const studio = await open(id, true);
    const length = await studio.evaluate(() => window.__abx.model.end - window.__abx.model.playStart);
    const video = async () => {
      await startExport(studio, { ...options, blur: false, ...(long && { range: { from: 0, to: 6000 / length } }) });
      return blue(await made(studio, true, long ? 6 : 8));
    };
    if (!here) assert(await video() > 100, 'before it is hidden it can be seen');
    await hide(id);
    await here?.(studio);
    if (!long) await reread(studio);
    assert.equal(await video(), 0, 'what was hidden stays hidden');
  });
  for (const [name, change, ok] of [
    ['a rename', (id) => send({ cmd: 'session.rename', id, name: 'Meanwhile' }), true],
    ['a new message', (id) => say(id, 'Late reply'), true],
    ['something hidden', hide, false],
    ['something hidden and then a rename', async (id) => { await hide(id); await send({ cmd: 'session.rename', id, name: 'Meanwhile' }); }, false],
    ['a rename and then another window mask', async (id) => { await send({ cmd: 'session.rename', id, name: 'Meanwhile' }); await send({ cmd: 'session.screenBlur', id, boxes: [] }); }, false],
    ['a trim', (id) => send({ cmd: 'session.trim', id, range: { from: start, to: start + 9000 } }), false],
  ]) await check(`${name} during the export ${ok ? 'does not stop it' : 'stops it'}`, async () => {
    const id = await add(recording('during-' + name.replaceAll(' ', '-'), 25));
    const studio = await open(id, true);
    await startExport(studio, { ...options, blur: false });
    const page = await exportWindow(studio);
    await page.waitForFunction(() => window.__abxExportDiag?.recv > 5, null, { polling: 50, timeout: 30000 });
    await change(id);
    if (ok) return made(studio, true, 27);
    await studio.waitForFunction(() => window.__abxLastExport?.status, null, { timeout: 90000 });
    assert.equal(await studio.evaluate(() => window.__abxLastExport.status), 'failed');
    assert.equal(studio.__abxDownload, null, 'nothing is saved');
  });
  console.log(failed ? failed + ' failed' : 'All passed');
  process.exitCode = failed ? 1 : 0;
} finally {
  await ctx.close();
  fs.rmSync(work, { recursive: true, force: true });
}
