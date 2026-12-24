// A password an agent typed into a recorded page is not kept in the recording's conversation, notes, guide, saved
// files or the .offview file either, whether a message names it before or after it is typed (synthetic fixture).
// Nor are the browser's private address and the task token, when a page shows the answer of a start: whole, coloured
// piece by piece, written letter by letter, over the rows of a terminal, in a link, and in a later full copy of the page.
// Usage: node tests/e2e/typed-passwords-agent.mjs
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const SECRET = 'Vq7!zebra-Kite';
const rig = await createRig();
const E = (p) => new URL('/' + p, rig.worker.url()).href;
async function agent(query) {
  const page = await rig.browser.newPage();
  await page.goto(E('agent.html?' + query));
  await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
  const out = await page.evaluate(() => window.offviewResult);
  await page.close();
  return out;
}
const call = (cmd, args) => agent('req=' + encodeURIComponent(JSON.stringify({ cmd, args: { sessionKey: 'chat-task', ...args }, agent: 'aside' })));
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok && detail !== '' ? '  ' + JSON.stringify(detail).slice(0, 700) : '')); if (!ok) failed++; };
const ADDRESS = 'a1b2c3d4'.repeat(8), TOKEN = '9f8e7d6c'.repeat(8), HASH = '0badcafe'.repeat(8);
const START = { address: 'ws://127.0.0.1:41000/' + ADDRESS, token: TOKEN, tokenEnv: 'OFFVIEW_TASK_TOKEN' };
// the first eight characters give nothing away; any later part of one does
const access = (text) => [ADDRESS, TOKEN].flatMap((v) => [v.slice(0, 16), v.slice(-16)]).filter((v) => text.includes(v)).map((v) => { const i = text.indexOf(v); return text.slice(Math.max(0, i - 160), i + 30); });
const around = (text) => { const i = text.indexOf(SECRET); return i < 0 ? null : text.slice(Math.max(0, i - 120), i + 30); };
// every file in the extension's private file system, its records unpacked
const files = () => rig.control.evaluate(async () => {
  const { scan } = await import('/core/safe-format.js');
  const { gunzip } = await import('/db.js');
  const out = {};
  const walk = async (dir, at) => {
    for await (const [name, h] of dir.entries()) {
      if (h.kind === 'directory') { await walk(h, at + name + '/'); continue; }
      const file = await h.getFile();
      let text = new TextDecoder('latin1').decode(await file.arrayBuffer());
      await scan(async (from, n) => new Uint8Array(await file.slice(from, from + n).arrayBuffer()), file.size, async (r) => {
        const bytes = r.payload || r.bytes;
        text += JSON.stringify(r.header || r);
        if (bytes?.length) text += await gunzip(bytes).catch(() => '');
      }, { payloads: true }).catch(() => {});
      out[at + name] = text;
    }
  };
  await walk(await navigator.storage.getDirectory(), '');
  return out;
});
const printed = (id) => rig.control.evaluate(async (sid) => {
  const { openDB, getAllBySession } = await import('/db.js'), { outputOf } = await import('/core/terminal.js');
  const db = await openDB();
  const rows = (await getAllBySession(db, 'steps', sid)).filter((s) => s.op === 'out').sort((a, b) => a.n - b.n);
  db.close();
  return (await outputOf({ rows })).map((p) => p.text).join('');
}, id);
try {
  await rig.control.goto(E('settings.html#agent'));
  await rig.control.waitForSelector('#agent-on');
  await rig.control.click('label[for="agent-on"]');
  await waitFor(async () => (await rig.send({ cmd: 'agent.consent' })).enabled, 'Agent control to be on');
  const page = await rig.browser.newPage();
  await page.goto(E('agent.html?cmd=open&key=chat-task&start=true&agent=aside&url=' + encodeURIComponent(rig.base + '/work')));
  await page.waitForURL(rig.base + '/work', { timeout: 10000 });
  const live = await agent('cmd=status&key=chat-task&agent=aside');
  assert.ok(live.ok && live.result.recording, JSON.stringify(live));
  const id = live.result.sessionId;
  await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'the first snapshot');
  const say = async (text) => { const r = await call('say', { text }); assert.ok(r.ok, JSON.stringify(r)); };
  // long enough to be stored apart from the page's events
  await page.evaluate((x) => { const p = document.createElement('p'); p.id = 'terms'; p.textContent = 'Terms. '.repeat(400) + x + ' ends them.'; document.body.append(p); }, SECRET);
  await sleep(1500);
  // the person records the same tab for a while
  const tabId = await rig.control.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url).id, page.url());
  const own = await rig.send({ cmd: 'start', scope: { mode: 'tab', tabIds: [tabId] } });
  assert.ok(own.recording && own.sessionId !== id, JSON.stringify(own));
  await say('First: I will sign in with ' + SECRET + ' as you asked');
  // what a command of the agent prints, as the keeper hands it over: before the password is typed, and after, in pieces
  const print = (n, parts, more = []) => rig.worker.evaluate(({ id, rows }) => ABX.sessions.terminal.append(id, rows), { id, rows: [...more, { op: 'out', run: 'c'.repeat(24), n, ts: Date.now(),
    z: gzipSync(JSON.stringify(parts)).toString('base64') }] });
  assert.equal(await print(0, [[0, 'early output ' + SECRET.slice(0, 5)], [9, SECRET.slice(5) + '\n']], [{ op: 'open', run: 'c'.repeat(24), ts: Date.now(), agent: 'claude', cmd: 'login --as ' + SECRET }]), 2);
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<input type="password" id="pwd"><p id="said"></p>'));
  await page.type('#pwd', SECRET);
  await sleep(500);
  await rig.send({ cmd: 'stop' });
  await page.press('#pwd', 'End');
  await page.type('#pwd', 'x');
  await page.press('#pwd', 'Backspace');
  await page.evaluate((x) => { document.getElementById('said').textContent = 'Your password is ' + x; }, SECRET);
  await page.evaluate(({ start, hash }) => {
    const text = JSON.stringify(start), add = (html) => { document.body.insertAdjacentHTML('beforeend', html); return document.body.lastElementChild; };
    add('<p></p>').textContent = text;
    const code = add('<pre></pre>');
    for (const part of JSON.stringify(start, null, 2).match(/"[^"]*"|[^"]+/g)) { const s = document.createElement('span'); s.textContent = part; code.append(s); }
    const rows = add('<div></div>');
    for (let i = 0; i < text.length; i += 80) { const d = document.createElement('div'); d.textContent = text.slice(i, i + 80); rows.append(d); }
    const link = add('<a>inspect</a>');
    link.href = start.address.replace('ws:', 'http:') + '/json/version';
    link.title = text;
    link.dataset.open = 'https://example.org/?to=' + encodeURIComponent(start.address);
    add('<p></p>').textContent = 'sha256 ' + hash;
    const stream = add('<p></p>'), pieces = add('<p></p>');
    let n = 0;
    const timer = setInterval(() => {
      stream.textContent = text.slice(0, n += 5);
      pieces.append(document.createTextNode(text.slice(n - 5, n)));
      if (n >= text.length) clearInterval(timer);
    }, 20);
  }, { start: START, hash: HASH });
  await sleep(2500);
  await page.evaluate(() => { document.dispatchEvent(new Event('resume')); });
  await sleep(1500);
  assert.equal(await print(1, [[0, 'later output ' + SECRET.slice(0, 3)], [4, SECRET.slice(3) + ' done\n']]), 1);
  const later = await printed(id);
  check('what a command prints after it was typed is stored without it', /later output •+ done/.test(later) && !/later output.*Vq7!/.test(later), later);
  await say('Second: signed in with ' + SECRET);
  const note = await call('note', { text: 'Used ' + SECRET, title: 'Sign-in' });
  assert.ok(note.ok, JSON.stringify(note));
  const during = (await rig.data(id)).rows.steps.filter((s) => ['chat', 'note'].includes(s.kind)).map((s) => s.text);
  check('a message or note after it was typed is stored without it', during.length === 3 && !around(during.slice(1).join(' ')), during);
  const row = (await rig.data(id)).rows.steps.find((s) => s.op === 'open');
  assert.ok(row.cmd.includes(SECRET), 'the command came before the password was typed');
  const stopped = await agent('cmd=stop&key=chat-task&agent=aside');
  assert.ok(stopped.ok, JSON.stringify(stopped));
  // an export asked for right after Stop makes the recording final from its own page, before the worker's time for that
  const early = await rig.control.evaluate(async (sid) => {
    const { openDB, get, finalizeReplaySource } = await import('/db.js');
    const db = await openDB();
    try {
      for (let i = 0; i < 40; i++) {
        const s = await get(db, 'sessions', sid);
        if (s.sourceRevision) return 'the worker was first';
        if ((await finalizeReplaySource(db, sid))?.sourceRevision) return 'final';
        await new Promise((r) => setTimeout(r, 500));
      }
    } finally { db.close(); }
  }, id);
  const soon = await rig.data(id);
  check('a recording an export makes final right after Stop does not have it', early === 'final' && !around(JSON.stringify([soon.rows, soon.session]) + soon.text), [early, around(soon.text)]);
  await waitFor(async () => (await rig.catalog(id))?.file, 'the recording to be sealed', 90000);
  const data = await rig.data(id);
  const texts = data.rows.steps.filter((s) => ['chat', 'note'].includes(s.kind)).map((s) => s.text);
  check('finished: no message, step, tab or page has it', !around(JSON.stringify([data.rows, data.session]) + data.text) && !data.error, [around(JSON.stringify([data.rows, data.session])), around(data.text), data.error]);
  check('the messages are still there', texts.length === 3 && texts.some((t) => /^First: I will sign in with •+ as you asked/.test(t)), texts);
  check('what the page said is there', data.text.includes('Your password is ••••••••'));
  const kept = JSON.stringify([data.rows, data.session]) + data.text;
  check('an answer of a start the page shows is stored without its address and token', !access(kept).length, access(kept));
  check('the rest of the answer and an ordinary hash are recorded', data.text.includes('[private address]') && data.text.includes('OFFVIEW_TASK_TOKEN') && data.text.includes('sha256 ' + HASH));
  const lines = await printed(id), command = data.rows.steps.find((s) => s.op === 'open').cmd;
  check('nor does what a command printed, or its command line, also from before it was typed', /^early output •+\nlater output •+ done\n$/.test(lines) && /^login --as •+$/.test(command), [lines, command]);
  check('a long text stored apart is cleaned and kept', data.rows.blobs.length > 0 && /Terms\. •+ ends them/.test(data.text), data.rows.blobs.length);
  await waitFor(async () => (await rig.catalog(own.sessionId))?.file, 'the other recording to be sealed', 90000);
  const other = await rig.data(own.sessionId);
  check('another recording of the tab, stopped first, does not have it either', other.events > 0 && !around(JSON.stringify([other.rows, other.session]) + other.text) && !other.error && !other.audit?.mismatched && !other.audit?.missing, [around(other.text), other.error, other.audit]);
  const sop = await call('recording.sop', { id }), shared = await call('recording.export', { id });
  check('the guide and the shared JSON do not have it', sop.ok && shared.ok && !around(JSON.stringify([sop, shared])), [sop.error, shared.error]);
  await rig.worker.evaluate((sid) => ABX.handover.exportFile(sid), id);
  const disk = await files(), hit = Object.entries(disk).filter(([, t]) => around(t) || access(t).length);
  const all = Object.values(disk).join('');
  check('neither the saved copy nor the .offview file has it', !hit.length && Object.keys(disk).some((n) => /f-/.test(n)) && all.includes('Second: signed in with') && all.includes('Your password is'), [Object.keys(disk), hit.map(([n, t]) => [n, around(t), access(t)])]);
  // A recording an older version made: the answer of a start as it was stored then, in a page's events, a long text kept
  // apart, a step and a title. The file made from it leaves both out, stays whole, and can be imported.
  await rig.control.evaluate(async ({ sid, start }) => {
    const { openDB, getAllBySession, gzip } = await import('/db.js');
    const db = await openDB(), text = JSON.stringify(start), at = Date.now();
    const [chunk] = await getAllBySession(db, 'chunks2', sid), [step] = await getAllBySession(db, 'steps', sid), [tab] = await getAllBySession(db, 'tabs', sid), [blob] = await getAllBySession(db, 'blobs', sid);
    const node = (id, textContent) => ({ parentId: 1, nextId: null, node: { type: 3, id, textContent } });
    const events = [{ type: 3, timestamp: at, data: { source: 0, texts: [], attributes: [{ id: 2, attributes: { href: start.address } }], removes: [], adds: [node(901, text), node(902, text.slice(0, 80)), node(903, text.slice(80)), node(904, '\u0000abx:oldtext')] } }];
    const long = await gzip('Log. '.repeat(500) + text), packed = await gzip(JSON.stringify(events));
    const { f, p, zs, ...c } = chunk, { f: f2, p: p2, zs: zs2, ...b } = blob;
    const tx = db.transaction(['chunks2', 'steps', 'tabs', 'blobs'], 'readwrite');
    tx.objectStore('chunks2').put({ ...c, seq: c.seq + 5000, t0: at, t1: at, n: 1, full: 0, z: packed.z, raw: packed.raw });
    tx.objectStore('blobs').put({ ...b, hash: 'oldtext', z: long.z, raw: long.raw });
    tx.objectStore('steps').add({ ...step, kind: 'click', label: 'Clicked ' + text });
    tx.objectStore('tabs').put({ ...tab, title: 'Inspect ' + start.address });
    await new Promise((ok, no) => { tx.oncomplete = ok; tx.onerror = () => no(tx.error); });
    db.close();
  }, { sid: id, start: START });
  const old = await rig.data(id);
  const imported = await rig.worker.evaluate(async (sid) => {
    const h = ABX.handover, made = await h.exportFile(sid), token = 'ab'.repeat(12), piece = 3 * 1024 * 1024;
    for (let n = 0; n * piece < made.bytes; n++) await h.write(token, n, await h.read(made.name, n * piece, piece));
    return h.importFile(token);
  }, id);
  const file = Object.entries(await files()).find(([n]) => n.includes('/f-'))[1], back = await rig.data(imported.id);
  check('a file made from an older recording leaves the address and token out, and stays whole', access(JSON.stringify(old.rows) + old.text).length > 0 && !access(file).length && !back.error && !access(JSON.stringify([back.rows, back.session]) + back.text).length, [access(file), back.error, access(back.text)]);
  check('the words around them are in the imported copy', back.events === old.events && /Log\. .*\[private address\]/.test(back.text) && back.rows.steps.some((x) => /^Clicked .*\[private token\]/.test(x.label || '')) && back.rows.tabs.some((x) => x.title === 'Inspect [private address]'), [back.events, old.events]);
  // what the agent browser does at every Stop: the recording is packed for the library at once
  const FRESH = 'Other5?quail-Moon'; // one no page of this browser has seen
  const quick = await rig.record('/work?quick');
  await quick.page.evaluate((x) => { document.body.insertAdjacentHTML('beforeend', '<p id="first"></p><input type="password" id="pwd">'); document.getElementById('first').textContent = 'Your new password: ' + x; }, FRESH);
  await sleep(4000);
  await quick.page.type('#pwd', FRESH);
  await sleep(500);
  await rig.send({ cmd: 'stop' });
  const packed = await rig.worker.evaluate(async (sid) => { const t = Date.now(); const p = await ABX.handover.pack(sid); return { name: p.name, ms: Date.now() - t }; }, quick.id);
  const parcel = Object.entries(await files()).find(([n]) => n.endsWith('/' + packed.name))[1], at = await rig.data(quick.id);
  check('a recording handed to the library right after Stop does not have it', packed.ms < 14000 && /Your new password: •+/.test(at.text) && parcel.includes('Your new password') && !parcel.includes(FRESH) && !(JSON.stringify([at.rows, at.session]) + at.text).includes(FRESH), [packed, parcel.includes(FRESH), at.text.includes(FRESH)]);
  const session = await rig.control.evaluate(async () => JSON.stringify([await chrome.storage.session.get(null), await chrome.storage.local.get(null)]));
  check('what is remembered to find it is not the password', session.includes('offviewPasswords') && !around(session));
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await rig.close(); }
console.log(failed ? failed + ' check(s) failed' : 'typed passwords, agent: all checks passed');
process.exit(failed ? 1 : 0);
