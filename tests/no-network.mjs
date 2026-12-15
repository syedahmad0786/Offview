// Loaded into every unit-test process (package.json: node --import ./tests/no-network.mjs --test). Any attempt to
// resolve a name or open a connection to a host other than this computer is refused and recorded, and the test
// process then exits non-zero. Unix sockets, named pipes and loopback addresses (the agent bridge tests) stay open.
import net from 'node:net';
import dns from 'node:dns';

const attempts = [];
const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\]|::ffff:127(\.\d{1,3}){3}|0\.0\.0\.0)$/i;
const local = (host) => host == null || host === '' || LOOPBACK.test(String(host));
const refuse = (what, host) => {
  attempts.push({ what, host: String(host) });
  const e = new Error('Blocked network access in unit tests: ' + what + ' ' + host);
  e.code = 'EABXNONETWORK';
  return e;
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const a = args[0];
  const o = Array.isArray(a) ? a[0] : a;
  if (o && typeof o === 'object' && o.path == null && !local(o.host)) {
    const e = refuse('connect', o.host);
    process.nextTick(() => this.destroy(e));
    return this;
  }
  if (typeof o === 'number' && typeof args[1] === 'string' && !local(args[1])) {
    const e = refuse('connect', args[1]);
    process.nextTick(() => this.destroy(e));
    return this;
  }
  return connect.apply(this, args);
};

const lookup = dns.lookup;
dns.lookup = function (host, ...rest) {
  if (!local(host)) {
    const cb = rest.find((x) => typeof x === 'function');
    const e = refuse('dns', host);
    if (cb) process.nextTick(() => cb(e));
    return {};
  }
  return lookup.call(this, host, ...rest);
};
const plookup = dns.promises.lookup;
dns.promises.lookup = function (host, ...rest) {
  if (!local(host)) return Promise.reject(refuse('dns', host));
  return plookup.call(this, host, ...rest);
};
for (const name of ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveTxt', 'resolveCname', 'resolveSrv', 'resolveMx', 'resolveNs']) {
  if (typeof dns[name] === 'function') dns[name] = (host, ...rest) => { const cb = rest.find((x) => typeof x === 'function'); const e = refuse('dns', host); if (cb) process.nextTick(() => cb(e)); };
  if (typeof dns.promises[name] === 'function') dns.promises[name] = (host) => Promise.reject(refuse('dns', host));
}

if (typeof globalThis.fetch === 'function') {
  const realFetch = globalThis.fetch;
  globalThis.fetch = function (input, init) {
    let host = '';
    try { host = new URL(typeof input === 'string' || input instanceof URL ? input : input.url).hostname; } catch (e) { /* relative or invalid */ }
    if (host && !local(host)) return Promise.reject(refuse('fetch', host));
    return realFetch.call(this, input, init);
  };
}

// A test that checks the guard itself takes back the attempts it made on purpose.
globalThis.__abxNetwork = { attempts, take: () => attempts.splice(0) };

process.on('exit', () => {
  if (!attempts.length) return;
  process.stderr.write('\nUnit tests tried to reach the network (blocked):\n' + attempts.map((a) => '  ' + a.what + ' ' + a.host).join('\n') + '\n');
  process.exitCode = 1;
});
