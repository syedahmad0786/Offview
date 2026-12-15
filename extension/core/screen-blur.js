// Manual blur boxes on screen lanes (pure geometry). The text detectors cannot read pixels, so a screen lane is only
// hidden where the person draws a box. A box is stored in the video's own coordinates, normalised to 0..1, so it
// stays on the same pixels at any tile size, in thumbnails and in exports:
//   { id, laneId, x, y, w, h, from: ms | null, to: ms | null }   (from/to null = the whole lane)

export const BLUR_MIN_PX = 6;      // a drag shorter than this on either side is a click, not a box
export const MAX_SCREEN_MASKS = 200;
export const BLUR_PAD = 0.004;     // boxes grow by this fraction of the frame on every side when drawn (anti-aliasing)
export const MASK_FILL = '#D8D1C4'; // opaque: a mosaic or blur of a flat or small area keeps its colours (measured)

const clamp01 = (v) => Math.min(1, Math.max(0, v));

// Where a vw x vh video sits when fitted inside a bw x bh box (contain, centred).
export function containFit(vw, vh, bw, bh) {
  if (!(vw > 0 && vh > 0 && bw > 0 && bh > 0)) return { x: 0, y: 0, w: 0, h: 0, s: 0 };
  const s = Math.min(bw / vw, bh / vh);
  const w = vw * s, h = vh * s;
  return { x: (bw - w) / 2, y: (bh - h) / 2, w, h, s };
}

// A point in box pixels to normalised video coordinates (outside the picture clamps to its edge).
export function toNorm(px, py, fit) {
  if (!fit.w || !fit.h) return { x: 0, y: 0 };
  return { x: clamp01((px - fit.x) / fit.w), y: clamp01((py - fit.y) / fit.h) };
}

// A drag from (x0, y0) to (x1, y1) in box pixels to a normalised box, or null when it is too small.
export function dragToBox(x0, y0, x1, y1, fit, minPx = BLUR_MIN_PX) {
  const a = toNorm(Math.min(x0, x1), Math.min(y0, y1), fit), b = toNorm(Math.max(x0, x1), Math.max(y0, y1), fit);
  const box = { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
  if (box.w * fit.w < minPx || box.h * fit.h < minPx) return null;
  return box;
}

// A normalised box to box pixels (for drawing the handles in the viewer).
export function boxToRect(box, fit) {
  return { x: fit.x + box.x * fit.w, y: fit.y + box.y * fit.h, w: box.w * fit.w, h: box.h * fit.h };
}

// A normalised box to whole video pixels, grown by pad and rounded outwards, so no edge pixel escapes it.
export function boxToVideo(box, vw, vh, pad = BLUR_PAD) {
  const x0 = Math.floor(clamp01(box.x - pad) * vw), y0 = Math.floor(clamp01(box.y - pad) * vh);
  const x1 = Math.ceil(clamp01(box.x + box.w + pad) * vw), y1 = Math.ceil(clamp01(box.y + box.h + pad) * vh);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

export function isActive(box, T) {
  return (box.from == null || T >= box.from) && (box.to == null || T <= box.to);
}

// Boxes of one lane that apply at T.
export function activeBoxes(boxes, laneId, T) {
  const out = [];
  for (const b of boxes || []) if (b.laneId === laneId && isActive(b, T)) out.push(b);
  return out;
}

// Stored boxes are checked before use: anything malformed is dropped, coordinates are clamped into the frame.
export function sanitizeBoxes(list) {
  const out = [];
  for (const b of Array.isArray(list) ? list : []) {
    if (!b || typeof b.laneId !== 'number' || ![b.x, b.y, b.w, b.h].every(Number.isFinite)) continue;
    const x = clamp01(b.x), y = clamp01(b.y);
    const w = Math.min(1 - x, Math.max(0, b.w)), h = Math.min(1 - y, Math.max(0, b.h));
    if (w <= 0 || h <= 0) continue;
    const from = Number.isFinite(b.from) ? b.from : null, to = Number.isFinite(b.to) ? b.to : null;
    if (from != null && to != null && to < from) continue;
    out.push({ id: String(b.id || ''), laneId: b.laneId, x, y, w, h, from, to });
  }
  return out;
}

// Which box (topmost = last drawn) is under a point in box pixels, for selecting and deleting.
export function boxAt(boxes, px, py, fit) {
  for (let i = boxes.length - 1; i >= 0; i--) {
    const r = boxToRect(boxes[i], fit);
    if (px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h) return boxes[i];
  }
  return null;
}

// Moving a box keeps its size and keeps it inside the frame.
export function moveBox(box, dxNorm, dyNorm) {
  return Object.assign({}, box, { x: clamp01(Math.min(1 - box.w, box.x + dxNorm)), y: clamp01(Math.min(1 - box.h, box.y + dyNorm)) });
}

// Paints the boxes over a frame already on a 2D canvas context of vw x vh as opaque fills, rounded outwards to
// whole pixels: no pixel under a box reaches the screen, a thumbnail or an export.
export function drawBoxes(ctx, boxes, vw, vh) {
  ctx.save();
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.fillStyle = MASK_FILL;
  for (const b of boxes) {
    const r = boxToVideo(b, vw, vh);
    if (r.w && r.h) ctx.fillRect(r.x, r.y, r.w, r.h);
  }
  ctx.restore();
}
