// What a person hides by hand in Studio is gone from every file that is shared, also without blur: the HTML page, the
// guide, the skill, the walkthrough's and the tabs' texts. Also where the page is loaded again, where the words stand in a
// step or a message, and where one hidden part of a page holds several texts. The complete original keeps them.
// Usage: node tests/e2e/hidden-by-hand.mjs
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

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  // the page loaded again has more in front of the list, so nothing there has its old number
  res.end(`<!doctype html><title>Accounts</title><style>div{padding:6px}</style>${req.url.includes('again') ? '<p>One</p><p>Two</p><p>Welcome back</p>' : ''}<h1>Choose an account</h1>
    <div id="dana" data-identifier="dana.verbatim@accounts.test"><div>Dana Verbatim</div><div>dana.verbatim@accounts.test</div></div>
    <div id="omar" aria-label="Omar Quillon omar.quillon@accounts.test">Omar Quillon <span>omar.quillon@accounts.test</span></div>
    <div id="priya">Priya Nightjar uses this account for the shared calendar of the team and for all of its older documents <b>priya.nightjar@accounts.test</b></div>
    <div id="other">Use another account</div><p id="long">Longread ${Array.from({ length: 1500 }, (_, i) => 'Quillon' + i).join(' ')}</p>`);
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
    // a page that is not in front is not drawn, and then there is no place to click
    await library.pipe.send('Target.activateTarget', { targetId: page.targetId });
    const { sessionId } = await library.pipe.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await library.pipe.send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
    await poll(() => page.evaluate(`!!window.__abx?.stage && !document.body.classList.contains('loading-tabs')`), 'Studio');
    return await act(page);
  } finally { await library.close(); }
}

