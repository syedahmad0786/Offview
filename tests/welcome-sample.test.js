// The welcome page's sample and the line for an agent: the sample in the extension is the reviewed one from
// samples/, small enough to ship, and the agent line is written in exactly one file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file) => fs.readFileSync(path.join(root, file));

test('the sample in the extension is the one samples/task-sample.mjs writes, and it is small', () => {
  const bundled = read('extension/samples/task-sample.json');
  assert.ok(bundled.equals(read('samples/task-sample.json')), 'extension/samples/task-sample.json differs from samples/task-sample.json: copy it again after regenerating');
  assert.ok(bundled.length < 200 * 1024, 'the sample stays under 200 KB, it is ' + bundled.length + ' bytes');
  assert.deepEqual(fs.readdirSync(path.join(root, 'extension/samples')).sort(), ['sample-poster.jpg', 'task-sample.json'], 'the extension carries one sample and its picture');
  const dump = JSON.parse(bundled);
  assert.equal(dump.format, 'afr-session');
  assert.ok(dump.tabs.length >= 3 && dump.tabs.length <= 4 && dump.steps.length >= 10 && dump.chunks.length > 0);
  for (const tab of dump.tabs) assert.match(new URL(tab.url).hostname, /\.test$/, 'the sample visits reserved .test hosts only: ' + tab.url);
  for (const [host] of bundled.toString().matchAll(/(?<=https?:\/\/)[^/"\\\s:]+/g)) assert.match(host, /\.test$/, 'every address in the sample is on a reserved .test host: ' + host);
  assert.ok(read('extension/samples/sample-poster.jpg').length < 100 * 1024, 'the poster stays under 100 KB');
});

test('the sample is one agent task: its conversation, a main agent with two subagents, and a tab for each', () => {
  const dump = JSON.parse(read('extension/samples/task-sample.json'));
  const agents = dump.session.agents, chat = dump.steps.filter((s) => s.kind === 'chat');
  assert.deepEqual(agents.map((a) => a.parentId), [null, 1, 1], 'one main agent and two subagents');
  for (const a of agents) assert.ok(a.title && a.title.length <= 25 && !a.model, 'an agent has a short name and no product is named as its model: ' + a.title);
  assert.equal(chat[0].role, 'person');
  assert.equal(chat[0].intent, 'instruction');
  for (const a of agents) {
    const rows = chat.filter((m) => (m.actor?.id ?? 1) === a.id);
    assert.ok(rows.some((m) => m.intent === 'action') && rows.at(-1).intent === 'result', a.title + ' has steps and a closing answer');
    assert.ok(dump.tabs.some((t) => t.agents?.[0].id === a.id), a.title + ' works in a tab of its own');
  }
  for (const m of chat.filter((x) => x.actor)) assert.match(m.actor.call, /^[a-f0-9]{24}$/, 'a subagent row is read as a subagent\'s');
  // all three work side by side long enough for the Task view to show three tabs: its count changes every 10 s at most
  const from = Math.max(...dump.tabs.filter((t) => t.agents[0].id !== 1).map((t) => t.openedAt)), to = Math.min(...agents.slice(1).map((a) => a.endedAt));
  assert.ok(to - from >= 20000, 'both subagents work in their tabs for 20 seconds together, it is ' + (to - from) + ' ms');
  assert.ok(dump.session.endedAt - agents[0].endedAt >= 5000, 'the closing answer stays on view for some seconds');
  assert.ok(dump.session.endedAt - dump.session.startedAt > 60000);
  // blur is shown once: one made-up customer name on a page, and nowhere in the conversation
  const text = JSON.stringify(dump), name = 'Marta Lindqvist';
  assert.equal(text.split(name).length - 1, 1, 'the customer\'s name is in the sample once');
  assert.ok(!chat.some((m) => m.text.includes(name)));
});

test('an earlier version\'s sample is still a sample, not the person\'s own recording', async () => {
  const { SAMPLE_ID, SAMPLE_NAME, isSample } = await import('../extension/ui/welcome.js');
  assert.ok(isSample(SAMPLE_ID) && isSample('offview-sample') && !isSample('s-1'));
  assert.match(SAMPLE_NAME, /^Sample: .*made-up content/);
});

test('the line for an agent is written in one file and shown from there', async () => {
  const { AGENT_LINE, AGENT_LINE_NOTE, AGENT_LINE_NEEDS } = await import('../extension/ui/agent-line.js');
  assert.match(AGENT_LINE, /`npx offview install --yes`/);
  assert.match(AGENT_LINE, /I agree that agents on this computer may start their own recorded browser and save recordings here\./, 'the person says the agreement themselves; --yes only repeats it');
  assert.match(AGENT_LINE_NOTE, /`offview uninstall` removes Offview and keeps your recordings\./);
  assert.match(AGENT_LINE_NEEDS, /Node\.js 24/);
  const holders = [];
  const walk = (dir) => { for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const file = dir + '/' + e.name;
    if (e.isDirectory()) { if (!/^(lib|vendor|fonts|icons|samples)$/.test(e.name)) walk(file); }
    else if (/\.(js|html)$/.test(e.name) && /offview install/.test(read(file).toString())) holders.push(file);
  } };
  walk('extension');
  assert.deepEqual(holders, ['extension/ui/agent-line.js'], 'only ui/agent-line.js spells the install line; other pages import it');
  assert.match(read('extension/ui/welcome.js').toString(), /from '\.\/agent-line\.js'/);
});
