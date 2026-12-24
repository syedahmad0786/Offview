// Painter for agent media: one composition for frames, contact sheets and edit renders, laid out for 1280×720.
// A video is the same composition on a larger canvas (FILM, 1920×1080): see context(). The page
// itself is a verified picture from the frame source: the serialised page layout (scene.image, media/
// snapshot-source.js) or the protected text-row image (core/protected-agent-layout.js); this file adds the header,
// pointer, blur boxes, zoom, captions and cards. Nothing here reads recorded content.
import { prepareProtectedLayout, ProtectedChecksumError } from '../core/protected-agent-layout.js';
import { asideSpans, asideVideoLayout, workedFor } from '../core/aside-display.js';
import { actorName, actorId, speaker } from '../core/agent-lanes.js';
import { changeNote, changePanels, changeStats, changeTitle } from '../core/code-changes.js';

export const W = 1280, H = 720;
// The size of a video. Its pictures are laid out like every other, in 1280×720 units, and drawn at this size.
export const FILM = Object.freeze({ width: 1920, height: 1080 });
export const AREA = Object.freeze({ x: 50, y: 115, w: 1180, h: 560 });
// With the conversation panel: the page takes the room on the left, the panel the column on the right.
export const AREA_BESIDE = Object.freeze({ x: 50, y: 115, w: 866, h: 560 });
export const PANEL = Object.freeze({ x: 928, y: 124, w: 300, h: 546 });
const C = { bg: '#f1ebe1', card: '#faf7f2', ink: '#26221d', soft: '#6d6256', accent: '#ed8c56', press: '#b64220', cover: '#d3ccc1', line: '#e4dccf', warm: '#e8c7aa' };
const FONT = '"Inter", system-ui, sans-serif';
const font = (ctx, weight, size) => { ctx.font = weight + ' ' + size + 'px ' + FONT; };
const tokens = globalThis.getComputedStyle?.(document.documentElement);
const film = {
  paper: tokens?.getPropertyValue('--stage') || C.bg,
  ink: tokens?.getPropertyValue('--ink') || C.ink,
  detail: tokens?.getPropertyValue('--ink-2') || C.soft,
  accent: tokens?.getPropertyValue('--accent') || C.accent,
  deck: tokens?.getPropertyValue('--deck') || C.ink,
  light: tokens?.getPropertyValue('--bg') || C.card,
  matte: tokens?.getPropertyValue('--matte') || C.ink,
  action: tokens?.getPropertyValue('--action') || C.accent,
  pressed: tokens?.getPropertyValue('--accent-press') || C.press,
  panel: tokens?.getPropertyValue('--panel') || C.bg,
  raised: tokens?.getPropertyValue('--raised') || C.card,
  tint: tokens?.getPropertyValue('--accent-tint') || C.warm,
};

export const clock = (ms) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s % 60).padStart(2, '0');
};

export function context(canvas) {
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
  if (!ctx) throw new Error('No 2D canvas is available.');
  // A canvas larger than the layout (a video) gets the same picture drawn larger: text and the page are drawn at the
  // canvas's own pixels, not enlarged afterwards.
  const k = canvas.width > W ? canvas.width / W : 1;
  ctx.setTransform?.(k, 0, 0, k, 0, 0);
  if (k > 1) ctx.imageSmoothingQuality = 'high';
  return ctx;
}

