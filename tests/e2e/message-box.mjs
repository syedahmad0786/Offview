// A chat page empties its message box from its own script after Send (synthetic fixture). The replay must show the box
// as typed before Send and empty after it: for a plain text area and a rich (contenteditable) editor, in the tab in
// front and in a tab that stays in the background. Fields whose value, tick or choice a script sets are followed too, and password
// and card fields stay out of the recording however they are filled.
// The browser is driven over its debugging port directly: the usual test driver keeps every page it controls
// "focused and visible", and the background half of this test must not have that.
// Usage: node tests/e2e/message-box.mjs
import { workerURL } from './worker-url.mjs';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || fileURLToPath(new URL('../../extension', import.meta.url));
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-message-box-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FIELDS = 1500;
const PAGE = '<!doctype html><meta charset="utf-8"><title>Synthetic chat</title><style>textarea,#rich{display:block;width:400px;height:60px;border:1px solid #888}</style>' +
  '<div id="log"></div><textarea id="plain"></textarea><button id="send">Send</button>' +
  '<div id="rich" contenteditable="true"><p><br></p></div><button id="sendRich">Send rich</button>' +
  '<textarea id="synced"></textarea><button id="sendSynced">Send synced</button>' +
  '<textarea id="draft">Saved draft</textarea><input id="search" value="initial"><input id="late">' +
  '<div id="private"><input id="blockedLater"></div><input id="becomesTick">' +
  '<button id="choose">Choose</button><button id="pick">Pick</button><input id="agree" type="checkbox"><input id="news" type="checkbox" checked>' +
  '<input type="radio" name="size" value="s" checked><input type="radio" name="size" value="m"><input type="radio" name="size" value="l">' +
  '<select id="country"><option value="">Choose</option><option value="pk">Pakistan</option><option value="no">Norway</option></select>' +
  '<select id="city"><option value="a">Aa</option><option value="b">Bb</option></select>' +
  '<select id="twins"><option value="t">First twin</option><option value="t" selected>Second twin</option></select><select id="filled"></select>' +
  '<input id="pw" type="password"><input id="card" autocomplete="cc-number"><input id="shown" type="password">' +
  '<form id="many"></form><script>' +
  'const $=(id)=>document.getElementById(id);' +
  'const say=(t)=>{const p=document.createElement("p");p.textContent="You: "+t;$("log").append(p);};' +
  '$("send").onclick=()=>{say($("plain").value);$("plain").value="";};' +
  '$("sendRich").onclick=()=>{say($("rich").innerText);$("rich").innerHTML="<p><br></p>";};' +
  // a framework's controlled box: its default text follows the value at every key
  'const sync=(v)=>{$("synced").value=v;$("synced").defaultValue=v;};$("synced").oninput=(e)=>sync(e.target.value);' +
  '$("choose").onclick=()=>{$("agree").checked=true;$("news").checked=false;document.querySelector("[value=m]").checked=true;$("country").value="pk";' +
  '$("city").innerHTML="<option value=c>Cc</option><option value=d>Dd</option>";$("city").value="d";' +
  '$("twins").append(new Option("Other","o"));$("filled").innerHTML="<option value=t>First twin</option><option value=t selected>Second twin</option>";};' +
  '$("pick").onclick=()=>{$("agree").checked=false;$("news").checked=true;document.querySelector("[value=l]").checked=true;$("country").value="no";$("city").selectedIndex=0;};' +
  '$("sendSynced").onclick=()=>{say($("synced").value);sync("");};' +
  'for(let i=0;i<' + FIELDS + ';i++){const f=document.createElement("input");f.name="row"+i;f.value="row "+i;$("many").append(f);}' +
  '</script>';
const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(PAGE); });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = 'http://localhost:' + server.address().port;

