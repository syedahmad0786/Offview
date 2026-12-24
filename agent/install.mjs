#!/usr/bin/env node
// Installs the Offview agent bridge for the current user: token, host launcher, and the native messaging host
// manifest registered for Chrome, Chromium, Edge and Aside (its own folder on macOS, shared keys on Windows).
//   node agent/install.mjs                     register for every supported browser
//   node agent/install.mjs --browsers chrome,edge
//   node agent/install.mjs --profile-dir DIR   Linux/macOS: a browser started with --user-data-dir=DIR
//   node agent/install.mjs --extension-id ID   also allow another copy of the extension (repeatable)
//   node agent/install.mjs --uninstall         remove the registrations and the launcher (keeps the token)
//   --dry-run prints what would change. Windows registry writes are per user (HKCU); no admin rights needed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_NAME, EXTENSION_ID } from '../extension/agent/protocol.js';
import { AGENT_DIR_ENV } from './legacy.mjs';
import { agentDir, ensureToken, endpoint, tokenFile, IS_WIN, isMain } from './paths.mjs';
import { regPath, registry, restrictToUser } from './winacl.mjs';
import { installWindowsLaunchers, windowsLaunchers } from './windows-launcher.mjs';
import { installCapture } from './windows-capture.mjs';
import { mcpSetup } from './mcp-setup.mjs';
import { inspect } from './install-registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const WIN_KEYS = {
  chrome: 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts',
  chromium: 'HKCU\\Software\\Chromium\\NativeMessagingHosts',
  edge: 'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts',
};
// Aside (Chromium-based) has no key of its own: its binary reads the Chromium and Google Chrome keys.
export const ALIASES = { aside: ['chromium', 'chrome'] };

export function unixDirs(home = os.homedir(), platform = process.platform) {
  if (platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    return {
      chrome: path.join(base, 'Google', 'Chrome', 'NativeMessagingHosts'),
      chromium: path.join(base, 'Chromium', 'NativeMessagingHosts'),
      edge: path.join(base, 'Microsoft Edge', 'NativeMessagingHosts'),
      aside: path.join(base, 'Aside', 'NativeMessagingHosts'),
    };
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return { chrome: path.join(base, 'google-chrome', 'NativeMessagingHosts'), chromium: path.join(base, 'chromium', 'NativeMessagingHosts'), edge: path.join(base, 'microsoft-edge', 'NativeMessagingHosts') };
}

export function parseArgs(argv) {
  const o = { browsers: null, profileDirs: [], ids: [], dir: null, uninstall: false, dryRun: false, node: process.execPath, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) throw new Error(a + ' needs a value'); return v; };
    if (a === '--browsers' || a === '--browser') o.browsers = val().split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    else if (a === '--profile-dir') o.profileDirs.push(path.resolve(val()));
    else if (a === '--extension-id') { const id = val(); if (!/^[a-p]{32}$/.test(id)) throw new Error('Not an extension id: ' + id); o.ids.push(id); }
    else if (a === '--dir') o.dir = path.resolve(val());
    else if (a === '--node') o.node = val();
    else if (a === '--uninstall') o.uninstall = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--quiet') o.quiet = true;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error('Unknown option ' + a);
  }
  return o;
}

export function expandBrowsers(list, locations = WIN_KEYS) {
  const out = new Set();
  for (const b of list || Object.keys(locations)) {
    if (Object.hasOwn(locations, b)) out.add(b);
    else if (Object.hasOwn(ALIASES, b)) ALIASES[b].forEach((x) => out.add(x));
    else throw new Error('Unknown browser "' + b + '" (chrome, chromium, edge, aside)');
  }
  return [...out];
}

export function hostManifest(launcher, ids) {
  return { name: HOST_NAME, description: 'Offview native messaging bridge', path: launcher, type: 'stdio', allowed_origins: [...new Set([EXTENSION_ID, ...ids])].map((id) => 'chrome-extension://' + id + '/') };
}

export function launcherText({ node, host, dir, customDir }) {
  const q = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
  return '#!/bin/sh\n' + (customDir ? 'OFFVIEW_AGENT_DIR=' + q(dir) + '; export OFFVIEW_AGENT_DIR\n' : '') + 'exec ' + q(node) + ' ' + q(host) + ' "$@"\n';
}