// Lines of text for a box `max` px wide. Words stay whole; a word wider than the box (a long address) is broken
// across lines. Text that needs more than `lines` ends at the last whole sentence that fits when that keeps at least
// half of it, else after the last whole word with "…": it is never cut inside a word or left without a mark.
// -> lines, with .cut = true when the text was shortened
export function wrap(ctx, text, max, lines) {
  const fits = (t) => ctx.measureText(t).width <= max;
  const out = [''];
  for (let word of String(text ?? '').split(/\s+/).filter(Boolean)) {
    const next = out.at(-1) ? out.at(-1) + ' ' + word : word;
    if (fits(next)) { out[out.length - 1] = next; continue; }
    if (out.at(-1)) out.push('');
    while (!fits(word)) {
      let lo = 1, hi = word.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (fits(word.slice(0, mid))) lo = mid; else hi = mid - 1; }
      out[out.length - 1] = word.slice(0, lo);
      word = word.slice(lo);
      out.push('');
    }
    out[out.length - 1] = word;
  }
  if (!out[0]) return [];
  if (out.length <= lines) return out;
  const kept = out.slice(0, lines), total = kept.join(' ').length;
  let seen = total;
  for (let k = kept.length - 1; k >= 0; k--) {
    seen -= kept[k].length + (k ? 1 : 0);
    const ends = [...kept[k].matchAll(/[.!?]["')\]]*(?=\s|$)/g)].at(-1);
    if (!ends) continue;
    const upTo = ends.index + ends[0].length;
    if (seen + (k ? 1 : 0) + upTo < total / 2) break;
    return Object.assign([...kept.slice(0, k), kept[k].slice(0, upTo)], { cut: true });
  }
  // whole words are taken off the end, back over the lines, until the mark fits
  const tidy = (t) => t.replace(/[\s,;:(\[\-–—]+$/, '');
  let last = tidy(kept.pop());
  while (!fits(last + '…')) {
    if (last.includes(' ')) last = tidy(last.slice(0, last.lastIndexOf(' ')));
    else if (kept.length) last = tidy(kept.pop());
    else { while (last.length > 1 && !fits(last + '…')) last = last.slice(0, -1); break; }
  }
  kept.push(last + '…');
  return Object.assign(kept, { cut: true });
}

// A card's text with a list in it: every item starts a line of its own, and its further lines stand under its words.
// An item is written "• words" (core/aside-display.js listBullets), with the words before the first item as the
// paragraph above the list. Text without an item is wrapped as before. -> lines, as wrap gives them, with
// `indent` (px per line) when there is a list.
export function wrapList(ctx, text, max, lines) {
  const parts = String(text ?? '').split(/\s+(?=•\s)/).filter(Boolean);
  const isItem = (part) => /^•\s/.test(part);
  if (!parts.some(isItem)) return wrap(ctx, text, max, lines);
  const hang = ctx.measureText('• ').width;
  const out = [], indent = [];
  const lay = (part, room, more = '') => wrap(ctx, part.replace(/^•\s+/, '') + more, max - (isItem(part) ? hang : 0), room);
  const put = (part, got) => got.forEach((line, k) => { out.push(isItem(part) && k === 0 ? '• ' + line : line); indent.push(isItem(part) && k > 0 ? hang : 0); });
  for (let i = 0; i < parts.length; i++) {
    const room = lines - out.length, last = i === parts.length - 1;
    const got = lay(parts[i], room);
    if (got.cut || (!last && got.length >= room)) {
      // no room for the parts after this one: it takes the rest of the text, and wrap ends it with its mark
      put(parts[i], last ? got : lay(parts[i], room, ' ' + parts.slice(i + 1).join(' ')));
      return Object.assign(out, { indent, cut: true });
    }
    put(parts[i], got);
  }
  return Object.assign(out, { indent });
}

// The largest of `sizes` ([{ size, lines, lead }]) at which the whole text fits its lines; the smallest when none
// does (shortened by wrap). Sets the font. list: the text may hold a list (wrapList). -> { lines, size, lead }
function fit(ctx, weight, text, max, sizes, list = false) {
  let best = null;
  for (const o of sizes) {
    font(ctx, weight, o.size);
    best = { lines: (list ? wrapList : wrap)(ctx, text, max, o.lines), size: o.size, lead: o.lead };
    if (!best.lines.cut) break;
  }
  return best;
}

// One line: text that is too wide ends with "…" (a site name in the header, a label).
function ellipsis(ctx, text, max) {
  if (ctx.measureText(text).width <= max) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid).trimEnd() + '…').width <= max) lo = mid; else hi = mid - 1;
  }
  return text.slice(0, lo).trimEnd() + '…';
}

const frameColors = { bg: film.paper, card: film.light, ink: film.matte, accent: film.action, warm: film.panel };
// dy: the card is that much shorter at its top and at its bottom (a video whose pages are wider than the page area).
// video ({ shape, name }): a picture of a video, for people. The head names the site and the time, not the lane's
// number, and the task's name stands above the card where there is room for it.
function chrome(ctx, { site, time, lane, coverage }, colors = C, dy = 0, video = null) {
  ctx.fillStyle = colors.bg;
  ctx.fillRect(0, 0, W, H);
  if (video?.name && dy >= 40) {
    font(ctx, 600, 20);
    ctx.fillStyle = film.detail;
    ctx.textBaseline = 'alphabetic';
    ctx.textAlign = 'left';
    ctx.fillText(ellipsis(ctx, video.name, 1200), 40, 38 + dy - 18);
  }
  ctx.fillStyle = colors.card;
  ctx.fillRect(40, 38 + dy, 1200, 644 - 2 * dy);
  ctx.fillStyle = colors.ink;
  ctx.fillRect(40, 38 + dy, 1200, 74);
  ctx.fillStyle = colors.accent;
  if (colors === frameColors) ctx.fillRect(68, 61 + dy, 5, 28);
  else ctx.fillRect(60, 64 + dy, 18, 18);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  font(ctx, 600, 26);
  ctx.fillStyle = colors.card;
  // a picture without a site's name: "Protected page" only where the page was protected (a site set to blur all
  // text, an excluded page); a moment that has no picture for another reason is no protected page
  ctx.fillText(ellipsis(ctx, site || (coverage === 'omitted' ? 'Recorded site' : 'Protected page'), 780), 96, 85 + dy);
  if (colors === frameColors) font(ctx, 500, 20);
  else font(ctx, 400, 18);
  ctx.fillStyle = colors.warm;
  ctx.textAlign = 'right';
  ctx.fillText([lane && !video ? 'Lane ' + lane : '', time].filter(Boolean).join('  ·  '), 1216, 84 + dy);
  ctx.textAlign = 'left';
}

