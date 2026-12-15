import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { HOST_NAME } from '../extension/agent/protocol.js';
import { agentDir, ensureToken, IS_WIN, logFile, readToken, tokenFile } from './paths.mjs';
import { hostManifest, launcherText } from './install.mjs';
import { BROWSERS, findBrowsers } from './install-browsers.mjs';
import { AGENTS, SKILL, SKILL_AGENTS, agentFile, exportedSkill, skillFile, skillName } from './install-agents.mjs';
import { SetupFiles, includesSkillPath, readFile, removeEmpty, skillFolder, skillMatches, skillReceipts, transaction } from './install-files.mjs';
import { register, unregister } from './install-registry.mjs';
import { installWindowsLaunchers, windowsLaunchers } from './windows-launcher.mjs';
import { installCapture } from './windows-capture.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = value => JSON.stringify(value, null, 2) + '\n';
const help = `offview install [--browsers ${BROWSERS.join(',')}] [--agents ${AGENTS.join(',')}] [--open]
offview install --skill DIR|SKILL.md --agents ${SKILL_AGENTS.join(',')}
offview uninstall [--skill NAME]
  --skill          Copy only an exported skill to named agents. Uninstall by name, or omit to undo everything.
  --browsers LIST  Choose browsers instead of detecting them.
  --agents LIST    Claude/Codex: MCP and Record this skill. Aside: skill. Cursor: MCP.
                   Names, none, or all (except with --skill). Default: ask in a terminal, otherwise none.
  --account-root   Aside account folder (default: ~/.aside/u/0).
  --profile-dir    Linux/macOS: a single browser's --user-data-dir.
  --open           Open extension setup in the selected browsers.
  --dir DIR        Override the agent folder; use the same directory for doctor and uninstall.
  --dry-run        Show the plan without writing or opening anything.`;

function list(value) {
  const names = value.split(',').map(s => s.toLowerCase().trim());
  if (names.includes('')) throw new Error('Expected a comma-separated list.');
  return [...new Set(names)];
}

async function options([verb, ...argv]) {
  const o = { uninstall: verb === 'uninstall', dir: path.resolve(agentDir()) };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const take = () => {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error(flag + ' needs a value.');
      return v;
    };
    if (flag === '--help' || flag === '-h') return { help: true };
    if (flag === '--dry-run') o.dry = true;
    else if (flag === '--dir') o.dir = path.resolve(take());
    else if (flag === '--skill' && !o.skill) o.skill = take();
    else if (o.uninstall) throw new Error('Unknown uninstall option: ' + flag);
    else if (flag === '--open') o.open = true;
    else if (flag === '--browsers' || flag === '--browser') o.names = list(take());
    else if (flag === '--profile-dir') o.profileDir = path.resolve(take());
    else if (flag === '--account-root') o.accountRoot = path.resolve(take());
    else if (flag === '--agents' || flag === '--agent') o.agents = take();
    else throw new Error('Unknown install option: ' + flag);
  }
  if (o.skill) {
    if (o.names || o.open || o.profileDir) throw new Error('Browser options cannot be combined with --skill.');
    o.skill = o.uninstall ? { name: skillName(o.skill) } : exportedSkill(o.skill);
  }
  const agents = o.skill ? SKILL_AGENTS : AGENTS;
  if (!o.uninstall && !o.agents && !o.dry && process.stdin.isTTY && process.stdout.isTTY) {
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const prompt = o.skill ? `Install ${o.skill.name}? Type names (${agents.join(',')}) or Enter to skip: `
        : `Connect agents (Claude/Codex: MCP + Record this skill; Aside: skill; Cursor: MCP)? Type names (${agents.join(',')}), all, or Enter to skip: `;
      o.agents = (await input.question(prompt)).trim();
    } finally { input.close(); }
  }
  o.agents = !o.skill && o.agents === 'all' ? AGENTS : !o.agents || o.agents === 'none' ? [] : list(o.agents);
  for (const name of o.agents) if (!agents.includes(name)) throw new Error('Unknown agent: ' + name);
  return o;
}

