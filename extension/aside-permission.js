const kind = new URLSearchParams(location.search).get('agent');
const agent = kind === 'claude' ? 'Claude Code' : kind === 'codex' ? 'Codex' : null;
if (agent) {
  document.title = `${agent} tasks · Offview`;
  document.querySelector('h1').textContent = `Record tasks started by ${agent}?`;
  const [what, where] = document.querySelectorAll('main p');
  what.textContent = `Read this ${agent} task and its subagents on this device. Exports can include chat, terminal activity and code changes with nearby lines. Guides include sources, searches, files, tools, skills and any logged model, tokens and cost.`;
  where.textContent = 'Reasoning stays in Studio. Replies can arrive up to 3 minutes after Stop. Hide code in Studio or change access in Settings.';
}

for (const button of document.querySelectorAll('button')) {
  button.onclick = async () => {
    const reply = await chrome.runtime.sendMessage({ ...(agent ? { cmd: 'coding.answer', kind } : { cmd: 'aside.answer' }), allow: button.id === 'allow' });
    if (reply?.ok) window.close();
  };
}