// Where the page sits in the frame, and the part of it a zoom rectangle shows. rect: [x, y, w, h] as fractions of
// the frame. Returns { page, view, scale } in frame pixels; view is the part of the page area made to fill it.
// A camera view ({ z, cx, cy } in page px, core/media-camera.js) is the other form of zoom: the page area shows the
// part of the page around (cx, cy) at z times its size, kept inside the page.
export function placement(width, height, zoom, maxZoom = 4, area = AREA) {
  const fit = Math.min(area.w / width, area.h / height);
  const page = { x: area.x + (area.w - width * fit) / 2, y: area.y, w: width * fit, h: height * fit, fit };
  if (!zoom) return { page, view: page, scale: 1 };
  if (!Array.isArray(zoom)) {
    const scale = Math.max(1, Math.min(maxZoom, Number(zoom.z) || 1));
    if (scale < 1.001 || !Number.isFinite(zoom.cx) || !Number.isFinite(zoom.cy)) return { page, view: page, scale: 1 };
    const cw = page.w / scale, ch = page.h / scale;
    const cx = Math.min(page.x + page.w - cw, Math.max(page.x, page.x + zoom.cx * fit - cw / 2));
    const cy = Math.min(page.y + page.h - ch, Math.max(page.y, page.y + zoom.cy * fit - ch / 2));
    return { page, view: { x: cx, y: cy, w: cw, h: ch }, scale };
  }
  const zx = Math.max(page.x, zoom[0] * W), zy = Math.max(page.y, zoom[1] * H);
  const zr = Math.min(page.x + page.w, (zoom[0] + zoom[2]) * W), zb = Math.min(page.y + page.h, (zoom[1] + zoom[3]) * H);
  if (zr - zx < 8 || zb - zy < 8) return { page, view: page, scale: 1 };
  const scale = Math.max(1, Math.min(maxZoom, page.w / (zr - zx), page.h / (zb - zy)));
  const vw = page.w / scale, vh = page.h / scale;
  const vx = Math.min(page.x + page.w - vw, Math.max(page.x, (zx + zr) / 2 - vw / 2));
  const vy = Math.min(page.y + page.h - vh, Math.max(page.y, (zy + zb) / 2 - vh / 2));
  return { page, view: { x: vx, y: vy, w: vw, h: vh }, scale };
}

// A rectangle given in fractions of the frame as it is without the panel (what frame returns, and what an edit's
// blur boxes and zoom rectangles are written against), as fractions of the frame with the page in `area`: the same
// part of the page.
export function rebase(rect, width, height, area) {
  if (area === AREA) return rect;
  const from = placement(width, height, null).page, to = placement(width, height, null, 4, area).page, k = to.fit / from.fit;
  return [(to.x + (rect[0] * W - from.x) * k) / W, (to.y + (rect[1] * H - from.y) * k) / H, rect[2] * k, rect[3] * k];
}

// A video's pages are often wider than the page area (a browser window of 1280×632 beside the conversation), which
// left a white band under every page. filmInset is how much shorter the card is drawn at its top and at its bottom so
// that such a page fills it. shape: the pages' width by their height. One value serves a whole video, so the card
// does not change size from picture to picture.
export function filmInset(shape, beside) {
  const area = beside ? AREA_BESIDE : AREA;
  return shape > 0 ? Math.max(0, Math.floor((area.h - Math.min(area.h, area.w / shape)) / 2)) : 0;
}

