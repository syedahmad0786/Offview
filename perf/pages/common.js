// Shared helpers for the perf pages.
(function () {
  const qs = new URLSearchParams(location.search);
  const seed = Number(qs.get('seed')) || 1;
  // Live updates arrive like a push channel (long-poll), so they keep flowing in background tabs
  // the way a webmail client's do; timers alone would be throttled to 1/s there.
  function push(ms, fn) {
    let stopped = false;
    async function loop() {
      while (!stopped) {
        try { await fetch('/_/push?ms=' + ms, { cache: 'no-store' }); } catch (e) { await new Promise((r) => setTimeout(r, 1000)); }
        try { fn(); } catch (e) { console.error(e); }
      }
    }
    loop();
    return () => { stopped = true; };
  }
  function el(tag, attrs, children) {
    const n = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'html') n.innerHTML = attrs[k];
      else n.setAttribute(k, attrs[k]);
    }
    if (children) for (const c of children) if (c) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    return n;
  }
  function ago(ms) {
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    return Math.floor(s / 3600) + ' h ago';
  }
  const ICON = {
    star: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 2l3 7h7l-5.5 4.5 2 7.5-6.5-4.5-6.5 4.5 2-7.5L2 9h7z" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
    clip: '<svg viewBox="0 0 24 24" width="16" height="16"><path d="M21 12l-9 9a5 5 0 01-7-7l9-9a3 3 0 014 4l-9 9a1 1 0 01-2-2l8-8" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
    heart: '<svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 21s-8-5-8-11a5 5 0 019-3 5 5 0 019 3c0 6-8 11-8 11z" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
  };
  window.PerfKit = { seed, fake: FakeData.make(seed), push, el, ago, ICON, base: window.PERF_BASE || '/' };
})();