// page data and packed parts opened, as a reader with an editor sees them
const plain = file => [file, ...[...file.matchAll(/octet-stream" id="[^"]+">([^<]*)</g)].map(m => gunzipSync(Buffer.from(m[1], 'base64')).toString('utf8'))].join('\n');
const HIDDEN = ['Dana Verbatim', 'dana.verbatim@accounts.test', 'Omar Quillon', 'omar.quillon@accounts.test', 'Priya Nightjar', 'priya.nightjar@accounts.test'];
const clean = (where, text) => {
  const held = HIDDEN.filter(word => text.includes(word));
  assert.deepEqual(held.map(word => word + ': ' + text.slice(Math.max(0, text.indexOf(word) - 60), text.indexOf(word) + 50)), [], where);
};
const dir = fs.mkdtempSync(path.join(base, 'lib-'));
try {
  fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
  const start = await offview(dir, ['start', 'Choose an account', '--agent-browser', '--browser', testing]);
  assert.ok(start.id, JSON.stringify(start));
  const driver = await chromium.connectOverCDP(start.address), page = driver.contexts()[0].pages()[0], site = 'http://127.0.0.1:' + server.address().port;
  await page.goto(site + '/accounts');
  await delay(2500);
  for (const id of ['dana', 'omar', 'priya']) { await page.click('#' + id); await delay(400); }
  await page.goto(site + '/accounts?again=1');
  await delay(1500);
  await page.click('#omar');
  await delay(1200);
  assert.ok((await offview(dir, ['say', '--role', 'person', 'Choose the account'], start.token)).ok);
  assert.ok((await offview(dir, ['say', '--role', 'agent', 'I chose omar.quillon@accounts.test of Omar Quillon, not Dana Verbatim or Priya Nightjar. The page is ready.'], start.token)).ok);
  await delay(500);
  await driver.close();
  assert.equal((await offview(dir, ['stop', start.id, '--agent-browser'], start.token)).state, 'saved');
  const rec = { id: start.id };
  // the person picks "blur an element" and clicks the three entries, as the first page shows them
  const nodes = await inStudio(dir, rec, async page => {
    await page.evaluate(`(async () => { const step = __abx.model.steps.find(s => s.kind === 'click'); __abx.T = step.ts - 50; __abx.stage.seek(__abx.T, { exact: true }); })()`);
    await poll(() => page.evaluate(`[...document.querySelectorAll('.tile iframe')].some(f => f.contentDocument?.body?.textContent.includes('Dana Verbatim'))`), 'the page');
    await page.evaluate(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', bubbles: true }))`);
    await poll(() => page.evaluate(`document.body.classList.contains('blur-pick')`), 'blur an element');
    const hide = async what => {
      await page.evaluate(`(() => {
        const frame = [...document.querySelectorAll('.tile iframe')].find(f => f.contentDocument.body.textContent.includes('Dana Verbatim')), doc = frame.contentDocument;
        const walk = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        while (walk.nextNode() && !walk.currentNode.data.includes(${JSON.stringify(what)}));
        const range = doc.createRange(); range.selectNodeContents(walk.currentNode);
        const r = range.getClientRects()[0], box = frame.getBoundingClientRect(), k = box.width / (frame.offsetWidth || 1);
        frame.closest('.tile').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: box.left + (r.left + 4) * k, clientY: box.top + (r.top + r.height / 2) * k }));
      })()`);
      await delay(400);
    };
    for (const what of ['Dana Verbatim', 'dana.verbatim@accounts.test', 'Omar Quillon', 'Priya Nightjar']) await hide(what);
    await delay(1500);
    const saved = `import('./db.js').then(async m => (await m.get(await m.openDB(), 'sessions', ${JSON.stringify(start.id)})).blurNodes)`;
    const places = async () => JSON.parse(await page.evaluate(`${saved}.then(list => JSON.stringify([__abx.model.session.blurNodes, list]))`));
    const key = more => page.evaluate(`document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, ...${JSON.stringify(more)} }))`);
    const before = await places();
    assert.deepEqual(before[0], before[1]);
    // the same place once more adds nothing
    await hide('Omar Quillon');
    assert.deepEqual(await places(), before);
    // a place with too much text is refused whole: the sentence, no cover, no word of it kept, here or in the store
    await hide('Longread');
    await poll(() => page.evaluate(`[...document.querySelectorAll('.toast')].some(t => t.textContent.includes('This place holds too much text to hide at once. Hide smaller parts of it.'))`), 'the sentence');
    assert.deepEqual(await places(), before);
    const covered = id => page.evaluate(`[...document.querySelectorAll('.tile iframe')].some(f => { const el = f.contentDocument.querySelector('#${id}'); return el && [el, ...el.querySelectorAll('*')].some(x => x.getAttribute('data-abx-blur') === 'manual'); })`);
    assert.deepEqual([await covered('dana'), await covered('long')], [true, false], 'no cover');
    const forced = JSON.parse(await page.evaluate(`chrome.runtime.sendMessage({ cmd: 'session.blurNodes', id: ${JSON.stringify(start.id)}, blurNodes: [...__abx.model.session.blurNodes, { tabId: 1, nodeId: 5, text: '', words: Array(80).fill('ж'.repeat(200)) }] }).then(r => JSON.stringify(r))`));
    assert.deepEqual(forced, { refused: 'size' }, 'the worker refuses it too');
    assert.deepEqual(await places(), before);
    // taking one back and hiding it again
    await key({}); await delay(700);
    assert.deepEqual((await places()).map(list => list.length), [3, 3]);
    await key({ shiftKey: true, key: 'Z' }); await delay(700);
    assert.deepEqual(await places(), before);
    console.log('PASS a place with too much text is refused whole');
    return page.evaluate(`JSON.stringify(__abx.model.session.blurNodes)`);
  });
  console.log(nodes);
  assert.equal(JSON.parse(nodes).length, 4);
  const faults = [], attempt = async act => { try { await act(); } catch (e) { faults.push(e.message.slice(0, 1500)); console.log('FAIL', e.message.slice(0, 1500)); } };
  for (const as of ['html', 'guide', 'skill', 'walkthrough', 'tabs']) await attempt(async () => {
    const job = await offview(dir, ['export', start.id, '--as', as, '--wait'], start.token), files = checkFiles(job).filter(file => !/\.(?:mp4|webm|png|jpe?g)$/.test(file)).map(file => plain(fs.readFileSync(file, 'utf8')));
    assert.equal(job.result.blurred, false, as);
    clean('the agent\'s ' + as, files.join('\n') + JSON.stringify(job));
    if (as === 'html') assert.match(files[0], /Use another account/, 'ordinary words of the page stay');
    console.log('PASS the agent\'s', as);
  });
  const studio = await inStudio(dir, rec, page => page.evaluate(`(async () => {
    const wait = async test => { for (let i = 0; i < 200; i++) { const v = test(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } throw new Error('Timed out: ' + test); };
    const copied = []; navigator.clipboard.writeText = async text => { copied.push(text); };
    document.querySelector('#export').click();
    (await wait(() => document.querySelector('#insExport[data-open] [data-kind="sop"]'))).click();
    (await wait(() => document.querySelector('#insExport [data-copy]'))).click();
    await wait(() => copied.length);
    const { buildHandoff } = await import('./handoff/export.js'), { openDB } = await import('./db.js');
    return { guide: copied[0], html: await buildHandoff({ db: await openDB(), id: ${JSON.stringify(start.id)}, model: __abx.model, settings: __abx.settings, covered: false }) };
  })()`));
  for (const [name, text] of Object.entries(studio)) await attempt(async () => { clean('Studio\'s ' + name, plain(text)); console.log('PASS Studio\'s', name); });
  assert.deepEqual(faults, []);
  console.log('hidden by hand: all checks passed');
} finally {
  await Promise.resolve().then(() => closeLibrary(dir)).catch(() => {});
  server.close();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(0);