function copyRuntime(runtime, files) {
  const copied = new Set();
  function copy(relative) {
    const from = path.join(root, relative);
    const stat = fs.lstatSync(from);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(from)) copy(path.join(relative, name));
    } else if (stat.isFile()) {
      const file = path.join(runtime, relative);
      files.put(file, fs.readFileSync(from), stat.mode & 0o100 ? 0o700 : 0o600);
      copied.add(file);
    } else throw new Error('Unexpected package entry: ' + from);
  }
  for (const entry of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'docs/AGENT-CONTROL.md', 'docs/COMPATIBILITY.md', 'agent', 'extension']) copy(entry);
  for (const record of files.state.files) {
    if (record.file.startsWith(runtime + path.sep) && !copied.has(record.file)) {
      files.restore(record);
      files.state.files = files.state.files.filter(r => r !== record);
    }
  }
}

function windowsBridge(dir, info, previous, files) {
  const stage = fs.mkdtempSync(path.join(dir, 'setup-'));
  const launchers = windowsLaunchers(stage);
  const active = windowsLaunchers(dir);
  try {
    const programs = ['host', 'mcp', 'cli', 'capture'];
    for (const id of programs) {
      if (previous?.setup && fs.existsSync(active[id])) fs.copyFileSync(active[id], launchers[id]);
    }
    info.launcherFingerprint = installWindowsLaunchers({
      dir, launchers, node: info.node, host: info.host, cli: info.cli, mcp: info.mcp,
      customDir: true, previous: previous?.launcherFingerprint,
    });
    info.captureFingerprint = installCapture(stage, previous?.captureFingerprint);
    for (const id of programs) {
      if (fs.existsSync(launchers[id])) files.put(active[id], fs.readFileSync(launchers[id]), 0o700);
    }
  } finally { fs.rmSync(stage, { force: true, recursive: true }); }
}

const quote = s => IS_WIN ? "'" + s.replaceAll("'", "''") + "'" : "'" + s.replaceAll("'", "'\\''") + "'";
function command(info, dir, verb) {
  return (IS_WIN ? '& ' : '') + quote(info.node) + ' ' + quote(info.cli) + ' ' + verb + ' --dir ' + quote(dir);
}

function configureClients(o, log, files, launch) {
  for (const agent of o.agents) {
    const file = agentFile(agent, o);
    log(`${agent}: ${file}`);
    if (agent !== 'aside') files?.put(file, null, undefined, agent, launch);
    if (!SKILL_AGENTS.includes(agent)) continue;
    const target = skillFile(agent, SKILL, o);
    if (agent !== 'aside') log(`${agent} Record this: ${target}`);
    if (!files) continue;
    const folder = skillFolder(target);
    const tracked = files.state.files.find(r => r.file === target);
    if (tracked ? (tracked.client || tracked.agent) !== agent || fs.existsSync(target) && !skillMatches(tracked)
      : fs.existsSync(folder) && fs.readdirSync(folder).length) {
      throw new Error('Not replacing an existing skill: ' + target);
    }
    if (agent === 'aside') files.put(file, null, undefined, agent, launch);
    else files.put(target, fs.readFileSync(path.join(root, 'agent', 'skills', SKILL, 'SKILL.md'))).client = agent;
  }
}

