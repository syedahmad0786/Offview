// The export frame: one geometry for the video composition and for Studio's preview of it,
// so what Studio shows is what exports. Sizes are in composition pixels (FRAME_FORMATS); Studio scales the
// result to its stage. FRAME_FORMATS repeats the W, H and unit of viewer-export.js's FORMATS (a test keeps
// them equal).
export const FRAME_FORMATS = {
  '16x9': { W: 1920, H: 1080, unit: 1.5 },
  '9x16': { W: 1080, H: 1920, unit: 1.9 },
};

// Director layout of the composition: outer padding, the site header, the main page frame (src: the page's
// size, fitted; 9:16 fills the column), the captions bar along the bottom, and the conversation panel when there
// is one (room: ChatRail.room, a column on the right in 16:9 or a band under the page in 9:16).
export function exportFrameLayout(W, H, { plain = false, vertical = false, captions = false, unit = 1, src = { w: 16, h: 9 }, room = null } = {}) {
  if (plain) {
    // a page that misses the shape of the video by a pixel or two loses those pixels instead of getting a dark edge
    const k = Math.max(W / src.w, H / src.h), w = src.w * k, h = src.h * k;
    return { frame: { x: 0, y: 0, ...(w - W <= 2 && h - H <= 2 ? { w, h } : { w: W, h: H }) }, headTop: 0 };
  }
  const pad = 48 * (W / (vertical ? 1080 : 1920));
  const capH = captions ? (vertical ? 0.15 * H : 0.11 * H) : 0;
  const capFont = vertical ? 0.034 * W * 1.18 : 0.0165 * W;
  const headH = 44 * unit;
  const side = room?.side ? room.side + pad * 0.5 : 0, band = room?.band ? room.band + pad * 0.5 : 0;
  const bottom = H - pad - capH - (captions ? pad * 0.5 : 0);
  const rail = room?.band ? { x: pad, y: bottom - room.band, w: W - pad * 2, h: room.band }
    : room?.side ? { x: W - pad - room.side, y: pad, w: room.side, h: bottom - pad } : null;
  const availW = W - pad * 2 - side, availH = H - pad * 2 - headH - capH - (captions ? pad * 0.5 : 0) - band;
  let w, h;
  if (vertical) { w = availW; h = availH; }
  else { const k = Math.min(availW / src.w, availH / src.h); w = src.w * k; h = src.h * k; }
  const x = pad + (availW - w) / 2, y = pad + headH + (availH - h) / 2;
  return { pad, capH, capFont, headH, side, band, rail, frame: { x, y, w, h }, headTop: y - headH };
}

// The largest W x H box of a format inside an area (aw x ah), centred: { x, y, w, h, scale }.
export function fitFrame(format, aw, ah) {
  const f = FRAME_FORMATS[format] || FRAME_FORMATS['16x9'];
  const scale = Math.max(0, Math.min(aw / f.W, ah / f.H));
  const w = f.W * scale, h = f.H * scale;
  return { x: (aw - w) / 2, y: (ah - h) / 2, w, h, scale };
}
