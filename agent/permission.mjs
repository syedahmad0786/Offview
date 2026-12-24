// The person's answer to the one question at install: may agents on this computer start their own recorded browser?
// It covers only browsers Offview opens (extension/agent/consent.js), and commands read it here before opening one.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentDir, IS_WIN } from './paths.mjs';

const cliPath = fileURLToPath(new URL('./offview.mjs', import.meta.url));

export const QUESTION = `May agents on this computer start their own recorded browser and save recordings here?
  Included: every page in browsers Offview opens (with typed text, but not passwords), video of each tab, and the
  chat log of the agent that started it, with its commands and results. Recordings stay on this computer.
  Videos and files that agents make from a recording show names, emails and amounts, unless blur is switched on. An
  agent can also save a complete recording as a file and pass it on.
  Not included: your own browser. It keeps its own switches.`;

// Asked apart, because a command can print anything. Missing means no, so an update switches nobody on.
export const TERMINAL_QUESTION = `Record terminals too? While a recording is on, Offview also saves what your agents' commands print, live and on
  this computer only. That can include private data a program prints. Known kinds of keys are hidden first, and what
  you type is not saved. You can turn this off at any time. The chat log can hold command results either way.`;

export const permissionFile = (dir = agentDir()) => path.join(dir, 'permission.json');
// unblurredVideo: the question that was answered named videos without blur.
export const permissionRecord = (more = {}) => JSON.stringify({ v: 1, agentBrowser: true, unblurredVideo: true, at: new Date().toISOString(), ...more }) + '\n';

export const quote = s => IS_WIN ? "'" + s.replaceAll("'", "''") + "'" : "'" + s.replaceAll("'", "'\\''") + "'";
export function commandLine(verb, dir, { node = process.execPath, cli = cliPath } = {}) {
  return (IS_WIN ? '& ' : '') + quote(node) + ' ' + quote(cli) + ' ' + verb + ' --dir ' + quote(path.resolve(dir));
}

// The person's answers, or null without a yes. terminal: true, false, or undefined while nobody was asked.
export function readPermission(dir = agentDir()) {
  const file = permissionFile(dir);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || (!IS_WIN && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0))) return null;
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return record?.v === 1 && record.agentBrowser === true ? record : null;
  } catch { return null; }
}

export function agentPermission(dir = agentDir()) {
  const yes = readPermission(dir);
  return { granted: !!yes, unblurredVideo: yes?.unblurredVideo === true, command: commandLine('install --yes', dir) };
}

export const terminalPermission = (dir = agentDir()) => readPermission(dir)?.terminal === true;

export function requirePermission(dir) {
  const { granted, command } = agentPermission(dir);
  if (granted) return;
  throw Object.assign(new Error('Nobody has allowed agents to record on this computer yet. Ask the person, then run: ' + command),
    { code: 'forbidden', hint: 'Ask the person, then run: ' + command });
}
