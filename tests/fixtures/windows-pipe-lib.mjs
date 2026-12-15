// Shared by the Windows native smoke (elevated administrator) and its standard-user process (unelevated): real
// named pipes, real opens, and files to hand results between the two accounts.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { powershellPath } from '../../agent/winacl.mjs';
import { nativeDecoder } from '../../agent/wire.mjs';

export const q = (value) => "'" + String(value).replaceAll("'", "''") + "'";
export const ACCESS_DENIED = '0x80070005'; // HRESULT of ERROR_ACCESS_DENIED

// PowerShell through the job's shell, without blocking this process (it serves the pipes being opened).
export function shellRunner(shell) {
  const run = (program, args, options = {}) => new Promise((resolve, reject) => {
    const child = execFile(program === powershellPath() ? shell : program, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000, ...options },
      (error, stdout, stderr) => (error ? reject(Object.assign(error, { stderr })) : resolve(stdout)));
    child.stdin?.end();
  });
  const ps = (script, options) => run(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], options);
  return { run, ps };
}

// Try to open a pipe as a client for reading only, which Windows' default pipe access list grants Everyone.
// server '.' is a local open; '127.0.0.1' or 'localhost' goes through the SMB redirector (a network logon).
// -> { opened, hresult, type, message }
export async function openPipe(ps, name, { server = '.', rights = 'ReadData' } = {}) {
  const out = (await ps("$c = New-Object System.IO.Pipes.NamedPipeClientStream(" + q(server) + ', ' + q(name.replace(/^\\\\\.\\pipe\\/, '')) +
    ', [System.IO.Pipes.PipeAccessRights]' + q(rights) + ', [System.IO.Pipes.PipeOptions]::None, ' +
    '[System.Security.Principal.TokenImpersonationLevel]::Identification, [System.IO.HandleInheritability]::None); ' +
    "try { $c.Connect(5000); 'OPENED' } catch { $e = $_.Exception; while ($e.InnerException) { $e = $e.InnerException }; " +
    "'ERROR|' + ('0x{0:X8}' -f $e.HResult) + '|' + $e.GetType().FullName + '|' + ($e.Message -replace '\\s+', ' ') } finally { $c.Dispose() }")).trim();
  if (out === 'OPENED') return { opened: true, raw: out };
  const [, hresult, type, ...message] = out.split('|');
  return { opened: false, hresult, type, message: message.join('|'), raw: out };
}
export const denied = (result) => result.opened === false && result.hresult === ACCESS_DENIED && result.type === 'System.UnauthorizedAccessException';

// A pipe server as Node makes one: no descriptor of its own, so Windows' default access list.
export function plainServer(name, onSocket = () => {}) {
  const sockets = new Set();
  const state = { name, connections: 0 };
  const server = net.createServer((socket) => {
    state.connections++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    onSocket(socket);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(name, () => resolve(Object.assign(state, {
      close: () => new Promise((done) => { for (const socket of sockets) socket.destroy(); server.close(() => done()); }),
    })));
  });
}

// n clients connected at the same time; each must be greeted with the host's challenge line.
export async function simultaneousChallenges(name, n) {
  const sockets = [];
  try {
    const greetings = await Promise.all(Array.from({ length: n }, () => new Promise((resolve, reject) => {
      const socket = net.connect(name);
      sockets.push(socket);
      let text = '';
      const timer = setTimeout(() => reject(new Error('no challenge within 15 s')), 15_000);
      socket.on('error', reject);
      socket.setEncoding('utf8').on('data', (chunk) => {
        text += chunk;
        if (text.includes('\n')) { clearTimeout(timer); resolve(JSON.parse(text.slice(0, text.indexOf('\n')))); }
      });
    })));
    return greetings;
  } finally {
    for (const socket of sockets) socket.destroy();
  }
}

// Native-messaging frames from a host's stdout, taken one at a time; a timeout loses nothing.
export function frameReader(stdout) {
  const decoder = nativeDecoder();
  const queue = [];
  let ended = false;
  stdout.on('data', (chunk) => { queue.push(...decoder.push(chunk)); });
  stdout.on('end', () => { ended = true; });
  return {
    async take(ms = 30_000) {
      const until = Date.now() + ms;
      while (!queue.length && !ended && Date.now() < until) await delay(50);
      return queue.shift() ?? null;
    },
  };
}

export async function waitForFile(file, ms, { orFile } = {}) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    for (const candidate of [file, orFile]) {
      if (candidate && fs.existsSync(candidate)) {
        await delay(100); // written in one call; let it land
        return { file: candidate, data: JSON.parse(fs.readFileSync(candidate, 'utf8')) };
      }
    }
    await delay(200);
  }
  return null;
}
export const writeJson = (file, data) => { fs.writeFileSync(file + '.tmp', JSON.stringify(data, null, 1)); fs.renameSync(file + '.tmp', file); };