// One frame. f: { coverage: 'page' | 'masked' | 'omitted', scene?, site, lane, time, reason? }. extras: { zoom,
// blur: [[x, y, w, h]...], caption }, and for a picture of a video, video: { shape, name } (see filmInset and chrome). Returns
// { evidence } (true when verified page content was drawn).
// chat ({ ask, recent }, core/media-chat.js panelAt): the conversation panel is drawn beside the page, which takes
// the room that is left; blur boxes and a zoom rectangle keep to the same part of the page.
export async function paintFrame(canvas, f, { zoom = null, blur = [], caption = '', chat = null, plain = false, recorded = plain, video = null } = {}) {
  const ctx = context(canvas);
  const dy = video && !recorded ? filmInset(video.shape, !!chat) : 0;
  if (recorded && f.coverage === 'page') {
    ctx.fillStyle = '#161616';
    ctx.fillRect(0, 0, W, H);
  } else chrome(ctx, f, frameColors, dy, video);
  const whole = chat ? AREA_BESIDE : AREA;
  const area = recorded ? { x: 0, y: 0, w: W, h: H - (caption ? 48 : 0) } : dy ? { x: whole.x, y: whole.y + dy, w: whole.w, h: whole.h - 2 * dy } : whole;
  let evidence = false;
  if (f.coverage === 'page' && (f.scene?.image || f.scene?.raster?.rows.length)) {
    const { scene } = f;
    const img = scene.image || await prepareProtectedLayout(scene);
    if (area !== AREA) {
      blur = blur.map((b) => rebase(b, scene.width, scene.height, area));
      if (Array.isArray(zoom)) zoom = rebase(zoom, scene.width, scene.height, area);
    }
    const { page, view, scale } = placement(scene.width, scene.height, zoom, 4, area);
    if (plain) page.y = (H - page.h) / 2;
    const toFrame = (x, y) => [page.x + (x - view.x) * scale, page.y + (y - view.y) * scale];
    ctx.save();
    ctx.beginPath();
    ctx.rect(page.x, page.y, page.w, page.h);
    ctx.clip();
    ctx.drawImage(img, (view.x - page.x) / page.fit, (view.y - page.y) / page.fit, view.w / page.fit, view.h / page.fit, page.x, page.y, page.w, page.h);
    ctx.fillStyle = C.cover;
    for (const b of blur) {
      const [x0, y0] = toFrame(b[0] * W, b[1] * H);
      ctx.fillRect(x0, y0, b[2] * W * scale, b[3] * H * scale);
    }
    const p = scene.point;
    if (p && p.x >= 0 && p.x <= scene.width && p.y >= 0 && p.y <= scene.height) {
      const [x, y] = toFrame(page.x + p.x * page.fit, page.y + p.y * page.fit);
      if (plain) {
        ctx.save();
        ctx.translate(x, y);
        ctx.fillStyle = 'black';
        ctx.strokeStyle = 'white';
        ctx.lineWidth = 1.5;
        const arrow = new Path2D('M0 0 L0 16 L4 12 L7 19 L10 18 L7 11 L13 11 Z');
        ctx.fill(arrow);
        ctx.stroke(arrow);
        ctx.restore();
      } else {
        if (scene.click) {
          ctx.strokeStyle = C.press;
          ctx.lineWidth = 3;
          ctx.beginPath();
          ctx.arc(x, y, 18, 0, 2 * Math.PI);
          ctx.stroke();
        }
        ctx.fillStyle = scene.click ? C.press : C.accent;
        ctx.beginPath();
        ctx.arc(x, y, scene.click ? 8 : 6, 0, 2 * Math.PI);
        ctx.fill();
        ctx.strokeStyle = C.card;
        ctx.lineWidth = 2;
        ctx.stroke();
      }
    }
    ctx.restore();
    // "Scrolling" and "Zoom 1.5×" tell an agent what it is looking at; in a video for people the picture shows both
    if (!plain && !video && scene.scrolling) {
      font(ctx, 500, 15);
      ctx.fillStyle = C.press;
      ctx.textAlign = 'right';
      ctx.fillText('Scrolling', area.x + area.w - 14, 668);
      ctx.textAlign = 'left';
    }
    if (scale > 1 && !video) {
      font(ctx, 500, 15);
      ctx.fillStyle = C.soft;
      ctx.fillText('Zoom ' + (Math.round(scale * 10) / 10) + '×', 60, 668);
    }
    evidence = true;
  } else {
    const masked = f.coverage === 'masked';
    font(ctx, 640, chat ? 26 : 32);
    ctx.fillStyle = film.ink;
    const loading = f.omission === 'loading';
    ctx.fillText(masked ? 'Page content is protected' : loading ? (plain ? 'Partial video · Page loading' : 'The next page is still loading') : 'No picture for this moment', 86, 300);
    ctx.fillStyle = film.detail;
    font(ctx, 400, 21);
    const why = masked ? 'This site is set to blur all text. Steps and timing are in the timeline.' : (f.reason || (loading && !plain ? 'The recording has no picture of it yet.' : 'Offview could not check this page for a blurred picture, so it is left out here.'));
    wrap(ctx, why, area.w - 100, 4).forEach((line, i) => ctx.fillText(line, 86, 344 + i * 30));
  }
  if (chat) paintPanel(ctx, chat, dy);
  if (caption) paintCaption(ctx, caption, area);
  seal(ctx, plain);
  return { evidence };
}

