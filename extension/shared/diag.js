// Offview diagnostics: a capped local log for debugging real-world runs (errors, service-worker
// restarts, port reconnects, chunk writes, tab lifecycle, cleanup, viewer fps). Nothing leaves the
// computer; Settings > About exports it as one JSON file. Every entry passes sanitize() in the
// service worker, the only writer (its own IndexedDB `abxDiag`, capped at MAX_ENTRIES): no page content, no typed text, URLs cut to their origin.
(function (root) {
  const MAX_ENTRIES = 4000;
  const SOURCES = new Set(['sw', 'content', 'viewer', 'library', 'settings', 'popup', 'capture', 'page']);
  const TYPE_RE = /^[a-z][a-z0-9_.-]{0,47}$/;

  function originOf(u) {
    try { const x = new URL(u); return /^(https?|wss?):$/.test(x.protocol) ? x.origin : x.protocol.replace(/:$/, ''); } catch (e) { return ''; }
  }

  // Strings may come from error messages; keep code locations, drop anything that could be content.
  function cleanStr(s, max = 240) {
    let t = String(s == null ? '' : s);
    t = t.replace(/chrome-extension:\/\/[a-p]{32}(\/[^\s'")]*)?/g, (m, p) => p || '/');
    t = t.replace(/\b(?:https?|wss?|file|blob|data):[^\s'")]*/gi, (m) => (originOf(m) || m.split(':')[0]) + (/^https?|^wss?/i.test(m) ? '/…' : ''));
    t = t.replace(/"[^"\n]{1,400}"|'[^'\n]{1,400}'|`[^`\n]{1,400}`/g, '"…"');
    t = t.replace(/[^\s@]+@[^\s@]+\.[a-z]{2,}/gi, '[email]');
    t = t.replace(/\d[\d\s-]{6,}\d/g, '[digits]');
    return t.length > max ? t.slice(0, max) + '…' : t;
  }

  function cleanVal(v, depth) {
    if (v == null) return null;
    if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') return cleanStr(v);
    if (Array.isArray(v)) return depth > 0 ? v.slice(0, 12).map((x) => cleanVal(x, depth - 1)) : v.length;
    if (typeof v === 'object' && depth > 0) {
      const o = {};
      for (const k of Object.keys(v).slice(0, 24)) if (/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(k)) o[k] = cleanVal(v[k], depth - 1);
      return o;
    }
    return null;
  }

  // url/href/title/text/value/label fields are never kept as given: a URL becomes its origin, the rest are dropped.
  const DROP = new Set(['title', 'text', 'value', 'label', 'html', 'target', 'context', 'name', 'textContent', 'events', 'json',
    'omittedScenes', 'omittedDurationMs', 'timelineDurationMs']);
  const AGENT_VIDEO_TYPES = new Set(['export.done', 'export.failed', 'export.cancelled']);
  const isAgentVideoResult = (type, via) => AGENT_VIDEO_TYPES.has(type) && (via === 'agent-background' || via === 'agent-native');
  function sanitize(e, fallbackSrc) {
    if (!e || typeof e !== 'object') return null;
    const type = String(e.type || '');
    if (!TYPE_RE.test(type)) return null;
    const out = { t: Number(e.t) > 0 ? Math.round(Number(e.t)) : Date.now(), src: SOURCES.has(e.src) ? e.src : (fallbackSrc || 'page'), type };
    if (isAgentVideoResult(type, e.via)) {
      return Object.assign(out, root.ABX.agentVideoDiagnostic?.(e, e.via));
    }
    for (const k of Object.keys(e)) {
      if (k === 't' || k === 'src' || k === 'type' || DROP.has(k)) continue;
      if (!/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/.test(k)) continue;
      if (k === 'url' || k === 'href' || k === 'origin') { out.origin = originOf(e[k]); continue; }
      out[k] = cleanVal(e[k], 2);
    }
    return out;
  }

  // Ring buffer trimming: once the log holds more than max + slack entries, the oldest down to max go.
  function trimCount(count, max = MAX_ENTRIES, slack = 200) {
    return count > max + slack ? count - max : 0;
  }

  // Page-side helper (extension pages and content scripts): collects entries and hands them to `send`.
  function createClient(src, send, { flushMs = 2000, max = 200 } = {}) {
    let pending = [];
    let timer = null;
    const flush = () => {
      timer = null;
      if (!pending.length) return;
      const batch = pending; pending = [];
      try { const r = send(batch); if (r && r.catch) return r.catch(() => {}); } catch (e) { /* extension reloaded */ }
    };
    const log = (type, data) => {
      if (pending.length >= max) pending.shift();
      pending.push(Object.assign({ t: Date.now(), src, type }, data || {}));
      if (!timer) timer = setTimeout(flush, flushMs);
    };
    return { log, flush, get pending() { return pending.length; } };
  }

  // Error hooks for a window. `own(filename)` decides whether an error belongs to Offview code.
  function hookErrors(target, log, own) {
    const onErr = (ev) => {
      if (own && !own(ev.filename || '')) return;
      log('error', { message: ev.message, file: ev.filename, line: ev.lineno, col: ev.colno });
    };
    const onRej = (ev) => {
      const r = ev.reason;
      log('unhandledrejection', { message: (r && (r.message || r.name)) || String(r), stack: r && r.stack ? String(r.stack).split('\n').slice(0, 4).join(' | ') : '' });
    };
    target.addEventListener('error', onErr);
    target.addEventListener('unhandledrejection', onRej);
    return () => { target.removeEventListener('error', onErr); target.removeEventListener('unhandledrejection', onRej); };
  }

  root.ABX = root.ABX || {};
  root.ABX.diag = { DB: 'abxDiag', MAX_ENTRIES, sanitize, isAgentVideoResult, trimCount, originOf, cleanStr, createClient, hookErrors };
})(typeof globalThis !== 'undefined' ? globalThis : self);
