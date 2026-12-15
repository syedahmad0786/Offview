const reasons = {
  lane: 'This lane has no recorded page.',
  gap: 'There is a gap in this recording.',
  loading: '',
  no_snapshot: 'Nothing was recorded in this lane yet at that time.',
  origin: '',
  stage: 'The recorded page could not be prepared.',
  scan_timeout: 'The page could not be checked for private details in time.',
  missing_mask: 'A part of this page the person covered could not be found.',
  viewport: 'The recorded page has a size that cannot be drawn.',
  snapshot_limit: 'The recorded page is too large to draw safely.',
  integrity: 'The picture failed its integrity check.',
  sandbox_decode: 'The picture failed its integrity check.',
  decode_timeout: 'The page picture took too long to draw.',
  decode: 'The page picture could not be decoded.',
  layout_timeout: 'The page layout took too long to draw.',
  replay: 'The recorded page could not be replayed.',
  text_rows: '',
};

export function omitted(site, omission) {
  const reason = reasons[omission];
  return { coverage: 'omitted', site: site || '', omission, ...(reason ? { reason } : {}) };
}

export function isFrameReason(code) {
  return typeof code === 'string' && (code === 'masked' || Object.hasOwn(reasons, code));
}

export function publicOmissionCounts(counts) {
  return Object.fromEntries(Object.entries(counts).filter(([code, n]) => Object.hasOwn(reasons, code) && Number.isSafeInteger(n) && n > 0));
}
