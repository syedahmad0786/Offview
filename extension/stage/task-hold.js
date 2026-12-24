// A page change in a Task video: between two pages of a tab there is a moment without any page. The tab keeps its last
// picture for it, with its name, until the new page is there. Only when that comes within three seconds: a longer moment
// says from its start what is missing. The picture kept is the one already checked and shown, never one drawn again.
import { upperBound, veilAt } from '../core/session.js';
import { pageAt } from './stage.js';

const HOLD_MS = 3000, STEP_MS = 50, NOT_THERE = new Set(['gap', 'interrupted']);

// The moment without a page that T lies in, when it is short and a page stands on both sides: { from, to }, else null.
export function pageGap(model, tile, T) {
  const { tab, pages } = tile;
  if (tab.kind === 'screen' || !pages?.length) return null;
  const there = t => !!pageAt(tile, t) && !NOT_THERE.has(veilAt(model, tab, t)?.kind);
  if (there(T)) return null;
  let from = T, to = T;
  do { from -= STEP_MS; if (T - from > HOLD_MS || from < tab.start) return null; } while (!there(from));
  do { to += STEP_MS; if (to - from > HOLD_MS || to > model.end) return null; } while (!there(to));
  // a page left out on purpose stood between them: that is said
  const i = upperBound(pages, to) - 1, next = pages[i], last = pages[i - 1];
  return last && next.ts > T && next.since > last.until + STEP_MS ? null : { from, to };
}

export class HeldPages {
  constructor(comp, width) { Object.assign(this, { comp, width, last: null, kept: new Map() }); }
  close() { for (const p of this.kept.values()) p.canvas.width = 0; this.kept.clear(); this.last = null; }

  boxes(stage) {
    const o = this.comp.getBoundingClientRect(), k = o.width / this.width || 1, out = new Map();
    for (const tile of stage.tiles.values()) {
      if (!tile.visible || !tile.r || tile.r.isScreen || tile.el.classList.contains('is-card')) continue;
      const r = tile.screen.getBoundingClientRect();
      out.set(tile, { x: Math.round((r.left - o.left) / k), y: Math.round((r.top - o.top) / k), w: Math.round(r.width / k), h: Math.round(r.height / k), empty: /^(missing|gap|interrupted)/.test(tile.veilKey || '') });
    }
    return out;
  }

  // Before a frame is drawn: canvas still shows the one before it.
  before(canvas, stage, T) {
    // Until this frame is drawn and checked nothing on the canvas may be kept: a refused picture can stand there.
    const now = this.now = this.boxes(stage), last = T >= this.last?.T ? this.last : null;
    this.last = null;
    for (const [tile, p] of this.kept) if (!now.get(tile)?.empty || now.get(tile).w !== p.w || now.get(tile).h !== p.h || T < p.gap.from) { p.canvas.width = 0; this.kept.delete(tile); }
    for (const [tile, b] of now) {
      const was = last?.boxes.get(tile);
      if (!b.empty || this.kept.has(tile) || !was || was.empty || was.w !== b.w || was.h !== b.h) continue;
      const gap = pageGap(stage.model, tile, T), page = gap && tile.pages[upperBound(tile.pages, gap.from) - 1];
      if (!gap || !page || last.T < page.ts) continue;
      const copy = new OffscreenCanvas(b.w, b.h);
      copy.getContext('2d', { alpha: false }).drawImage(canvas, was.x, was.y, b.w, b.h, 0, 0, b.w, b.h);
      this.kept.set(tile, { canvas: copy, w: b.w, h: b.h, gap });
    }
  }

  // After it was drawn and checked.
  after(canvas, T) {
    const g = this.kept.size && canvas.getContext('2d', { alpha: false });
    for (const [tile, p] of this.kept) { const b = this.now.get(tile); g.drawImage(p.canvas, b.x, b.y); }
    this.last = { T, boxes: this.now };
  }
}
