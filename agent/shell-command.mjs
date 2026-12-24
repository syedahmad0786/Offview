// The short "offview" command, installed for this account only: a small launcher in a folder new shells already
// search or, on macOS and Linux, in ~/.local/bin with one marked block in the shell's startup file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AGENT_DIR_ENV } from './legacy.mjs';
import { agentDir, IS_WIN } from './paths.mjs';

const BLOCK = `# >>> offview command >>>
case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) PATH="$HOME/.local/bin:$PATH"; export PATH ;; esac
# <<< offview command <<<
`;
const FISH = 'contains -- $HOME/.local/bin $PATH; or set -gx PATH $HOME/.local/bin $PATH\n';
const sh = s => "'" + s.replaceAll("'", "'\\''") + "'";
const same = (a, b, win) => {
  const clean = p => (win ? path.win32.normalize(p).toLowerCase() : path.posix.normalize(p)).replace(/[\\/]+$/, '');
  return clean(a) === clean(b);
};

export function shellLauncher({ node, cli, dir }) {
  return `#!/bin/sh
${dir ? `[ -n "$OFFVIEW_AGENT_DIR" ] || OFFVIEW_AGENT_DIR=${sh(dir)}\nexport OFFVIEW_AGENT_DIR\n` : ''}node=${sh(node)}
[ -x "$node" ] || node=node
exec "$node" ${sh(cli)} "$@"
`;
}

// The Windows command runs this file, which names the installed program. Unlike a batch file it can hold any folder name.
export function nodeLauncher({ cli, dir }) {
  return `${dir ? `process.env.OFFVIEW_AGENT_DIR ||= ${JSON.stringify(dir)};\n` : ''}process.argv[1] = ${JSON.stringify(cli)};
await import(${JSON.stringify(pathToFileURL(cli).href)});
`;
}

// Batch files are read in the console's code page, so a folder under the account name goes in through its variable.
// The failed goto ends the batch file before the program runs, as npm's own launchers do. cmd then never reads this file
// again: it passes the program's exit code on, and does not miss the file when "offview uninstall" removes it.
export function batchLauncher({ node, launcher }, env = process.env) {
  const value = file => {
    const name = ['LOCALAPPDATA', 'APPDATA', 'ProgramFiles', 'USERPROFILE'].find(key => env[key] &&
      file.toLowerCase().startsWith(env[key].toLowerCase() + '\\'));
    const rest = (name ? file.slice(env[name].length) : file).replaceAll('%', '%%');
    if (/[^\x20-\x7e]/.test(rest)) throw new Error('This folder name cannot be used in a Windows command file: ' + file);
    return (name ? `%${name}%` : '') + rest;
  };
  return `@echo off\r\ngoto #_undefined_# 2>nul || title %COMSPEC% & "${value(node)}" "${value(launcher)}" %*\r\n`;
}

function searched(env, win) {
  const value = env.PATH ?? env.Path ?? '';
  return value.split(win ? ';' : ':').map(d => d.replace(/^"|"$/g, '')).filter(d => (win ? path.win32 : path.posix).isAbsolute(d));
}

// A folder this account owns and other accounts cannot change.
function usable(dir, win) {
  try {
    const stat = fs.statSync(dir);
    fs.accessSync(dir, fs.constants.W_OK);
    return stat.isDirectory() && (win || stat.uid === process.getuid() && (stat.mode & 0o002) === 0);
  } catch { return false; }
}