function reg(args, dry, log, run = registry) {
  log('  "' + regPath() + '" ' + args.map((a) => (/\s/.test(a) ? '"' + a + '"' : a)).join(' '));
  if (dry) return '';
  return run(args);
}

function manifestLauncher(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).path; } catch { return undefined; }
}

export const powerShellCommand = (node, script) => {
  const quote = (s) => '"' + s.replace(/[`"$]/g, '`$&') + '"';
  return '& ' + quote(node) + ' ' + quote(script);
};

export function install(o) {
  const lines = [];
  const log = (s) => { lines.push(s); if (!o.quiet) console.log(s); };
  const dir = o.dir || agentDir();
  const customDir = !!(o.dir || process.env.OFFVIEW_AGENT_DIR || process.env[AGENT_DIR_ENV]);
  const locations = IS_WIN ? WIN_KEYS : unixDirs();
  const browsers = expandBrowsers(o.browsers, locations);
  const windows = IS_WIN ? windowsLaunchers(dir) : null;
  const launcher = windows?.host || path.join(dir, 'offview-host');
  const manifestPath = path.join(dir, HOST_NAME + '.json');
  const infoPath = path.join(dir, 'install.json');
  const hostScript = path.join(HERE, 'host.mjs');
  const cliPath = path.join(HERE, 'offview.mjs');
  const mcpPath = path.join(HERE, 'mcp.mjs');
  let info;
  try { info = JSON.parse(fs.readFileSync(infoPath, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (info?.setup) throw new Error('This bridge is managed by offview install. Use offview install or offview uninstall instead.');
  const targetId = (t) => t.key || t.file;
  const recorded = new Map((info?.targets || []).map((t) => [targetId(t), t]));
  const save = (data) => { if (!o.dryRun) fs.writeFileSync(infoPath, JSON.stringify(data, null, 2) + '\n'); };
  const targets = [];
  if (!IS_WIN) {
    const dirs = o.profileDirs.length
      ? o.profileDirs.map(d => ({ browser: 'profile', dir: path.join(d, 'NativeMessagingHosts') }))
      : browsers.map(browser => ({ browser, dir: locations[browser] }));
    for (const { browser, dir } of dirs) {
      const file = path.join(dir, HOST_NAME + '.json');
      if (fs.existsSync(file)) {
        const current = manifestLauncher(file);
        if (current !== launcher) {
          if (!o.uninstall) throw new Error('Existing registration uses another bridge. Check ' + file + ' or select a different browser with --browsers.');
          log('  Keeping existing registration: ' + file);
          recorded.delete(file);
          continue;
        }
      }
      targets.push({ browser, file });
    }
  }
  const run = o.registry || registry;
  const registration = key => (o.inspect || inspect)(key).value;
  const owns = value => typeof value === 'string' && path.win32.isAbsolute(value) && !path.win32.relative(value, manifestPath);
  if (IS_WIN) for (const b of browsers) {
    const key = WIN_KEYS[b] + '\\' + HOST_NAME;
    const current = registration(key);
    if (current === null) { if (o.uninstall) log('  (not registered for ' + b + ')'); recorded.delete(key); continue; }
    if (owns(current)) { targets.push({ browser: b, key }); continue; }
    if (!o.uninstall) throw new Error('Existing registration uses another bridge: ' + key + '. Check it or select a different browser with --browsers.');
    log('  Keeping existing registration: ' + key);
    recorded.delete(key);
  }
  if (o.uninstall) {
    log('Removing the Offview agent bridge');
    if (IS_WIN) for (const { key } of targets) {
      if (owns(registration(key))) reg(['delete', key, '/ve', '/f'], o.dryRun, log, run);
      recorded.delete(key);
    }
    else {
      for (const { file } of targets) {
        if (manifestLauncher(file) === launcher) { log('  rm ' + file); if (!o.dryRun) fs.unlinkSync(file); }
        recorded.delete(file);
      }
    }
    if (recorded.size) {
      log('Keeping the shared bridge for the remaining registrations.');
      save({ ...info, targets: [...recorded.values()] });
    } else {
      for (const f of [...(windows ? Object.values(windows) : [launcher]), manifestPath, infoPath]) {
        if (fs.existsSync(f)) { log('  rm ' + f); if (!o.dryRun) fs.unlinkSync(f); }
      }
    }
    log('Done. The token stays in ' + dir + ' (delete the folder to remove it).');
    return { ok: true, lines };
  }
  log('Installing the Offview agent bridge');
  log('  folder    ' + dir);
  if (windows && !path.isAbsolute(o.node)) throw new Error('--node must be an absolute executable path on Windows.');
  const manifest = hostManifest(launcher, o.ids);
  let launcherFingerprint, captureFingerprint;
  if (!o.dryRun) {
    ensureToken(dir);
    if (windows) {
      restrictToUser(dir, { folder: true });
      restrictToUser(tokenFile(dir));
      launcherFingerprint = installWindowsLaunchers({ dir, launchers: windows, node: o.node, host: hostScript,
        mcp: mcpPath, cli: cliPath, customDir, previous: info?.launcherFingerprint });
      captureFingerprint = installCapture(dir, info?.captureFingerprint);
      log(captureFingerprint ? '  window    installed (off until enabled in Offview)' : '  window    unavailable (Windows capture or media components missing)');
    } else {
      fs.writeFileSync(launcher, launcherText({ node: o.node, host: hostScript, dir, customDir }), { mode: 0o700 });
      fs.chmodSync(launcher, 0o700);
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  }
  if (IS_WIN) log('  access    verify owner and protected owner-only DACL on the folder and token (no audit ACL write)');
  log('  launcher  ' + launcher);
  log('  endpoint  ' + endpoint(dir));
  log('  allows    ' + manifest.allowed_origins.join(' '));
  if (IS_WIN) {
    for (const b of browsers) {
      const key = WIN_KEYS[b] + '\\' + HOST_NAME;
      const current = registration(key);
      if (current === null) reg(['add', key, '/ve', '/t', 'REG_SZ', '/d', manifestPath, '/f'], o.dryRun, log, run);
      else if (!owns(current)) throw new Error('Registration changed since install: ' + key);
      if (!targets.some((t) => t.key === key)) targets.push({ browser: b, key });
    }
  } else {
    for (const { file } of targets) {
      log('  manifest  ' + file);
      if (!o.dryRun) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const existing = fs.lstatSync(file, { throwIfNoEntry: false });
        if (existing && (!existing.isFile() || manifestLauncher(file) !== launcher)) throw new Error('Registration changed since install: ' + file);
        fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n', { flag: existing ? 'w' : 'wx' });
      }
    }
  }
  for (const t of targets) recorded.set(targetId(t), t);
  save({ installedAt: new Date().toISOString(), node: o.node, host: hostScript, launcher, manifest: manifestPath,
    targets: [...recorded.values()], ids: manifest.allowed_origins, launcherFingerprint, captureFingerprint });
  if (windows && !o.dryRun) fs.rmSync(windows.legacy, { force: true });
  const node = o.node;
  const { command: mcpCommand, args: mcpArgs, setup } = mcpSetup(dir, node);
  const tomlStr = (s) => (s.includes("'") ? JSON.stringify(s) : "'" + s + "'");
  log('');
  log('Next:');
  log('  1. In the browser, open Offview Settings > Agent control and turn it on (reload the extension first if it was loaded before this install).');
  log('  2. Check:  ' + (IS_WIN ? powerShellCommand(node, cliPath) : '"' + node + '" "' + cliPath + '"') + ' doctor');
  log('');
  log('CLI (Git Bash / macOS / Linux):  alias offview=\'"' + node + '" "' + cliPath + '"\'');
  if (IS_WIN) log('CLI (PowerShell):  function offview { ' + powerShellCommand(node, cliPath) + ' @args }');
  if (windows) log('CLI (direct launch with redirected stdio):  "' + windows.cli + '"');
  log('Claude Code:  ' + setup.claude);
  log('Codex:        ' + setup.codex);
  log('  or in ~/.codex/config.toml:');
  log('    [mcp_servers.offview]');
  log('    command = ' + tomlStr(mcpCommand));
  log('    args = [' + mcpArgs.map(tomlStr).join(', ') + ']');
  if (windows) log('Replace existing Windows MCP entries that launch node.exe directly with the executable above.');
  return { ok: true, lines, dir, launcher, manifestPath, targets };
}

if (isMain(import.meta.url)) {
  try {
    const o = parseArgs(process.argv.slice(2));
    if (o.help) console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 10).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    else install(o);
  } catch (e) {
    console.error('install: ' + e.message);
    process.exitCode = 1;
  }
}
