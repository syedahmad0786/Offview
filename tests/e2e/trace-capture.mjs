import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

if (process.platform === 'win32') process.exit(0);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'aside-trace-'));
process.env.OFFVIEW_AGENT_DIR = path.join(tmp, 'agent');
process.env.OFFVIEW_ASIDE_DB = path.join(tmp, 'bayside.sqlite');
const db = new DatabaseSync(process.env.OFFVIEW_ASIDE_DB);
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE bayside_events(session TEXT, seq INTEGER, at INTEGER, kind TEXT, body TEXT, PRIMARY KEY(session,seq))');
const insert = db.prepare("INSERT INTO bayside_events VALUES ('traceTask',?,?,?,?)");
let seq = 0;
const say = (message) => insert.run(++seq, Date.now(), message.role === 'user' ? 'input' : 'message', JSON.stringify({ message }));
const rig = await createRig();
try {
  execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', rig.profile]);
  await rig.restart();
  await rig.send({ cmd: 'agent.consent', set: { enabled: true, asideChat: true } });
  await waitFor(() => rig.control.evaluate(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected'), 'native bridge');
  const { page, id } = await rig.record('/trace');
  await page.fill('#field', 'novalakeorbit QX7F3K-92QD');
  await page.click('#go');
  await sleep(350);
  say({ role: 'user', content: [{ type: 'text', text: 'Compare the moon counts' }] });
  say({ role: 'assistant', content: [
    { type: 'thinking', thinking: 'I need the original table.' },
    { type: 'toolCall', id: 'HIDDEN-ID', name: 'read_file', arguments: { path: '/home/HIDDEN-USER/sky-atlas/SKILL.md' } },
    { type: 'toolCall', name: 'web_fetch', arguments: { url: 'https://atlas.example/mars?key=HIDDEN-KEY' } },
    { type: 'toolCall', name: 'web_search', arguments: { query: 'moons of novalakeorbit QX7F3K-92QD', extra: 'HIDDEN-EXTRA' } },
    { type: 'toolCall', name: 'repl', arguments: { title: 'Inspect the page', code: 'HIDDEN-CODE' } },
  ] });
  await sleep(100);
  say({ role: 'toolResult', toolName: 'read_file', toolCallId: 'HIDDEN-ID', details: { skillName: 'Sky Atlas' }, content: [{ type: 'text', text: 'HIDDEN-BODY' }] });
  say({ role: 'assistant', content: [{ type: 'text', text: 'The comparison is ready.' }] });
  await rig.send({ cmd: 'stop' });
  await waitFor(async () => (await rig.catalog(id))?.file, 'sealed recording', 30000);
  const stored = (await rig.data(id)).rows.steps.filter(s => s.trace);
  assert.equal(stored.length, 5);
  assert.doesNotMatch(JSON.stringify(stored), /HIDDEN|QX7F3K/);
  assert.equal(stored.find(s => s.trace.tool === 'web_search').trace.sources[0].value, 'moons of novalakeorbit [typed]');
  const viewer = await rig.browser.newPage();
  await viewer.goto(new URL(`/viewer.html?session=${id}`, rig.worker.url()).href);
  await viewer.click('#insTabTrace');
  const trace = await viewer.evaluate(() => window.__abx.trace.data);
  assert.deepEqual(trace.tools.map(t => t.name), ['read_file', 'web_fetch', 'web_search', 'repl']);
  assert.equal(trace.skills[0].name, 'Sky Atlas');
  assert.equal(trace.steps.find(s => s.skill).reason.text, 'I need the original table.');
  assert.match(JSON.stringify(trace.sources), /sky-atlas\/SKILL\.md/);
  assert.match(JSON.stringify(trace.sources), /atlas\.example\/mars/);
  assert.equal(trace.sources.find(s => s.kind === 'search').value, 'moons of novalakeorbit [typed]');
  assert.doesNotMatch(JSON.stringify(trace), /HIDDEN|QX7F3K/);
  console.log('Bayside → native bridge → sealed recording → Studio: 4 tools, one skill, file, URL and search; no typed code, payload, code, raw arguments or raw ID.');
} finally {
  db.close();
  await rig.close();
  await rm(tmp, { recursive: true, force: true });
}