function paintCaption(ctx, text, area = AREA) {
  const mid = area.x + area.w / 2;
  const y = area.y + area.h;
  const { lines, size, lead } = fit(ctx, 550, text, area.w - 32, [
    { size: 22, lines: 1, lead: 26 }, { size: 18, lines: 2, lead: 21 }, { size: 16, lines: 2, lead: 19 }
  ]);
  if (!lines.length) return;
  ctx.fillStyle = film.deck;
  ctx.fillRect(0, y, W, H - y);
  ctx.fillStyle = film.light;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const baseline = (y + H - (lines.length - 1) * lead) / 2 + size * .35;
  lines.forEach((line, i) => ctx.fillText(line, mid, baseline + i * lead));
  ctx.textAlign = 'left';
}

// The conversation panel (the look of Studio's, stage/chat-rail.css): the request in force on top, the latest turns
// under it, newest last. Older turns give way first when the room runs out; no text is cut inside a word.
const P = { line: '#e8e1d6', bubble: '#f4efe7', person: '#fdebdd', latest: '#faf7f2', ink: '#1f1d1a', meta: '#6e675c', chip: '#c2410c' };
const panelColors = { bubble: film.raised, person: film.tint, latest: film.panel, ink: film.ink, meta: film.detail, chip: film.pressed };
const KIND = { instruction: 'Asked', plan: 'Plan', action: 'Doing', result: 'Result' };
function bubble(ctx, m, maxLines, { pinned = false, latest = false, area = PANEL } = {}) {
  font(ctx, pinned ? 610 : 400, 14);
  const lines = wrap(ctx, m.text, area.w - 24 - 24 - (pinned ? 4 : 0), maxLines);
  return { m, lines, pinned, latest, area, height: 10 + 18 + lines.length * 19 + 9 };
}
function drawBubble(ctx, b, y, faded) {
  const x = b.area.x + 12, w = b.area.w - 24, person = b.m.role === 'person';
  const colors = b.area === PANEL ? panelColors : P;
  ctx.fillStyle = person || b.pinned ? colors.person : b.latest ? colors.latest : colors.bubble;
  ctx.beginPath();
  ctx.roundRect(x, y, w, b.height, 10);
  ctx.fill();
  if (b.latest && colors.line) { ctx.strokeStyle = colors.line; ctx.lineWidth = 1; ctx.stroke(); }
  const tx = x + 12 + (b.pinned ? 4 : 0);
  font(ctx, 600, 11);
  ctx.fillStyle = colors.ink;
  const who = (person ? 'You' : 'Agent') + (b.m.task ? ' · Task ' + b.m.task : '');
  ctx.fillText(who, tx, y + 21);
  const kind = KIND[b.m.intent];
  if (kind) { ctx.fillStyle = colors.chip; ctx.fillText(kind, tx + ctx.measureText(who).width + 8, y + 21); }
  font(ctx, 400, 11);
  ctx.fillStyle = colors.meta;
  ctx.textAlign = 'right';
  ctx.fillText(clock(b.m.t), x + w - 12, y + 21);
  ctx.textAlign = 'left';
  font(ctx, b.pinned ? 610 : 400, 14);
  ctx.fillStyle = faded ? colors.meta : colors.ink;
  b.lines.forEach((line, i) => ctx.fillText(line, tx, y + 42 + i * 19));
}
function taskLines(ctx, message, width, terminal) {
  const lines = [[]];
  let x = 0, max = 0;
  const next = () => { lines.push([]); x = 0; };
  for (const span of asideSpans(message, { across: true })) {
    const face = terminal || span.style === 'code' ? '16px ui-monospace, monospace' : `${span.style === 'strong' ? 600 : 400} 19px system-ui, sans-serif`;
    ctx.font = face;
    const put = text => {
      const w = ctx.measureText(text).width;
      if (x && x + w > width) next();
      lines.at(-1).push({ text, x, face, link: span.style === 'link' });
      x += w;
      max = Math.max(max, x);
    };
    for (const word of span.text.replace(/\t/g, '    ').match(/\n|[^\S\n]+|\S+/g) || []) {
      if (word === '\n') next();
      else if (ctx.measureText(word).width <= width) put(word);
      else for (const letter of word) put(letter);
    }
  }
  return { lines, max };
}