let xvfb = null, display = process.env.DISPLAY || '';
const haveXvfb = (() => { try { execFileSync('which', ['Xvfb']); return true; } catch (e) { return false; } })();
if (haveXvfb && !process.env.ABX_USE_DISPLAY) {
  const n = 40 + Math.floor(Math.random() * 40);
  xvfb = spawn('Xvfb', [':' + n, '-screen', '0', '1600x900x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
  display = ':' + n;
  await sleep(800);
}
if (!display) { console.log('SKIP message box e2e: no X display and no Xvfb'); server.close(); process.exit(0); }
const chrome = spawn(chromium.executablePath(), [
  '--user-data-dir=' + path.join(root, 'profile'), '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
  '--no-sandbox', '--window-position=0,0', '--window-size=1280,800', '--disable-extensions-except=' + ext, '--load-extension=' + ext, 'about:blank',
], { stdio: 'ignore', env: Object.assign({}, process.env, { DISPLAY: display }) });

async function connect() {
  let port = null;
  for (let i = 0; i < 100 && !port; i++) {
    try { port = (await fs.readFile(path.join(root, 'profile', 'DevToolsActivePort'), 'utf8')).split('\n'); } catch (e) { await sleep(100); }
  }
  if (!port) throw new Error('The browser did not start');
  const ws = new WebSocket('ws://127.0.0.1:' + port[0] + port[1]);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('debugging port refused')); });
  let seq = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.error) w.rej(new Error(msg.error.message)); else w.res(msg.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++seq;
    waiting.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { send, close: () => ws.close() };
}
let failed = 0, passed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail && !ok ? '  ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900) : '')); if (ok) passed++; else failed++; };
let cdp = null;
try {
  cdp = await connect();
  const targets = async () => (await cdp.send('Target.getTargets')).targetInfos;
  let sw = null;
  for (let i = 0; i < 100 && !sw; i++) { sw = (await targets()).find((t) => t.type === 'service_worker' && t.url === workerURL); if (!sw) await sleep(100); }
  async function tab(url, background = false) {
    const { targetId } = await cdp.send('Target.createTarget', { url, background });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    return { targetId, sessionId };
  }
  async function run(t, fn, arg) {
    const r = await cdp.send('Runtime.evaluate', { expression: '(' + fn + ')(' + JSON.stringify(arg ?? null) + ')', awaitPromise: true, returnByValue: true }, t.sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async function until(fn, label, ms = 15000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = await fn().catch(() => null); if (v) return v; await sleep(150); }
    throw new Error('Timed out waiting for ' + label);
  }
  const settings = await tab(new URL('/settings.html', sw.url).href);
  await until(() => run(settings, () => typeof chrome !== 'undefined' && !!chrome.storage && document.readyState === 'complete'), 'Settings');
  await sleep(1000);
  await run(settings, () => chrome.storage.local.set({ abxSettings: { quality: 'balanced', openViewerOnStop: false, cleanup: {} } }));
  const back = await tab(base + '/back');
  const front = await tab(base + '/front');
  for (const [t, u] of [[back, '/back'], [front, '/front']]) await until(() => run(t, (x) => location.href === x && document.readyState === 'complete', base + u), u);
  const ids = await run(settings, async (b) => { const all = await chrome.tabs.query({}); return ['/front', '/back'].map((p) => all.find((t) => t.url === b + p)?.id); }, base);
  await run(settings, (id) => chrome.tabs.update(id, { active: true }).then(() => true), ids[0]);
  await until(() => run(back, () => document.visibilityState === 'hidden'), 'the background tab');
  const before = await run(front, () => ({ globals: Object.getOwnPropertyNames(window).sort().join(), html: document.documentElement.outerHTML }));
  const started = await run(settings, (tabIds) => chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tabs', tabIds }, via: 'popup' }), ids);
  if (!started?.recording) throw new Error('not recording: ' + JSON.stringify(started));
  await sleep(2000);

  const marks = [];
  const look = () => ({ plain: document.getElementById('plain').value, synced: document.getElementById('synced').value, rich: document.getElementById('rich').innerText.trim(), draft: document.getElementById('draft').value,
    search: document.getElementById('search').value, late: document.getElementById('late').value, row: document.querySelector('[name=row700]').value, tick: document.getElementById('becomesTick').checked,
    choices: [...document.querySelectorAll('#agree,#news,[name=size]')].map((x) => x.checked).join() + ' ' + document.getElementById('country').value + ' ' + document.getElementById('city').value + ' ' + ['twins', 'filled'].map((x) => document.getElementById(x).selectedIndex).join() });
  // the moment asked of the replay is when the live page showed this; the page is given a second first, far less than
  // the next full snapshot
  async function mark(t, tabId, name) { await sleep(1000); marks.push({ tabId, name, t: Date.now(), live: await run(t, look) }); await sleep(100); }
  async function type(t, id, text) {
    if (t === front) {
      await run(t, (x) => { document.getElementById(x).focus(); }, id);
      for (const ch of text) { await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, text: ch, unmodifiedText: ch }, t.sessionId); await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, t.sessionId); }
    } else await run(t, ([x, s]) => { document.getElementById(x).focus(); for (const ch of s) document.execCommand('insertText', false, ch); }, [id, text]);
  }
  async function click(t, id) {
    if (t !== front) return run(t, (x) => document.getElementById(x).click(), id);
    const p = await run(t, (x) => { const r = document.getElementById(x).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, id);
    for (const kind of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type: kind, ...p, button: 'left', clickCount: 1 }, t.sessionId);
  }
  for (const [t, id, where] of [[front, ids[0], 'front'], [back, ids[1], 'background']]) {
    await type(t, 'plain', 'Which one did you pick');
    await mark(t, id, where + ': text area typed');
    await click(t, 'send');
    await mark(t, id, where + ': text area after Send');
    // the same words again in one go: the capture library believes the box still holds them
    await run(t, () => { const el = document.getElementById('plain'); el.focus(); document.execCommand('insertText', false, 'Which one did you pick'); });
    await mark(t, id, where + ': the same words again');
    await click(t, 'send');
    await mark(t, id, where + ': text area after the second Send');
    await type(t, 'rich', 'Rich message here');
    await mark(t, id, where + ': rich editor typed');
    await click(t, 'sendRich');
    await mark(t, id, where + ': rich editor after Send');
    await type(t, 'synced', 'Controlled words');
    await mark(t, id, where + ': controlled box typed');
    await click(t, 'sendSynced');
    await mark(t, id, where + ': controlled box after Send');
    for (const id2 of ['choose', 'pick', 'choose']) { await click(t, id2); await mark(t, id, where + ': ticks, radio buttons and lists after ' + id2); }
    // the clear alone, in a later task, with nothing else on the page changing
    await type(t, 'plain', 'Cleared later');
    await run(t, () => { setTimeout(() => { document.getElementById('plain').value = ''; }, 700); });
    await sleep(9000);
    await mark(t, id, where + ': cleared later, page idle');
    await run(t, () => {
      const $ = (x) => document.getElementById(x);
      $('draft').value = ''; $('search').value = ''; $('late').value = 'set by script'; document.querySelector('[name=row700]').value = 'changed row';
      $('pw').value = 'PwSetByScript91'; $('card').value = '4000 0000 0000 9995'; $('shown').value = 'PwShownLater77';
      $('private').className = 'rr-block'; $('becomesTick').type = 'checkbox';
      setTimeout(() => { $('blockedLater').value = 'InsideABlock55'; $('becomesTick').click(); }, 800);
      setTimeout(() => { $('shown').type = 'text'; $('shown').value = 'PwShownLater78'; }, 1500);
    });
    await sleep(9000);
    await mark(t, id, where + ': values set by script');
  }
  check('the background tab stayed hidden and the front tab visible', await run(back, () => document.visibilityState) === 'hidden' && await run(front, () => document.visibilityState) === 'visible');
  const after = await run(front, () => ({ globals: Object.getOwnPropertyNames(window).sort().join(),
    native: [HTMLInputElement, HTMLTextAreaElement].every((c) => { const d = Object.getOwnPropertyDescriptor(c.prototype, 'value'); return /\[native code\]/.test(d.set + '') && /\[native code\]/.test(d.get + ''); }),
    own: [...document.querySelectorAll('input,textarea')].filter((el) => Object.getOwnPropertyNames(el).length || [...el.attributes].some((a) => !/^(id|name|value|type|autocomplete|checked)$/.test(a.name))).length }));
  check('the page sees nothing of the recorder: no new globals, native setters, untouched fields', after.globals === before.globals && after.native && after.own === 0, { native: after.native, own: after.own });
  // an idle page empties its box right before Stop, with nothing else changing: the replay must end on the empty box
  await type(front, 'plain', 'Left until the end');
  await sleep(7000);
  await run(front, () => { document.getElementById('plain').value = ''; });
  marks.push({ tabId: ids[0], name: 'front: cleared right before Stop', t: Number.MAX_SAFE_INTEGER, live: await run(front, look) });
  await run(settings, () => chrome.runtime.sendMessage({ cmd: 'stop', via: 'popup' }));
  await sleep(1500);
  // the replays run in Settings: in front, or its own timers would run once a minute
  await run(settings, async () => { const t = await chrome.tabs.getCurrent(); await chrome.tabs.update(t.id, { active: true }); });
  const out = await run(settings, async ({ sid, marks }) => {
    const { openDB, loadSession } = await import('/db.js');
    const db = await openDB();
    let chunks;
    try { chunks = (await loadSession(db, sid)).chunks; } finally { db.close(); }
    await new Promise((res, rej) => { const s = document.createElement('script'); s.src = 'lib/afr-replay.js'; s.onload = res; s.onerror = rej; document.head.appendChild(s); });
    const player = Object.values(window).find((v) => v && typeof v === 'object' && v.Replayer);
    const shown = [];
    for (const m of marks) {
      const evs = chunks.filter((c) => c.tabId === m.tabId).flatMap((c) => c.events).sort((a, b) => a.timestamp - b.timestamp);
      const first = evs.findIndex((e) => e.type === 4);
      const host = document.createElement('div');
      document.body.append(host);
      const r = new player.Replayer(evs.slice(first), { root: host, mouseTail: false });
      r.pause(Math.min(m.t, evs.at(-1).timestamp + 1) - evs[first].timestamp);
      await new Promise((x) => setTimeout(x, 60));
      const doc = r.iframe.contentDocument, v = (id) => doc.getElementById(id).value;
      shown.push({ plain: v('plain'), synced: v('synced'), rich: doc.getElementById('rich').innerText.trim(), draft: v('draft'), search: v('search'), late: v('late'), row: doc.querySelector('[name=row700]').value, tick: doc.getElementById('becomesTick').checked,
        choices: [...doc.querySelectorAll('#agree,#news,[name=size]')].map((x) => x.checked).join() + ' ' + v('country') + ' ' + v('city') + ' ' + ['twins', 'filled'].map((x) => doc.getElementById(x).selectedIndex).join() });
      r.destroy?.();
      host.remove();
    }
    const events = chunks.flatMap((c) => c.events);
    return { shown, text: JSON.stringify(events), full: events.filter((e) => e.type === 2).length, inputs: events.filter((e) => e.type === 3 && e.data.source === 5).length };
  }, { sid: started.sessionId, marks });
  console.log('INFO full snapshots ' + out.full + ', field events ' + out.inputs);
  marks.forEach((m, i) => check(m.name + ': the replay shows what the page showed', JSON.stringify(out.shown[i]) === JSON.stringify(m.live), { live: m.live, replay: out.shown[i] }));
  check('one full snapshot a tab: what was checked came from the changes', out.full === 2, String(out.full));
  // the whole card number: a part of it can turn up in a timestamp
  const secrets = out.text.match(/.{0,40}(?:PwSetByScript|PwShownLater|4000 0000 0000 9995).{0,20}/g) || [];
  check('password and card values set by script are nowhere in the recording', secrets.length === 0, secrets);
  check('a value set inside a part the page marks to be left out is stored like any other', out.text.includes('InsideABlock55'));
  check('fields that did not change add no events', out.inputs < 400, String(out.inputs));
} catch (err) {
  failed++;
  console.log('FAIL ' + (err && err.stack || err));
} finally {
  if (cdp) cdp.close();
  chrome.kill();
  await sleep(300);
  server.close();
  if (xvfb) xvfb.kill();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}
console.log('message box: ' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
