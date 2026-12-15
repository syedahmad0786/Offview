import { callToken } from './task-text.mjs';

export function codingClient(agent, env, meta) {
  const name = String(agent || '').toLowerCase();
  const claude = name === 'claude' || name === 'claude-code';
  const codex = name === 'codex' || name === 'codex-mcp-client' || name === 'codex-cli';
  let kind = claude ? 'claude' : codex ? 'codex' : null;
  if (!kind) {
    const inClaude = !!env.CLAUDE_CODE_SESSION_ID || env.CLAUDECODE === '1';
    if (inClaude === !!env.CODEX_THREAD_ID) return;
    kind = inClaude ? 'claude' : 'codex';
  }
  const id = kind === 'claude' ? env.CLAUDE_CODE_SESSION_ID : meta?.threadId || env.CODEX_THREAD_ID;
  const log = callToken(id);
  const call = kind === 'codex' && callToken(meta?.callId);
  return { kind, ...(log && { log }), ...(call && { call }) };
}
