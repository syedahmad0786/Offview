// A Task view frame for the background renderer. Its picture holds many pages of which few change at once, so it is
// drawn in parts: the paper with the conversation and the subagents, and each tab's page. Only a part whose markup
// changed is decoded again; the others keep the bitmap that was checked when it was made.
const MARK = 16, CELL = 4;

export class TaskPicture {
  // snapper: core/dom-snapshot.js; decode(pieces, units, w, h) -> ImageBitmap; frame(iframe, T) -> { privacy, key } or null;
  // film(canvas, T) -> the picture of a tab's own video as an address, null, or false where it cannot be had and the
  // rebuilt page is shown instead
  constructor({ snapper, decode, frame, privacy, stats, canvas, film }) {
    Object.assign(this, { snapper, decode, frame, privacy, stats, canvas, film });
    this.parts = new Map();
    this.probe = new OffscreenCanvas(MARK, MARK).getContext('2d', { willReadFrequently: true });
  }

  close() {
    for (const p of this.parts.values()) this.forget(p);
    this.parts.clear();
  }
  forget(p) { p.watch.disconnect(); p.bitmap?.close(); }

  part(id, root) {
    let p = this.parts.get(id);
    if (p && p.root !== root) { this.forget(p); p = null; }
    if (!p) {
      p = { root, dirty: true, bitmap: null, pieces: null, was: new Map() };
      p.watch = new MutationObserver(records => this.note(p, records));
      p.watch.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeOldValue: true });
      this.parts.set(id, p);
    }
    return p;
  }
  // A change inside a tab's own picture is not a change of the paper around it.
  own(p, r) { return !p.paper || !(r.target.nodeType === 1 ? r.target : r.target.parentElement)?.closest('.tile-screen'); }

  // An attribute written again with the value it had when the part was drawn changes nothing.
  note(p, records) {
    for (const r of records) {
      if (p.dirty || !this.own(p, r)) continue;
      if (r.type !== 'attributes') { p.dirty = true; continue; }
      const was = p.was.get(r.target) || {};
      if (!(r.attributeName in was)) was[r.attributeName] = r.oldValue;
      p.was.set(r.target, was);
    }
  }

  // Draws the frame at T on g. Returns 'same' when nothing differs from the last one, 'checked' when it was drawn anew.
  async draw(g, { comp, view, width, height, T, background, fresh }) {
    const origin = comp.getBoundingClientRect(), k = origin.width / width || 1;
    const tiles = [...view.stage.tiles.values()].filter(t => t.visible && t.r && !t.el.classList.contains('is-card') && !t.r.isScreen);
    const inside = new Set(tiles.map(t => t.screen));
    let changed = await this.update(this.part('paper', comp), { width, height, T, paper: true, fonts: true, skip: el => inside.has(el) });
    const seen = new Set(['paper']);
    for (const t of tiles) {
      const id = t.tab.tabId, r = t.screen.getBoundingClientRect();
      const box = { x: Math.round((r.left - origin.left) / k), y: Math.round((r.top - origin.top) / k), w: Math.max(1, Math.round(r.width / k)), h: Math.max(1, Math.round(r.height / k)) };
      const p = this.part(id, t.screen);
      seen.add(id);
      if (await this.update(p, { width: box.w, height: box.h, T, fonts: !!t.hot, page: t.r.iframe, picture: t.picture })) changed = true;
      const alpha = t.el.style.opacity === '' ? 1 : Number(t.el.style.opacity);
      if (!p.box || p.box.x !== box.x || p.box.y !== box.y || p.alpha !== alpha) changed = true;
      p.box = box;
      p.alpha = alpha;
    }
    for (const [id, p] of this.parts) if (!seen.has(id)) { this.forget(p); this.parts.delete(id); changed = true; }
    if (!changed && !fresh) { this.stats.same++; return 'same'; }
    g.fillStyle = background;
    g.fillRect(0, 0, width, height);
    g.drawImage(this.parts.get('paper').bitmap, 0, 0, width, height, 0, 0, width, height);
    for (const t of tiles) {
      const { box, bitmap, alpha } = this.parts.get(t.tab.tabId), r = view.k * (t.slot ? 11 : 6), round = t.slot ? [0, 0, r, r] : r;
      g.save();
      g.beginPath();
      g.roundRect(box.x, box.y, box.w, box.h, round);
      g.clip();
      g.globalAlpha = alpha;
      g.drawImage(bitmap, 0, 0, box.w, box.h, box.x, box.y, box.w, box.h);
      g.restore();
    }
    return 'checked';
  }

  // picture: the player of the tab's own video. Its canvas changes without any change of the markup.
  async update(p, { width, height, T, paper = false, fonts, skip, page, picture }) {
    p.paper = paper;
    this.note(p, p.watch.takeRecords());
    p.dirty ||= [...p.was].some(([el, was]) => Object.entries(was).some(([name, v]) => el.getAttribute(name) !== v));
    p.was.clear();
    const shown = page && this.frame(page, T), doc = page?.contentDocument, at = doc?.scrollingElement;
    const key = page ? [shown?.key, at?.scrollLeft, at?.scrollTop, picture?.drawnT].join() : '';
    if (paper && p.root.getAnimations({ subtree: true }).some(a => a.playState === 'running' || a.playState === 'paused' && a.currentTime < a.effect.getComputedTiming().endTime)) p.dirty = true;
    const still = !p.dirty && p.bitmap && p.w === width && p.h === height && (!page || (shown?.key != null && key === p.key));
    if (still) return false;
    this.stats[paper ? 'paper' : 'tabs'] = (this.stats[paper ? 'paper' : 'tabs'] || 0) + 1;
    // A tab that shows its own video covers its rebuilt page with it. That page is then left out of the markup: with
    // it, every new picture of the video cost the whole page again, made and decoded, for nothing that can be seen.
    // Where the picture is not taken after all (a mask over it), the part is made once more with its page.
    const film = picture && this.film ? this.film(picture.canvas, T) : null;
    let filmed = false;
    const make = (under) => this.snapper.render(p.root, { width, height, privacy: this.privacy, skip: !under ? el => el === page : film === false ? el => el === picture.canvas : skip, strip: MARK, cull: true, bar: 'rgba(244,243,240,.24)', canvas: this.canvas,
      windowFrame: picture && this.film ? el => (el === picture.canvas ? (filmed = !!film, film) : null) : undefined, frame: el => (el === page ? shown : null) });
    const t0 = performance.now();
    let shot = make(!film);
    if (film && !filmed) shot = make(true);
    const pieces = fonts ? shot.pieces : shot.pieces.filter(x => x !== 0), s = this.stats;
    s.serialiseMs += performance.now() - t0;
    s.elements += shot.stats.elements; s.reused += shot.stats.reused; s.masked += shot.stats.masked; s.bytes += shot.stats.bytes;
    s.maxBytes = Math.max(s.maxBytes, shot.stats.bytes);
    p.dirty = false;
    p.key = key;
    if (p.bitmap && p.w === width && p.h === height && p.pieces.length === pieces.length && pieces.every((x, i) => x === p.pieces[i])) return false;
    const t1 = performance.now(), stamp = 1 + Math.floor(Math.random() * 65533), last = pieces.at(-1);
    let cells = '<rect width="16" height="16" fill="#000"/>';
    for (let i = 0; i < 16; i++) if (stamp & (1 << i)) cells += '<rect x="' + (i % 4) * CELL + '" y="' + (i >> 2) * CELL + '" width="4" height="4" fill="#fff"/>';
    const bitmap = await this.decode([...pieces.slice(0, -1), last.slice(0, -6) + '<g transform="translate(0 ' + height + ')">' + cells + '</g></svg>'], shot.units, width, height + MARK);
    // The strip under the picture is read back: these pixels are the markup just made, not an earlier picture.
    this.probe.drawImage(bitmap, 0, height, MARK, MARK, 0, 0, MARK, MARK);
    const d = this.probe.getImageData(0, 0, MARK, MARK).data;
    let read = 0;
    for (let i = 0; i < 16; i++) { const a = (((i >> 2) * CELL + 2) * MARK + (i % 4) * CELL + 2) * 4; if (d[a] + d[a + 1] + d[a + 2] > 384) read |= 1 << i; }
    if (read !== stamp) { bitmap.close(); throw Object.assign(new Error('The rendered part could not be verified.'), { reason: 'mark' }); }
    p.bitmap?.close();
    Object.assign(p, { bitmap, pieces, w: width, h: height });
    s.decodeMs += performance.now() - t1;
    s.parts = (s.parts || 0) + 1;
    return true;
  }
}
