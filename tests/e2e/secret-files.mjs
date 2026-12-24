// What the files that leave this computer hold of a password, a one-time code, a token, a card number and what the
// person hid by hand. One real recording in the agents' browser of a page that shows them in text, attributes, links and
// over several elements, and into which they are typed; messages name them too. Every file made from it is unpacked and
// searched, with blur off (how Offview starts) and on. The complete original is only looked at for typed passwords and
// card numbers: it keeps what a page showed. Pictures are not read. Made-up values on this machine only.
//   node tests/e2e/secret-files.mjs      (KEEP=dir keeps the files)
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';

for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'GROK_SESSION_ID', 'OFFVIEW_TASK_TOKEN', 'OFFVIEW_AGENT_DIR', 'OFFVIEW_EXPORT_DIR', 'OFFVIEW_MEDIA_DIR']) delete process.env[key];
const browser = process.env.OFFVIEW_CHROME_FOR_TESTING ||= chromium.executablePath();
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'secret-')));
for (const name of ['home', 'tmp', 'out']) fs.mkdirSync(path.join(base, name), { mode: 0o700 });
Object.assign(process.env, { HOME: path.join(base, 'home'), TMPDIR: path.join(base, 'tmp'), SHELL: '/bin/bash' });
const out = path.join(base, 'out');

const { agentDir } = await import('../../agent/paths.mjs');
const { callLibrary, endLibrary, libraryRoot } = await import('../../agent/library.mjs');
const { callTask, extensionPage } = await import('../../agent/keeper.mjs');
const { activeTasks, identity, taskRoot } = await import('../../agent/tasks.mjs');
const { permissionFile, permissionRecord } = await import('../../agent/permission.mjs');
const { openBrowser } = await import('../../agent/browser.mjs');
const { memoryReader, scan } = await import('../../extension/core/safe-format.js');
const { poll } = await import('./agent-video-browser.mjs');

// ---------- made-up values, each used in one place only ----------
const values = {}, put = (name, value) => { values[name] = value; return value; };
let count = 1000, codes = 482900, n = 0;
const valid = digits => [...digits].reverse().reduce((sum, c, i) => sum + (i % 2 ? (c * 2 > 9 ? c * 2 - 9 : c * 2) : Number(c)), 0) % 10 === 0;
const card = name => { for (;; count++) for (let d = 0; d < 10; d++) { const digits = '41111111111' + count + d; if (valid(digits)) { count++; return put(name, digits); } } };
const code = name => put(name, String(codes += 13));
const key = name => put(name, `ghp_T${++n}MadeUpabcdefABCDEF0123456789QzQz`.padEnd(42, 'x'));
const token = name => put(name, `Zeb${++n}made9up7c6d5e4f3a2b`);
const password = name => put(name, `Quagga-${++n}-made_9up`);
const four = digits => digits.match(/.{4}/g).join(' ');
const HAND = put('an element hidden by hand', 'Quiet corner lamp'), LISTED = put('a listed word', 'Zebrawood');

