import { detailMessages } from '../agent/aside-record.mjs';
import { asideRows } from '../extension/agent/aside-chat.js';
import { traceFixture } from './trace-fixture.mjs';

export function skillTaskFixture() {
  const dump = traceFixture();
  const { session, tabs, chunks } = dump;
  const start = session.startedAt;
  const id = 'skill-orbits';
  Object.assign(session, { id, endedAt: start + 46000, startedBy: { agent: 'aside', via: 'page', keyed: true }, stopReason: 'agent' });
  const steps = dump.steps = [];
  dump.chunks = [];
  for (const [i, tab] of tabs.entries()) {
    tab.sessionId = id;
    const { tabId } = tab;
    for (const [ms, url, title] of [[i ? 20000 : 700, 'https://search.example/find', 'Sky search'],
      [i ? 33000 : 10000, tab.url, tab.title]]) {
      const [meta, snapshot] = structuredClone(chunks[i].events);
      const t0 = start + ms;
      meta.timestamp = t0;
      meta.data.href = url;
      snapshot.timestamp = t0 + 1;
      if (title === 'Sky search') {
        const heading = { id: 16, type: 2, tagName: 'h1', attributes: {}, childNodes: [{ id: 17, type: 3, textContent: title }] };
        snapshot.data.node.childNodes[1].childNodes[1].childNodes = [heading];
      }
      dump.chunks.push({ sessionId: id, tabId, pageId: 'doc-' + ms, t0, t1: t0 + 1, events: [meta, snapshot] });
      steps.push({ sessionId: id, tabId, ts: t0, url, kind: 'nav', verb: 'Opened', target: title });
    }
  }
  const chat = (ms, intent, text) => steps.push({ sessionId: id, tabId: 0, ts: start + ms, src: 'aside', task: 1, kind: 'chat',
    role: intent === 'instruction' ? 'person' : 'agent', intent, text });
  const event = (ms, message) => {
    const at = start + ms;
    const messages = detailMessages({ kind: 'message', body: JSON.stringify({ message }) }, at, 1, at, true, true);
    for (const row of asideRows(messages)) {
      chat(ms, row.kind, row.text);
      steps.at(-1).trace = row.trace;
    }
  };
  const call = (ms, id, name, args) => event(ms, { role: 'assistant', content: [{ type: 'toolCall', name, id, arguments: args }] });
  const result = (ms, toolCallId, toolName, text, isError = false, details) => event(ms, {
    role: 'toolResult', toolCallId, toolName, content: [{ type: 'text', text }], isError, details,
  });
  chat(0, 'instruction', 'Record this: compare the moons of Venus and Mars. Keep the Mars source open.');
  for (const skillName of ['offview-record-this', 'recorded-walkthrough']) {
    call(0, skillName, 'read_file', { path: `skills/${skillName}/SKILL.md` });
    result(0, skillName, 'read_file', '', false, { skillName });
  }
  call(0, 'setup', 'repl', { title: 'Prepare the walkthrough folders' });
  call(0, 'begin', 'repl', { title: 'Start recording and open the first search' });
  call(8300, 'first', 'repl', { title: 'Inspect the first source' });
  call(19300, 'compare', 'repl', { title: 'Look up the second planet' });
  call(32000, 'second', 'repl', { title: 'Check the second source' });
  call(43400, 'finish', 'repl', { title: 'Capture the final source and stop to export the guide' });
  call(76500, 'inspect', 'repl', { title: 'Inspect the exported recording' });
  call(76600, 'probe', 'bash', { title: 'Locate playback tools', command: 'where preview-tool' });
  result(77000, 'probe', 'bash', 'Preview tool unavailable', true);
  call(90000, 'player', 'bash', { title: 'Start a temporary player', command: 'demo-player --serve' });
  call(96000, 'manual', 'read_file', { path: 'playbooks/video.md' });
  call(120000, 'connect', 'repl', { title: 'Check the player connection' });
  result(124000, 'connect', 'repl', 'Connection failed', true);
  call(140000, 'interact', 'bash_interact', {});
  call(160000, 'inspect-again', 'repl', { title: 'Inspect the exported recording' });
  call(210000, 'preview', 'repl', { title: 'Build a preview clip' });
  result(220000, 'preview', 'repl', 'Preview failed', true);
  steps.sort((a, b) => a.ts - b.ts);
  return dump;
}
