// Run by the Windows native smoke as a temporary standard local user (not an administrator, medium integrity):
// what another account can open, the host started unelevated, and a pipe name taken by another account.
// Results go to files in the shared folder; the smoke (an elevated administrator) reads and asserts them.
//   node windows-pipe-other-user.mjs <config.json>
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Offview } from '../../agent/client.mjs';
import { endpoint, logFile } from '../../agent/paths.mjs';
import { currentUser, hardenPipe, parseAcl, dumpScript, pipeAccess, pipeIsPrivate, powershellPath, readAcl, whoamiPath } from '../../agent/winacl.mjs';
import { encodeNative } from '../../agent/wire.mjs';
import { frameReader, openPipe, plainServer, shellRunner, simultaneousChallenges, waitForFile, writeJson } from './windows-pipe-lib.mjs';

const configFile = process.argv[2];
const base = path.dirname(configFile);
const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
const { shell } = config;
const file = (name) => path.join(base, name);
const { run, ps } = shellRunner(shell);
const shellExec = (program, args, options) => execFileSync(program === powershellPath() ? shell : program, args, options);
const agent = path.join(base, 'agent');
let stage = 'start';
// The process may have been handed the starting account's environment: point the profile variables at this account's.
const home = os.userInfo().homedir;
Object.assign(process.env, { USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
  TEMP: path.join(home, 'AppData', 'Local', 'Temp'), TMP: path.join(home, 'AppData', 'Local', 'Temp') });

try {
  const groups = execFileSync(whoamiPath(), ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
  const { name: account, sid } = currentUser();
  const has = (group) => groups.includes('"' + group + '"');
  const identity = { account, sid, home, shell: (await ps('$PSVersionTable.PSVersion.ToString()')).trim(),
    administrator: has('S-1-5-32-544'), mediumIntegrity: has('S-1-16-8192'), highIntegrity: has('S-1-16-12288') || has('S-1-16-16384'), networkLogon: has('S-1-5-2') };

  stage = 'opening the other account\'s pipes';
  const opens = {};
  for (const [label, name] of Object.entries(config.opens)) opens[label] = await openPipe(ps, name);

  stage = 'starting the host unelevated';
  const child = spawn(process.execPath, [fileURLToPath(new URL('../../agent/host.mjs', import.meta.url)), config.origin],
    { env: { ...process.env, OFFVIEW_AGENT_DIR: agent }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('close', (code) => resolve({ code })));
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-4000); });
  const frames = frameReader(child.stdout);
  const hello = await frames.take(90_000);
  if (hello?.type !== 'hello' || hello.listening !== true) throw new Error('no hello listening:true from the unelevated host: ' + JSON.stringify(hello) + ' ' + stderr);
  const name = endpoint(agent);

  stage = 'reading the unelevated host\'s pipe';
  const acl = readAcl(name, shellExec);
  const access = pipeAccess(acl, sid);
  stage = 'connecting to the unelevated host';
  const challenges = (await simultaneousChallenges(name, 12)).filter((greeting) => greeting.type === 'challenge').length;
  const after = readAcl(name, shellExec);
  const [status] = await Promise.all([new Offview({ dir: agent, timeoutMs: 60_000 }).call('status'), (async () => {
    const request = await frames.take(60_000);
    child.stdin.write(encodeNative({ type: 'res', id: request.id, json: JSON.stringify({ ok: true, result: { fixture: 'unelevated' } }) }));
  })()]);
  writeJson(file('ready.json'), { identity, opens,
    host: { hello, name, acl, access, private: pipeIsPrivate(acl, sid), privateAfterClients: pipeIsPrivate(after, sid), challenges, status } });

  stage = 'waiting to take the other account\'s pipe name';
  if (!await waitForFile(file('squat.go'), 180_000)) throw new Error('the smoke never asked for the pipe name to be taken');
  child.stdin.end();
  const exit = await Promise.race([exited, delay(10_000, { code: 'still running' })]);

  stage = 'taking the other account\'s pipe name';
  const squat = await plainServer(config.squat);
  const before = pipeAccess(parseAcl(await ps(dumpScript(config.squat))), sid);
  const hardened = await hardenPipe(config.squat, { sid, exec: run });
  await delay(500);
  const connections = squat.connections;
  writeJson(file('squat.json'), { name: config.squat, before, hardened, connections, hostExit: exit.code });

  stage = 'holding the other account\'s pipe name';
  await waitForFile(file('release.json'), 180_000);
  const connectionsAtRelease = squat.connections;
  await squat.close();
  fs.rmSync(agent, { recursive: true, force: true, maxRetries: 5 });
  writeJson(file('done.json'), { connections, connectionsAtRelease });
} catch (error) {
  let log = '';
  try { log = fs.readFileSync(logFile(agent), 'utf8').slice(-4000); } catch { /* no host log */ }
  writeJson(file('error.json'), { stage, error: String(error?.stack || error), stderr: String(error?.stderr || ''), log });
  process.exitCode = 1;
}