function install(o, browsers, previous, infoFile, files, log) {
  const { dir } = o;
  const { state, rollback } = files;
  const runtime = path.join(dir, 'runtime');
  if (!previous?.setup && fs.existsSync(runtime)) throw new Error('Choose a different --dir. Existing folder: ' + runtime);
  for (const subtree of ['agent', 'extension']) {
    const source = path.join(root, subtree);
    if (dir === source || dir.startsWith(source + path.sep)) throw new Error('Choose a --dir outside the package source.');
  }
  const scripts = path.join(runtime, 'agent');
  const info = {
    installedAt: new Date().toISOString(), node: process.execPath, host: path.join(scripts, 'host.mjs'),
    cli: path.join(scripts, 'offview.mjs'), mcp: path.join(scripts, 'mcp.mjs'), extension: path.join(runtime, 'extension'),
    launcher: IS_WIN ? windowsLaunchers(dir).host : path.join(dir, 'offview-host'),
    manifest: path.join(dir, HOST_NAME + '.json'), targets: previous?.setup ? previous.targets : [], setup: state,
  };
  files.creating(dir);
  if (!fs.existsSync(tokenFile(dir))) {
    ensureToken(dir);
    rollback.push(() => fs.rmSync(tokenFile(dir), { force: true }));
    state.createdToken = true;
  } else readToken(dir);
  files.track(infoFile);
  copyRuntime(runtime, files);
  if (IS_WIN) {
    windowsBridge(dir, info, previous, files);
    log('Window helper: ' + (info.captureFingerprint ? 'installed (off by default)' : 'unavailable on this Windows installation'));
  } else files.put(info.launcher, launcherText({ node: info.node, host: info.host, dir, customDir: true }), 0o700);
  const manifest = hostManifest(info.launcher, []);
  info.ids = manifest.allowed_origins;
  files.put(info.manifest, json(manifest));
  const keys = new Set();
  for (const { targets } of browsers) for (const t of targets) {
    if (t.key && !keys.has(t.key)) {
      register(state, t.key, info.manifest, rollback);
      keys.add(t.key);
    } else if (t.file) files.put(t.file, json(manifest));
    if (!info.targets.some(old => old.browser === t.browser && old.key === t.key && old.file === t.file)) info.targets.push(t);
  }
  const launch = IS_WIN ? { command: windowsLaunchers(dir).mcp, args: [] }
    : { command: info.node, args: [info.mcp], env: { OFFVIEW_AGENT_DIR: dir } };
  configureClients(o, log, files, launch);
  if (o.open && process.platform !== 'darwin') for (const b of browsers) {
    state.guides ||= {};
    b.guide = state.guides[b.id] ||= path.join(dir, `Offview-${b.id}-${randomUUID()}.txt`);
    files.put(b.guide, `Offview for ${b.name}\n\nPaste this address in the address bar:\n${b.page}\n\nTurn on Developer mode, choose Load unpacked and select:\n${info.extension}\n`);
  }
  files.change(infoFile, json(info));
  return info;
}

function installSkill(o, log) {
  const { name, bytes } = o.skill;
  if (!o.agents.length) return log(`No agents selected. Use --agents ${SKILL_AGENTS.join(',')} or a subset. Nothing changed.`);
  const existing = skillReceipts(o.dir);
  const entry = existing.find(r => r.state.name === name) || skillReceipts(o.dir, name)[0];
  const { receipt, state } = entry;
  transaction(log, rollback => {
    const files = new SetupFiles(state, rollback, log);
    for (const client of o.agents) {
      const file = skillFile(client, name, o);
      const folder = skillFolder(file);
      const tracked = state.files.find(r => r.file === file);
      if ([o.skill.folder, folder].some(d => o.dir === d || o.dir.startsWith(d + path.sep))) {
        throw new Error('Choose a --dir outside the skill folder.');
      }
      if (tracked ? tracked.client !== client : fs.existsSync(folder) && fs.readdirSync(folder).length) {
        throw new Error('Not replacing an existing skill: ' + file);
      }
      log(`${client}: ${file}`);
      if (o.dry) continue;
      const record = files.track(file);
      record.client = client;
      const current = readFile(file);
      if (!record.backups.length || current && !current.equals(bytes)) files.backup(record, current ?? Buffer.alloc(0), receipt);
      files.put(file, bytes);
    }
    if (o.dry) return;
    for (const dir of existing.flatMap(r => r.state.dirs)) {
      if (!state.dirs.includes(dir) && includesSkillPath(entry, dir)) state.dirs.push(dir);
    }
    files.change(receipt, json(state));
  });
  if (o.dry) return log('Dry run. Nothing changed.');
  log('Restart the selected agents to pick up the skill.');
  const undo = 'uninstall --skill ' + name;
  const local = { node: process.execPath, cli: path.join(root, 'agent', 'offview.mjs') };
  log('Undo:  ' + (root.split(path.sep).includes('_npx')
    ? `npx --yes "git+https://github.com/syedahmad0786/Offview.git#main" ${undo} --dir ${quote(o.dir)}`
    : command(local, o.dir, undo)));
}