const parts = (text, size) => text.match(new RegExp(`.{1,${size}}`, 'g')).map(x => `<b>${x}</b>`).join('');
const work = `<!doctype html><title>${code('code in the page title')} is your sign-in code</title><meta name="csrf-token" content="${token('token in a meta tag')}"><script type="application/json">{"access_token":"${token('token in a script')}"}</script>
  <p>Card ${four(card('card in text'))} expires 04/29</p><p>${four(card('card over four elements')).split(' ').map(x => `<span>${x}</span>`).join(' ')}</p>
  <p title="Card ${four(card('card in a title'))}" aria-label="Card ${card('card in an aria-label')}" data-card="${card('card in a data attribute')}">Details</p><input value="${four(card('card as an input value'))}"><select><option>${four(card('card in an option'))}</option></select>
  <p>Your verification code is ${code('code in a sentence')}. It ends soon.</p><p>Code: ${parts(code('code over six elements'), 1)}</p><p>${code('code before its words')} is your verification code</p><p>One-time code</p><p>${code('code in the next paragraph')}</p>
  <button id="use" style="padding:20px">Use code ${code('code on a clicked button')}</button>
  <p>Key ${key('key in text')}</p><p>${parts(key('key over elements'), 18)}</p><pre>{ "access_token": "${token('token in JSON')}" }</pre><p data-token="${token('token in a data attribute')}">Data</p><input type="hidden" value="${token('token in a hidden input')}">
  <a href="/x?access_token=${token('token in a link')}">one</a> <a href="/x#id_token=${token('token after # in a link')}">two</a> <a href="/reset/${token('token in the path of a link')}">three</a> <a href="https://ada:${password('password in a link')}@files.test/">four</a>
  <table><tr><td>API key</td><td>${token('token in the next cell')}</td></tr><tr><td>Password</td><td>${password('password in the next cell')}</td></tr></table>
  <p>Your temporary password is ${password('password in a sentence')}</p><p><b>Password:</b> ${password('password after a bold label')}</p>
  <button id="hand" title="${HAND}">${HAND}</button><p>Table of ${LISTED} and oak</p>
  <form><label>Password <input id="secret" type="password"></label><label>New password <input id="shown" type="password"></label><button type="button" id="eye">Show</button>
    <label>Code <input id="otp" autocomplete="one-time-code"></label><div id="boxes">${'<input maxlength="1" size="1">'.repeat(6)}</div><label>Code from the message <input id="code" name="code"></label></form>
  <form><label>Card number <input id="card" autocomplete="cc-number"></label><label>CVC <input id="cvc" autocomplete="cc-csc"></label></form><input id="plain"><label>API key <input id="key"></label><textarea id="area"></textarea><div id="edit" contenteditable style="min-height:30px">.</div>
  <script>eye.onclick = () => { shown.type = 'text'; };</script>`;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(req.url.startsWith('/done') ? '<!doctype html><title>Done</title><button>ok</button>' : work);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const site = 'http://127.0.0.1:' + server.address().port;

const run = (args, env = {}) => new Promise(resolve => execFile(process.execPath, ['agent/offview.mjs', ...args], { timeout: 300000, maxBuffer: 1 << 28, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
  let result = {};
  try { result = JSON.parse(stdout); } catch {}
  resolve({ ok: !error, stdout, stderr, ...result });
}));

// ---------- a file as a reader with an editor sees it ----------
async function contents(file) {
  const bytes = fs.readFileSync(file), all = [path.basename(file), bytes.toString('utf8')];
  if (file.endsWith('.html')) for (const [, data] of all[1].matchAll(/<script type="application\/octet-stream"[^>]*>([^<]+)</g)) {
    const text = gunzipSync(Buffer.from(data, 'base64')).toString();
    // and the page's words read on from element to element
    all.push(text, [...text.matchAll(/"textContent":"((?:[^"\\]|\\.)*)"/g)].map(m => m[1]).join(''));
  }
  if (file.endsWith('.offview')) await scan(memoryReader(bytes), bytes.length, ({ header, payload }) => {
    all.push(JSON.stringify(header), ['chunk', 'blob'].includes(header.t) && payload.length ? gunzipSync(payload).toString() : Buffer.from(payload).toString('latin1'));
  });
  return all.join('\n');
}
const failed = [];
let searched = 0;
function search(name, text, only = () => true) {
  const read = [text, text.replace(/(?<=\d)[ -](?=\d)/g, ''), text.replace(/%[0-9a-f]{2}/gi, x => { try { return decodeURIComponent(x); } catch { return x; } })];
  const held = Object.entries(values).filter(([kind, value]) => only(kind) && read.some(t => t.includes(value))).map(([kind]) => kind);
  assert.ok(text.length > 20, name + ' is empty');
  searched++;
  console.log((held.length ? 'FAIL ' : 'PASS ') + name + (held.length ? ' holds ' + held.join(', ') : ''));
  if (held.length) failed.push(name + ': ' + held.join(', '));
}
async function keep(name, text) {
  const file = path.join(out, name.replace(/[^\w.]+/g, '-'));
  fs.writeFileSync(file, text);
  return contents(file);
}
const byHand = kind => !kind.includes('hand') && !kind.includes('listed');

