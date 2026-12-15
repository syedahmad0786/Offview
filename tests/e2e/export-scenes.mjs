import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright';
import { root, blockedReplayAsset, finishExport, unfoldExport } from './export-lib.mjs';

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'abx-scenes-'));
fs.mkdirSync(out, { recursive: true });
const start = 1765000000000;
const sessionId = 'scene-e2e';
const hosts = ['mail.example.test', 'docs.example.test', 'idle.example.test'];
const stripes = ['#ff00b4', '#00ff38', '#0048ff'];
const urls = hosts.map((h) => `https://${h}/private-path?token=private-token`);
const tabs = urls.map((url, i) => ({ sessionId, tabId: i + 1, url, title: 'A private page title' }));
const chunks = tabs.map(({ tabId, url }) => ({
  sessionId, tabId, pageId: 'p1', t0: start, t1: start + 9000,
  events: [
    { type: 4, timestamp: start, data: { href: url, width: 1280, height: 720 } },
    { type: 2, timestamp: start + 10, data: { node: { type: 0, id: 1, childNodes: [
      { type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
        { type: 2, id: 3, tagName: 'body', attributes: { style: `background:${['#e7c6af', '#a6c0ae', '#88a9bd'][tabId - 1]}` }, childNodes: [
          { type: 2, id: 4, tagName: 'h1', attributes: {}, childNodes: [{ type: 3, id: 5, textContent: `Replay ${tabId}` }] },
          { type: 2, id: 6, tagName: 'div', attributes: { style: `position:fixed;left:20%;top:10%;width:10%;height:80%;background:${stripes[tabId - 1]}` }, childNodes: [] },
        ] },
      ] },
    ] }, initialOffset: { left: 0, top: 0 } } },
    { type: 3, timestamp: start + 9000, data: { source: 0, adds: [], removes: [], texts: [], attributes: [] } },
  ],
}));
const steps = [[1, 800], [2, 7000]].map(([tabId, ts]) => ({
  sessionId, tabId, ts: start + ts, url: urls[tabId - 1],
  kind: tabId === 1 ? 'click' : 'nav', label: tabId === 1 ? 'Clicked “Continue”' : 'Went to Docs',
}));
const recording = { format: 'afr-session', version: 1, session: { id: sessionId, name: 'Scene check', startedAt: start, endedAt: start + 9000 }, tabs, chunks, steps };
const fixture = path.join(out, 'fixture.json');
fs.writeFileSync(fixture, JSON.stringify(recording));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-scene-extension-'));
const ext = path.join(temp, 'extension');
fs.cpSync(path.join(root, 'extension'), ext, { recursive: true });
fs.copyFileSync(fixture, path.join(ext, 'fixture.json'));
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, viewport: null, acceptDownloads: true,
  args: ['--screen-info={0,0 1920x1080}', '--window-size=1920,1080', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
const errors = [];
const rgbFrames = (file) => {
  const bytes = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'crop=2:2:960:300,format=rgb24', '-threads', '1', '-f', 'rawvideo', '-']);
  return Array.from({ length: bytes.length / 12 }, (_, i) => [...bytes.subarray(i * 12, i * 12 + 3)]);
};
const near = (rgb, color, tolerance = 14) => rgb.every((c, i) => Math.abs(c - color[i]) <= tolerance);
function checkSelected(file, selected, expectedFrames) {
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=64:36:flags=neighbor,format=rgb24', '-threads', '1', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
  const colors = stripes.map(s => Buffer.from(s.slice(1), 'hex'));
  const stride = 64 * 36 * 3;
  assert.ok(expectedFrames > 0);
  assert.equal(pixels.length, expectedFrames * stride);
  for (let start = 0; start < pixels.length; start += stride) {
    const counts = [0, 0, 0];
    for (let i = start; i < start + stride; i += 3) {
      for (const [j, c] of colors.entries()) if (near(pixels.subarray(i, i + 3), c)) counts[j]++;
    }
    assert.ok(counts[selected] >= 4, `Missing selected stripe in frame ${start / stride}: ${counts}`);
    assert.ok(counts.every((n, i) => i === selected || n === 0), `Unselected stripe in frame ${start / stride}: ${counts}`);
  }
}
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource|ERR_|net::|favicon/.test(m.text()) && !blockedReplayAsset(m.text())) errors.push(m.text()); });
  await page.goto(new URL('viewer.html?demo=fixture.json', sw.url()).href);
  await page.waitForFunction(() => window.__abx?.stage);
  const open = async () => { await page.locator('#export').click(); await page.locator('#insExport[data-open]').waitFor(); await unfoldExport(page); };
  await open();
  assert.equal(await page.locator('[data-layout="director"]').getAttribute('aria-pressed'), 'true');
  const checkboxes = () => page.locator('[data-scene-tab]').evaluateAll((nodes) => nodes.map((n) => [n.checked, n.disabled]));
  await page.locator('[data-scene-tab]').first().waitFor({ timeout: 2000 });
  await page.screenshot({ path: path.join(out, 'director-default.png') });
  assert.deepEqual(await checkboxes(), [[true, false], [true, false], [false, false]]);
  assert.equal(await page.locator('[data-opt="titleCard"]').isChecked(), false);
  await page.locator('[data-hide-tab]').nth(1).check();
  await page.locator('[data-close]').click();
  await page.reload();
  await page.waitForFunction(() => window.__abx?.stage);
  await open();
  assert.deepEqual(await checkboxes(), [[true, false], [false, true], [false, false]]);
  await page.locator('[data-acted-tabs]').click();
  assert.deepEqual(await checkboxes(), [[true, false], [false, true], [false, false]]);
  await page.locator('[data-hide-tab]').nth(1).uncheck();
  await page.locator('[data-hide-tab]').nth(2).check();
  assert.deepEqual(await checkboxes(), [[true, false], [true, false], [false, true]]);
  await page.locator('[data-scene-tab]').nth(0).uncheck();
  await page.locator('[data-scene-tab]').nth(1).uncheck();
  assert.equal(await page.locator('[data-go]').isDisabled(), true);
  await page.locator('[data-acted-tabs]').click();
  assert.deepEqual(await checkboxes(), [[true, false], [true, false], [false, true]]);
  await page.locator('[data-opt="separate"]').check();
  // a title card per scene is Full recording's and a selection's: the walkthrough places its own cards
  await page.locator('#insTabStyle').click();
  assert.deepEqual(await page.locator('[data-opt="titleCard"]').evaluate((i) => [i.disabled, i.checked, i.closest('label').textContent]), [true, false, 'Short title card per sceneThe walkthrough places its own cards']);
  await page.locator('#insTabExport').click();
  await page.locator('[data-length="full"]').click();
  await page.locator('#insTabStyle').click();
  assert.deepEqual(await page.locator('[data-opt="titleCard"]').evaluate((i) => [i.disabled, i.closest('label').textContent]), [false, 'Short title card per sceneShow the site name for 0.8 seconds']);
  await page.locator('[data-opt="titleCard"]').check();
  await page.locator('#insTabExport').click();
  await page.locator('[data-speed="2"]').click();
  await page.screenshot({ path: path.join(out, 'director-clips.png') });
  await page.setViewportSize({ width: 1280, height: 720 });
  const footer = await page.locator('[data-go]').boundingBox();
  assert.ok(footer.y + footer.height < 720, 'Export stays visible with a scrollable form at 720px');
  await page.setViewportSize({ width: 1920, height: 1080 });
  page.once('download', (d) => { page.__abxDownload = d; });
  const t0 = Date.now();
  await page.locator('[data-go]').click();
  const result = await finishExport(page, out, t0, { timeoutMs: 120000 });
  assert.equal(result.info?.status, 'done', JSON.stringify(result.info));
  const archive = result.file;
  assert.ok(archive?.endsWith('-scenes.zip'), archive);
  const chapters = execFileSync('unzip', ['-p', archive, 'chapters.txt'], { encoding: 'utf8' });
  assert.match(chapters, /^00:00:00\.000\tmail\.example\.test\n00:00:0\d\.\d{3}\tdocs\.example\.test\n$/);
  const files = execFileSync('unzip', ['-Z1', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.equal(files.length, 3);
  const fps = result.info.diag.fps;
  const cardFrames = Math.round(fps * 0.8);
  let clipFrames = 0;
  const bodyColors = [[231, 198, 175], [166, 192, 174]];
  for (const [i, file] of files.filter((f) => f !== 'chapters.txt').entries()) {
    assert.match(file, /^scene-00[12]\.(mp4|webm)$/);
    const clip = path.join(out, file);
    fs.writeFileSync(clip, execFileSync('unzip', ['-p', archive, file]));
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_streams', '-of', 'json', clip], { encoding: 'utf8' })).streams[0];
    assert.equal(probe.width, 1920);
    assert.equal(probe.height, 1080);
    assert.ok(Number(probe.nb_read_frames) > cardFrames);
    const rgb = rgbFrames(clip);
    assert.equal(rgb.length, Number(probe.nb_read_frames));
    assert.ok(rgb.slice(0, cardFrames).every((px) => near(px, [238, 232, 222])), `${cardFrames} cream title-card frames in clip ${i + 1}: ${rgb.slice(0, cardFrames)}`);
    assert.ok(rgb.slice(cardFrames + 1).every((px) => near(px, bodyColors[i])), `Only tab ${i + 1} in clip ${i + 1}: ${rgb.slice(cardFrames + 1)}`);
    if (i === 0) assert.match(chapters, new RegExp(`\\n00:00:${(rgb.length / fps).toFixed(3).padStart(6, '0').replace('.', '\\.')}\\tdocs`));
    clipFrames += Number(probe.nb_read_frames);
  }
  assert.equal(clipFrames, result.info.frames);
  await open();
  assert.equal(await page.locator('[data-opt="separate"]').isChecked(), false);
  assert.equal(await page.locator('[data-opt="titleCard"]').isChecked(), false);
  page.__abxDownload = null;
  page.once('download', (d) => { page.__abxDownload = d; });
  await page.locator('[data-go]').click();
  const joined = await finishExport(page, out, Date.now(), { timeoutMs: 120000 });
  assert.equal(joined.info?.status, 'done', JSON.stringify(joined.info));
  const frames = rgbFrames(joined.file);
  assert.ok(near(frames[0], bodyColors[0]) && near(frames.at(-1), bodyColors[1]));
  const fade = frames.filter((rgb) => !bodyColors.some((c) => near(rgb, c)));
  assert.ok(fade.length > 0 && fade.length < 10, `Expected a quick fade between tabs, saw ${fade.length} intermediate frames`);
  for (const [selected, layout] of ['director', 'grid', 'director'].entries()) {
    await open();
    await page.locator(`[data-layout="${layout}"]`).click();
    await page.locator('[data-hide-tab]').nth(2).uncheck();
    for (let i = 0; i < 3; i++) await page.locator('[data-scene-tab]').nth(i).setChecked(i === selected);
    await page.evaluate(() => { window.__abxLastExport = null; });
    page.__abxDownload = null;
    page.once('download', d => { page.__abxDownload = d; });
    await page.locator('[data-go]').click();
    const single = await finishExport(page, out, Date.now(), { timeoutMs: 120000 });
    assert.equal(single.info?.status, 'done', JSON.stringify(single.info));
    checkSelected(single.file, selected, single.info.frames);
    console.log(`${layout}: only tab ${selected + 1}'s stripe in all ${single.info.frames} decoded frames`);
  }
  assert.deepEqual(errors, []);
  const indexed = structuredClone(recording);
  indexed.session.id = 'scene-indexed-activity';
  indexed.session.endedAt = start + 31 * 60000;
  indexed.steps = [{ tabId: 1, kind: 'focus', ts: start + 800 }];
  indexed.chunks[1].events.splice(2, 0, { timestamp: start + 7000, type: 3, data: { source: 3, id: 1, x: 0, y: 100 } });
  indexed.chunks.forEach(c => { c.pageId += `-${c.tabId}`; });
  const indexedId = await page.evaluate(async dump => {
    const { openDB, importDump } = await import(chrome.runtime.getURL('db.js'));
    const db = await openDB();
    try { return await importDump(db, dump); } finally { db.close(); }
  }, indexed);
  await page.goto(new URL(`viewer.html?session=${indexedId}`, sw.url()).href);
  await page.waitForFunction(() => window.__abx?.stage);
  await open();
  await page.screenshot({ path: path.join(out, 'indexed-activity.png') });
  assert.deepEqual(await checkboxes(), [[true, false], [true, false], [false, false]]);
  await page.locator('[data-hide-tab]').nth(1).check();
  await page.locator('[data-close]').click();
  await open();
  assert.deepEqual(await checkboxes(), [[true, false], [false, true], [false, false]]);
  await page.locator('[data-hide-tab]').nth(1).uncheck();
  assert.deepEqual(await checkboxes(), [[true, false], [true, false], [false, false]]);
  console.log(`ok Director defaults, persistent hidden tab, two decoded clips (${clipFrames} frames) including navigation-only, site-only chapters, title cards, ${fade.length} transition frames, and indexed focus/scroll selection`);
} finally {
  await ctx.close();
  fs.rmSync(temp, { recursive: true, force: true });
}
