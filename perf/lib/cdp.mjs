// Minimal Chrome DevTools Protocol client over the browser websocket (flattened sessions).
// Used instead of Playwright's page API because Playwright forces every attached tab to
// document.visibilityState === 'visible', which disables the background-tab behaviour
// (timer throttling, hidden rendering) that real agent tabs live under.
export class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Set();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    this.ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, method } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg);
      }
    };
    await new Promise((resolve, reject) => { this.ws.onopen = resolve; this.ws.onerror = reject; });
    this.ws.onclose = () => { for (const p of this.pending.values()) p.reject(new Error('CDP socket closed')); this.pending.clear(); };
    return this;
  }
  send(method, params = {}, sessionId, timeoutMs = 60000) {
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method}: timeout after ${timeoutMs} ms`)); }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify(msg));
    });
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  waitFor(pred, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const off = this.on((m) => { if (pred(m)) { off(); clearTimeout(t); resolve(m); } });
      const t = setTimeout(() => { off(); reject(new Error('waitFor timeout')); }, timeoutMs);
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

// A session attached to one target (page, service worker).
export class Session {
  constructor(cdp, sessionId, targetId) { this.cdp = cdp; this.sessionId = sessionId; this.targetId = targetId; }
  send(method, params, timeoutMs) { return this.cdp.send(method, params, this.sessionId, timeoutMs); }
  async eval(fnOrExpr, arg, timeoutMs = 60000) {
    const expression = typeof fnOrExpr === 'function' ? `(${fnOrExpr})(${JSON.stringify(arg ?? null)})` : fnOrExpr;
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('eval: ' + ((d.exception && (d.exception.description || d.exception.value)) || d.text));
    }
    return r.result.value;
  }
}

export async function attach(cdp, targetId) {
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  return new Session(cdp, sessionId, targetId);
}