try {
  fs.mkdirSync(agentDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(permissionFile(), permissionRecord(), { mode: 0o600 });
  const start = await run(['start', 'Account check', '--agent-browser', '--browser', browser]);
  assert.ok(start.id, start.stdout + start.stderr);
  const env = { OFFVIEW_TASK_TOKEN: start.token }, mine = { dir: agentDir(), owner: identity(env).owner, id: start.id };
  const driver = await chromium.connectOverCDP(start.address), page = driver.contexts()[0].pages()[0];
  await page.goto(site + '/work');
  await delay(1200);
  const type = (selector, text) => page.type(selector, text, { delay: 20 });
  await type('#secret', password('typed password'));
  await type('#shown', password('typed password, then shown'));
  await page.click('#eye');
  await delay(300);
  await type('#otp', code('typed one-time code'));
  const boxes = await page.$$('#boxes input');
  for (const [i, digit] of [...code('typed code in six boxes')].entries()) await boxes[i].type(digit);
  await type('#code', code('typed code'));
  await type('#card', four(card('typed card')));
  await type('#cvc', '739');
  await type('#plain', four(card('typed card in a field without a name')));
  await type('#key', token('typed key'));
  await type('#area', 'key ' + key('typed key in a text area'));
  await page.click('#edit');
  await page.keyboard.type(key('typed key in an editable text'), { delay: 10 });
  await page.click('#use');
  await page.click('#hand');
  await delay(600);
  for (const text of ['Paid with ' + four(card('card in a message')), 'The code was ' + code('code in a message'), 'I used ' + key('key in a message'), 'Signed in with password ' + password('password in a message'), `The ${HAND} stands on ${LISTED}`, 'All done']) await callTask(mine, 'say', { text });
  await page.goto(site + `/done?access_token=${token('token in the address')}#id_token=${token('token after # in the address')}`);
  await delay(1000);
  await page.click('button');
  await delay(1200);
  await driver.close();
  const stop = await run(['stop', start.id, '--agent-browser'], env);
  assert.equal(stop.state, 'saved', stop.stdout + stop.stderr);
  await endLibrary(agentDir());

  const b = await openBrowser({ root: taskRoot(), folder: path.join(libraryRoot(), 'profile.named') });
  try {
    const studio = async () => {
      const view = await extensionPage(b, 'viewer.html?session=' + start.id);
      await poll(() => view.evaluate('!!window.__abx?.stage && !document.body.classList.contains("loading-tabs")'), 'Studio');
      return view;
    };
    // Studio's own SOP and HTML, with blur off and nothing hidden by hand
    let view = await studio();
    assert.equal(await view.evaluate('__abx.blurOn'), false, 'Studio starts with blur off');
    const copied = await view.evaluate(`(async () => {
      const got = [], wait = async f => { for (let i = 0; i < 200; i++) { const v = f(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } throw new Error('Timed out: ' + f); };
      navigator.clipboard.writeText = async t => { got.push(t); };
      document.querySelector('#export').click();
      (await wait(() => document.querySelector('#insExport[data-open] [data-kind="sop"]'))).click();
      (await wait(() => document.querySelector('#insExport [data-copy]'))).click();
      return wait(() => got[0]);
    })()`);
    assert.match(copied, /Clicked/);
    search('blur off: SOP copied in Studio', copied, byHand);
    // an element hidden by hand and a listed word
    await view.evaluate(`(async () => {
      const db = await import('/db.js'), d = await db.openDB(), id = ${JSON.stringify(start.id)}, P = ABX.privacy;
      const settings = P.withDefaults((await chrome.storage.local.get(P.SETTINGS_KEY))[P.SETTINGS_KEY]);
      await chrome.storage.local.set({ [P.SETTINGS_KEY]: { ...settings, blur: { ...settings.blur, terms: [${JSON.stringify(LISTED)}] } } });
      const session = await db.get(d, 'sessions', id), find = (n, tabId) => { if (n.attributes?.id === 'hand') session.blurNodes = [{ tabId, nodeId: n.id, text: ${JSON.stringify(HAND)} }]; for (const k of n.childNodes || []) find(k, tabId); };
      for (const c of (await db.dumpSession(d, id)).chunks) for (const e of c.events || []) if (e.type === 2) find(e.data.node, c.tabId);
      if (!session.blurNodes?.length) throw new Error('The element was not found.');
      const tx = d.transaction('sessions', 'readwrite');
      tx.objectStore('sessions').put(session);
      await new Promise(r => { tx.oncomplete = r; });
    })()`);
    view = await studio();
    const made = JSON.parse(await view.evaluate(`(async () => {
      const id = ${JSON.stringify(start.id)}, out = {}, [{ recordingSopMarkdown, recordingSkill }, { buildHandoff }, dbm] = await Promise.all([import('./core/studio-sop.js'), import('./handoff/export.js'), import('./db.js')]);
      const { privacy: P, detect: D } = ABX, settings = P.withDefaults((await chrome.storage.local.get(P.SETTINGS_KEY))[P.SETTINGS_KEY]);
      for (const covered of [false, true]) {
        const at = covered ? 'blur on: ' : 'blur off: ';
        out[at + 'sop.md'] = (await recordingSopMarkdown(id, { dbm, settings, P, D, covered })).md;
        out[at + 'SKILL.md'] = JSON.stringify(await recordingSkill(id, { dbm, settings, P, D, covered }));
        out[at + 'recording.html'] = await buildHandoff({ db: await dbm.openDB(), id, model: __abx.model, settings, covered });
      }
      return JSON.stringify(out);
    })()`));
    for (const [name, text] of Object.entries(made)) search(name, await keep(name, text));
  } finally { await b.close(); }

  for (const cmd of ['recording.sop', 'recording.skill', 'recording.handoff']) for (const blurred of [false, true]) {
    const made = await callLibrary(mine, cmd, { blurred }), name = `blur ${blurred ? 'on' : 'off'}: agent ${cmd}`;
    search(name, await keep(name + (made.html ? '.html' : '.json'), made.html || JSON.stringify(made)));
  }
  search('agent show', JSON.stringify(await callLibrary(mine, 'recording.get', {})));
  for (const [as, ...more] of [['html'], ['guide'], ['skill'], ['walkthrough'], ['tabs', '--unblurred'], ['file']]) {
    const job = await run(['export', start.id, '--as', as, '--wait', ...more], env);
    assert.equal(job.state, 'done', job.stdout + job.stderr);
    const files = job.result.files.map(f => f.path), text = [];
    for (const file of files) text.push(/\.(mp4|webm|png)$/.test(file) ? path.basename(file) : await contents(file));
    if (as === 'tabs') assert.ok(files.some(f => f.endsWith('.srt')), 'the messages are beside the videos: ' + files);
    // the original keeps the page and other typing as they were
    search(['agent export --as', as, ...more].join(' '), text.join('\n'), as === 'file' ? kind => /^typed (password|card)/.test(kind) : undefined);
  }
  const masked = path.join(out, 'recording.json');
  await run(['export', start.id, '--out', masked], env);
  search('agent export, masked JSON', await contents(masked));
  assert.ok(searched >= 20, 'every file was searched: ' + searched);
  assert.deepEqual(failed, []);
} finally {
  if (process.env.KEEP) fs.cpSync(out, process.env.KEEP, { recursive: true });
  server.close();
  server.closeAllConnections();
  await endLibrary(agentDir()).catch(() => {});
  for (const { task } of activeTasks(taskRoot())) if (task.pid) try { process.kill(task.pid, 'SIGTERM'); } catch {}
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