function paintChange(ctx, change, by) {
  const x = 96, width = W - x * 2, line = 35;
  const rows = [], stats = changeStats(change);
  for (const p of changePanels(change)) {
    rows.push({ label: p.label, after: p.after });
    for (const r of p.rows) {
      const text = [...r.text.replace(/\t/g, '  ')];
      for (let i = 0; i < Math.max(1, text.length); i += 72) {
        rows.push({ text: text.slice(i, i + 72).join(''), number: i ? '' : r.number,
          mark: i ? '' : r.mark, delta: r.mark !== ' ', after: p.after });
      }
    }
  }
  if (changeNote(change)) rows.push({ label: changeNote(change) });
  const scroll = Math.max(0, 154 + rows.length * line - H + 48);
  let drawn;
  return progress => {
    const offset = Math.round(scroll * progress);
    if (offset === drawn) return false;
    drawn = offset;
    ctx.save();
    ctx.fillStyle = '#161616';
    ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    if (by) {
      ctx.fillStyle = '#ffae80';
      font(ctx, 600, 22);
      ctx.fillText(by, x, 31);
    }
    ctx.fillStyle = '#faf8f4';
    font(ctx, 600, 30);
    ctx.fillText(change.file, x, 72, width - 350);
    ctx.textAlign = 'right';
    font(ctx, 500, 23);
    ctx.fillStyle = '#bab7b2';
    ctx.fillText(changeTitle(change), W - x - (change.hidden ? 0 : 184), 72);
    if (!change.hidden) {
      ctx.fillText('−' + stats.removed, W - x - 92, 72);
      ctx.fillStyle = '#ff9358';
      ctx.fillText('+' + stats.added, W - x, 72);
    }
    ctx.fillStyle = '#3c3b39';
    ctx.fillRect(x, 112, width, 2);
    ctx.beginPath();
    ctx.rect(x, 130, width, H - 150);
    ctx.clip();
    let y = 154 - offset;
    for (const row of rows) {
      ctx.textAlign = 'left';
      if (row.label) {
        font(ctx, 600, 21);
        ctx.fillStyle = row.after ? '#ff9358' : '#bab7b2';
        ctx.fillText(row.label, x, y);
      } else {
        ctx.fillStyle = row.delta ? row.after ? '#462c1d' : '#343432' : '#20201f';
        ctx.fillRect(x, y - 17, width, line);
        ctx.font = '22px ui-monospace, monospace';
        ctx.fillStyle = '#a6a29c';
        ctx.textAlign = 'right';
        ctx.fillText(row.number, x + 65, y, 55);
        ctx.textAlign = 'left';
        ctx.fillStyle = row.after ? '#ff9358' : '#eeeae2';
        ctx.fillText(row.mark, x + 83, y);
        ctx.fillStyle = row.delta ? '#faf8f4' : '#bcbab6';
        ctx.fillText(row.text, x + 118, y, width - 134);
      }
      y += line;
    }
    ctx.restore();
    return true;
  };
}

