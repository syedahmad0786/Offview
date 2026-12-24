// offview doctor: checks each link of the chain and says which one is broken.
import fs from 'node:fs';
import { NODE_MAJOR } from './check-node.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { EXTENSION_ID } from '../extension/agent/protocol.js';
import { agentDir, endpoint, tokenFile, IS_WIN } from './paths.mjs';
import { Offview } from './client.mjs';
import { currentUser, readAcl, checkOwnerOnly, pipeAccess, registry } from './winacl.mjs';
import { agentMatches } from './install-agents.mjs';
import { skillMatches, skillReceipts } from './install-files.mjs';
import { agentPermission } from './permission.mjs';

function keyedExtension(folder) {
  try {
    const { key } = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
    const id = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32)
      .replace(/./g, hex => String.fromCharCode(97 + parseInt(hex, 16)));
    return id === EXTENSION_ID;
  } catch { return false; }
}

export function registryDefaultMatches(output, manifest) {
  const value = /^\s*\S[^\r\n]*?\s+REG_SZ[ \t]+([^\r\n]+?)\s*$/mi.exec(output)?.[1];
  return typeof manifest === 'string' && path.win32.isAbsolute(manifest) && !!value && path.win32.isAbsolute(value) &&
    path.win32.relative(value, manifest) === '';
}

export function manifestMatches(file, launcher) {
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof manifest.path === 'string' && path.isAbsolute(manifest.path) &&
      path.relative(manifest.path, launcher) === '' && fs.statSync(launcher).isFile() &&
      Array.isArray(manifest.allowed_origins) && manifest.allowed_origins.includes('chrome-extension://' + EXTENSION_ID + '/');
  } catch (e) { return false; }
}

// The documented install, which every bridge folder accepts (agent/install.mjs refuses a folder offview install manages).
export const INSTALL = 'Run: offview install (from the Offview folder: node agent/offview.mjs install)';
export { NODE_MAJOR };

