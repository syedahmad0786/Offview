// Where the agent bridge keeps its files, and the local endpoint the CLI and MCP server connect to.
// The installed folder and endpoint names are stable across upgrades (docs/COMPATIBILITY.md).
// OFFVIEW_AGENT_DIR overrides the folder (tests, or two browsers side by side).
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { restrictToUser, checkOwnerOnly, currentUserSid, uncheckedError } from './winacl.mjs';
import { AGENT_DIR_ENV, PROFILE_FOLDER, PIPE_PREFIX, SOCKET_PREFIX } from './legacy.mjs';

export const IS_WIN = process.platform === 'win32';
// A window can only be opened where the session has a screen (Windows and macOS say so themselves).
export const noScreen = (env = process.env, platform = process.platform) => platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY;
// What names this session's screen on Linux. The library may have been started by a session that has none, or another.
export const SCREEN_ENV = ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR'];
export const ownScreen = (env = process.env, platform = process.platform) =>
  platform === 'linux' ? Object.fromEntries(SCREEN_ENV.map(name => [name, env[name] ?? null])) : undefined;
// Set for a browser Offview opened for an agent, so that the person's bridge does not answer it (host.mjs).
export const HIDDEN_ENV = 'OFFVIEW_HIDDEN_BROWSER';

export function agentDir(env = process.env) {
  const override = env.OFFVIEW_AGENT_DIR || env[AGENT_DIR_ENV];
  if (override) return path.resolve(override);
  if (IS_WIN) return path.join(env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), PROFILE_FOLDER, 'agent');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', PROFILE_FOLDER, 'agent');
  return path.join(env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), PROFILE_FOLDER.toLowerCase(), 'agent');
}

export function endpoint(dir = agentDir()) {
  if (IS_WIN) {
    // Node creates this pipe with Windows' default access list; the host limits it to the user before it serves
    // anyone (host.mjs, winacl.mjs hardenPipe).
    const h = crypto.createHash('sha256').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 16);
    return '\\\\.\\pipe\\' + PIPE_PREFIX + h;
  }
  const p = path.join(dir, 'agent.sock');
  if (Buffer.byteLength(p) < 100) return p;
  const h = crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 16);
  const name = SOCKET_PREFIX + h + '.sock';
  const runtime = process.env.XDG_RUNTIME_DIR && path.resolve(process.env.XDG_RUNTIME_DIR);
  if (runtime && Buffer.byteLength(path.join(runtime, name)) < 100) {
    const st = fs.lstatSync(runtime, { throwIfNoEntry: false });
    if (st?.isDirectory() && st.uid === process.getuid() && (st.mode & 0o077) === 0) {
      return path.join(runtime, name);
    }
  }
  const fallback = path.join(os.tmpdir(), SOCKET_PREFIX + process.getuid());
  const socket = path.join(fallback, name);
  if (Buffer.byteLength(socket) < 100) return path.join(ensureDir(fallback), name);
  const short = path.join('/tmp', SOCKET_PREFIX + process.getuid());
  const shortSocket = path.join(short, name);
  if (Buffer.byteLength(shortSocket) >= 100) throw new Error('Offview socket path is too long; set XDG_RUNTIME_DIR to a shorter path');
  return path.join(ensureDir(short), name);
}

export const tokenFile = (dir = agentDir()) => path.join(dir, 'token');
export const logFile = (dir = agentDir()) => path.join(dir, 'host.log');

// secured(stat) is told when this call made the folder and, on Windows, limited it to the account.
export function ensureDir(dir = agentDir(), { win = IS_WIN, acl = WIN_ACL, secured } = {}) {
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  let made = null; // this call's own new folder
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
    made = fs.lstatSync(dir, { bigint: true });
  } catch (e) { if (e.code !== 'EEXIST') throw e; }
  if (win && !fs.lstatSync(dir).isDirectory()) throw new Error('Offview needs a regular agent directory: ' + dir);
  // Windows: a new agent folder gets an owner-only access list (ensureToken and install.mjs re-check existing ones)
  if (win && made) {
    try { acl.restrict(dir, { folder: true }); } catch (e) {
      // left as it is, every later start would refuse it
      try {
        const now = fs.lstatSync(dir, { bigint: true });
        if (made.ino && now.ino === made.ino && now.dev === made.dev) fs.rmdirSync(dir);
      } catch {}
      throw e;
    }
  }
  if (made) secured?.(made);
  if (!IS_WIN) {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.uid !== process.getuid()) {
      throw new Error('Offview folder must be a directory owned by the current user: ' + dir);
    }
    fs.chmodSync(dir, 0o700);
  }
  return dir;
}

const WIN_ACL = { restrict: (p, o) => restrictToUser(p, o), check: (p) => checkOwnerOnly(p), sid: currentUserSid };

