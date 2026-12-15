// Screen-space overlay for one tile: cursor (+ trail), click ripples, step bubble, typing pill.
// Everything is drawn in tile pixels so sizes stay constant whatever the page scale or camera zoom.
const CURSOR_SVG = '<svg viewBox="0 0 24 36" width="24" height="36" aria-hidden="true"><path d="M3 2.5 L3 27 L9.4 21.2 L13.6 30.6 L17.6 28.9 L13.5 19.7 L21.8 19.7 Z" fill="#1F1D1A" stroke="#FFFFFF" stroke-width="2" stroke-linejoin="round"/></svg>';
const TRAIL = 7;

// The drawn cursor's box (the SVG is 24x36, drawn at -3u,-2.5u from the hotspot).
export function cursorRect(c, u = 1) { return { x: c.x - 3 * u, y: c.y - 2.5 * u, w: 24 * u, h: 36 * u }; }

const hits = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

// Step bubble position (tile px): above-right of the action, then above-left, below-right, below-left,
// right and left of the target; the first spot inside the frame that covers neither the click target, the
// cursor nor the typing pill wins. If none is clear, the in-frame spot overlapping them least.
// busy(rect) -> 0..1, how much page content (text, controls) lies under a spot; it breaks ties so the
// bubble prefers empty page over a neighbouring label. prefer: the slot chosen when this bubble appeared.
export function placeBubble(at, size, frame, avoid = [], u = 1, busy = null, prefer = null) {
  const pad = 10 * u, gap = 8 * u, bw = size.w, bh = size.h;
  const t = avoid[0] || { x: at.x - 2, y: at.y - 2, w: 4, h: 4 };
  const ux0 = Math.min(at.x, t.x), uy0 = Math.min(at.y, t.y);
  const ux1 = Math.max(at.x + 22 * u, t.x + t.w), uy1 = Math.max(at.y + 34 * u, t.y + t.h);
  const above = uy0 - gap - bh, below = uy1 + gap;
  const cands = [
    { x: at.x + 12 * u, y: above }, { x: at.x - 12 * u - bw, y: above },
    { x: at.x + 12 * u, y: below }, { x: at.x - 12 * u - bw, y: below },
    { x: ux1 + gap, y: at.y - bh / 2 }, { x: ux0 - gap - bw, y: at.y - bh / 2 },
  ];
  const spot = (c) => {
    const r = { x: Math.max(pad, Math.min(frame.w - pad - bw, c.x)), y: Math.max(pad, Math.min(frame.h - pad - bh, c.y)), w: bw, h: bh };
    let overlap = 0;
    for (const a of avoid) if (hits(r, a)) overlap += (Math.min(r.x + bw, a.x + a.w) - Math.max(r.x, a.x)) * (Math.min(r.y + bh, a.y + a.h) - Math.max(r.y, a.y));
    return { r, overlap, moved: Math.abs(r.x - c.x) + Math.abs(r.y - c.y) };
  };
  if (prefer != null && cands[prefer]) { const p = spot(cands[prefer]); if (!p.overlap) return { x: p.r.x, y: p.r.y, slot: prefer }; }
  let best = null, bestCost = Infinity;
  for (let i = 0; i < cands.length; i++) {
    const { r, overlap, moved } = spot(cands[i]);
    const content = busy && !overlap ? busy(r) : 0;
    // earlier slots win ties: the order is the design preference
    const cost = overlap * 10 + moved * 4 + content * bw * bh * 0.5 + i * 0.5 * bh;
    if (cost < bestCost) { bestCost = cost; best = { x: r.x, y: r.y, slot: i }; }
    if (!busy && !overlap && moved < 0.5) return best;
  }
  return best;
}

export class Overlay {
  constructor(host) {
    this.el = document.createElement('div');
    this.el.className = 'ovl';
    this.el.innerHTML = `<div class="ovl-trail"></div><div class="ovl-rings"></div><div class="ovl-typing" hidden><span class="tp-text"></span><span class="tp-caret"></span></div><div class="ovl-bubble" hidden><i></i><span></span></div><div class="ovl-cursor" hidden>${CURSOR_SVG}</div>`;
    host.appendChild(this.el);
    this.cursor = this.el.querySelector('.ovl-cursor');
    this.bubble = this.el.querySelector('.ovl-bubble');
    this.bubbleText = this.bubble.querySelector('span');
    this.typing = this.el.querySelector('.ovl-typing');
    this.typingText = this.typing.querySelector('.tp-text');
    this.rings = this.el.querySelector('.ovl-rings');
    this.trailEl = this.el.querySelector('.ovl-trail');
    this.trailDots = [];
    for (let i = 0; i < TRAIL; i++) { const d = document.createElement('i'); this.trailEl.appendChild(d); this.trailDots.push(d); }
    this.ringEls = [];
    this.trail = [];
    this.lastTrailAt = 0;
    this.bubbleKey = null;
    this.typingKey = null;
  }

