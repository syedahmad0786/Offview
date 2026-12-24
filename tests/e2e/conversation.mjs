// The conversation lane in a real browser, through the agent page as an Aside task would use it: the
// task posts its turns with cmd=say while it works, the browser is killed and its database deleted, and the recovered recording still has every turn (the
// crash-safe journal holds them). A transcript is then imported after the fact (repeating it adds nothing), the
// recording is sealed, killed and recovered again, and the imported turns are back from the sealed file. Agents read
// the conversation redacted (recording.get, media.timeline). Nothing leaves the machine.
// Usage: node tests/e2e/conversation.mjs
import assert from 'node:assert/strict';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const TYPED = 'Zebra-Quartz-7719';
const ENCODED = '%5Aebra%2DQuartz%2D7719';
const LONG = Array.from({ length: 110 }, (_, i) => 'quartz' + i).join(' ');
const SAID = 'Moss Lake, 10:20 shuttle, rain chance 24%.\n\n\n    ' + TYPED + ' ' + ENCODED + '\n';
const protectedWords = data => assert.doesNotMatch(JSON.stringify(data), /Moss|10:20 shuttle|Zebra-Quartz|%5Aebra|quartz109/);
// In the person's own Studio with blur on only what may be a code is covered: blur is for names and the like. The same
// holds after a recovery without the database: the marks of typed words are never written to the recording's own files.
const protectedCodes = data => assert.doesNotMatch(JSON.stringify(data), /Zebra-Quartz|%5Aebra/);
const EMAIL = 'jane.doe@example.com';
const rig = await createRig();
const E = (p) => new URL('/' + p, rig.worker.url()).href;
const requests = [];
const watch = () => rig.browser.on('request', (r) => requests.push(r.url()));
watch();
async function agent(query) {
  const page = await rig.browser.newPage();
  await page.goto(E('agent.html?' + query));
  await page.waitForFunction(() => ['ok', 'error'].includes(document.body.dataset.state));
  const out = await page.evaluate(() => window.offviewResult);
  await page.close();
  return out;
}
const call = (cmd, args) => agent('req=' + encodeURIComponent(JSON.stringify({ cmd, args, agent: 'aside' })));
const chatRows = async (id) => (await rig.data(id)).rows.steps.filter((s) => s.kind === 'chat').sort((a, b) => a.ts - b.ts);
let passed = 0;
const ok = (name) => { passed++; console.log('PASS ' + name); };
try {
  await rig.control.goto(E('settings.html#agent'));
  await rig.control.waitForSelector('#agent-on');
  await rig.control.click('label[for="agent-on"]');
  await waitFor(async () => (await rig.send({ cmd: 'agent.consent' })).enabled, 'Agent control to be on');

  // the task opens its page and starts its recording
  const page = await rig.browser.newPage();
  await page.goto(E('agent.html?cmd=open&key=chat-task&start=true&agent=aside&url=' + encodeURIComponent(rig.base + '/work')));
  await page.waitForURL(rig.base + '/work', { timeout: 10000 });
  await page.waitForLoadState('load');
  const live = await agent('cmd=status&key=chat-task&agent=aside');
  assert.ok(live.ok && live.result.recording, JSON.stringify(live));
  const id = live.result.sessionId;
  await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'the first snapshot');
  // Typed in a recording of its own: one killed after a password was typed is not given to agents (typed-passwords-crash.mjs).
  const secret = await rig.browser.newPage();
  await secret.goto(E('agent.html?cmd=open&key=secret-task&start=true&agent=aside&url=' + encodeURIComponent(rig.base + '/work?secret')));
  await secret.waitForURL(rig.base + '/work?secret', { timeout: 10000 });
  await secret.waitForLoadState('load');
  const secretId = (await agent('cmd=status&key=secret-task&agent=aside')).result.sessionId;
  await waitFor(async () => (await rig.data(secretId)).rows.chunks2.length, 'its first snapshot');
  await secret.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<input type="password" id="pwd"><input autocomplete="cc-number" id="cc">'));
  await secret.fill('#pwd', 'private-password-9876');
  await secret.fill('#cc', '4111111111111111');
  await sleep(1500);
  const typedIn = await rig.data(secretId);
  assert.ok(typedIn.rows.steps.some(s => s.kind === 'type'), 'the typing was recorded');
  assert.doesNotMatch(typedIn.text, /private-password-9876|4111111111111111/);
  assert.ok((await agent('cmd=stop&key=secret-task&agent=aside&export=none')).ok);
  await secret.close();

  // its turns, as it works: the person's request (said before the recording started), a plan, a typed value, a result
  const asked = new Date(Date.now() - 120000).toISOString();
  let r = await agent('cmd=say&key=chat-task&agent=aside&role=person&at=' + encodeURIComponent(asked) + '&text=' + encodeURIComponent('Please email ' + EMAIL + ' the March total'));
  assert.ok(r.ok && r.result.role === 'person' && r.result.placedAtStart === true && r.result.t === 0, JSON.stringify(r));
  r = await agent('cmd=say&key=chat-task&agent=aside&kind=plan&at=' + encodeURIComponent(asked) + '&text=' + encodeURIComponent('Open the invoice, fill the reference, send'));
  assert.ok(r.ok && r.result.kind === 'plan', JSON.stringify(r));
  for (const value of ['Moss', '10:20 shuttle', LONG, TYPED]) {
    await page.fill('#field', value);
    await page.click('#go');
    await sleep(500);
  }
  await page.click('#go');
  await sleep(1500);
  r = await agent('cmd=say&key=chat-task&agent=aside&kind=action&text=' + encodeURIComponent(SAID));
  assert.ok(r.ok, JSON.stringify(r));
  r = await agent('cmd=say&key=other-task&agent=aside&text=not+mine');
  assert.ok(!r.ok, 'a task without a recording of its own cannot post into this one: ' + JSON.stringify(r));
  let rows = await chatRows(id);
  assert.deepEqual(rows.map((s) => [s.role, s.intent || '', s.src, s.tabId]), [['person', '', 'post', 0], ['agent', 'plan', 'post', 0], ['agent', 'action', 'post', 0]]);
  assert.equal(rows[0].ts, (await rig.data(id)).session.startedAt, 'the request said before the start is at the start');
  assert.equal(rows[2].text, SAID);
  r = await call('note', { sessionKey: 'chat-task', text: '  ' + LONG + '\n' });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal((await rig.data(id)).rows.steps.find(s => s.kind === 'note').text, '  ' + LONG + '\n');
  const liveRead = await call('recording.get', { sessionKey: 'chat-task' });
  assert.ok(liveRead.ok);
  protectedWords(liveRead.result.steps);
  const captured = (await rig.data(id)).text;
  assert.ok(captured.includes(TYPED));
  assert.doesNotMatch(captured, /private-password-9876|4111111111111111/);
  ok('say and note keep the original words and whitespace');

  // the journal holds them: kill the browser, delete its database, start again
  await sleep(3500);
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  watch();
  const report = await waitFor(() => rig.local('abxSafeReport'), 'the recovery report', 20000);
  assert.ok(report.recovered.some((x) => x.id === id), JSON.stringify(report));
  rows = await chatRows(id);
  assert.equal(rows[2].text, SAID);
  const viewer = await rig.browser.newPage();
  await viewer.goto(E('viewer.html?session=' + id + '&pane=chat'));
  await viewer.waitForSelector('#convList .cv-text');
  const pane = viewer.locator('#convList');
  if (await viewer.getAttribute('#blur', 'aria-pressed') !== 'true') await viewer.click('#blur');
  protectedCodes(await pane.textContent());
  if (process.env.ABX_SHOTS) await viewer.screenshot({ path: process.env.ABX_SHOTS + '/hidden.png' });
  await viewer.click('#blur');
  await viewer.waitForFunction(word => document.querySelector('#convList').textContent.includes(word), TYPED);
  assert.ok((await pane.textContent()).includes(ENCODED));
  if (process.env.ABX_SHOTS) await viewer.screenshot({ path: process.env.ABX_SHOTS + '/revealed.png' });
  const shared = await call('recording.export', { id, sessionKey: 'chat-task' });
  assert.ok(shared.ok, JSON.stringify(shared.error));
  protectedCodes(shared.result.dump.steps);
  await viewer.click('#blur');
  protectedCodes(await pane.textContent());
  await viewer.close();
  ok('Studio hides and reveals the original after journal recovery');
  assert.deepEqual(rows.map((s) => [s.role, s.intent || '']), [['person', ''], ['agent', 'plan'], ['agent', 'action']]);
  ok('every turn survives a killed browser whose database was deleted');

  // a transcript after the fact (Claude Code JSON Lines): placed by its times, repeated without effect
  const start = (await rig.data(id)).session.startedAt;
  const lines = [
    { type: 'user', message: { role: 'user', content: 'Also note the reference in the sheet' }, timestamp: new Date(start + 1000).toISOString() },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done. Sent to ' + EMAIL }, { type: 'tool_use', name: 'click', input: {} }] }, timestamp: new Date(start + 2000).toISOString() },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'raw page text' }] }, timestamp: new Date(start + 2500).toISOString() },
  ].map((x) => JSON.stringify(x)).join('\n');
  r = await call('chat.import', { sessionKey: 'chat-task', transcript: lines });
  assert.ok(r.ok && r.result.added === 2 && r.result.skipped === 1, JSON.stringify(r));
  r = await call('chat.import', { sessionKey: 'chat-task', transcript: lines });
  assert.ok(r.ok && r.result.added === 0 && r.result.duplicates === 2, JSON.stringify(r));
  rows = await chatRows(id);
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.filter((s) => s.src === 'import').map((s) => s.ts - start), [1000, 2000]);
  assert.equal(JSON.stringify(rows).includes('raw page text'), false, 'tool output is not the conversation');
  ok('chat.import places a transcript on a stopped recording; importing it again adds nothing');

  // sealed with the imported turns: a second loss of the database brings them back from the sealed file
  const entry = await waitFor(async () => { const e = await rig.catalog(id); const s = (await rig.data(id)).session; return e?.file && e.rev && s && e.rev.includes('/' + s.stepCount + '/') ? e : null; }, 'the recording to be sealed with its new turns', 90000);
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  watch();
  rows = await chatRows(id);
  assert.equal(rows.length, 5, 'after the second loss: ' + JSON.stringify(rows.map((s) => s.text)));
  ok('the sealed file holds the imported turns (' + entry.file + ')');

  // A recording restored from its sealed file has lost its key but keeps keyTag, so the task reads it with its own
  // key (agent/router.js owns); reading by agent name alone is only for recordings that never had a key.
  // agents read the conversation redacted
  r = await agent('cmd=recording.get&agent=aside&id=' + id);
  assert.equal(r.error?.code, 'not_found', 'the agent name alone does not open a restored keyed recording: ' + JSON.stringify(r));
  r = await agent('cmd=recording.get&key=chat-task&agent=aside&id=' + id);
  assert.ok(r.ok, JSON.stringify(r).slice(0, 300));
  const got = r.result.steps.filter((s) => s.kind === 'chat');
  assert.equal(got.length, 5);
  assert.ok(got.every((s) => s.tabId === null && ['person', 'agent'].includes(s.role)));
  assert.ok(got[0].text.includes('[email]') && !JSON.stringify(got).includes(EMAIL), JSON.stringify(got[0]));
  protectedCodes(r.result.steps);
  for (const cmd of ['recording.sop', 'recording.export']) {
    const read = await call(cmd, { id, sessionKey: 'chat-task' });
    assert.ok(read.ok, JSON.stringify(read.error));
    protectedCodes(read.result.dump?.steps || read.result);
  }
  ok('recording.get: role, intent and redacted text');
  r = await call('media.timeline', { id, sessionKey: 'chat-task' });
  assert.ok(r.ok, JSON.stringify(r).slice(0, 400));
  const lane = r.result.lanes.at(-1);
  assert.equal(lane.kind, 'conversation');
  assert.equal(r.result.conversation.length, 5);
  assert.ok(r.result.conversation.every((m) => m.lane === lane.lane));
  assert.deepEqual(r.result.conversation.map((m) => [m.role, m.kind]), [['person', 'instruction'], ['agent', 'plan'], ['person', 'instruction'], ['agent', undefined], ['agent', 'action']]);
  assert.equal(JSON.stringify(r.result).includes(EMAIL), false);
  protectedCodes(r.result);
  ok('media.timeline: a conversation lane and the redacted conversation (' + r.result.conversation.map((m) => m.role + ':' + (m.kind || '-')).join(', ') + ')');

  // replacing the imported turns with as many different ones: the sealed file is written again (chatRev)
  r = await call('chat.import', { id, sessionKey: 'chat-task', replace: true, messages: [{ role: 'person', text: 'Replaced request', t: 500 }, { role: 'agent', text: 'Replaced answer', t: 1500 }] });
  assert.ok(r.ok && r.result.added === 2 && r.result.removed === 2, JSON.stringify(r));
  const resealed = await waitFor(async () => { const e = await rig.catalog(id); const s = (await rig.data(id)).session; return s?.chatRev && e?.file && e.rev?.endsWith('/c' + s.chatRev) ? e : null; }, 'the recording to be sealed again after the replacement', 90000);
  await rig.hardKill();
  await rig.dropIndexedDB();
  await rig.boot();
  watch();
  rows = await chatRows(id);
  assert.deepEqual(rows.filter((s) => s.src === 'import').map((s) => s.text), ['Replaced request', 'Replaced answer'], JSON.stringify(rows.map((s) => s.text)));
  ok('a same-size replacement is sealed again and is what a third loss brings back (' + resealed.file + ')');

  // a batch that would pass the recording's limit adds nothing at all
  const full = await rig.control.evaluate(async ({ sid, n }) => {
    const { openDB, writeChatRows } = await import('/db.js');
    const db = await openDB();
    try { return await writeChatRows(db, sid, [{ tabId: 0, ts: 1, kind: 'chat', role: 'agent', text: 'a', mid: 'x1' }, { tabId: 0, ts: 2, kind: 'chat', role: 'agent', text: 'b', mid: 'x2' }], { limit: n + 1 }); } finally { db.close(); }
  }, { sid: id, n: rows.length });
  assert.deepEqual(full, { added: 0, duplicates: 0, removed: 0, full: true });
  assert.equal((await chatRows(id)).length, rows.length);
  ok('a batch past the limit is refused whole');

  const big = '    line\r\n\n\n' + 'a'.repeat(99988);
  assert.equal(big.length, 100000);
  const response = await call('chat.import', { id, sessionKey: 'chat-task', messages: [
    { role: 'person', text: big }, { role: 'agent', text: big + 'x' },
  ] });
  assert.equal(response.result?.added, 2, JSON.stringify(response.error));
  const large = (await chatRows(id)).filter(s => s.text.length === 100000);
  assert.equal(large[0].text, big);
  assert.ok(large[1].text.endsWith('… [cut]'));
  ok('public import preserves 100000 characters and visibly marks a longer message');

  const strict = await call('settings.set', { strictPrivacy: true });
  assert.ok(strict.ok, JSON.stringify(strict.error));
  const post = await call('say', { id, sessionKey: 'chat-task', text: 'Strict: ' + EMAIL });
  assert.ok(post.ok, JSON.stringify(post.error));
  const strictRow = (await chatRows(id)).find(s => s.text.startsWith('Strict:'));
  assert.ok(strictRow);
  assert.ok(!JSON.stringify(strictRow).includes(EMAIL));
  ok('Strict still permanently redacts sensitive chat');

  const outside = requests.filter((u) => !u.startsWith(rig.base) && !u.startsWith('chrome-extension://') && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('about:'));
  assert.deepEqual(outside, [], 'no request leaves the machine');
  ok('zero network: ' + requests.length + ' requests, all local');
  console.log('conversation: ok (' + passed + ' checks)');
} finally {
  await rig.close();
}
