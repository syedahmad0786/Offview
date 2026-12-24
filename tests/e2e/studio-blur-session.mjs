import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';
import { makeAgentTask } from '../fixtures/agent-task.mjs';
import { CLOSING_HOLD_MS } from '../../extension/core/recording-end.js';
import { ffprobe, root } from './export-lib.mjs';

const label = 'Sablepine House', name = 'Mirelle Fernwold', email = 'mirelle.fernwold@example.invalid';
const phone = '+1 (212) 555-0173', reference = '5263 8315 7024 1321';
const task = makeAgentTask({ id: 'blur-session', seconds: 6, start: Date.now() - 60000,
  plan: { 1: { start: 0, clicks: [1], every: 10 }, 2: { start: 3, clicks: [4], every: 10 } } });
for (const { tabId, events } of task.chunks) {
  let id = 20;
  const el = (tagName, content, attributes = {}) => ({ type: 2, id: id++, tagName, attributes,
    childNodes: Array.isArray(content) ? content : [{ type: 3, id: id++, textContent: content }] });
  const field = (key, text, attrs) => el('span', text, { id: key, ...attrs });
  const row = (...items) => el('div', items, { style: 'margin:22px 56px' });
  const who = tabId === 1 ? name : [el('b', 'Mirelle '), el('i', 'Fernwold')];
  const body = events[1].data.node.childNodes[0].childNodes[1];
  body.attributes.style = 'margin:0;background:white;color:#181d20;font:bold 32px/1.4 sans-serif';
  body.childNodes = [
    el('div', [], { style: `height:24px;width:720px;background:${tabId === 1 ? '#007070' : '#933010'}` }),
    row(field('heading', tabId === 1 ? 'Prepare the schedule' : 'Review the schedule')),
    row(field('picked', label)),
    el('p', `Send to ${label} for review.`, { id: 'paragraph', style: 'margin:24px 56px' }),
    row(field('person', who, { itemprop: 'name' }), el('br', []), field('email', email)),
    row(field('phone', phone)),
    row(field('reference', 'Reference ' + reference)),
    row(field('product', 'Meadowglass Almanac', { itemprop: 'name' }), el('br', []), field('domain', 'guide.example.invalid')),
    row(el('button', 'Next', { id: 'next', style: 'font:inherit;color:inherit;background:white;padding:6px 24px' })),
  ];
  for (const e of events) if (e.type === 3) {
    if (e.data.source === 0) e.data.texts = [];
    else Object.assign(e.data, { id: body.childNodes.at(-1).childNodes[0].id, x: 100, y: 645 });
  }
}
task.steps.push({ tabId: 2, ts: task.session.startedAt + 3100, kind: 'focus' },
  { tabId: 0, ts: task.session.startedAt + 100, kind: 'chat', role: 'person', text: 'Inspect both schedules' },
  { tabId: 0, ts: task.session.startedAt + 4200, kind: 'chat', role: 'agent', text: 'Both schedules checked' });

const out = process.argv[2] || fs.mkdtempSync(path.join(os.tmpdir(), 'studio-blur-'));
fs.mkdirSync(out, { recursive: true });
const ext = process.env.ABX_EXT || path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, acceptDownloads: true,
  viewport: { width: 1780, height: 1120 }, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
const errors = [], mismatches = [], measurements = [];
let checks = 0;
const check = (what, ok) => { checks++; if (!ok) mismatches.push(what); };
const target = file => path.join(out, file);
const boxes = {};

const hiddenField = (key, picked) => ['person', 'email', 'phone'].includes(key) || (picked && ['picked', 'paragraph'].includes(key));

