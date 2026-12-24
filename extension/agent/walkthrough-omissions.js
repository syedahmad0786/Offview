export const OMISSION = /The video is missing [^\n]*? of page footage[^\n]*?\.(?=\n|$)/;
export function walkthroughOmission(clips, { omitted, omittedMs }) {
  if (!omitted?.length || !(omittedMs > 0)) return '';
  const sites = new Map();
  let i = 0;
  for (const clip of clips) {
    if (!clip.site || !/^[a-z0-9.-]+$/i.test(clip.site)) continue;
    while (i < omitted.length && omitted[i].outToMs <= clip.outFromMs) i++;
    const range = omitted[i];
    const missing = range?.lane === clip.lane && range.outFromMs <= clip.outFromMs && range.outToMs >= clip.outToMs;
    const site = clip.site.toLowerCase();
    sites.set(site, missing && sites.get(site) !== false);
  }
  const whole = [...sites.values()].filter(Boolean).length;
  const extent = whole ? `, including every selected scene from ${whole === 1 ? 'one site' : whole + ' sites'}` : '';
  const duration = omittedMs < 1000 ? `${omittedMs} ms` : omittedMs === 1000 ? '1 second' : `${omittedMs / 1000} seconds`;
  return `The video is missing ${duration} of page footage${extent}.`;
}
