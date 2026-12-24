// A recording with more different typed words than its list of tags holds (it says overflow): every export without blur
// is made, for the agent and in Studio, and keeps out what was typed as a secret before and after that moment. A covered
// export is refused, because its cover cannot be verified.
// Usage: node tests/e2e/typed-overflow.mjs
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { openBrowser } from '../../agent/browser.mjs';
import { extensionPage } from '../../agent/keeper.mjs';
import { closeLibrary } from '../../agent/library.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { taskRoot } from '../../agent/tasks.mjs';
import { restrictToUser } from '../../agent/winacl.mjs';
import { poll } from './agent-video-browser.mjs';
import { libraryProfile } from './library-lib.mjs';

import { gunzipSync } from 'node:zlib';

for (const name of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'OFFVIEW_TASK_TOKEN']) delete process.env[name];
const stock = process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable';
const testing = process.env.OFFVIEW_CHROME_FOR_TESTING ||= chromium.executablePath();
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oj-')));
if (process.platform === 'win32') restrictToUser(base, { folder: true });
const exportsDir = process.env.OFFVIEW_EXPORT_DIR = path.join(base, 'exports');

// typed before the recording says overflow, and after it
const EARLY = { ref: 'QXFKPLMT', notes: 'pebble orchard violin canyon ribbon saddle walnut ember falcon tundra mosaic quartz', answer: 'mybluecat', code: 'mangolantern', password: 'turnipcastle' };
const LATE = { ref: 'WRTGBNPS', notes: 'copper meadow lantern harbor velvet thistle glacier pepper anchor saffron willow marble', answer: 'myredhorse', code: 'cinnamonbridge', password: 'walrusharbour' };
const SECRETS = [...Object.values(EARLY), ...Object.values(LATE)].flatMap(value => value.split(' '));
const CARD = '4111111111111111';
// 4,500 different ordinary words
const letters = 'bcdfghklmnprstvz', vowels = 'aeiou';
const word = i => [0, 1, 2, 3].map(k => { const n = Math.floor(i / 80 ** k) % 80; return letters[n % 16] + vowels[Math.floor(n / 16)]; }).join('');
const text = (from, count) => Array.from({ length: count }, (_, i) => word(from + i)).join(' ');
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<!doctype html><title>Account</title><h1>Account</h1><label>Reference <input id="ref"></label><label>Notes <input id="notes"></label><label>Security answer / secret <input id="answer"></label>
    <label>Verification code <input id="code" autocomplete="one-time-code"></label><label>Password <input id="password" type="password"></label><label>Card number <input id="card" autocomplete="cc-number"></label>
    <label>Colour <input id="colour"></label><label>Story <textarea id="story"></textarea></label><button id="save">Save</button>`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');

const offview = (dir, args, token) => new Promise(resolve => execFile(process.execPath, ['agent/offview.mjs', ...args, '--dir', dir],
  { timeout: 300000, env: { ...process.env, OFFVIEW_TASK_TOKEN: token || '' } }, (error, stdout) => resolve({ ok: !error, ...JSON.parse(stdout) })));

// what a done job promises: complete, private files whose bytes are the ones it names
function checkFiles(job) {
  assert.equal(job.state, 'done', JSON.stringify(job));
  for (const file of job.result.files) {
    const data = fs.readFileSync(file.path);
    assert.equal(data.length, file.bytes);
    assert.equal(createHash('sha256').update(data).digest('hex'), file.sha256);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file.path).mode & 0o777, 0o600);
  }
  return job.result.files.map(file => file.path);
}
async function inStudio(dir, rec, act) {
  await closeLibrary(dir);
  const library = await openBrowser({ root: taskRoot(dir), folder: libraryProfile(dir), notify() {} });
  try {
    const page = await extensionPage(library, 'viewer.html?session=' + rec.id);
    await poll(() => page.evaluate(`!!window.__abx?.stage && !document.body.classList.contains('loading-tabs')`), 'Studio');
    return await act(page);
  } finally { await library.close(); }
}

// page data and packed parts opened, as a reader with an editor sees them
const plain = file => [file, ...[...file.matchAll(/octet-stream" id="[^"]+">([^<]*)</g)].map(m => gunzipSync(Buffer.from(m[1], 'base64')).toString('utf8'))].join('\n');
const clean = (where, text) => {
  for (const secret of [...SECRETS, CARD]) assert.ok(!text.includes(secret), where + ' holds ' + secret + ': ' + text.slice(Math.max(0, text.indexOf(secret) - 80), text.indexOf(secret) + 60));
};
const said = text => (plain(text).match(/I entered [\s\S]{0,900}?turquoise too/g) || []).join('\n');
const say = (where, text) => {
  clean(where, text);
  assert.match(text, /and turquoise too/, where + ' keeps the ordinary word');
  assert.match(text, /\\?\[typed\\?\]/, where);
  console.log('PASS', where);
};
const dir = fs.mkdtempSync(path.join(base, 'lib-'));
try {
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  const start = await offview(dir, ['start', 'Account', '--agent-browser', '--browser', testing]);
  assert.ok(start.id, JSON.stringify(start));
  const driver = await chromium.connectOverCDP(start.address), page = driver.contexts()[0].pages()[0];
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  await delay(2500);
  const fill = async values => {
    for (const [id, value] of Object.entries({ ...values, card: CARD })) {
      await page.fill('#' + id, '');
      await page.type('#' + id, value, { delay: 8 });
      await page.keyboard.press('Tab');
      await delay(300);
      // the page repeats it in a label that a click keeps
      await page.evaluate(value => { document.querySelector('#save').textContent = 'Saved ' + value + ' for later'; }, value);
      await page.click('#save');
      await delay(200);
    }
  };
  await fill(EARLY);
  for (let i = 0; i < 75; i++) { await page.fill('#story', text(i * 60, 60)); await page.keyboard.press('Tab'); }
  await delay(1500);
  await fill(LATE);
  await page.type('#colour', 'turquoise', { delay: 15 });
  await page.keyboard.press('Tab');
  await delay(1500);
  assert.ok((await offview(dir, ['say', '--role', 'person', 'Fill in my account'], start.token)).ok);
  const told = await offview(dir, ['say', '--role', 'agent', `I entered ${[...Object.values(EARLY), ...Object.values(LATE)].join(', ')} and turquoise too`], start.token);
  assert.ok(told.ok, JSON.stringify(told));
  await delay(500);
  await driver.close();
  assert.equal((await offview(dir, ['stop', start.id, '--agent-browser'], start.token)).state, 'saved');
  const faults = [], attempt = async act => { try { await act(); } catch (e) { faults.push(e.message.slice(0, 700)); console.log('FAIL', e.message.slice(0, 700)); } };
  for (const as of ['guide', 'html', 'skill', 'walkthrough', 'tabs']) await attempt(async () => {
    const job = await offview(dir, ['export', start.id, '--as', as, '--wait'], start.token), files = checkFiles(job).filter(file => !/\.(?:mp4|webm|png|jpe?g)$/.test(file)).map(file => fs.readFileSync(file, 'utf8'));
    assert.equal(job.result.blurred, false, as);
    // (page data keeps what was typed into ordinary fields: a recording keeps typing. The message and all guides are looked at.)
    say('the agent\'s ' + as, files.map(said).join('\n') || (as === 'tabs' ? files.join('\n') : ''));
    if (as !== 'html') clean('all of the agent\'s ' + as, files.join('\n'));
  });
  for (const as of ['guide', 'html', 'skill', 'walkthrough']) await attempt(async () => {
    const job = await offview(dir, ['export', start.id, '--as', as, '--blurred', '--wait'], start.token);
    assert.equal(job.ok && job.state === 'done', false, 'a covered ' + as + ' was made');
    assert.match(JSON.stringify(job), /exceeded its typed-text protection limit/, as);
    console.log('PASS a covered', as, 'is refused');
  });
  const rec = { id: start.id };
  const studio = await inStudio(dir, rec, page => page.evaluate(`(async () => {
    const wait = async test => { for (let i = 0; i < 200; i++) { const v = test(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } throw new Error('Timed out: ' + test); };
    const copied = []; navigator.clipboard.writeText = async text => { copied.push(text); };
    document.querySelector('#export').click();
    (await wait(() => document.querySelector('#insExport[data-open] [data-kind="sop"]'))).click();
    (await wait(() => document.querySelector('#insExport [data-copy]'))).click();
    await wait(() => copied.length);
    (await wait(() => document.querySelector('#insExport [data-skill]:not([disabled])'))).click();
    const skill = (await wait(() => document.querySelector('dialog.skill-draft pre')?.textContent || [...document.querySelectorAll('.toast')].map(t => t.textContent).find(t => /protection limit/.test(t))));
    document.querySelector('dialog.skill-draft')?.close();
    const blurBox = await wait(() => document.querySelector('#xdBlur'));
    blurBox.click();
    (await wait(() => document.querySelector('#insExport [data-copy]'))).click();
    await wait(() => /exceeded its typed-text protection limit/.test(document.body.textContent) || copied.length > 1);
    const { get } = await import('./db.js');
    const { saidModel } = await import('./core/conversation.js'), { buildHandoff } = await import('./handoff/export.js'), { openDB } = await import('./db.js');
    const drawn = saidModel(__abx.model);
    return { blur: __abx.blurOn, covered: copied.length > 1, skill, guide: copied[0], video: JSON.stringify([drawn.chat, drawn.said]), html: await buildHandoff({ db: await openDB(), id: ${JSON.stringify(start.id)}, model: __abx.model, settings: __abx.settings, covered: false }),
      typed: (await get(await openDB(), 'sessions', ${JSON.stringify(start.id)})).typed, steps: JSON.stringify([__abx.model.steps.filter(s => s.kind !== 'chat').map(s => [s.kind, s.label, s.target, s.context, s.url, s.title]), __abx.model.tabs.map(t => [t.title, t.url])]) };
  })()`));
  assert.equal(studio.blur, false);
  assert.equal(studio.typed.overflow, true, 'the recording says overflow');
  await attempt(async () => assert.equal(studio.covered, false, 'a covered guide was copied in Studio'));
  for (const name of ['guide', 'skill', 'video', 'html']) await attempt(async () => say('Studio\'s ' + name, said(studio[name])));
  // a card number a page repeats is in the recording's own step, and is taken out of every shared file (above)
  await attempt(async () => clean('the steps, titles and addresses', studio.steps.replaceAll(CARD, '')));
  console.log(studio.typed.h.length, 'tags', JSON.stringify(studio.steps.match(/Saved [^"]{1,120}? for later/g)));
  // Studio's video without blur, also when the person hid one thing by hand; a covered one is refused
  const video = blur => inStudio(dir, rec, async page => {
    const press = async selector => {
      await poll(() => page.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), selector);
      await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    };
    await press('#export');
    await press('[data-kind="video"]');
    if (blur) await poll(() => page.evaluate(`(() => { const box = document.querySelector('#xdBlur'); if (!box.checked) box.click(); return document.querySelector('#xdBlur').checked; })()`), 'blur');
    await press('#insExport [data-go]');
    return await poll(() => page.evaluate(`(async () => {
      const x = window.__abxLastExport, jobs = (await chrome.storage.local.get('abxExportJobs')).abxExportJobs || [], job = jobs.find(j => j.id === x?.job);
      if (x?.status === 'failed') return JSON.stringify(x);
      return job && !['queued', 'running', 'delivering'].includes(job.status) && JSON.stringify(job);
    })()`), 'Studio video', 200000);
  });
  await attempt(async () => assert.equal(JSON.parse(await video(false)).status, 'done', 'Studio\'s video'));
  await attempt(async () => {
    await inStudio(dir, rec, page => page.evaluate(`chrome.runtime.sendMessage({ cmd: 'session.blurNodes', id: ${JSON.stringify(start.id)}, blurNodes: [{ tabId: __abx.model.tabs[0].tabId, nodeId: 5, text: 'Colour' }] })`));
    const made = JSON.parse(await video(false));
    assert.equal(made.status, 'done', JSON.stringify(made));
    console.log('PASS Studio\'s video with something hidden by hand');
  });
  await attempt(async () => {
    const made = await video(true);
    assert.match(made, /privacy-capacity|exceeded its typed-text protection limit/);
    console.log('PASS Studio\'s covered video is refused');
  });
  assert.deepEqual(faults, []);
  console.log('typed overflow: all checks passed');
} finally {
  await Promise.resolve().then(() => closeLibrary(dir)).catch(() => {});
  server.close();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(0);
