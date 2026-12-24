// A simulated Windows helper for the window-video suites, run inside the extension's service worker. It follows the
// real one's contract (one window matched by bounds, frames while it is not minimized, a gap while it is, an end
// when it closes) from the browser's own window state. A test sets what each window shows with { paint }, and with
// { hold: { [windowId]: { covered, painting, quiet } } } covers a window (its picture freezes unless painting),
// or sends nothing while the picture is unchanged (quiet). No real pixels.
export function helperFixture() {
  const log = [], events = [], frames = {}, paint = {}, hold = {}, streams = new Map(), listeners = new Set();
  const emit = m => { for (const fn of listeners) fn(m); };
  chrome.tabs.onActivated.addListener(e => events.push({ tab: e.tabId, windowId: e.windowId }));
  chrome.windows.onFocusChanged.addListener(id => { if (id !== chrome.windows.WINDOW_ID_NONE) events.push({ focus: id }); });
  async function matches(target) {
    const open = await chrome.windows.getAll({ windowTypes: ['normal'] });
    if (!target.bounds) return open;
    return open.filter(w => w.state !== 'minimized' && ['left', 'top', 'width', 'height'].every(k => w[k] === target.bounds[k]));
  }
  async function tick(id) {
    const s = streams.get(id);
    if (!s || s.busy) return;
    s.busy = true;
    try {
      const reply = fields => emit({ type: 'screen', v: 1, id, ...fields });
      const win = await chrome.windows.get(s.windowId).catch(() => null);
      if (!streams.has(id)) return;
      const now = Math.max(Date.now(), s.last + 1);
      s.last = now;
      if (!win) {
        streams.delete(id);
        clearInterval(s.timer);
        reply({ op: 'ended', reason: 'closed', endedAt: now });
      } else if (win.state === 'minimized') {
        if (!s.gap) reply({ op: 'gap', reason: 'minimized', startedAt: now });
        s.gap = true;
      } else {
        if (s.gap) reply({ op: 'resumed', startedAt: now });
        s.gap = false;
        const h = hold[s.windowId] || {};
        if (s.facts && !!h.covered !== s.covered) reply({ op: 'cover', covered: s.covered = !!h.covered, at: now });
        if (h.quiet) return;
        // a browser stops painting a covered window: the picture stays, and only a spinner-sized change arrives,
        // which the real helper sends at most twice a second
        const frozen = s.covered && !h.painting && !!s.shown;
        if (frozen && now - s.sentAt < 500) return;
        const name = frozen ? s.shown : paint[s.windowId] || 'green';
        const changed = name === s.shown ? 24 : 57600;
        s.shown = name;
        s.sentAt = now;
        reply({ op: 'frame', seq: s.seq++, ts: now, key: true, codec: 'avc1.42001f', w: 320, h: 180, part: 0, parts: 1, changed, data: frames[name] });
      }
    } finally { s.busy = false; }
  }
  chrome.runtime.onMessage.addListener((m, sender, reply) => {
    if (!m.fixture) return;
    if (m.frames) Object.assign(frames, m.frames);
    if (m.paint) Object.assign(paint, m.paint);
    if (m.hold) Object.assign(hold, m.hold);
    if (m.clear) events.length = 0;
    reply({ log, events, streams: [...streams.values()].map(s => s.windowId).sort() });
  });
  chrome.runtime.connectNative = () => ({
    onDisconnect: { addListener() {} },
    onMessage: { addListener(fn) { listeners.add(fn); }, removeListener(fn) { listeners.delete(fn); } },
    disconnect() { listeners.clear(); },
    postMessage(m) {
      if (m.type === 'hello') queueMicrotask(() => emit({ type: 'hello', listening: true, v: 1, screenAvailable: true }));
      if (m.type !== 'screen') return;
      log.push(m);
      const reply = fields => emit({ type: 'screen', v: 1, id: m.id, ...fields });
      if (m.op === 'start') {
        matches(m.target).then(found => {
          if (found.length === 1 && hold[found[0].id]?.widgets === 3 && m.target.proof !== 'b'.repeat(32)) {
            return reply({ op: 'ended', reason: 'unavailable', code: 'ambiguous', endedAt: Date.now() });
          }
          if (found.length !== 1 || !frames.green) return reply({ op: 'ended', reason: 'unavailable', endedAt: Date.now() });
          const s = { windowId: found[0].id, seq: 0, last: 0, gap: false, facts: m.cover === true, covered: false };
          streams.set(m.id, s);
          reply({ op: 'started', surface: 'window', hwnd: String(s.windowId), app: 'Aside' });
          s.timer = setInterval(() => tick(m.id), 120);
          tick(m.id);
        });
      } else if (m.op === 'stop') {
        clearInterval(streams.get(m.id)?.timer);
        streams.delete(m.id);
        reply({ op: 'ended', endedAt: m.endedAt, reason: 'stopped' });
      }
    },
  });
}
