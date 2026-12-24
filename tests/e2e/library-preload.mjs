// Loaded into Offview's own processes by tests/e2e/agent-library.mjs (NODE_OPTIONS=--import). It does two things
// the product has no switch for:
//   OFFVIEW_TEST_HALT="<fs function>:<before|after>:<pattern>[#n]" with OFFVIEW_TEST_HALT_ONCE=<marker file>
//       ends the process with SIGKILL at the nth matching file operation, once, while the marker file exists;
//   OFFVIEW_TEST_FORBIDDEN=<path part> with OFFVIEW_TEST_FSLOG=<file>
//       writes down every file operation whose path contains that part (a folder Offview must never touch);
//   OFFVIEW_TEST_TAKEN_ONCE=<marker file>
//       makes the next recording ID this process reserves one that is already taken, once.
//   OFFVIEW_TEST_REFUSE_CLEAR=<marker file>, OFFVIEW_TEST_REFUSE_TIMES=<n>
//       in a keeper: the agent browser refuses to remove a recording's folder n times, as it does when one of its
//       files is still finishing a write.
//   OFFVIEW_TEST_STALL_IMPORT=<marker file>
//       in the library controller: the library browser writes an incoming recording's video rows and then never
//       gets to its session row; two and a half seconds later the controller, and with it that browser, is ended.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const {
  OFFVIEW_TEST_HALT: halt, OFFVIEW_TEST_HALT_ONCE: marker, OFFVIEW_TEST_FORBIDDEN: forbidden, OFFVIEW_TEST_FSLOG: log,
  OFFVIEW_TEST_TAKEN_ONCE: taken, OFFVIEW_TEST_STALL_IMPORT: stall, OFFVIEW_TEST_REFUSE_CLEAR: refuse, OFFVIEW_TEST_REFUSE_TIMES: times,
} = process.env;
const exists = fs.existsSync, remove = fs.rmSync, append = fs.appendFileSync;
const unlink = fs.unlinkSync;
const took = () => { try { unlink(taken); return true; } catch { return false; } };
const [fn, when, ...rest] = (halt || '').split(':');
const [source, nth = '1'] = rest.join(':').split('#');
const pattern = halt ? new RegExp(source, 'm') : null;
let seen = 0;

function stopHere() {
  if (!marker || !exists(marker)) return;
  remove(marker, { force: true });
  process.kill(process.pid, 'SIGKILL');
}
const names = ['openSync', 'readFileSync', 'readdirSync', 'statSync', 'lstatSync', 'renameSync', 'copyFileSync', 'cpSync', 'rmSync',
  'writeFileSync', 'existsSync', 'mkdirSync', 'appendFileSync', 'unlinkSync', 'rmdirSync', 'realpathSync', 'opendirSync'];
for (const name of names) {
  const original = fs[name];
  fs[name] = function (...args) {
    const text = args.slice(0, 2).filter(a => typeof a === 'string').join('\n');
    if (forbidden && log && text.includes(forbidden)) append(log, JSON.stringify({ pid: process.pid, name, path: text }) + '\n');
    // another browser of this account "already has" the recording ID this process is about to reserve
    // Two starts at once both come here: removing the marker is what decides, and only one of them can remove it.
    if (taken && name === 'openSync' && /library[\\/]ids[\\/]/.test(text) && took()) {
      fs.closeSync(original.call(this, args[0], 'w', 0o600));
    }
    const hit = pattern && name === fn && pattern.test(text) && marker && exists(marker) && ++seen === Number(nth);
    if (hit && when === 'before') stopHere();
    const result = original.apply(this, args);
    if (hit && when === 'after') stopHere();
    return result;
  };
  Object.assign(fs[name], original);
}
syncBuiltinESMExports();

if (refuse) {
  const { DebugPipe } = await import('../../agent/relay.mjs');
  const send = DebugPipe.prototype.send;
  const refusing = `(() => {
    if (globalThis.refusals !== undefined) return;
    globalThis.refusals = ${Number(times) || 1};
    const real = FileSystemDirectoryHandle.prototype.removeEntry;
    FileSystemDirectoryHandle.prototype.removeEntry = function (name, options) {
      if (options?.recursive && /^r-/.test(name) && globalThis.refusals-- > 0) return Promise.reject(new DOMException('The object can not be modified in this way.', 'InvalidModificationError'));
      return real.apply(this, arguments);
    };
  })(); `;
  DebugPipe.prototype.send = function (method, params, ...rest) {
    if (method === 'Runtime.evaluate' && params?.expression?.includes('ABX.handover.clear(') && exists(refuse)) {
      params = { ...params, expression: refusing + params.expression };
    }
    return send.call(this, method, params, ...rest);
  };
}
if (stall) {
  const { DebugPipe } = await import('../../agent/relay.mjs');
  const send = DebugPipe.prototype.send;
  // every use of the stalled transaction does nothing and it never completes
  const stalled = `(() => {
    const sink = new Proxy(function () {}, { get: (t, k) => (k === 'then' ? undefined : sink), apply: () => sink, set: () => true });
    const real = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (stores, mode) {
      const names = [].concat(stores);
      return mode === 'readwrite' && names.includes('sessions') && names.includes('chunks2') ? sink : real.apply(this, arguments);
    };
  })(); `;
  DebugPipe.prototype.send = function (method, params, ...rest) {
    if (method === 'Runtime.evaluate' && /ABX\.handover\.accept(?:ing)?\(/.test(params?.expression || '') && exists(stall)) {
      remove(stall, { force: true });
      params = { ...params, expression: stalled + params.expression };
      setTimeout(() => process.kill(process.pid, 'SIGKILL'), 2500);
    }
    return send.call(this, method, params, ...rest);
  };
}