export async function doctor({ dir = agentDir(), agent = 'doctor', timeoutMs = 10000, win = IS_WIN, exec = execFileSync, nodeVersion = process.version } = {}) {
  const checks = [];
  const add = (name, ok, detail, fix) => checks.push(Object.assign({ name, ok: !!ok }, detail ? { detail } : {}, !ok && fix ? { fix } : {}));
  const major = Number(String(nodeVersion).replace(/^v/, '').split('.')[0]);
  add('node', major >= NODE_MAJOR, 'Node ' + nodeVersion, 'Install Node ' + NODE_MAJOR + ' or newer');
  add('folder', fs.existsSync(dir), dir, INSTALL);
  try {
    const skills = skillReceipts(dir);
    for (const { state } of skills) for (const record of state.files) {
      let ok = false;
      try { ok = skillMatches(record); } catch {}
      add(`skill: ${record.client} / ${state.name}`, ok, record.file, 'Check for local edits or a missing SKILL.md before reinstalling.');
    }
    if (skills.length && !fs.existsSync(tokenFile(dir)) && !fs.existsSync(path.join(dir, 'install.json'))) {
      return { ok: checks.every(c => c.ok), endpoint: null, checks };
    }
  } catch { add('skill receipts', false, dir, 'Check the skill installation receipts in this folder.'); }
  add('token', fs.existsSync(tokenFile(dir)), tokenFile(dir), INSTALL);
  let info = null;
  try { info = JSON.parse(fs.readFileSync(path.join(dir, 'install.json'), 'utf8')); } catch (e) { /* not installed */ }
  add('installed', !!info, info ? 'on ' + info.installedAt : 'no install.json', INSTALL);
  // a checkout-only bridge (agent/install.mjs, no setup record) is repaired the way it was made
  const fix = info && !info.setup ? 'Rerun: node agent/install.mjs' : 'Rerun offview install';
  // An install for agents only has no connection to the person's own browser: nothing of it is missing.
  const personal = info?.personal !== false;
  if (info) {
    if (personal) add('launcher', fs.existsSync(info.launcher), info.launcher, fix);
    add('host script', fs.existsSync(info.host), info.host, fix);
    const { granted, command } = agentPermission(dir);
    add('agent browser', granted || personal, granted ? 'Agents may start their own recorded browser' : 'Not allowed yet: ' + command, 'Ask the person, then run: ' + command);
    if (info.setup?.command) add('command', (win ? ['offview.cmd', 'offview-launch.mjs'] : ['offview']).every(f => fs.existsSync(path.join(info.setup.command, f))), path.join(info.setup.command, 'offview'), fix);
    if (win && personal) add('manifest', manifestMatches(info.manifest, info.launcher), info.manifest, fix);
    if (info.setup) {
      add('unpacked folder', keyedExtension(info.extension), info.extension, fix);
      for (const record of info.setup.files.filter(r => r.client)) {
        let ok = false;
        try { ok = skillMatches(record); } catch {}
        add(`skill: ${record.client} / ${path.basename(path.dirname(record.file))}`, ok, record.file, fix + ' --agents ' + record.client);
      }
      for (const { agent, file, launch } of info.setup.files.filter(r => r.agent)) {
        let ok = false;
        try {
          ok = agentMatches(agent, fs.readFileSync(file, 'utf8'), launch) &&
            (agent === 'aside' || (fs.existsSync(launch.command) && fs.existsSync(info.mcp)));
        } catch {}
        add('agent: ' + agent, ok, file, fix + ' --agents ' + agent);
      }
    }
    for (const t of info.targets || []) {
      if (t.file) add('registered: ' + t.browser, manifestMatches(t.file, info.launcher), t.file, fix);
      else if (t.key && win) {
        let val = '';
        try { val = registry(['query', t.key, '/ve'], exec); } catch (e) { val = ''; }
        add('registered: ' + t.browser, registryDefaultMatches(val, info.manifest), t.key, fix);
      }
    }
  }
  const ep = endpoint(dir);
  const exists = IS_WIN ? null : fs.existsSync(ep);
  if (personal) try {
    const st = await new Offview({ dir, agent, timeoutMs }).call('status');
    add('connected', true, 'Offview ' + (st.version || '') + ', ' + (st.recording ? 'recording ' + st.sessionId : 'not recording'));
  } catch (e) {
    const fix = e.code === 'disabled' ? 'Turn on Offview Settings > Agent control' :
      e.code === 'unavailable' ? (exists === false ? 'No bridge is running at ' + ep + '. Open the browser with Offview and turn on Settings > Agent control; Settings shows the bridge state.' : e.hint) : e.hint;
    add('connected', false, e.code + ': ' + e.message, fix);
  }
  // Effective access: who besides you can reach the agent folder, the token and the running pipe.
  if (win) {
    let sid = null;
    try { ({ sid } = currentUser(exec)); } catch (e) { add('access: you', false, String(e.message), 'whoami must work; run doctor from a normal user shell'); }
    if (sid) {
      const accessFix = fix + ': it replaces the access list with one entry for you';
      for (const [name, target] of [['access: agent folder', dir], ['access: token', tokenFile(dir)]]) {
        if (!fs.existsSync(target)) { add(name, false, 'not checked: ' + target + ' does not exist yet', info ? fix : INSTALL); continue; }
        const r = checkOwnerOnly(target, exec);
        add(name, r.ok, r.detail, r.unchecked ? 'run doctor again: Windows did not finish this check' : accessFix);
      }
    }
    const connected = checks.some((c) => c.name === 'connected' && c.ok);
    let pipe = { state: 'unknown', detail: 'not checked: no authenticated bridge connection or current user SID' };
    if (sid && connected) {
      try { pipe = pipeAccess(readAcl(ep, exec), sid); }
      catch { pipe = { state: 'unknown', detail: 'unverified: could not read the pipe descriptor' }; }
    }
    // verified: only you are allowed and network logons are denied. Anything another principal can read is not private.
    const pipeFix = pipe.state === 'not_private' || pipe.state === 'failed' ? { fix: 'Do not rely on this bridge for private recordings. Turn Agent control off and on (or restart the browser) so a current host starts and limits its pipe to your account' } : {};
    if (personal) checks.push({ name: 'access: pipe', ok: pipe.state === 'verified', ...pipe, ...pipeFix });
  } else {
    for (const [name, f] of [['access: agent folder', dir], ['access: token', tokenFile(dir)]]) {
      try {
        const st = fs.statSync(f);
        add(name, (st.mode & 0o077) === 0 && st.uid === process.getuid(), 'mode ' + (st.mode & 0o777).toString(8) + ', owner uid ' + st.uid, 'chmod go-rwx "' + f + '"');
      } catch (e) { /* reported by the folder and token checks */ }
    }
  }
  return { ok: checks.every((c) => c.ok), endpoint: ep, checks };
}