function uninstallBridge(info, files) {
  for (const reg of [...info.setup.registry].reverse()) unregister(reg, info.manifest, files.rollback);
  for (const record of [...info.setup.files].reverse()) {
    if (record.client || record.agent === 'aside') skillFolder(record.file);
    files.restore(record);
  }
  if (info.setup.createdToken) files.change(tokenFile(path.dirname(info.manifest)), null);
  for (const file of info.setup.logs) files.change(file, null);
}

function uninstall(o, info, log) {
  const skills = skillReceipts(o.dir, o.skill?.name).filter(({ state }) => state.files.length);
  if (!info?.setup && !skills.length) return log('No matching installation in ' + o.dir + '. Nothing changed.');
  if (info?.setup) log('Remove Offview from ' + o.dir);
  for (const { state } of skills) for (const r of state.files) log(`Remove ${r.client}: ${r.file}`);
  if (o.dry) {
    if (info?.setup) for (const t of info.targets) log(`${t.browser}: ${t.file || t.key}`);
    return log('Dry run. Nothing changed.');
  }
  transaction(log, rollback => {
    for (const { receipt, state } of skills) {
      const files = new SetupFiles(state, rollback, log);
      for (const record of state.files) {
        skillFolder(record.file);
        files.restore(record);
      }
      files.change(receipt, null);
    }
    if (info?.setup) uninstallBridge(info, new SetupFiles(info.setup, rollback, log));
  });
  removeEmpty([...(info?.setup?.dirs || []), ...skills.flatMap(({ state }) => state.dirs)]);
  if (info?.setup) log('Restored the previous setup. Remove Offview in the browser if still listed. Recording backups were not deleted.');
}

export async function setup(argv, log = console.log) {
  const o = await options(argv);
  if (o.help) return log(help);
  if (o.skill && !o.uninstall) return installSkill(o, log);
  const { dir } = o;
  const infoFile = path.join(dir, 'install.json');
  const previous = o.skill ? null : JSON.parse(readFile(infoFile)?.toString() ?? 'null');
  if (o.uninstall) return uninstall(o, previous, log);
  const state = previous?.setup || {
    files: [], dirs: [], registry: [], logs: fs.existsSync(logFile(dir)) ? [] : [logFile(dir), logFile(dir) + '.1'].filter(file => !fs.existsSync(file)),
  };
  const browsers = findBrowsers(o);
  if (!browsers.length && !o.agents.length) throw new Error('No browser detected. Use --browsers with ' + BROWSERS.join(', ') + ' or --profile-dir on Linux/macOS.');
  log('Install Offview in ' + dir);
  if (o.dry) {
    for (const t of browsers.flatMap(b => b.targets)) log(`${t.browser}: ${t.file || t.key}`);
    configureClients(o, log);
    return log('Dry run. Nothing changed.');
  }
  const info = transaction(log, rollback => install(o, browsers, previous, infoFile, new SetupFiles(state, rollback, log), log));
  if (browsers.length) log('Registered. In each browser, turn on Developer mode and choose Load unpacked (or Reload if already loaded here):');
  else log('No browser detected. Rerun install with --browsers to register the bridge for ' + info.extension);
  for (const b of browsers) log(`  ${b.name}  ${b.page}  →  ${info.extension}`);
  log('To allow recording commands, turn on Offview Settings > Agent control in the browser you want to use.');
  log('For task logs, choose the client under Record agent tasks. Start only on “Record this”. Saved tasks stay in Studio > Recordings.');
  log('Portable Record this skill: ' + path.join(path.dirname(info.cli), 'skills', SKILL, 'SKILL.md'));
  log('Local CLI: ' + command(info, dir, 'status'));
  log('Local MCP: ' + (IS_WIN ? '& ' + quote(windowsLaunchers(dir).mcp) : 'OFFVIEW_AGENT_DIR=' + quote(dir) + ' ' + quote(info.node) + ' ' + quote(info.mcp)));
  if (o.agents.length) log('Restart the selected coding agents to pick up the changes.');
  log('Check: ' + command(info, dir, 'doctor'));
  log('Undo:  ' + command(info, dir, 'uninstall'));
  if (o.open) {
    const { openExtensions } = await import('./open-extensions.mjs');
    for (const browser of browsers) await openExtensions(browser, browser.guide, log);
  }
}
