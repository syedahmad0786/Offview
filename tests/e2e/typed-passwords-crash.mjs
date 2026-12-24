// A browser that crashes before a recording is finished loses what finds a typed password again, on purpose: it is
// never written to disk. The recording then says so. Studio and the Library tell the person before anything is
// exported, an agent is refused, no .offview file is made, and nothing about the password is in what was saved
// (synthetic fixture). Usage: node tests/e2e/typed-passwords-crash.mjs
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

let SECRET = 'Vq7!zebra-Kite';
const SAYS = /A password was typed in this recording and its clean-up has not finished/;
const rig = await createRig();
const E = (p) => new URL('/' + p, rig.worker.url()).href;
async function agent(cmd, args) {
  const page = await rig.browser.newPage();
  await page.goto(E('agent.html?req=' + encodeURIComponent(JSON.stringify({ cmd, args: { sessionKey: 'crash-task', ...args }, agent: 'aside' }))));
  await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
  const out = await page.evaluate(() => window.offviewResult);
  await page.close();
  return out;
}
let failed = 0;
const check = (name, ok, detail = '') => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (!ok && detail !== '' ? '  ' + JSON.stringify(detail).slice(0, 700) : '')); if (!ok) failed++; };
const file = (id) => rig.worker.evaluate((sid) => ABX.handover.exportFile(sid).then((r) => ({ made: r.name }), (e) => ({ error: e.message })), id);
const studio = async (id) => {
  const page = await rig.browser.newPage();
  await page.goto(E('viewer.html?session=' + id));
  await page.waitForSelector('#log', { state: 'attached' });
  const shown = await page.waitForSelector('#unfinished[open]', { timeout: 6000 }).then(() => page.textContent('#unfinished'), () => null);
  let left = null;
  if (shown) { await page.click('#unfinished button'); left = await page.locator('#unfinished').count(); }
  const badge = await page.textContent('#marks');
  await page.close();
  return { shown, left, badge };
};
const library = async (id) => {
  const page = await rig.browser.newPage();
  await page.goto(E('library.html'));
  const got = await page.evaluate(async (sid) => {
    const { openDB, cleanRecording } = await import('/db.js');
    return cleanRecording(await openDB(), sid);
  }, id);
  const badge = await page.waitForSelector('text=May show a password', { timeout: 5000 }).then(() => true, () => false);
  await page.close();
  return { clean: got, badge };
};
const record = async (type) => {
  const page = await rig.browser.newPage();
  await page.goto(E('agent.html?cmd=open&key=crash-task&start=true&agent=aside&url=' + encodeURIComponent(rig.base + '/work?' + type)));
  await page.waitForURL(rig.base + '/work?' + type, { timeout: 10000 });
  const live = await agent('status', {});
  assert.ok(live.ok && live.result.recording, JSON.stringify(live));
  const id = live.result.sessionId;
  await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'the first snapshot');
  await page.evaluate((x) => { document.body.insertAdjacentHTML('beforeend', '<p id="first"></p><input type="password" id="pwd">'); document.getElementById('first').textContent = 'Your new password: ' + x; }, SECRET);
  await sleep(4000);
  if (type === 'typed') await page.type('#pwd', SECRET);
  await sleep(1500);
  return { page, id };
};
try {
  await rig.control.goto(E('settings.html#agent'));
  await rig.control.waitForSelector('#agent-on');
  await rig.control.click('label[for="agent-on"]');
  await waitFor(async () => (await rig.send({ cmd: 'agent.consent' })).enabled, 'Agent control to be on');

  // finished as usual: the note is there while recording and goes with the cleaning
  const whole = await record('typed');
  const during = (await rig.data(whole.id)).session;
  assert.ok((await agent('stop', {})).ok);
  await waitFor(async () => (await rig.data(whole.id)).session.sourceRevision, 'the recording to be final', 60000);
  const after = await rig.data(whole.id);
  check('while a password is typed the recording carries a plain note, gone once it is cleaned', !!during.cleaning && !after.session.cleaning && !after.text.includes(SECRET), [during.cleaning, after.session.cleaning]);
  const fine = [await agent('recording.export', { id: whole.id }), await file(whole.id), await studio(whole.id)];
  check('it is shared as before', fine[0].ok && fine[1].made && !fine[2].shown && !SAYS.test(fine[2].badge), [fine[0].error, fine[1], fine[2]]);
  await whole.page.close();

  // stopped as usual and the browser closed soon after, long before the recording is final
  SECRET = 'Third7!heron-Lake';
  const quick = await record('typed');
  const early = (await rig.data(quick.id)).text.includes(SECRET);
  assert.ok((await agent('stop', {})).ok);
  const from = Date.now();
  await waitFor(async () => /:clean$/.test((await rig.data(quick.id)).session.cleaning || ''), 'the cleaning after Stop', 15000);
  const took = Date.now() - from, open = await rig.data(quick.id);
  check('right after Stop what was stored is clean, and the recording is not final yet', early && !open.session.sourceRevision && !open.text.includes(SECRET), [early, open.session.sourceRevision]);
  await rig.restart();
  await waitFor(async () => (await rig.data(quick.id)).session.sourceRevision, 'the recording to be final after the restart', 200000);
  const later = await rig.data(quick.id);
  check('closed ' + took + ' ms after Stop answered, it needs no warning', !later.session.cleaning && !later.text.includes(SECRET) && !(await studio(quick.id)).shown, later.session.cleaning);

  // the browser dies with the password typed and nothing cleaned; its database is lost as well
  SECRET = 'Other5?quail-Moon'; // one no page of this browser has seen
  const cut = await record('typed');
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  await waitFor(async () => (await rig.data(cut.id)).session?.endedAt, 'the recording to be recovered', 30000);
  const back = await rig.data(cut.id);
  check('recovered, it still carries the note, which says nothing about the password', /^[0-9a-f-]{36}:\d+$/.test(back.session.cleaning) && back.text.includes(SECRET), [back.session.cleaning, back.text.length]);
  const texts = (r) => (r.error ? r.error.code + ' ' + r.error.message + ' ' + (r.error.hint || '') : 'ok');
  for (const [cmd, args] of [['recording.export', {}], ['recording.sop', {}], ['media.timeline', {}], ['media.frame', { t: [0] }], ['video.export', {}]]) {
    const r = await agent(cmd, { id: cut.id, ...args });
    check('an agent is refused with one sentence: ' + cmd, !r.ok && r.error.code === 'forbidden' && SAYS.test(r.error.message) && !JSON.stringify(r).includes(SECRET), texts(r));
  }
  const got = await agent('recording.get', { id: cut.id });
  check('an agent still sees that the recording exists, without its steps', got.ok && SAYS.test(got.result.notice) && got.result.steps.length === 0 && !got.result.recording.name && got.result.tabs.every((t) => !t.title && !t.url), got.error || got.result);
  const tabs = await agent('recordings.list', {});
  check('nor is it named in the list', tabs.ok && tabs.result.recordings.find((r) => r.id === cut.id)?.name === '', tabs.error || tabs.result.recordings.map((r) => r.name));
  const made = await file(cut.id);
  check('no .offview file is made, and the reason is given', !made.made && SAYS.test(made.error), made);
  const seen = await studio(cut.id);
  check('Studio says it on opening, before anything can be exported, and the person can go on', SAYS.test(seen.shown || '') && seen.left === 0 && /May show a password/.test(seen.badge), seen);
  const listed = await library(cut.id);
  check('the Library marks it', listed.clean === false && listed.badge, listed);
  if (process.env.ABX_SHOTS) {
    const page = await rig.browser.newPage();
    await page.goto(E('viewer.html?session=' + cut.id));
    await page.waitForSelector('#unfinished[open]');
    await page.screenshot({ path: process.env.ABX_SHOTS + '/unfinished-studio.png' });
    await page.close();
  }

  // crashed without a password typed: nothing to say
  const plain = await record('none');
  await rig.hardKill();
  await rig.boot();
  await waitFor(async () => (await rig.data(plain.id)).session?.endedAt, 'the other recording to be ended', 200000);
  check('a crash without a typed password says nothing', !(await rig.data(plain.id)).session.cleaning && !(await studio(plain.id)).shown);

  // a batch that comes after the cleaning, or while it runs: the word that all is clean never stands beside it
  const late = await rig.control.evaluate(async () => {
    const m = await import('./db.js'), db = await m.openDB(), id = 's-late-batch', at = Date.now(), real = chrome.storage.session.get.bind(chrome.storage.session), out = [];
    const { offviewPasswords: before } = await real('offviewPasswords');
    const marks = run => chrome.storage.session.set({ offviewPasswords: { key: 'k', run, count: 1, pages: {}, noted: { [id]: 1 }, lost: {} } });
    const note = async () => (await m.get(db, 'sessions', id)).cleaning;
    let seq = 0;
    const batch = async () => (await m.writeSharedChunk(db, { tabId: 1, pageId: 'p', seq: seq++, t0: at, t1: at, n: 1, full: 0, raw: 2, z: (await m.gzip('[]')).z }, [{ sessionId: id, tabId: 1, steps: [] }], [], 15000)).get(id).inserted;
    await m.createSession(db, { id, startedAt: at, cleaning: 'run:1' }, 'k');
    await marks('run');
    out.push(await batch(), await note());
    await m.editSessionRecord(db, id, 'sessions', id, s => ({ ...s, endedAt: Date.now() }));
    out.push(await m.cleanStopped(db, id), await note());
    out.push(await batch(), await note());
    chrome.storage.session.get = async (...a) => { chrome.storage.session.get = real; await batch(); return real(...a); };
    out.push(await m.cleanStopped(db, id), await note());
    out.push(await m.cleanStopped(db, id), await note());
    await marks('another run');
    out.push(await m.cleanRecording(db, id));
    await batch();
    out.push(await m.cleanRecording(db, id));
    await m.deleteSession?.(db, id);
    await chrome.storage.session.set({ offviewPasswords: before });
    return out;
  });
  check('a late batch opens the note in the transaction that stores it, and a cleaning it overtook does not count',
    JSON.stringify(late) === JSON.stringify([true, 'run:1', true, 'run:1:clean', true, 'run:1:1', false, 'run:1:2', true, 'run:1:2:clean', true, false]), late);
} catch (e) { failed++; console.log('FAIL ' + (e && e.stack || e)); }
finally { await rig.close(); }
console.log(failed ? failed + ' check(s) failed' : 'typed passwords, crash: all checks passed');
process.exit(failed ? 1 : 0);