async function inspect(page, tab, picked, shot) {
  await page.waitForFunction(id => {
    const s = window.__abx, b = s?.blurs?.get(id);
    return s?.stage?.mainId === id && b?.doc.getElementById('picked') && !b.pending;
  }, tab);
  const state = await page.evaluate(({ tab, label }) => {
    const blur = window.__abx.blurs.get(tab), doc = blur.doc;
    const bounds = {}, marked = {};
    for (const key of ['heading', 'picked', 'paragraph', 'person', 'email', 'phone', 'reference', 'product', 'domain', 'next']) {
      const node = doc.getElementById(key), r = doc.createRange();
      r.selectNodeContents(node);
      if (key === 'paragraph') {
        const i = node.textContent.indexOf(label);
        r.setStart(node.firstChild, i);
        r.setEnd(node.firstChild, i + label.length);
      }
      const { x, y, width, height } = r.getBoundingClientRect();
      bounds[key] = [x, y, width, height];
      marked[key] = node.hasAttribute('data-abx-blur') || [...doc.defaultView.CSS.highlights.get('abx-blur')].some(h =>
        h.compareBoundaryPoints(Range.START_TO_START, r) <= 0 && h.compareBoundaryPoints(Range.END_TO_END, r) >= 0);
    }
    return { bounds, marked, text: doc.getElementById('person').textContent, label: doc.getElementById('picked').textContent };
  }, { tab, label });
  boxes[tab] = state.bounds;
  assert.equal(state.text, name);
  assert.equal(state.label, label);
  for (const [k, v] of Object.entries(state.marked)) check(`${shot} ${k}`, v === hiddenField(k, picked));
  await page.waitForTimeout(350);
  await page.screenshot({ path: target(shot + '.png') });
}

function pixels(movie, key, picked) {
  const { codec, width, height, nb_frames } = ffprobe(movie);
  assert.equal(codec, 'h264');
  // six seconds and the hold after them, 15 pictures a second; a cut ends where it was made
  assert.equal(nb_frames, key.endsWith('cut') ? 83 : (6000 + CLOSING_HOLD_MS) * 15 / 1000);
  assert.deepEqual([width, height], key.endsWith('9x16') ? [1080, 1920] : [1920, 1080]);
  for (const tab of [1, 2]) {
    const file = target(`${key}-${tab}.png`);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-ss', tab === 1 ? '1.5' : '4.5', '-i', movie, '-frames:v', '1', file]);
    const rgb = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: width * height * 3 });
    const marker = tab === 1 ? [0, 112, 112] : [147, 48, 16];
    const stripe = (x, y) => marker.every((v, c) => Math.abs(rgb[(y * width + x) * 3 + c] - v) < 12);
    let left = Math.floor(width / 3), right = left, top = 0;
    while (top < height && !stripe(left, top)) top++;
    while (left > 0 && stripe(left - 1, top + 10)) left--;
    while (right < width && stripe(right, top + 10)) right++;
    assert.ok(right - left > width / 4, `missing page ${key}-${tab}: ${left}..${right}`);
    const scale = (right - left) / 720;
    const ink = {};
    for (const [k, [x, y, w, h]] of Object.entries(boxes[tab])) {
      let n = 0;
      for (let j = Math.ceil(top + y * scale) + 2; j < top + (y + h) * scale - 2; j++) {
        for (let i = Math.ceil(left + x * scale) + 3; i < left + (x + w) * scale - 3; i++) {
          if (rgb[(j * width + i) * 3 + 1] < 110) n++;
        }
      }
      ink[k] = n;
      check(`${key}-${tab} ${k}: ${n} ink pixels`, hiddenField(k, picked) ? n === 0 : n > 30);
    }
    measurements.push({ key, tab, width, height, nb_frames, left, top, scale, ink });
    console.log(key, tab, nb_frames, JSON.stringify(ink));
  }
}

