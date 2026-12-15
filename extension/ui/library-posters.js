// Poster frames for the Library cards: painted lazily, one recording at a time, in a hidden frame
// (ui/poster-frame.html) that is removed when there is nothing left to paint. A card asks for its poster when it
// scrolls near the viewport and for its hover frames on the first hover. Pictures are kept in this page's memory
// only (object URLs of small JPEGs); a reload, a new revision of the recording or a delete paints them again.
import { posterKey } from '../core/library-card.js';

const FRAME_URL = new URL('./poster-frame.html', import.meta.url).href;
const PAINT_MS = 45000;      // one recording's pictures, all moments included
const IDLE_MS = 4000;        // the frame goes away this long after the queue empties
const RECYCLE_AFTER = 8;     // a fresh frame after this many recordings gives replay memory back
const SCRUB_KEEP = 12;       // recordings whose hover frames stay in memory
const SEAL_RETRY_MS = 5000;  // a recording still being sealed or trimmed is asked again after this,
const SEAL_RETRIES = 6;      // doubling each time (5 s ... 160 s); after that it stays without a poster
const RETRY = new Set(['not sealed', 'trim pending', 'changed']);

export function createPosters({ enabled = true, onUpdate = () => {} } = {}) {
  const entries = new Map();   // key -> { id, poster, frames, state, scrub }
  const queue = [];            // { key, kind }
  const scrubOrder = [];
  let frame = null, ready = null, painted = 0, running = false, idle = null;
  let gen = 0, current = null; // settings generation; the paint in flight
  const visible = new Set();

  const entry = (s) => {
    const key = posterKey(s);
    let e = entries.get(key);
    if (!e) { e = { key, id: s.id, poster: null, frames: null, state: 'idle', scrub: 'idle' }; entries.set(key, e); }
    return e;
  };

  const io = enabled && typeof IntersectionObserver === 'function' ? new IntersectionObserver((records) => {
    for (const r of records) {
      const key = r.target.dataset.posterKey;
      if (!key) continue;
      if (r.isIntersecting) { visible.add(key); want(key, 'poster'); } else visible.delete(key);
    }
  }, { rootMargin: '240px 0px' }) : null;

  function dropFrame() {
    clearTimeout(idle);
    frame?.remove();
    frame = ready = null;
    painted = 0;
  }
  function openFrame() {
    if (ready) return ready;
    const f = frame = document.createElement('iframe');
    f.className = 'lb-poster-frame';
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.inert = true;
    f.title = 'Poster painter';
    f.style.cssText = 'position:fixed;left:0;top:0;width:320px;height:180px;border:0;opacity:0;pointer-events:none;z-index:-1';
    ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('The poster painter did not start.')), 15000);
      f.addEventListener('load', () => {
        const api = f.contentWindow && f.contentWindow.abxPosters;
        if (api) { clearTimeout(t); resolve(api); return; }
        f.contentWindow.addEventListener('abx-posters-ready', () => { clearTimeout(t); resolve(f.contentWindow.abxPosters); }, { once: true });
      }, { once: true });
    });
    f.src = FRAME_URL;
    document.body.appendChild(f);
    return ready;
  }

  function want(key, kind) {
    const e = entries.get(key);
    if (!e) return;
    if (kind === 'poster' && e.state !== 'idle') return;
    if (kind === 'scrub' && (e.scrub !== 'idle' || e.state === 'none')) return;
    if (kind === 'poster') e.state = 'queued'; else e.scrub = 'queued';
    // hover frames go first: the person is looking at that card now
    if (kind === 'scrub') queue.unshift({ key, kind }); else queue.push({ key, kind });
    pump();
  }

  const urlOf = (buf) => (buf ? URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' })) : null);

  async function pump() {
    if (running) return;
    running = true;
    clearTimeout(idle);
    try {
      while (queue.length) {
        // a poster for a card that scrolled away waits until it is near the viewport again
        const i = queue.findIndex((q) => q.kind === 'scrub' || visible.has(q.key));
        if (i < 0) { for (const q of queue.splice(0)) { const e = entries.get(q.key); if (e && e.state === 'queued') e.state = 'idle'; } break; }
        const { key, kind } = queue.splice(i, 1)[0];
        const e = entries.get(key);
        if (!e) continue;
        if (kind === 'poster') e.state = 'painting'; else e.scrub = 'painting';
        let result = null;
        const g = gen;
        try {
          if (painted >= RECYCLE_AFTER) dropFrame();
          const api = await openFrame();
          const ctl = current = new AbortController();
          const t = setTimeout(() => ctl.abort(Object.assign(new Error('timeout'), { name: 'TimeoutError' })), PAINT_MS);
          try { result = await api.paint(e.id, kind, ctl.signal); } finally { clearTimeout(t); current = null; }
          painted++;
        } catch (err) {
          result = null;
          dropFrame();
        }
        // painted under privacy settings that have changed since: thrown away, never shown
        if (g !== gen || !entries.has(key) || entries.get(key) !== e) continue;
        const frames = (result && Array.isArray(result.frames)) ? result.frames : [];
        if (!frames.length && RETRY.has(result?.skipped)) {
          // not drawable yet, not never: wait for the seal, then ask again while the card is near the viewport
          if (kind === 'poster') {
            e.retries = (e.retries || 0) + 1;
            e.state = e.retries > SEAL_RETRIES ? 'none' : 'waiting';
            if (e.state === 'waiting') setTimeout(() => { if (entries.get(key) === e && e.state === 'waiting') { e.state = 'idle'; if (visible.has(key)) want(key, 'poster'); } }, SEAL_RETRY_MS * 2 ** (e.retries - 1));
          } else e.scrub = 'idle';
          onUpdate(e, kind);
          continue;
        }
        if (kind === 'poster') {
          e.poster = urlOf(frames[0]);
          e.state = e.poster ? 'ready' : 'none';
        } else {
          e.frames = frames.map(urlOf);
          e.scrub = e.frames.some(Boolean) ? 'ready' : 'none';
          if (e.scrub === 'ready') {
            scrubOrder.push(key);
            while (scrubOrder.length > SCRUB_KEEP) forgetFrames(scrubOrder.shift());
          }
        }
        onUpdate(e, kind);
        await new Promise((r) => setTimeout(r, 30));
      }
    } finally {
      running = false;
      idle = setTimeout(dropFrame, IDLE_MS);
    }
  }

  function forgetFrames(key) {
    const e = entries.get(key);
    if (!e || !e.frames) return;
    for (const u of e.frames) if (u) URL.revokeObjectURL(u);
    e.frames = null;
    e.scrub = 'idle';
  }

  return {
    enabled: !!io,
    // the entry for a session record; creates it so cards can render its state at once
    get(s) { return entry(s); },
    peek(key) { return entries.get(key) || null; },
    // after each render: watch the cards that still need a poster
    observe(root) {
      if (!io) return;
      io.disconnect();
      visible.clear();
      for (const el of root.querySelectorAll('.sc[data-poster-key]')) {
        const e = entries.get(el.dataset.posterKey);
        if (e && e.state === 'idle') io.observe(el);
        else if (e && (e.state === 'queued' || e.state === 'painting' || e.state === 'waiting')) io.observe(el);
      }
    },
    hover(key) { if (io) want(key, 'scrub'); },
    // privacy settings changed (private sites, blur terms, ...): every picture made under the old ones is given
    // back and the paint in flight is cancelled; cards paint again under the new settings
    reset() {
      gen++;
      current?.abort(Object.assign(new Error('settings changed'), { name: 'AbortError' }));
      queue.length = 0;
      scrubOrder.length = 0;
      for (const e of entries.values()) {
        if (e.poster) URL.revokeObjectURL(e.poster);
        for (const u of e.frames || []) if (u) URL.revokeObjectURL(u);
        e.poster = null; e.frames = null; e.state = 'idle'; e.scrub = 'idle'; e.retries = 0;
      }
    },
    // sessions that no longer exist (deleted) or changed revision give their pictures back
    keep(sessions) {
      const live = new Set(sessions.map(posterKey));
      for (const [key, e] of entries) {
        if (live.has(key)) continue;
        if (e.poster) URL.revokeObjectURL(e.poster);
        for (const u of e.frames || []) if (u) URL.revokeObjectURL(u);
        entries.delete(key);
      }
    },
  };
}
