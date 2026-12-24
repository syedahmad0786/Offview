import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { makeAgentTask } from '../fixtures/agent-task.mjs';
import { ffprobe, finishExport, root, startExport } from './export-lib.mjs';
import { blurOn } from './blur-on.mjs';
import { CLOSING_HOLD_MS } from '../../extension/core/recording-end.js';

const name = 'Tessa Linden', label = `Google Account: ${name} (bridgeqa@example.org)`;
const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-account-'));
fs.mkdirSync(out, { recursive: true });
const ext = process.env.ABX_EXT || path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', viewport: { width: 1440, height: 900 },
  args: [`--load-extension=${ext}`, `--disable-extensions-except=${ext}`, '--host-resolver-rules=MAP * ~NOTFOUND'] });
const errors = [];

function recording(hint) {
  const task = makeAgentTask({ seconds: 7, plan: { 1: { start: 0, clicks: [1.1, 4.1], every: 10 } } });
  const { events } = task.chunks[0], start = task.session.startedAt;
  const text = (id, textContent) => ({ type: 3, id, textContent });
  const el = (id, tagName, attributes, ...childNodes) => ({ type: 2, id, tagName, attributes, childNodes });
  const red = { style: 'color:#ed0024;font-weight:bold' };
  const body = events[1].data.node.childNodes[0].childNodes[1];
  body.attributes.style = 'margin:60px auto;width:480px;background:white;font:32px/1.5 sans-serif';
  body.childNodes = [
    el(10, 'button', hint, text(11, 'Account')),
    el(12, 'div', { ...red, id: 'identity' }, text(13, name)),
    el(14, 'h1', {}, text(15, 'Orchard field notes')),
    el(16, 'p', { style: 'color:#137c45' }, text(17, 'Rows of linden trees by the park. Opened in 2024.')),
    el(18, 'main', red),
  ];
  const change = events.find(e => e.type === 3 && e.data.source === 0);
  change.timestamp = start + 3950;
  change.data.texts = [];
  change.data.adds.push({ parentId: 18, nextId: null, node: text(19, name) });
  events.sort((a, b) => a.timestamp - b.timestamp);
  for (const step of task.steps) step.target = `Contact ${name}`;
  return task;
}

function checkVideo(file, fmt) {
  const { codec, width, height, nb_frames } = ffprobe(file);
  assert.equal(codec, 'h264');
  const played = 105 + CLOSING_HOLD_MS * 15 / 1000; // seven seconds at 15 pictures each, and the hold of the last change
  assert.deepEqual([width, height, nb_frames], fmt === '16x9' ? [1920, 1080, played] : [1080, 1920, played]);
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=iw/4:ih/4,format=rgb24',
    '-f', 'rawvideo', '-'], { maxBuffer: 96 << 20 });
  const stride = width * height * 3 / 16;
  assert.equal(pixels.length, stride * nb_frames);
  let exposed = 0, publicFrames = 0;
  for (let f = 0; f < nb_frames; f++) {
    let red = 0, green = 0;
    for (let i = f * stride; i < (f + 1) * stride; i += 3) {
      const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
      if (r > 160 && g < 80 && b < 100) red++;
      if (g > 90 && g - r > 44 && g - b > 20) green++;
    }
    if (red > 5) exposed++;
    if (green > 20) publicFrames++;
  }
  console.log(fmt, { exposed, publicFrames, nb_frames });
  assert.equal(exposed, 0);
  assert.equal(publicFrames, nb_frames);
}

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href, page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  const open = async (hint, t) => {
    await page.goto(origin + 'library.html');
    await blurOn(page);
    const id = await page.evaluate(async task => {
      const { openDB, importDump } = await import('/db.js'), db = await openDB();
      try { return await importDump(db, task); } finally { db.close(); }
    }, recording(hint));
    await page.goto(`${origin}viewer.html?session=${id}&t=${t}`);
    await page.waitForFunction(() => window.__abx?.blurs.get(1)?.doc.querySelector('h1') &&
      !document.body.classList.contains('loading-tabs'));
  };
  // Covers Studio's own renderer (Save as); the background route is covered by studio-page-blur and studio-reversible-blur.
  await page.addInitScript(() => { window.__abxExportInStudio = true; });
  await page.addInitScript(name => {
    if (window !== top) return;
    window.accountSamples = [];
    function sample() {
      requestAnimationFrame(sample);
      const log = document.querySelector('#log');
      const doc = document.querySelector('.tile.is-main iframe')?.contentDocument;
      const exposed = [...doc?.querySelectorAll('#identity, main') || []].some(el => el.textContent === name && !el.hasAttribute('data-abx-blur'));
      if (log?.querySelector('[data-i]')) window.accountSamples.push(exposed || log.innerText.includes(name) ||
        [...document.querySelectorAll('#log [aria-label], .mk[aria-label]')].some(el => el.ariaLabel.includes(name)));
    }
    requestAnimationFrame(sample);
  }, name);
  for (const t of [5300, 300]) {
    await open(t === 5300 ? { 'aria-label': 'Settings', title: label } : { 'aria-label': label }, t);
    if (t === 300) {
      await page.click('#play');
      await page.waitForFunction(() => {
        const s = window.__abx;
        if (s.T < s.model.start + 5300) return false;
        if (s.playing) document.querySelector('#play').click();
        return true;
      });
    }
    await page.waitForFunction(() => window.accountSamples.length && window.__abx.blurs.get(1).doc.querySelector('main').textContent);
    const result = await page.evaluate(() => {
      const s = window.__abx, doc = s.blurs.get(1).doc;
      return { known: [...s.knownNames], self: [...s.selfTerms], leaked: window.accountSamples.some(Boolean),
        masked: doc.querySelectorAll('[data-abx-blur="text"]').length, clicks: document.querySelectorAll('#log .l .abx-redact').length,
        public: !doc.querySelector('p').hasAttribute('data-abx-blur') && !doc.defaultView.CSS.highlights.get('abx-blur').size };
    });
    console.log(t, result);
    assert.deepEqual(result, { known: [name], self: ['bridgeqa'], leaked: false, masked: 2, clicks: 2, public: true });
  }
  for (const fmt of ['16x9', '9x16']) {
    const t0 = await startExport(page, { kind: 'video', format: fmt, cut: 'full', camera: false, captions: true, fps: 15 });
    const { file, info } = await finishExport(page, out, t0, { timeoutMs: 45000 });
    assert.equal(info?.status, 'done');
    checkVideo(file, fmt);
  }
  await open({}, 5300);
  // without the account hint the name is still caught as a bare name, and the park is not
  const bare = await page.evaluate(() => [...window.__abx.knownNames]);
  assert.ok(bare.includes(name) && !bare.some(n => n.includes('Park')), JSON.stringify(bare));
  await page.evaluate(v => {
    const d = window.__abx.blurs.get(1).doc;
    window.accountSamples = [];
    d.querySelector('button').setAttribute('title', v);
  }, label);
  await page.waitForFunction(() => window.__abx.blurs.get(1).doc.querySelector('main').hasAttribute('data-abx-blur'));
  await page.waitForFunction(() => window.accountSamples.length && document.querySelectorAll('#log .l .abx-redact').length === 2);
  assert.ok(await page.evaluate(() => window.accountSamples.length && !window.accountSamples.some(Boolean)));
  assert.deepEqual(errors, []);
} finally { await ctx.close(); }