export function paintTask(canvas, chat = [], t, through) {
  const ctx = context(canvas);
  const change = chat[through - 1]?.change;
  const multi = chat.some(m => m.actor);
  if (change) return paintChange(ctx, change, multi && actorName(actorId(chat[through - 1])));
  const layout = asideVideoLayout(W, H);
  const scale = layout.size / 19;
  const width = layout.width / scale, room = H / scale;
  const left = (W - layout.width) / (2 * scale), right = left + width;
  const feed = [];
  let height = 0;
  for (let i = (through ?? chat.length) - 1; i >= 0 && height < room; i--) {
    const m = chat[i];
    if (through == null && m.t > t) continue;
    const person = m.role === 'person', step = m.intent === 'action';
    const terminal = m.intent === 'command' || m.intent === 'output';
    const prev = chat[i - 1];
    const work = workedFor(chat, i);
    const by = multi && speaker(m, prev);
    const group = !multi && step && prev?.intent !== 'action' && chat[i + 1]?.intent === 'action';
    const icon = step ? chat[i + 1]?.intent === 'command' ? '›_' : m.text.includes(' skill') ? '◇' : '‹/›' : '';
    const leading = terminal ? 22 : 27;
    const lineWidth = person ? width * .8 - 32 : terminal ? width - 70 : step ? width - 36 : width;
    const { lines, max } = taskLines(ctx, m.intent === 'command' ? { ...m, text: '$ ' + m.text } : m, lineWidth, terminal);
    const w = max + 32;
    const h = lines.length * leading + (person || terminal ? 20 : 0);
    const gap = m.intent === 'command' && (!multi || chat[i + 1]?.intent === 'output') ? 0 : person ? 46 : step ? 15 : 23;
    feed.unshift({ person, step, lines, leading, work, group, by, icon, gap, w, h, terminal, output: m.intent === 'output', error: step && m.text === 'Error' });
    height += h + gap + (work ? 36 : 0) + (group ? 42 : 0) + (by ? 28 : 0);
  }
  const scroll = Math.max(0, (feed.at(-1)?.h || 0) + 65 - room);
  let drawn;
  return progress => {
    const offset = Math.round(scroll * (1 - progress));
    if (offset === drawn) return false;
    drawn = offset;
    ctx.save();
    ctx.fillStyle = '#161616';
    ctx.fillRect(0, 0, W, H);
    ctx.scale(scale, scale);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    const bottom = Math.min(45, room - height - 20);
    let y = bottom + offset;
    for (const b of feed) {
      const x = b.person ? right - b.w : b.terminal ? left + 38 : left;
      ctx.font = '19px system-ui, sans-serif';
      ctx.fillStyle = '#999';
      if (b.work) { ctx.fillText(b.work + '  ﹀', left, y); y += 36; }
      if (b.group) { ctx.fillText('◇   Ran actions  ﹀', left, y); y += 42; }
      if (b.by) {
        ctx.fillStyle = '#ffae80';
        ctx.font = '600 17px system-ui, sans-serif';
        ctx.fillText(b.by, left, y);
        ctx.fillStyle = '#999';
        ctx.font = '19px system-ui, sans-serif';
        y += 28;
      }
      if (b.person) {
        ctx.fillStyle = '#282828';
        ctx.beginPath();
        ctx.roundRect(x, y, b.w, b.h, 23);
        ctx.fill();
      }
      if (b.terminal || b.error) {
        ctx.fillStyle = '#282828';
        ctx.beginPath();
        ctx.roundRect(x, y, b.error ? b.w : right - x, b.h, 12);
        ctx.fill();
      }
      const indent = b.person || b.terminal || b.error ? 16 : b.step ? 36 : 0;
      const top = y + (b.person || b.terminal ? 10 : 0) + 3;
      if (b.step && !b.error) ctx.fillText(b.icon, x, top);
      b.lines.forEach((line, i) => {
        for (const part of line) {
          ctx.font = part.face;
          ctx.fillStyle = part.link ? '#479ce0' : (b.step && !b.error) || b.output ? '#999' : '#fafafa';
          ctx.fillText(part.text, x + indent + part.x, top + i * b.leading);
        }
      });
      y += b.h + b.gap;
    }
    ctx.restore();
    seal(ctx);
    return true;
  };
}

function paintPanel(ctx, { ask, recent }, dy = 0) {
  const top0 = PANEL.y + dy, height = PANEL.h - 2 * dy;
  ctx.fillStyle = film.raised;
  ctx.beginPath();
  ctx.roundRect(PANEL.x, top0, PANEL.w, height, 12);
  ctx.fill();
  ctx.fillStyle = film.accent;
  ctx.fillRect(PANEL.x + 16, top0 + 14, 4, 14);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  font(ctx, 620, 12);
  ctx.fillStyle = film.ink;
  ctx.fillText('CONVERSATION', PANEL.x + 30, top0 + 25);
  let y = top0 + 38;
  const bottom = top0 + height - 12;
  if (!ask && !recent.length) {
    font(ctx, 400, 13);
    ctx.fillText('The conversation starts here.', PANEL.x + 14, y + 16);
    return;
  }
  // the newest turn gets its room first, then the request, then the turns between them
  const feed = [];
  let room = bottom - y;
  const newest = recent.at(-1);
  const last = newest ? bubble(ctx, newest, 8, { latest: true }) : null;
  if (last) room -= last.height + 8;
  const top = ask ? bubble(ctx, ask, Math.max(3, Math.floor((room - 37) / 19)), { pinned: true }) : null;
  if (top) room -= top.height + 8;
  for (const m of recent.slice(0, -1).reverse()) {
    const b = bubble(ctx, m, 2);
    if (b.height + 8 > room) break;
    room -= b.height + 8;
    feed.unshift(b);
  }
  if (top) { drawBubble(ctx, top, y, false); y += top.height + 8; }
  for (const b of feed) { drawBubble(ctx, b, y, true); y += b.height + 8; }
  if (last) drawBubble(ctx, last, y, false);
}

