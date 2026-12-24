// Packs the timeline's step-marker glyphs so that none overlap: markers recorded close together are wide glyphs
// centred on their time, so each one that would touch its neighbour is offset sideways (its time still shows on hover).
// Ported to plain JS from PostHog's seekbarTickOffsets.ts (resolveOverlappingGlyphs):
//   https://github.com/PostHog/posthog/blob/91bf421c39/frontend/src/scenes/session-recordings/player/controller/seekbarTickOffsets.ts
//   commit 91bf421c39, MIT, PostHog Inc. (full licence in ../THIRD_PARTY_NOTICES.md)

export const GLYPH_GAP_PX = 2;

// glyphs: [{ index, position, widthPx }], position = the glyph's horizontal centre as a percentage (0-100) of the bar.
// Returns offsets in pixels keyed by glyph index; a glyph that needs no moving is absent from the map.
export function resolveOverlappingGlyphs(glyphs, containerWidthPx, gapPx = GLYPH_GAP_PX) {
  const offsets = new Map();
  if (!(containerWidthPx > 0) || !glyphs || glyphs.length < 2) return offsets;

  const sorted = [...glyphs].sort((a, b) => a.position - b.position);
  const naturalLefts = sorted.map((g) => (g.position / 100) * containerWidthPx - g.widthPx / 2);
  const lefts = [];

  // left to right, pushing each glyph clear of the one before it
  for (let i = 0; i < sorted.length; i++) {
    const earliest = i === 0 ? 0 : lefts[i - 1] + sorted[i - 1].widthPx + gapPx;
    lefts.push(Math.max(naturalLefts[i], earliest, 0));
  }

  // right to left, so a run that would extend past the end of the bar is packed back towards the start (otherwise
  // every glyph in the run pins to the same maximum left edge and they overlap again)
  for (let i = sorted.length - 1; i >= 0; i--) {
    const rightBound = i === sorted.length - 1 ? containerWidthPx : lefts[i + 1] - gapPx;
    lefts[i] = Math.min(lefts[i], rightBound - sorted[i].widthPx);
  }

  sorted.forEach((g, i) => {
    // a run wider than the whole bar cannot be separated: keep it on screen and let it overlap rather than push
    // glyphs off the left edge where they would be invisible
    const left = Math.max(0, lefts[i]);
    const offset = left - naturalLefts[i];
    if (offset !== 0) offsets.set(g.index, offset);
  });

  return offsets;
}
