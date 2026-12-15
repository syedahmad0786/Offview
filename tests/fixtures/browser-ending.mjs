import { makeAgentTask, START } from './agent-task.mjs';

export function browserEnding() {
  const dump = makeAgentTask({ id: 'browser-ending', seconds: 12.578, plan: { 1: { start: 0 }, 2: { start: 0 } } });
  Object.assign(dump.session, { startedAt: START - 130, startedBy: { agent: 'test-runner', via: 'page' } });
  dump.steps.push({ tabId: 1, ts: START + 1482, kind: 'type', verb: 'Typed in', target: 'Memo' },
    { tabId: 2, ts: START + 4697, kind: 'focus' });
  for (const chunk of dump.chunks) {
    const { tabId } = chunk;
    const second = tabId === 2;
    const events = chunk.events = chunk.events.slice(0, 2);
    Object.assign(events[0].data, { width: 794, height: 718 });
    const body = events[1].data.node.childNodes[0].childNodes[1];
    body.attributes.style += ';height:1320px';
    const [title, state, button] = body.childNodes[0].childNodes;
    title.childNodes[0].textContent = second ? 'Dispatch queue' : 'Intake queue';
    const block = (id, tagName, textContent, style) => ({ type: 2, id, tagName, attributes: { style },
      childNodes: [{ type: 3, id: id + 1, textContent }] });
    const status = color => `position:absolute;left:56px;top:1220px;width:630px;padding:14px 24px;margin:0;background:${color};color:white;font-size:24px`;
    const action = top => `position:absolute;left:56px;top:${top}px;font-size:20px;color:white;background:#213458;padding:14px 28px;border:0`;
    state.attributes.style = status('#855300');
    state.childNodes[0].textContent = 'Waiting for checks';
    button.attributes.style = action(1145);
    const release = button.childNodes[0].textContent = second ? 'Release batch' : 'Confirm intake';
    const check = second ? 'Check dispatch' : 'Check intake';
    body.childNodes.push(block(12, 'button', check, action(580)),
      block(14, 'h2', second ? 'Dispatch summary' : 'Intake summary', 'position:absolute;top:830px;left:56px;font-size:36px'));
    const click = (ms, id, x, y, target) => {
      const ts = START + ms;
      events.push({ type: 3, timestamp: ts, data: { source: 2, type: 2, id, x, y } });
      dump.steps.push({ tabId, ts, kind: 'click', verb: 'Clicked', target, url: events[0].data.href });
    };
    click(...(second ? [5325, 12, 147, 603] : [1911, 12, 135, 612]), check);
    events.push({ type: 3, timestamp: START + (second ? 5326 : 1912), data: { source: 0, adds: [], removes: [], attributes: [],
      texts: [{ id: 6, value: second ? 'Awaiting release' : 'Ready for intake' }, { id: 13, value: 'Checked' }] } });
    const ts = START + (second ? 6263 : 2779);
    events.push({ type: 3, timestamp: ts, data: { source: 3, id: 1, x: 0, y: 602 } });
    dump.steps.push({ tabId, ts, kind: 'scroll', verb: 'Scrolled' });
    click(...(second ? [7411, 10, 128, 573] : [4024, 10, 175, 569]), release);
    events.push({ type: 3, timestamp: START + (second ? 7412 : 4025), data: { source: 0, adds: [], removes: [],
      texts: [{ id: 6, value: second ? 'Batch released' : 'Intake confirmed' }, { id: 11, value: 'Complete' }],
      attributes: [{ id: 9, attributes: { style: status(second ? '#00805f' : '#365188') } }] } });
    chunk.t1 = events.at(-1).timestamp;
  }
  for (const [ms, text, intent] of [[150, 'Process the batch.', 'instruction'], [500, 'I will check both queues.', 'plan'], [4300, 'Intake checked.'],
    [8454, 'The batch was released.'], [8691, 'I filed the dispatch note.']]) {
    dump.steps.push({ ts: START + ms, tabId: 0, kind: 'chat', src: 'post', role: ms === 150 ? 'person' : 'agent', intent: intent || 'action', text });
  }
  dump.steps.sort((a, b) => a.ts - b.ts);
  return dump;
}