// A title, chapter or note card. The text is drawn at the largest size at which all of it fits; a card never ends
// inside a word.
export function paintCard(canvas, { role = 'chapter', title = '', text = '' }) {
  const ctx = context(canvas);
  ctx.fillStyle = film.paper;
  ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  const big = role === 'title' ? 52 : 44;
  const head = fit(ctx, 650, title, 1040, [{ size: big, lines: 2, lead: 62 }, { size: 38, lines: 3, lead: 48 }, { size: 30, lines: 4, lead: 40 }]);
  const room = (n, lead) => Math.max(1, Math.floor((640 - (300 + head.lines.length * head.lead)) / lead) - (n || 0));
  const body = text ? fit(ctx, 400, text, 1040, [{ size: 26, lines: Math.min(6, room(0, 38)), lead: 38 }, { size: 22, lines: Math.min(9, room(0, 32)), lead: 32 }, { size: 19, lines: room(0, 28), lead: 28 }], true) : null;
  const height = head.lines.length * head.lead + (body ? 20 + body.lines.length * body.lead : 0);
  const top = (H - height - 40) / 2;
  ctx.fillStyle = film.accent;
  ctx.fillRect(120, top + 6, 30, 4);
  font(ctx, 600, 18);
  ctx.fillStyle = film.detail;
  ctx.fillText(role === 'title' ? 'OFFVIEW RECORDING' : role === 'note' ? 'NOTE' : 'CHAPTER', 162, top + 15);
  font(ctx, 650, head.size);
  ctx.fillStyle = film.ink;
  const y0 = top + 40 + head.size;
  head.lines.forEach((line, i) => ctx.fillText(line, 120, y0 + i * head.lead));
  if (body) {
    font(ctx, 400, body.size);
    ctx.fillStyle = film.detail;
    const y1 = top + 40 + head.lines.length * head.lead + 20 + body.size;
    body.lines.forEach((line, i) => ctx.fillText(line, 120 + (body.lines.indent?.[i] || 0), y1 + i * body.lead));
  }
  seal(ctx);
}

// Proof that the canvas is readable (an unverified image would taint it): one pixel written and read back.
function seal(ctx, preserve = false) {
  try {
    const original = preserve && ctx.getImageData(0, 0, 1, 1);
    const mark = ctx.createImageData(1, 1);
    mark.data.set([19, 251, 7, 255]);
    ctx.putImageData(mark, 0, 0);
    const seen = ctx.getImageData(0, 0, 1, 1).data;
    if (seen[0] !== 19 || seen[1] !== 251 || seen[2] !== 7) throw new ProtectedChecksumError();
    if (original) return ctx.putImageData(original, 0, 0);
  } catch { throw new ProtectedChecksumError(); }
  ctx.fillStyle = C.bg;
  ctx.fillRect(0, 0, 1, 1);
}

// Contact sheet layout: cols × rows of 16:9 tiles on a 1280-wide sheet.
export function sheetLayout(count, cols) {
  const c = Math.max(1, Math.min(cols || (count <= 9 ? 3 : 4), count));
  const gap = 12, tileW = Math.floor((W - gap * (c + 1)) / c), tileH = Math.round(tileW * 9 / 16);
  const rows = Math.ceil(count / c);
  const labelH = tileW >= 300 ? 32 : 26;
  return { cols: c, rows, gap, tileW, tileH, labelH, width: W, height: gap + rows * (tileH + labelH + gap) };
}

export function paintSheetBase(sheet, layout) {
  const ctx = context(sheet);
  ctx.fillStyle = film.matte;
  ctx.fillRect(0, 0, layout.width, layout.height);
}

// Draws one frame canvas into tile n (0-based) with its label: number, time and lane.
export function paintTile(sheet, layout, n, frame, { label }) {
  const ctx = context(sheet);
  const x = layout.gap + (n % layout.cols) * (layout.tileW + layout.gap), y = layout.gap + Math.floor(n / layout.cols) * (layout.tileH + layout.labelH + layout.gap);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(frame, 0, 0, W, H, x, y, layout.tileW, layout.tileH);
  const size = layout.tileW >= 300 ? 16 : 13;
  font(ctx, 550, size);
  ctx.textBaseline = 'middle';
  const mid = y + layout.tileH + layout.labelH / 2;
  ctx.fillStyle = film.deck;
  ctx.fillRect(x, y + layout.tileH, layout.tileW, layout.labelH);
  ctx.fillStyle = film.action;
  ctx.fillRect(x + 12, mid - 2, 16, 4);
  ctx.fillStyle = film.light;
  ctx.textAlign = 'left';
  ctx.fillText(label, x + 38, mid + 1, layout.tileW - 48);
  ctx.textBaseline = 'alphabetic';
}
