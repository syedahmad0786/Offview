import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { HOST_NAME } from '../extension/agent/protocol.js';
import { agentDir, ensureToken, IS_WIN, logFile, readToken, tokenFile } from './paths.mjs';
import { hostManifest, launcherText } from './install.mjs';
import { BROWSERS, findBrowsers } from './install-browsers.mjs';
import { AGENTS, ASIDE_SKILL, SKILL, SKILL_AGENTS, agentFile, exportedSkill, presentAgents, skillFile, skillName } from './install-agents.mjs';
import { SetupFiles, includesSkillPath, readFile, removeEmpty, skillFolder, skillMatches, skillReceipts, transaction } from './install-files.mjs';
import { register, removeProfileEntries, unregister } from './install-registry.mjs';
import { installWindowsLaunchers, windowsLaunchers } from './windows-launcher.mjs';
import { installCapture } from './windows-capture.mjs';
import { CLOUD_FILES } from './cloud-setup.mjs';
import { cloud } from './cloud.mjs';
import { agentPermission, commandLine, permissionFile, permissionRecord, quote, QUESTION, readPermission, TERMINAL_QUESTION, terminalPermission } from './permission.mjs';
import { commandPlan, installCommand, removeStartup } from './shell-command.mjs';
import { choicesDir } from './privacy-choices.mjs';
import { activeTasks } from './tasks.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const json = value => JSON.stringify(value, null, 2) + '\n';
const help = `offview install [--yes|--no] [--terminal|--no-terminal] [--browsers ${BROWSERS.join(',')}] [--agents ${AGENTS.join(',')}] [--open]
offview install --skill DIR|SKILL.md --agents ${SKILL_AGENTS.join(',')}
offview uninstall [--skill NAME] [--cloud revoke|keep]
  --skill          Copy only an exported skill to named agents. Uninstall by name, or omit to undo everything.
  --yes, --no      Answer the one question without a terminal: may agents on this computer start their own recorded
                   browser and save recordings here? --no takes an earlier yes back. After a yes, the skill is
                   copied to Claude Code, Codex and Aside where this account uses them (--agents none: not).
  --terminal       With that yes, also save what agents' commands print, live, while a recording is on. Off unless asked for:
                   --yes alone does not turn it on. --no-terminal turns it off.
  --browsers LIST  Also set up your own browsers, by name. Without this, --open, --profile-dir or the Aside agent,
                   only the browser agents start is set up.
  --agents LIST    Claude/Codex: MCP and the Offview skill. Aside: skill. Cursor: MCP.
                   Names, none, or all (except with --skill, which asks in a terminal). Default: none.
  --account-root   Aside account folder (default: ~/.aside/u/0).
  --profile-dir    Linux/macOS: a single browser's --user-data-dir.
  --open           Open extension setup in the selected browsers.
  --cloud          Uninstall: revoke this computer's Offview Cloud pairing and remove cloud.json, or keep them.
                   Default: ask in a terminal, otherwise keep (and say so).
  --dir DIR        Override the agent folder; use the same directory for doctor and uninstall.
  Upgrade          Stop recording, install from the new package into the same --dir, then click Reload on
                   Offview's card on the Extensions page. A restart alone can keep running the old code.
                   Do not remove the extension: that deletes its recordings.
  Rollback         Install the older package the same way and click Reload. 1.0.0 still plays every recording,
                   with any typed text a newer version kept, but cannot record in that browser profile.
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
    else if (flag === '--cloud' && o.uninstall && !o.cloud) {
      o.cloud = take();
      if (!['revoke', 'keep'].includes(o.cloud)) throw new Error('--cloud takes revoke or keep.');
    }
    else if (o.uninstall) throw new Error('Unknown uninstall option: ' + flag);
    else if (['--yes', '--no'].includes(flag) && o.permission === undefined) o.permission = flag === '--yes';
    else if (['--terminal', '--no-terminal'].includes(flag) && o.terminal === undefined) o.terminal = flag === '--terminal';
    else if (flag === '--open') o.open = true;
    else if (flag === '--browsers' || flag === '--browser') o.names = list(take());
    else if (flag === '--profile-dir') o.profileDir = path.resolve(take());
    else if (flag === '--account-root') o.accountRoot = path.resolve(take());
    else if (flag === '--agents' || flag === '--agent') o.agents = take();
    else throw new Error('Unknown install option: ' + flag);
  }
  if (o.skill) {
    if (o.names || o.open || o.profileDir || o.permission !== undefined || o.terminal !== undefined) throw new Error('Browser options cannot be combined with --skill.');
    o.skill = o.uninstall ? { name: skillName(o.skill) } : exportedSkill(o.skill);
  }
  if (o.terminal && !(o.permission ?? agentPermission(o.dir).granted) && !process.stdin.isTTY) {
    throw new Error('--terminal needs the first permission too. Use --yes --terminal.');
  }
  const agents = o.skill ? SKILL_AGENTS : AGENTS;
  if (!o.uninstall && !o.dry && process.stdin.isTTY && process.stdout.isTTY) {
    const ask = async prompt => {
      const input = createInterface({ input: process.stdin, output: process.stdout });
      // Ctrl+D closes the input without an answer
      const closed = new Promise(resolve => input.once('close', () => resolve(null)));
      try { return (await Promise.race([input.question(prompt), closed]))?.trim() ?? null; } finally { input.close(); }
    };
    if (o.skill) o.agents ||= await ask(`Install ${o.skill.name}? Type names (${agents.join(',')}) or Enter to skip: `);
    else {
      const answer = async question => {
        const words = await ask(question + ' [y/N] ');
        return words === null ? undefined : /^y(es)?$/i.test(words);
      };
      const given = readPermission(o.dir);
      if (o.permission === undefined && !given) {
        o.permission = await answer(QUESTION);
        if (o.permission === undefined) throw new Error('No answer, so nothing was installed.');
      }
      if (o.terminal === undefined && (o.permission ?? !!given) && given?.terminal === undefined) o.terminal = await answer(TERMINAL_QUESTION);
    }
  }
  o.found = !o.skill && !o.agents;
  o.agents = !o.skill && o.agents === 'all' ? AGENTS : !o.agents || o.agents === 'none' ? [] : list(o.agents);
  for (const name of o.agents) if (!agents.includes(name)) {
    throw new Error(`Offview has no setup of its own for "${name}". It can set up: ${agents.join(', ')}.${o.skill ? '' : ' Any other agent works with the line that install prints; run install without this name.'}`);
  }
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
      const bytes = fs.readFileSync(from);
      files.put(file, bytes, stat.mode & 0o100 ? 0o700 : 0o600);
      if (!readFile(file)?.equals(bytes)) throw new Error('Runtime verification failed: ' + relative);
      copied.add(file);
    } else throw new Error('Unexpected package entry: ' + from);
  }
  for (const entry of ['package.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'README.md', 'PRIVACY.md', 'SECURITY.md', 'CHANGELOG.md', 'EXPORTS.md',
    ...['AGENT-CONTROL', 'AGENT-MEDIA', 'AGENTS-GUIDE', 'ARCHITECTURE', 'CLOUD', 'COMMANDS', 'COMPATIBILITY', 'CONVERSATION', 'DIRECTOR', 'SCREEN-CAPTURE',
      'TELEMETRY', 'TERMINAL', 'VIDEO-EXPORT-PERSISTENCE'].map(name => 'docs/' + name + '.md'), 'agent', 'extension',
    'cloud/README.md', 'cloud/THIRD_PARTY_NOTICES.md', ...CLOUD_FILES.storage, ...CLOUD_FILES.render.filter(f => f.startsWith('cloud/'))]) copy(entry);
  for (const record of files.state.files) {
    if (record.file.startsWith(runtime + path.sep) && !copied.has(record.file)) {
      files.restore(record);
      files.state.files = files.state.files.filter(r => r !== record);
    }
  }
}

function moveReceipt(state, from, to) {
  const move = file => file === from || file.startsWith(from + path.sep) ? to + file.slice(from.length) : file;
  state.dirs = state.dirs.map(move);
  for (const record of state.files) {
    record.file = move(record.file);
    for (const backup of record.backups) backup.file = move(backup.file);
  }
}

// The folder an install works in. The note inside says whose it is: a person may have a folder with such a name.
const STAGE_NOTE = '.offview-stage', STAGE_TEXT = 'Offview setup made this folder for its own work.\n';
function makeStage(dir) {
  const stage = fs.mkdtempSync(path.join(dir, 'setup-'));
  fs.writeFileSync(path.join(stage, STAGE_NOTE), STAGE_TEXT, { mode: 0o600 });
  return stage;
}
function removeStage(stage) {
  for (const name of fs.existsSync(stage) ? fs.readdirSync(stage) : []) {
    if (name !== STAGE_NOTE) fs.rmSync(path.join(stage, name), { force: true, recursive: true });
  }
  fs.rmSync(stage, { force: true, recursive: true });
}
const isStage = stage => fs.lstatSync(stage).isDirectory() && readFile(path.join(stage, STAGE_NOTE))?.toString() === STAGE_TEXT;

// An install killed around the switch leaves the previous runtime in its stage folder. The receipt names the stage it
// finished, so any other stage goes back. A folder without the note is never touched, only named when it holds a runtime.
function recoverRuntime(dir, previous, log) {
  const runtime = path.join(dir, 'runtime');
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir).filter(n => /^setup-[A-Za-z0-9]{6}$/.test(n))) {
    const stage = path.join(dir, name), old = path.join(stage, 'old');
    if (!isStage(stage)) {
      if (previous?.setup && fs.existsSync(path.join(old, 'agent', 'offview.mjs'))) log(`Left alone, may hold an earlier copy of Offview: ${stage}`);
      continue;
    }
    if (name !== previous?.stage && fs.existsSync(old)) {
      if (fs.existsSync(runtime)) fs.renameSync(runtime, path.join(stage, 'next'));
      fs.renameSync(old, runtime);
    }
    removeStage(stage);
  }
}

function stageRuntime(runtime, files) {
  const { state, rollback, log } = files;
  const stage = makeStage(path.dirname(runtime));
  const next = path.join(stage, 'next');
  const old = path.join(stage, 'old');
  const clean = () => removeStage(stage);
  rollback.push(() => { if (!fs.existsSync(old)) clean(); });
  if (fs.existsSync(runtime)) {
    fs.cpSync(runtime, next, { recursive: true, filter(file) {
      const stat = fs.lstatSync(file);
      if (!stat.isDirectory() && !stat.isFile()) throw new Error('Unexpected runtime entry: ' + file);
      return true;
    } });
  }
  moveReceipt(state, runtime, next);
  copyRuntime(next, new SetupFiles(state, [], log));
  moveReceipt(state, next, runtime);
  const manifest = JSON.parse(readFile(path.join(next, 'extension', 'manifest.json')));
  const worker = path.join(next, 'extension', manifest.background.service_worker);
  if (manifest.version !== JSON.parse(readFile(path.join(next, 'package.json'))).version || !readFile(worker)?.length) {
    throw new Error('Incomplete or mismatched extension package.');
  }
  return {
    name: path.basename(stage),
    activate() {
      if (fs.existsSync(runtime)) {
        fs.renameSync(runtime, old);
        rollback.push(() => fs.renameSync(old, runtime));
      }
      fs.renameSync(next, runtime);
      rollback.push(() => fs.renameSync(runtime, next));
    },
    clean,
  };
}

function windowsBridge(dir, info, previous, files) {
  const stage = makeStage(dir);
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
      else if (id === 'capture' && fs.existsSync(active[id])) files.put(active[id], null);
    }
  } finally { removeStage(stage); }
}

const command = (info, dir, verb) => commandLine(verb, dir, info);

export const pasteLine = info => `Record this task with Offview. First read "${path.join(path.dirname(info.cli), 'skills', SKILL, 'SKILL.md')}" and follow it. The task:`;

// Replacing or removing the program under a running recording would leave nothing that can stop and save it.
function refuseWhileRecording(dir) {
  const root = path.join(dir, 'browsers');
  const running = fs.existsSync(root) && activeTasks(root).find(({ task }) => {
    try { return process.kill(task.pid, 0); } catch (error) { return error.code === 'EPERM'; }
  });
  if (running) throw new Error(`Recording ${running.task.id || ''} is still running in a browser Offview opened. Stop it first, then run this again.`);
}

// The library keeps running for a while after Stop. It would outlive the program it runs from, and on Windows its Chrome
// would write the settings checksums again after they were removed.
async function endLibraryFirst(dir) {
  if (!fs.existsSync(path.join(dir, 'library', 'controller.json'))) return;
  const { endLibrary } = await import('./library.mjs');
  await endLibrary(dir);
}

function configureClients(o, log, files, launch) {
  for (const agent of o.agents) {
    const file = agentFile(agent, o);
    log(`${agent}: ${file}`);
    if (agent !== 'aside') files?.put(file, null, undefined, agent, launch);
    if (SKILL_AGENTS.includes(agent)) placeSkill(agent, o, log, files, launch);
  }
  for (const agent of o.skills) placeSkill(agent, o, log, files, launch, true);
}

// found: the agent was detected, not named, so a skill the person changed or wrote is left alone instead of refused.
function placeSkill(agent, o, log, files, launch, found) {
  const target = skillFile(agent, agent === 'aside' ? ASIDE_SKILL : SKILL, o);
  const old = agent !== 'aside' && files?.state.files.find(r => r.client === agent && r.file === skillFile(agent, ASIDE_SKILL, o));
  let folder;
  // the skills installer (npx skills) links one copy into several agents' folders: that copy is the person's
  try { folder = skillFolder(target); } catch (error) { if (!found) throw error; return log(`${agent} skill: kept your own version, ${target}`); }
  const tracked = files?.state.files.find(r => r.file === target);
  const taken = tracked ? (tracked.client || tracked.agent) !== agent || fs.existsSync(target) && !skillMatches(tracked)
    : !!files && fs.existsSync(folder) && fs.readdirSync(folder).length > 0;
  if (found && (taken || old && !skillMatches(old))) return log(`${agent} skill: kept your own version, ${old && !taken ? old.file : target}`);
  if (agent !== 'aside' || found) log(`${agent} skill: ${target}`);
  if (!files) return;
  if (taken) throw new Error('Not replacing an existing skill: ' + target);
  if (old) {
    files.restore(old);
    files.state.files = files.state.files.filter(r => r !== old);
    const empty = path.dirname(old.file);
    removeEmpty([empty]);
    files.rollback.push(() => fs.mkdirSync(empty, { recursive: true, mode: 0o700 }));
  }
  if (agent === 'aside') files.put(target, null, undefined, agent, launch);
  else files.put(target, fs.readFileSync(path.join(root, 'agent', 'skills', SKILL, 'SKILL.md'))).client = agent;
}

// The native messaging bridge to the person's own browsers. An agent's own browser needs none of this.
function registerBrowsers(info, browsers, dir, previous, files, log) {
  const { state, rollback } = files;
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
    personal: o.personal,
  };
  files.creating(dir);
  if (!fs.existsSync(tokenFile(dir))) {
    ensureToken(dir);
    rollback.push(() => fs.rmSync(tokenFile(dir), { force: true }));
    state.createdToken = true;
  } else readToken(dir);
  files.track(infoFile);
  const staged = stageRuntime(runtime, files);
  if (o.personal) registerBrowsers(info, browsers, dir, previous, files, log);
  const launch = IS_WIN && o.personal ? { command: windowsLaunchers(dir).mcp, args: [] }
    : { command: info.node, args: [info.mcp], env: { OFFVIEW_AGENT_DIR: dir } };
  configureClients(o, log, files, launch);
  const given = readPermission(dir), unblurredVideo = !!o.permission || given?.unblurredVideo === true;
  if (o.permission !== false && (o.permission || given) &&
    (!given || unblurredVideo !== (given.unblurredVideo === true) || o.terminal !== undefined && o.terminal !== given.terminal)) {
    files.put(permissionFile(dir), permissionRecord({ ...given, unblurredVideo, ...(o.terminal !== undefined && { terminal: o.terminal }) }));
  }
  if (o.permission === false && fs.existsSync(permissionFile(dir))) files.put(permissionFile(dir), null);
  o.short = !!installCommand({ files, node: info.node, cli: info.cli, dir });
  if (o.open && process.platform !== 'darwin') for (const b of browsers) {
    state.guides ||= {};
    b.guide = state.guides[b.id] ||= path.join(dir, `Offview-${b.id}-${randomUUID()}.txt`);
    files.put(b.guide, `Offview for ${b.name}\n\nPaste this address in the address bar:\n${b.page}\n\nTurn on Developer mode, choose Load unpacked and select:\n${info.extension}\n`);
  }
  staged.activate();
  info.stage = staged.name;
  files.change(infoFile, json(info));
  return { info, clean: staged.clean };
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
  printUndo(o, 'uninstall --skill ' + name, log);
}

// npx may clear its copy of the package at any time, so the installed copy undoes the install then.
function printUndo(o, undo, log) {
  const npx = root.split(path.sep).includes('_npx');
  const installed = path.join(o.dir, 'runtime', 'agent', 'offview.mjs');
  const local = { node: process.execPath, cli: npx && fs.existsSync(installed) ? installed : path.join(root, 'agent', 'offview.mjs') };
  log('Undo:  ' + (npx && local.cli !== installed
    ? `npx --yes "git+https://github.com/syedahmad0786/Offview.git#main" ${undo} --dir ${quote(o.dir)}`
    : command(local, o.dir, undo)));
}

function uninstallBridge(info, files) {
  for (const reg of [...info.setup.registry].reverse()) unregister(reg, info.manifest, files.rollback);
  removeStartup(files);
  for (const record of [...info.setup.files].reverse()) {
    // a folder that became a link since then is another installer's copy now
    if (record.client || record.agent === 'aside') try { skillFolder(record.file); } catch (error) {
      files.log(`Left alone: ${record.file} (${error.message})`);
      continue;
    }
    files.restore(record);
  }
  const choices = choicesDir(path.dirname(info.manifest));
  if (fs.existsSync(choices)) for (const name of fs.readdirSync(choices)) files.change(path.join(choices, name), null);
  info.setup.dirs.push(choices);
  if (info.setup.createdToken) files.change(tokenFile(path.dirname(info.manifest)), null);
  for (const file of info.setup.logs) files.change(file, null);
}

// The Offview Cloud device credential (cloud.json) is not part of the install receipt: it was created by pairing. Revoke it on
// the Worker and remove it only when asked, and report what the Worker actually confirmed.
async function cloudPairing(o, log) {
  const file = path.join(o.dir, 'cloud.json');
  if (!fs.existsSync(file)) return;
  const origin = await cloud('status', {}, { dir: o.dir, browser: true }).then(s => s.origin, () => null);
  const where = origin ? 'Offview Cloud at ' + origin : 'an Offview Cloud Worker';
  let choice = o.cloud;
  if (!choice && !o.dry && process.stdin.isTTY && process.stdout.isTTY) {
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try {
      choice = /^n/i.test((await input.question(`This computer is paired with ${where}. Revoke it there and remove cloud.json? [Y/n] `)).trim()) ? 'keep' : 'revoke';
    } finally { input.close(); }
  }
  if (o.dry) return log(`Cloud pairing (${where}): ${o.cloud === 'revoke' ? 'would be revoked and cloud.json removed' : 'kept unless --cloud revoke'}.`);
  if (choice !== 'revoke') {
    return log(`Kept ${file}: this computer can still use ${where} with it. To end that, run uninstall again with --cloud revoke, or choose Disconnect device in Settings → Offview Cloud. Cloud videos are not deleted either way.`);
  }
  const result = await cloud('disconnect', {}, { dir: o.dir, browser: true }).catch(() => null);
  fs.rmSync(file, { force: true });
  if (result?.revoked) log(`Revoked this computer on ${where} and removed cloud.json. Cloud videos are kept.`);
  else log(`Removed cloud.json, but ${where} did not confirm the revocation (offline, already revoked or unreadable). Delete this device from the devices table of your offview-index database, or rotate every device as in cloud/README.md. Cloud videos are kept.`);
}

async function uninstall(o, info, log) {
  const skills = skillReceipts(o.dir, o.skill?.name).filter(({ state }) => state.files.length);
  if (!info?.setup && !skills.length) {
    if (o.cloud === 'revoke' && fs.existsSync(path.join(o.dir, 'cloud.json'))) return cloudPairing(o, log);
    return log('No matching installation in ' + o.dir + '. Nothing changed.');
  }
  if (info?.setup) log('Remove Offview from ' + o.dir);
  for (const { state } of skills) for (const r of state.files) log(`Remove ${r.client}: ${r.file}`);
  if (o.dry) {
    if (info?.setup) for (const t of info.targets) log(`${t.browser}: ${t.file || t.key}`);
    if (info?.setup || o.cloud === 'revoke') await cloudPairing(o, log);
    return log('Dry run. Nothing changed.');
  }
  if (info?.setup) await endLibraryFirst(o.dir);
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
  if (info?.setup && IS_WIN) {
    try { removeProfileEntries(); } catch (e) { log('Could not remove the settings checksums Chrome kept for Offview: ' + e.message); }
  }
  if (info?.setup || o.cloud === 'revoke') await cloudPairing(o, log);
  removeEmpty([...(info?.setup?.dirs || []), ...skills.flatMap(({ state }) => state.dirs)]);
  if (!info?.setup) return;
  log('Removed the Offview program, its command and its agent settings, and restored what was there before.');
  const kept = [['library', 'recordings from browsers Offview opened'], ['recording-backups', 'recording backups']]
    .filter(([name]) => fs.existsSync(path.join(o.dir, name)));
  for (const [name, what] of kept) log(`Kept the ${what}: ${path.join(o.dir, name)}`);
  if (info.personal !== false) {
    log('Your own browser may still list Offview, and the recordings made there are still in it. Removing Offview from the browser is optional and deletes those recordings, so export what you need first. To open them again, install Offview again.');
  }
}

export async function setup(argv, log = console.log) {
  const o = await options(argv);
  if (o.help) return log(help);
  if (o.skill && !o.uninstall) return installSkill(o, log);
  const { dir } = o;
  const infoFile = path.join(dir, 'install.json');
  const previous = o.skill ? null : JSON.parse(readFile(infoFile)?.toString() ?? 'null');
  if (!o.dry) {
    if (previous?.setup) refuseWhileRecording(dir);
    if (previous?.setup || !o.uninstall) recoverRuntime(dir, previous, log);
  }
  if (o.uninstall) return uninstall(o, previous, log);
  const state = previous?.setup || {
    files: [], dirs: [], registry: [], logs: fs.existsSync(logFile(dir)) ? [] : [logFile(dir), logFile(dir) + '.1'].filter(file => !fs.existsSync(file)),
  };
  const asked = !!(o.names || o.open || o.profileDir);
  const wanted = asked || o.agents.includes('aside');
  o.personal = wanted || !!previous?.setup && previous.personal !== false;
  const detected = findBrowsers(o);
  // Without a new choice, an upgrade refreshes the browsers this install already had and adds no other.
  const browsers = wanted ? detected : !o.personal ? [] : detected.filter(b => b.targets.some(t =>
    previous.targets.some(old => old.key === t.key && old.file === t.file)));
  if (asked && !browsers.length) throw new Error('No browser detected. Use --browsers with ' + BROWSERS.join(', ') + ' or --profile-dir on Linux/macOS.');
  o.skills = o.found && (o.permission ?? agentPermission(dir).granted) ? presentAgents(o) : [];
  log('Install Offview in ' + dir);
  if (o.dry) {
    for (const t of browsers.flatMap(b => b.targets)) log(`${t.browser}: ${t.file || t.key}`);
    configureClients(o, log);
    const { folder, startup } = commandPlan(state);
    if (folder) log(`Command: ${path.join(folder, 'offview')}`);
    for (const file of startup) log('PATH: ' + file);
    return log('Dry run. Nothing changed.');
  }
  const { info, clean } = transaction(log, rollback => install(o, browsers, previous, infoFile, new SetupFiles(state, rollback, log), log));
  try { clean(); } catch (e) { log('Installed, but could not remove the previous runtime: ' + e.message); }
  const permission = agentPermission(dir);
  // The short command finds this folder by itself. Without it, every line needs the full one.
  const { short } = o, run = verb => short ? 'offview ' + verb : command(info, dir, verb);
  log('');
  log('To record a task, paste this line to your agent and add the task:');
  log('  ' + pasteLine(info));
  log('');
  if (o.agents.length) log('Restart the agents named above to use the MCP tools.');
  else if (o.skills.length) log('An agent that is following the skill already can go on now. Others find it in a new session.');
  log(permission.granted ? 'Agents on this computer may start their own recorded browser. A recording includes the chat log of the agent that started it, with its commands and results. ' + (permission.unblurredVideo ? 'Agents may save tab videos here without blur' : 'Agents may not save tab videos without blur; to allow it: ' + run('install --yes')) + '. Take it back with: ' + run('install --no')
    : 'Agents may not start their own recorded browser. To allow it: ' + run('install --yes'));
  if (permission.granted) log(terminalPermission(dir) ? 'Live terminal output is recorded too. Turn it off with: ' + run('install --no-terminal')
    : 'Live terminal output is not recorded; an agent’s chat log can still hold command results. To record it too: ' + run('install --terminal'));
  if (browsers.length) {
    log('Registered. In each browser, turn on Developer mode and choose Load unpacked, or click Reload on the Offview card if this folder is already loaded:');
    for (const b of browsers) log(`  ${b.name}  ${b.page}  →  ${info.extension}`);
    log('To allow recording commands there, turn on Offview Settings > Agent control in the browser you want to use.');
    log('For task logs, choose the client under Record agent tasks. Start only on “Record this” or “use Offview”. Saved tasks stay in Studio > Recordings.');
  } else if (o.personal) log('No browser detected. Rerun install with --browsers to register the bridge for ' + info.extension);
  else log('To also record in your own browser: ' + run('install --browsers ' + (detected.map(b => b.id).join(',') || 'chrome')));
  if (!o.agents.length) log('To add the MCP tools to Claude Code, Codex or Cursor: ' + run('install --agents claude,codex,cursor'));
  if (o.skills.includes('aside')) log('Aside records its own tabs. Load this folder once on its Extensions page (Developer mode, Load unpacked): ' + info.extension);
  log('');
  if (!short) log('Local CLI: ' + command(info, dir, 'status'));
  if (!short || o.personal || o.agents.length) log('Local MCP: ' + (IS_WIN && o.personal ? '& ' + quote(windowsLaunchers(dir).mcp) : 'OFFVIEW_AGENT_DIR=' + quote(dir) + ' ' + quote(info.node) + ' ' + quote(info.mcp)));
  log('Check: ' + run('doctor'));
  printUndo(o, 'uninstall', log);
  if (o.open) {
    const { openExtensions } = await import('./open-extensions.mjs');
    for (const browser of browsers) await openExtensions(browser, browser.guide, log);
  }
}
