// Diagnostics for extension pages: errors and unhandled rejections from Offview code, plus whatever
// the page logs (viewer fps, exports). Entries go to the service worker, which sanitizes and stores them.
import '../shared/diag.js';

const noop = { log() {}, flush() {} };

export function installDiag(src) {
  const D = globalThis.ABX && globalThis.ABX.diag;
  const ext = !!(globalThis.chrome && chrome.runtime && chrome.runtime.id);
  if (!D || !ext) return noop;
  const client = D.createClient(src, (entries) => chrome.runtime.sendMessage({ cmd: 'diag.log', src, entries }));
  D.hookErrors(window, client.log, (f) => !f || f.startsWith(location.origin));
  addEventListener('pagehide', () => client.flush());
  return client;
}
