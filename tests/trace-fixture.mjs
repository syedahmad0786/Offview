const start = 1780000000000;
const text = (id, textContent) => ({ id, textContent, type: 3 });
const tag = (id, tagName, style, ...childNodes) => ({ id, tagName, type: 2, attributes: { style }, childNodes });
const origin = 'https://atlas.example/';
const call = 'abcdef1234567890abcdef12';

export function traceFixture(long = false) {
  const id = 'sky-trace', end = start + (long ? 205000 : 18000);
  const session = { id, name: long ? 'Sky Atlas · Research log' : 'Sky Atlas · Moon counts', startedAt: start, endedAt: end };
  const dump = { format: 'afr-session', version: 1, session, tabs: [], chunks: [], steps: [] };
  function chat(ms, intent, text, trace) {
    dump.steps.push({ sessionId: id, ts: start + ms, kind: 'chat', tabId: 0, role: intent === 'instruction' ? 'person' : 'agent',
      intent, text, src: 'aside', task: 1, agent: 'aside', ...(trace && { trace }) });
  }
  function planet(tabId, name, from, click, count, color) {
    const url = origin + name.toLowerCase(), point = { id: 9, x: 191, y: 340 };
    const body = tag(5, 'body', 'margin:0;background:#0c1328;color:#fbf8f1;font:24px system-ui',
      tag(6, 'div', 'position:absolute;left:102px;top:122px;font-size:16px;letter-spacing:4px;color:#aec6e5', text(7, 'SKY ATLAS')),
      tag(8, 'h1', 'position:absolute;left:102px;top:165px;font-size:84px;margin:0', text(15, name)),
      tag(9, 'button', 'position:absolute;left:102px;top:310px;background:#eff3fe;color:#0c1328;border:none;border-radius:36px;padding:16px 34px;font:bold 18px system-ui', text(10, 'Show moons')),
      tag(11, 'div', 'position:absolute;left:102px;top:410px;color:#78e6c1', text(12, '')),
      tag(13, 'div', `position:absolute;left:672px;top:123px;border-radius:50%;width:465px;height:465px;background:radial-gradient(circle at 24% 20%,#ffe3b2,${color} 38%,#142038 82%)`));
    const node = { id: 1, type: 0, childNodes: [{ id: 2, type: 1, name: 'html', publicId: '', systemId: '' }, tag(3, 'html', '', tag(4, 'head', ''), body)] };
    dump.tabs.push({ sessionId: id, tabId, url, title: name });
    const events = [
      { type: 4, timestamp: start + from, data: { href: url, width: 1280, height: 800 } },
      { type: 2, timestamp: start + from + 1, data: { node, initialOffset: { top: 0, left: 0 } } },
    ];
    if (click) {
      events.push({ type: 3, timestamp: start + click, data: { source: 2, type: 2, ...point } },
        { type: 3, timestamp: start + click + 3, data: { source: 0, attributes: [], adds: [], removes: [],
          texts: [{ id: 10, value: 'Moons revealed' }, { id: 12, value: `${name} has ${count} moons.` }] } });
      dump.steps.push({ sessionId: id, ts: start + click, tabId, kind: 'click', verb: 'Clicked', target: 'Show moons', url });
    }
    events.push({ type: 3, timestamp: end, data: { source: 3, id: 1, x: 0, y: 0 } });
    dump.chunks.push({ sessionId: id, tabId, pageId: name, t0: start + from, t1: end, events });
    dump.steps.push({ sessionId: id, ts: start + from, tabId, kind: 'nav', verb: 'Opened', target: name, url });
  }
  chat(0, 'instruction', 'Check the moon counts for Venus and Mars, then compare them.');
  if (long) {
    planet(41, 'Venus', 0, null, 0, '#cc7736');
    for (let i = 1; i <= 199; i++) {
      const tool = i % 2 ? 'web_fetch' : 'read_file';
      const source = i % 2 ? { kind: 'page', value: `${origin}observation/${i}` } : { kind: 'file', value: `reports/observation-${i}.md` };
      chat(i * 1000, 'action', `Check observation ${i}`, { tool, sources: [source], ...(i % 20 === 0 && { skill: 'Orbit checks' }) });
    }
    chat(204000, 'result', 'I checked the [last observation](https://atlas.example/observation/199).');
  } else {
    chat(280, 'thinking', 'I need the source conventions before checking the counts.');
    chat(500, 'trace', 'Used read_file', { tool: 'read_file', call, sources: [{ kind: 'file', value: 'sky-atlas/SKILL.md' }] });
    chat(660, 'action', 'Used Sky Atlas skill', { call, skill: 'Sky Atlas' });
    chat(950, 'plan', 'I’ll start with Venus because its count is listed separately.');
    chat(1400, 'action', 'Inspect the Venus page', { tool: 'repl' });
    planet(41, 'Venus', 1600, 3800, 0, '#ce7f3a');
    chat(5200, 'action', 'Used web_search', { tool: 'web_search', sources: [{ kind: 'search', value: 'moons of Mars and Venus' }] });
    chat(6200, 'action', 'Used web_fetch', { tool: 'web_fetch', sources: [{ kind: 'page', value: origin + 'venus' }] });
    chat(7800, 'plan', 'I’ll use the same control on Mars to compare like for like.');
    chat(9000, 'action', 'Check Mars', { tool: 'repl' });
    planet(42, 'Mars', 9600, 12700, 'two', '#c74834');
    chat(15100, 'action', 'Check the difference', { tool: 'bash' });
    chat(15100, 'command', 'echo 2');
    chat(15200, 'output', '2');
    chat(17300, 'result', '[Venus](https://atlas.example/venus) has **0** moons and [Mars](https://atlas.example/mars) has **two**. [Guide](https://not-a-source.example/).');
  }
  dump.steps.sort((a, b) => a.ts - b.ts);
  return dump;
}
