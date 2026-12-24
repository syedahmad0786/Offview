// Is this command run by an agent inside Aside? Aside is a browser already and its tabs are recorded where they are
// (extension/agent/aside-tabs.js), so nothing it asks for may open another, hidden browser.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { powershellPath } from './winacl.mjs';

const MAX_PARENTS = 24;
const read = (file, args) => execFileSync(file, args, { encoding: 'utf8', timeout: 6000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });

// The programs above this process, nearest first: their paths, or names where the system gives no path.
export function parentPrograms({ platform = process.platform, pid = process.ppid, run = read } = {}) {
  const table = new Map();
  if (platform === 'win32') {
    const rows = JSON.parse(run(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath | ConvertTo-Json -Compress']));
    for (const p of [].concat(rows)) table.set(p.ProcessId, { parent: p.ParentProcessId, program: p.ExecutablePath || p.Name || '' });
  } else {
    for (const line of run('ps', ['-A', '-o', 'pid=,ppid=,comm=']).split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (m) table.set(Number(m[1]), { parent: Number(m[2]), program: m[3] });
    }
  }
  const found = [];
  for (let id = pid; table.has(id) && found.length < MAX_PARENTS; id = table.get(id).parent) {
    if (found.some(p => p.id === id)) break;
    found.push({ id, program: table.get(id).program });
  }
  if (!found.length) throw new Error('No parent process could be read.');
  return found.map(p => p.program);
}

// Aside.exe, .../Aside.app/..., or a runtime kept in Aside's own folders. A project folder with such a name is not one.
const ofAside = program => {
  const parts = program.split(/[\\/]+/);
  const name = parts.at(-1).replace(/\.exe$/i, '');
  return /^aside(?:[ _-](?:helper|cli|daemon|agent|runtime|browser).*)?$/i.test(name) || /^AsideWindows/.test(name) || parts.slice(0, -1).some(p => p === 'Aside.app' || p === '.aside') ||
    /[\\/](?:AppData[\\/]Local|Program Files(?: \(x86\))?)[\\/]Aside[\\/]/i.test(program);
};

// Set in the shell Aside gives its agents (seen in Aside on Windows, where that shell cannot see its parents).
const SHELL = ['ASIDE_SKILL_RUNTIME', 'ASIDE_SKILL_RUNTIME_TMP'];

const installed = (home = os.homedir()) => fs.existsSync(path.join(home, '.aside'));

// Where a chain of parents properly ends. One that stops anywhere else has lost a parent that has already exited.
const ROOTS = /^(?:launchd|systemd|init|explorer|userinit|winlogon|wininit|services|svchost|system)(?:\.exe)?$/i;

// A coding agent sets these in the shells it opens. Git Bash on Windows leaves a gap in the chain of parents there.
const CODING = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'GROK_SESSION_ID'];

// -> true | false, or null when Aside is on this computer and the programs above this one do not settle it.
// agent: the caller's name, only when it was given (--agent, OFFVIEW_AGENT, the MCP client). A name other than Aside
// settles what the programs leave open, never what they show. So does the session of a coding agent.
export function asideCaller({ agent, env = process.env, home, programs = parentPrograms } = {}) {
  if (SHELL.some(name => env[name] !== undefined)) return true;
  if (/^aside\b/i.test(String(agent || '').trim())) return true;
  if (!installed(home)) return false;
  let found = [];
  try { found = programs(); } catch { /* unsettled */ }
  if (found.some(ofAside)) return true;
  return agent || CODING.some(name => env[name]) || (found.length && ROOTS.test(found.at(-1).split(/[\\/]/).at(-1))) ? false : null;
}

export const ASIDE_START = Object.freeze({
  message: 'Aside records its own tabs. Offview does not open another browser for an Aside task.',
  hint: 'In Aside, ask for “Record this”: the Offview Record This skill starts the recording there.',
});
