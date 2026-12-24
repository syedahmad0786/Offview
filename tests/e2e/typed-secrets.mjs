// What was typed as a secret stays out of files that leave without blur, also where a message says it again: a code of
// letters only, a recovery phrase and an ordinary word that answers a security question. An ordinary word stays. Studio's
// guide, HTML and the words its video draws, and the agent's guide, HTML, skill and walkthrough, from one real recording.
// Usage: node tests/e2e/typed-secrets.mjs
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


const CODE = 'QXFKPLMT', PHRASE = 'pebble orchard violin canyon ribbon saddle walnut ember falcon tundra mosaic quartz', ANSWER = 'mybluecat';
const SECRETS = [CODE, 'pebble orchard', 'mosaic quartz', ANSWER];
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><title>Account</title><h1>Account</h1><label>Reference <input id="ref"></label><label>Notes <input id="notes"></label><label>Security answer / secret <input id="answer"></label><label>Colour <input id="colour"></label><label>Card title <input id="card"></label><button>Save</button>');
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
const say = (where, text) => {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), where + ' holds ' + secret + ': ' + text.slice(Math.max(0, text.indexOf(secret) - 80), text.indexOf(secret) + 60));
  assert.match(text, /and turquoise too/, where + ' keeps the ordinary word');
  // typed into a field that asks for a "card", or like a code: hidden in the stored copy, and back in a version without blur
  assert.match(text.replaceAll('\\', ''), /A script in #F26A1B for @fieldnote-m9t comes next/, where + ' has the ordinary word, the colour and the name again');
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
  for (const [id, value] of [['ref', CODE], ['notes', PHRASE], ['answer', ANSWER], ['colour', 'turquoise'], ['card', 'Script'], ['colour', '#F26A1B'], ['colour', '@fieldnote-m9t']]) {
    await page.fill('#' + id, '');
    await page.type('#' + id, value, { delay: 15 });
    await page.keyboard.press('Tab');
    await delay(500);
  }
  await page.click('button');
  await delay(1500);
  assert.ok((await offview(dir, ['say', '--role', 'person', 'Fill in my account. A script in #F26A1B for @fieldnote-m9t comes next'], start.token)).ok);
  const said = await offview(dir, ['say', '--role', 'agent', `I entered ${CODE}, ${PHRASE}, ${ANSWER} and turquoise too`], start.token);
  assert.ok(said.ok, JSON.stringify(said));
  await delay(500);
  await driver.close();
  assert.equal((await offview(dir, ['stop', start.id, '--agent-browser'], start.token)).state, 'saved');
  for (const as of ['guide', 'html', 'skill', 'walkthrough']) {
    const job = await offview(dir, ['export', start.id, '--as', as, '--wait'], start.token), files = checkFiles(job).filter(file => !file.endsWith('.mp4'));
    assert.equal(job.result.blurred, false, as);
    // (page data keeps what was typed into the fields: a recording keeps typing. The message is what is looked at.)
    say('the agent\'s ' + as, files.map(file => plain(fs.readFileSync(file, 'utf8'))).flatMap(text => text.match(/I entered [\s\S]{0,400}?turquoise too|A [^"<]{0,90}?comes next/g) || []).join('\n'));
  }
  const rec = { id: start.id };
  const studio = await inStudio(dir, rec, page => page.evaluate(`(async () => {
    const wait = async test => { for (let i = 0; i < 200; i++) { const v = test(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } throw new Error('Timed out: ' + test); };
    const copied = []; navigator.clipboard.writeText = async text => { copied.push(text); };
    document.querySelector('#export').click();
    (await wait(() => document.querySelector('#insExport[data-open] [data-kind="sop"]'))).click();
    (await wait(() => document.querySelector('#insExport [data-copy]'))).click();
    await wait(() => copied.length);
    const { saidModel } = await import('./core/conversation.js'), { buildHandoff } = await import('./handoff/export.js'), { openDB } = await import('./db.js');
    const drawn = saidModel(__abx.model);
    return { blur: __abx.blurOn, guide: copied[0], video: JSON.stringify([drawn.chat, drawn.said]), html: await buildHandoff({ db: await openDB(), id: ${JSON.stringify(start.id)}, model: __abx.model, settings: __abx.settings, covered: false }) };
  })()`));
  assert.equal(studio.blur, false);
  for (const [name, text] of Object.entries(studio)) if (name !== 'blur') say('Studio\'s ' + name, (plain(text).match(/I entered [\s\S]{0,400}?turquoise too|A [^"<]{0,90}?comes next/g) || []).join('\n'));
  console.log('typed secrets: all checks passed');
} finally {
  await closeLibrary(dir).catch(() => {});
  server.close();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(0);