try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', sw.url()).href;
  const editor = await ctx.newPage();
  editor.on('pageerror', e => errors.push(e.message));
  await editor.goto(origin + 'library.html');
  await editor.evaluate(() => chrome.storage.local.set({ abxSettings: { blur: { enabled: true, chosen: true } } })); // Studio starts with blur off
  const id = await editor.evaluate(async dump => {
    const { openDB, importDump } = await import('/db.js'), db = await openDB();
    try { return await importDump(db, dump); } finally { db.close(); }
  }, task);
  const url = origin + 'viewer.html?session=' + id;
  const ready = page => page.waitForFunction(() => window.__abx?.blurs.get(1)?.doc.getElementById('picked') &&
    !document.body.classList.contains('loading-tabs') && document.querySelector('#edits'));
  const persisted = n => editor.waitForFunction(async count => {
    const { get } = await import('/db.js'), s = window.__abx;
    return (await get(s.db, 'sessions', s.sessionId)).blurNodes?.length === count;
  }, n);
  await editor.goto(url + '&t=500');
  await ready(editor);
  await editor.locator('label:has(#camera)').click();
  if (!await editor.locator('#convMask').isVisible()) await editor.click('#convToggle');
  await Promise.all([editor.waitForEvent('load'), editor.click('#convMask')]);
  await ready(editor);
  if (!await editor.locator('.cut-bar').isVisible()) await editor.click('#tlToggle');
  await editor.click('[data-split]');
  await editor.locator('.cut-clip').first().click();
  await editor.click('.cut-bar [data-remove]');
  await editor.keyboard.press('x');
  const point = await editor.evaluate(() => {
    const frame = window.__abx.stage.tiles.get(1).r.iframe, f = frame.getBoundingClientRect();
    const b = frame.contentDocument.getElementById('picked').getBoundingClientRect();
    return [f.left + (b.x + b.width / 2) * f.width / frame.offsetWidth, f.top + (b.y + b.height / 2) * f.height / frame.offsetHeight];
  });
  await editor.mouse.click(...point);
  await editor.keyboard.press('Escape');
  await persisted(1);
  assert.equal(await editor.evaluate(() => window.__abx.model.session.blurNodes[0].text), label);
  await inspect(editor, 1, true, 'picked');
  await editor.click('.cut-bar [data-save]');
  await editor.waitForSelector('#editsDetail .ve-clip');
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  const downloads = fs.mkdtempSync(target('downloads-'));
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.resolve(downloads) });
  const download = async (key, suffix) => {
    for (let i = 0; i < 600; i++) {
      const file = fs.readdirSync(downloads).find(f => f.endsWith(suffix));
      if (file) { fs.renameSync(path.join(downloads, file), target(key + suffix)); return target(key + suffix); }
      await delay(100);
    }
    throw Error(`No ${key} download`);
  };
  for (const picked of [true, false]) {
    const pass = picked ? 'reopened' : 'removed';
    if (!picked) {
      await editor.bringToFront();
      await editor.click('#insTabSteps');
      await editor.focus('#tlView');
      await editor.keyboard.press('Control+z');
      await persisted(0);
      await inspect(editor, 1, false, 'undo');
      await editor.keyboard.press('Control+Shift+z');
      await persisted(1);
      await inspect(editor, 1, true, 'redo');
      await editor.keyboard.press('Control+z');
      await persisted(0);
    }
    await page.bringToFront();
    await page.goto(url + '&t=1500');
    await ready(page);
    assert.equal(await page.getAttribute('#convMask', 'aria-pressed'), 'true');
    await page.keyboard.press('b');
    // with blur off only what was hidden by hand is still covered
    assert.deepEqual(await page.evaluate(() => [window.__abx.blurOn, window.__abx.blurs.get(1).enabled]), [false, picked]);
    if (picked) assert.deepEqual(await page.evaluate(() => { const b = window.__abx.blurs.get(1); b.flush(500); return ['picked', 'email'].map(id => b.doc.getElementById(id).hasAttribute('data-abx-blur') || [...b.doc.defaultView.CSS.highlights.get('abx-blur') || []].some(h => b.doc.getElementById(id).contains(h.startContainer))); }), [true, false]);
    assert.deepEqual(await page.locator('#convList .cv-text').allTextContents(), ['[hidden]', '[hidden]']);
    await page.keyboard.press('b');
    assert.equal(await page.evaluate(() => window.__abx.blurs.get(1).enabled), true);
    await inspect(page, 1, picked, `${pass}-studio-1`);
    await page.evaluate(() => window.__abx.tl.cb.onSeek(window.__abx.model.start + 4500, false));
    await inspect(page, 2, picked, `${pass}-studio-2`);
    for (const fmt of ['16x9', '9x16']) {
      await page.click('#export');
      await page.click('[data-kind="video"]');
      await page.click(`[data-fmt="${fmt}"]`);
      await page.click('[data-length="full"]');
      await page.click('[data-go]');
      const key = `${pass}-${fmt}`;
      pixels(await download(key, '.mp4'), key, picked);
    }
    await page.click('#insTabHistory');
    await page.click('[data-version="1"] [data-act="show"]');
    await page.click('#editsDetail [data-act="export"]');
    await page.waitForFunction(() => /downloads/.test(document.querySelector('.ve-job')?.textContent) || document.querySelector('.ve-job.ve-bad'));
    assert.match(await page.textContent('.ve-job'), /downloads/);
    pixels(await download(`${pass}-cut`, '.mp4'), `${pass}-cut`, picked);
    if (picked) {
      await page.click('#export');
      await page.click('[data-kind="handoff"]');
      await page.click('[data-go]');
      const html = fs.readFileSync(await download(pass, '.html'), 'utf8');
      const payloads = [...html.matchAll(/<script type="application\/octet-stream" id="[^"]+">([^<]+)<\/script>/g)]
        .map(m => gunzipSync(Buffer.from(m[1], 'base64')).toString());
      assert.equal(payloads.length, 3);
      for (const word of [label, 'Mirelle', 'Fernwold', 'Inspect both schedules', email, phone]) check(`HTML: ${word}`, !payloads.join('').includes(word));
      for (const lane of payloads.slice(1)) check('HTML: readable controls and reference', lane.includes('Next') && lane.includes(reference));
    }
  }
  const { stored, events } = await page.evaluate(async id => {
    const { listEdits, openMediaDB } = await import('/core/media-db.js');
    const { loadSession } = await import('/db.js');
    const raw = await loadSession(window.__abx.db, id);
    return { events: raw.chunks.map(c => c.events),
      stored: JSON.stringify([await chrome.storage.local.get(['abxSettings', 'abxViewer']), await listEdits(await openMediaDB(), id)]) };
  }, id);
  assert.deepEqual(events, task.chunks.map(c => c.events));
  for (const word of [name, label, email]) assert.ok(!stored.includes(word));
  const contacts = await page.evaluate(async () => {
    const frame = document.body.appendChild(document.createElement('iframe'));
    const doc = frame.contentDocument;
    doc.body.innerHTML = `
      <div><span itemprop="name" id="late"><b>Eloise</b> Starling</span><br><span id="details"></span></div>
      <div><span>+1 (212) 555-0193</span> <span itemprop="name" id="phone">Della Kilnside</span></div>
      <div itemtype="urn:catalog:Product"><span itemprop="name" id="book">Briarfold Stories</span><br>shop@example.invalid</div>
      <div><button itemprop="name" id="action">Launch Everglen</button><br>agent@example.invalid</div>
      <div><span itemprop="name" id="article">Wildthorn Papers</span><p>Send amendments to letters@example.invalid</p></div>
      <div><span id="unmarked">Rosa Lindvale</span><br>rosa@example.invalid</div>
      <div><span class="author" id="author"></span></div>`;
    const b = window.__abx.blurMod.createBlur(doc);
    const marked = () => {
      b.flush();
      return [...doc.querySelectorAll('[id][data-abx-blur]')].map(el => el.id);
    };
    const initial = marked();
    doc.querySelector('#details').textContent = 'eloise@example.invalid';
    await Promise.resolve();
    const changed = marked();
    doc.querySelector('#author').textContent = 'Tunde Bakare';
    await Promise.resolve();
    const author = marked().includes('author');
    b.setOptions({ names: false });
    const off = marked();
    const prefix = ' '.repeat(ABX.detect.MAX_SCAN - 6);
    const call = 'Phone: +1 (212) 555-0173';
    const line = doc.body.appendChild(doc.createElement('p'));
    line.textContent = prefix + call + ' today';
    await Promise.resolve();
    b.setOptions({ names: false, terms: ['Phone: +1'] });
    b.flush();
    const overlap = b.ranges(line.firstChild)?.map(([a, z]) => line.textContent.slice(a, z));
    b.detach();
    frame.remove();
    return { initial, changed, author, off, overlap };
  });
  fs.writeFileSync(target('pixels.json'), JSON.stringify({ checks, boxes, measurements, mismatches, contacts }, null, 2));
  assert.deepEqual(errors, []);
  assert.deepEqual(mismatches, []);
  assert.deepEqual(contacts, { initial: ['phone', 'unmarked'], changed: ['late', 'details', 'phone', 'unmarked'], author: true, off: ['details'], overlap: ['Phone: ' + phone] });
  console.log(`PASS ${checks} region and payload checks: Studio, save, reopen, undo/redo, protected HTML and 6 MP4 downloads`);
} finally { await ctx.close(); }