  ring(i) {
    while (this.ringEls.length <= i) {
      const r = document.createElement('div');
      r.className = 'ovl-ring';
      r.innerHTML = '<b></b><s></s>';
      this.rings.appendChild(r);
      this.ringEls.push(r);
    }
    return this.ringEls[i];
  }

  // st: { cursor: {x,y}|null, unit, trail: bool, ripples: [{x,y,u}], bubble: {x,y,html,alpha,key}|null,
  //       typing: {x,y,w,h,text,key}|null, bounds: {w,h}, reduced: bool, now }
  render(st) {
    const u = st.unit || 1;
    this.el.style.setProperty('--u', u);
    const W = st.bounds.w, H = st.bounds.h;
    if (st.cursor) {
      this.cursor.hidden = false;
      this.cursor.style.transform = `translate(${st.cursor.x - 3 * u}px, ${st.cursor.y - 2.5 * u}px) scale(${u})`;
      if (st.trail && !st.reduced) {
        if (st.now - this.lastTrailAt > 22) {
          this.trail.unshift({ x: st.cursor.x, y: st.cursor.y });
          if (this.trail.length > TRAIL) this.trail.length = TRAIL;
          this.lastTrailAt = st.now;
        }
        for (let i = 0; i < TRAIL; i++) {
          const p = this.trail[i], d = this.trailDots[i];
          if (!p || Math.hypot(p.x - st.cursor.x, p.y - st.cursor.y) < 8 * u) { d.style.opacity = 0; continue; }
          const k = 1 - i / TRAIL;
          d.style.opacity = (0.35 * k).toFixed(3);
          d.style.transform = `translate(${p.x}px, ${p.y}px) scale(${(0.45 + 0.55 * k) * u})`;
        }
      } else {
        this.trail.length = 0;
        for (const d of this.trailDots) d.style.opacity = 0;
      }
    } else {
      this.cursor.hidden = true;
      this.trail.length = 0;
      for (const d of this.trailDots) d.style.opacity = 0;
    }

    const rip = st.ripples || [];
    for (let i = 0; i < Math.max(rip.length, this.ringEls.length); i++) {
      const r = this.ring(i), p = rip[i];
      if (!p) { r.style.opacity = 0; continue; }
      const e = 1 - Math.pow(1 - p.u, 3);
      const size = (st.reduced ? 40 : 56 * e) * u;
      r.style.opacity = st.reduced ? (p.u < 0.8 ? 1 : 0) : String(Math.max(0, 1 - p.u));
      r.style.transform = `translate(${p.x}px, ${p.y}px)`;
      r.style.setProperty('--ring', size + 'px');
      r.style.setProperty('--core', (10 * u * (p.u < 0.6 ? 1 : 1 - (p.u - 0.6) / 0.4)) + 'px');
    }

    let typRect = null;
    const t = st.typing;
    if (t) {
      if (this.typingKey !== t.key) { if (t.html != null) this.typingText.innerHTML = t.html; else this.typingText.textContent = t.text; this.typingKey = t.key; this.typing.hidden = false; this.typingSize = null; }
      if (!this.typingSize) this.typingSize = { w: this.typing.offsetWidth, h: this.typing.offsetHeight };
      const tw = this.typingSize.w, th = this.typingSize.h, pad = 8 * u;
      let x = t.x, y = t.y + t.h + 8 * u;
      if (y + th > H - pad) y = t.y - th - 8 * u;
      x = Math.max(pad, Math.min(W - pad - tw, x));
      y = Math.max(pad, Math.min(H - pad - th, y));
      this.typing.style.transform = `translate(${x}px, ${y}px)`;
      typRect = { x, y, w: tw, h: th };
      this.typing.style.opacity = (t.alpha == null ? 1 : t.alpha).toFixed(3);
    } else if (this.typingKey !== null) {
      this.typing.hidden = true; this.typingKey = null;
    }
    const b = st.bubble;
    if (b) {
      if (this.bubbleKey !== b.key) { this.bubbleText.innerHTML = b.html; this.bubbleKey = b.key; this.bubble.hidden = false; this.bubbleSize = null; this.bubbleSlot = null; }
      if (!this.bubbleSize) this.bubbleSize = { w: this.bubble.offsetWidth, h: this.bubble.offsetHeight };
      const avoid = [];
      if (b.target) avoid.push(b.target);
      if (st.cursor) avoid.push(cursorRect(st.cursor, u));
      if (typRect) avoid.push(typRect);
      const first = this.bubbleSlot == null;
      const { x, y, slot } = placeBubble({ x: b.x, y: b.y }, { w: this.bubbleSize.w, h: this.bubbleSize.h }, { w: W, h: H }, avoid, u, first ? st.busy : null, this.bubbleSlot);
      this.bubbleSlot = slot;
      const lift = st.reduced ? 0 : (1 - b.alpha) * 4 * u;
      this.bubble.style.opacity = b.alpha.toFixed(3);
      this.bubble.style.transform = `translate(${x}px, ${y + lift}px)`;
    } else if (this.bubbleKey !== null) {
      this.bubble.hidden = true; this.bubbleKey = null;
    }

  }

  reset() { this.trail.length = 0; }
}
