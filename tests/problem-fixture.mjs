import { traceFixture } from './trace-fixture.mjs';

export const planted = [
  ['error', 20200], ['retry', 20800], ['loop', 57000], ['wait', 119000],
  ['question', 174250], ['refused', 174900], ['refused', 220750],
];

function say(dump, at, intent, text, trace) {
  dump.steps.push({ ...dump.steps.find(s => s.intent === 'instruction'), ts: dump.session.startedAt + at,
    role: intent === 'instruction' ? 'person' : 'agent', intent, text, trace });
}

export function longReview() {
  const dump = traceFixture(true), start = dump.session.startedAt;
  dump.session.name = 'Sky Atlas · Observation review';
  dump.session.endedAt += 46000;
  const chunk = dump.chunks[0];
  chunk.t1 = chunk.events.at(-1).timestamp = dump.session.endedAt;
  for (const step of dump.steps) {
    const t = step.ts - start;
    if (t >= 90000) step.ts += 46000;
    if (t >= 55000 && t <= 58000) Object.assign(step, { text: 'Refresh the observation table', trace: { tool: 'repl' } });
    if (t === 20000) Object.assign(step, { text: 'Open the orbital catalog', trace: { tool: 'repl' } });
  }
  say(dump, 20200, 'action', 'Error');
  say(dump, 20800, 'action', 'Open the orbital catalog', { tool: 'repl' });
  say(dump, 174250, 'question', 'Should I include the archived observations?');
  say(dump, 174900, 'instruction', 'No, thanks.');
  say(dump, 220500, 'action', 'Save the observation report');
  say(dump, 220750, 'action', 'Refused');
  dump.steps.sort((a, b) => a.ts - b.ts);
  return dump;
}

export function skyErrors() {
  const dump = traceFixture(), start = dump.session.startedAt;
  dump.session.name = 'Sky Atlas · Venus and Mars';
  dump.session.endedAt = start + 118718;
  dump.steps = dump.steps.filter(s => s.intent === 'instruction' || s.kind === 'click' || s.kind === 'nav');
  for (const [i, chunk] of dump.chunks.entries()) {
    const open = i ? 72070 : 0, click = i ? 112469 : 23610;
    chunk.t0 = chunk.events[0].timestamp = start + open;
    chunk.events[1].timestamp = chunk.t0 + 1;
    chunk.events[2].timestamp = start + click;
    chunk.events[3].timestamp = start + click + 3;
    chunk.t1 = chunk.events.at(-1).timestamp = dump.session.endedAt;
    for (const s of dump.steps.filter(s => s.tabId === chunk.tabId)) s.ts = start + (s.kind === 'click' ? click : open);
  }
  for (const [at, text] of [
    [0, 'Start Offview on the specified Venus tab'],
    [13200, 'Verify enrollment and reveal the Venus moon count'], [13238, 'Error'],
    [23209, 'Reveal and verify Venus’s moon count'], [28558, 'Run the requested terminal command'],
    [71630, 'Open Mars in a recorded background tab'], [102578, 'Error'],
    [112168, 'Reveal and verify Mars’s moon count'], [118474, 'Stop Offview and verify the walkthrough export'],
  ]) say(dump, at, 'action', text);
  say(dump, 28558, 'command', 'echo ORBIT');
  say(dump, 30190, 'output', 'ORBIT');
  say(dump, 152934, 'result', 'Venus has 0 moons and Mars has two.');
  dump.steps.sort((a, b) => a.ts - b.ts);
  return dump;
}