// The shared secret: 32 random bytes, hex, created once with mode 0600. On Windows (host start and install): the
// agent folder's access list is made owner-only if it is not, a token anyone else could read is replaced by a new
// one, and a new token's file gets a verified owner-only access list before the secret is written into it through
// the same open handle.
export function ensureToken(dir = agentDir(), { win = IS_WIN, acl = WIN_ACL } = {}) {
  ensureDir(dir, { win, acl });
  const f = tokenFile(dir);
  if (win) {
    const check = p => {
      const result = acl.check(p);
      if (result.unchecked) throw uncheckedError(p, result.detail);
      return result;
    };
    const folder = check(dir);
    if (!folder.ok) {
      if (!folder.owned) throw new Error('Cannot verify that you own the agent folder. Use a new private directory: ' + dir);
      acl.restrict(dir, { folder: true });
    }
    const st = fs.lstatSync(f, { throwIfNoEntry: false });
    if (st && (!folder.ok || !st.isFile() || !check(f).ok)) fs.unlinkSync(f);
  }
  if (fs.lstatSync(f, { throwIfNoEntry: false })) return readTokenData(dir);
  const t = crypto.randomBytes(32).toString('hex');
  const tmp = f + '.tmp';
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (!win && fs.lstatSync(f, { throwIfNoEntry: false })) return readToken(dir);
    throw new Error('Offview token creation is in progress. Retry, or remove the stale file ' + tmp + ' and rerun offview install (node agent/offview.mjs install from the Offview folder).');
  }
  let renamed = false;
  try {
    try {
      if (win) {
        acl.restrict(tmp);
        if (fs.fstatSync(fd).ino !== fs.statSync(tmp).ino) throw new Error('The token file changed while it was being secured: ' + tmp);
      }
      fs.writeFileSync(fd, t + '\n');
    } finally { fs.closeSync(fd); }
    if (fs.lstatSync(f, { throwIfNoEntry: false })) {
      if (win) throw new Error('Offview token changed during creation. Restart the bridge and retry.');
      return readToken(dir);
    }
    fs.renameSync(tmp, f);
    renamed = true;
    return t;
  } finally {
    if (!renamed) fs.rmSync(tmp, { force: true });
  }
}

let verified;
function tokenIdentity(dir) {
  const folder = fs.lstatSync(dir, { bigint: true });
  const file = fs.lstatSync(tokenFile(dir), { bigint: true });
  if (!folder.isDirectory() || !file.isFile()) throw new Error('Unsafe Offview token or folder.');
  const stamp = s => [s.dev, s.ino, s.birthtimeNs, s.ctimeNs, s.mtimeNs, s.size, s.uid, s.mode].join(':');
  return folder.ino && file.ino && folder.ctimeNs && file.ctimeNs ? stamp(folder) + '/' + stamp(file) : null;
}

export function readToken(dir = agentDir(), { win = IS_WIN, acl = WIN_ACL } = {}) {
  if (!win) return readTokenData(dir);
  const prior = verified;
  verified = undefined;
  const sid = acl.sid?.();
  const identity = tokenIdentity(dir);
  const hit = identity && sid && prior?.acl === acl && prior.dir === dir && prior.sid === sid && prior.identity === identity;
  if (!hit) {
    const check = p => {
      const result = acl.check(p);
      if (result.unchecked) throw uncheckedError(p, result.detail);
      return result.ok && (!sid || result.acl?.owner === sid);
    };
    if (!check(dir) || !check(tokenFile(dir))) throw new Error('Cannot verify the token and folder are owned by you with owner-only access. Stop the bridge and rerun offview install (node agent/offview.mjs install from the Offview folder).');
  }
  const token = readTokenData(dir);
  if (identity !== tokenIdentity(dir)) throw new Error('Offview token or folder changed during verification. Retry.');
  if (identity && sid) verified = { dir, acl, sid, identity };
  return token;
}

export function tokenIsCurrent(dir, token) {
  try { return token === readTokenData(dir); } catch { return false; }
}

function readTokenData(dir) {
  const file = tokenFile(dir);
  const st = fs.lstatSync(file);
  if (!st.isFile() || (!IS_WIN && (st.uid !== process.getuid() || (st.mode & 0o077) !== 0))) {
    throw new Error('Unsafe Offview token: ' + file + '. Ensure the token is a regular file owned by you with mode 0600, or remove it and rerun offview install (node agent/offview.mjs install from the Offview folder).');
  }
  const t = fs.readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(t)) throw new Error('The token file is damaged: ' + file + '. Remove it and rerun offview install (node agent/offview.mjs install from the Offview folder).');
  return t;
}

// True when the module at url is the script node was started with (symlinks and Windows paths included).
export function isMain(url) {
  if (!process.argv[1]) return false;
  try { return pathToFileURL(fs.realpathSync(process.argv[1])).href === url; } catch (e) { return false; }
}