// The first per-account folder new shells already search. null: none.
export function commandFolder({ env = process.env, home = os.homedir(), win = IS_WIN } = {}) {
  const dirs = searched(env, win);
  const known = win ? [env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps'), env.APPDATA && path.join(env.APPDATA, 'npm')]
    : [path.join(home, '.local', 'bin'), path.join(home, 'bin'), '/usr/local/bin', '/opt/homebrew/bin'];
  return known.find(d => d && dirs.some(p => same(p, d, win)) && (usable(d, win) || d.startsWith(home + path.sep) && !fs.existsSync(d))) || null;
}

export function startupFiles({ env = process.env, home = os.homedir(), shell = env.SHELL || os.userInfo().shell || '' } = {}) {
  const name = path.basename(shell);
  if (name === 'zsh') return [path.join(env.ZDOTDIR || home, '.zshenv')];
  const login = ['.bash_profile', '.bash_login', '.profile'].map(f => path.join(home, f)).find(f => fs.existsSync(f)) || path.join(home, '.profile');
  return name === 'bash' ? [path.join(home, '.bashrc'), login] : [path.join(home, '.profile')];
}

const names = win => win ? ['offview.cmd', 'offview', 'offview-launch.mjs'] : ['offview'];

export function commandPlan(state, { env = process.env, home = os.homedir(), win = IS_WIN } = {}) {
  const known = state?.command && !state.startup?.length && fs.existsSync(state.command) ? state.command : commandFolder({ env, home, win });
  const folder = known || (win ? null : path.join(home, '.local', 'bin'));
  return { known, folder, startup: known ? [] : startupFiles({ env, home }) };
}

// Returns the short command's file, or null when "offview" does not start this install.
export function installCommand({ files, node, cli, dir, env = process.env, home = os.homedir(), win = IS_WIN }) {
  const { state, log } = files;
  const custom = dir !== agentDir({ ...env, OFFVIEW_AGENT_DIR: '', [AGENT_DIR_ENV]: '' }) ? dir : null;
  const { known, folder, startup } = commandPlan(state, { env, home, win });
  const missing = why => { log(`The short "offview" command was not installed: ${why} Use the full command below.`); return null; };
  if (!folder) return missing('no folder of this account is on PATH.');
  const paths = names(win).map(name => path.join(folder, name));
  const other = paths.find(file => fs.existsSync(file) && !state.files.some(r => r.file === file && r.hash));
  if (other) return missing(`${other} already exists and belongs to something else.`);
  const target = { node, cli, dir: custom };
  let text;
  try {
    text = win ? [batchLauncher({ node, launcher: paths[2] }, env), shellLauncher(Object.fromEntries(Object.entries(target).map(([k, v]) => [k, v?.replaceAll('\\', '/')]))), nodeLauncher(target)]
      : [shellLauncher(target)];
  } catch (error) { return missing(error.message); }
  paths.forEach((file, i) => files.put(file, text[i], 0o700));
  state.command = folder;
  if (!known) {
    state.startup ||= [];
    for (const name of startup) {
      const file = fs.existsSync(name) ? fs.realpathSync(name) : name;
      const old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      if (old?.includes(BLOCK)) continue;
      const created = state.startup.find(s => s.file === file)?.created ?? old === null;
      const block = (old && !old.endsWith('\n') ? '\n' : '') + BLOCK;
      state.startup = [...state.startup.filter(s => s.file !== file), { file, created, block }];
      files.change(file, (old ?? '') + block, old === null ? 0o644 : fs.statSync(file).mode & 0o777);
      log('PATH: ' + file);
    }
    const fish = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'fish');
    if (fs.existsSync(fish)) files.put(path.join(fish, 'conf.d', 'offview.fish'), FISH, 0o644);
  }
  log(`Command: offview (${paths[0]})${known ? '' : '. Open a new shell to use it.'}`);
  // npx puts its own temporary folder first, for this one command only
  const first = searched(env, win).filter(d => !d.split(/[\\/]/).includes('_npx')).map(d => path.join(d, names(win)[0])).find(file => fs.existsSync(file));
  if (known && first && !same(first, paths[0], win)) {
    log(`Another offview comes first on PATH: ${first}`);
    return null;
  }
  return paths[0];
}

// The launcher itself is in the install receipt; only the lines added to startup files are taken out here.
export function removeStartup(files) {
  for (const { file, created, block } of files.state.startup || []) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!text.includes(block)) continue;
    const rest = text.replace(block, '');
    files.change(file, created && !rest ? null : rest, fs.statSync(file).mode & 0o777);
  }
}
