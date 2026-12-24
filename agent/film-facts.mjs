// What an agent's walkthrough says of itself, when Studio's film with the real video took the place of the drawn one
// (agent/jobs.mjs). The timing file, the guide and the answer were written with the drawn film. Here they get what the
// delivered film showed, as it was drawn (extension/core/film-video.js filmLog). Pure.
import { OMISSION, walkthroughOmission } from '../extension/agent/walkthrough-omissions.js';
import { GAVE_WAY, NO_EXCEPTIONS, footageLine } from '../extension/core/walkthrough-report.js';

const overlap = (c, [from, to]) => Math.max(0, Math.min(to, c.outToMs) - Math.max(from, c.outFromMs));

// How many of the shots show real video for at least half of their time.
export const realShots = (map, film) => map.clips.filter(c => film.filmed.reduce((ms, s) => ms + overlap(c, s), 0) >= (c.outToMs - c.outFromMs) / 2).length;

// What the answer says of the real video.
export function realSentence(map, film, real = realShots(map, film)) {
  const ms = film.gaveWay.reduce((n, [from, to]) => n + to - from, 0), whole = !ms && !film.omitted.length;
  return (real === map.clips.length ? whole ? 'Real video: every shot shows the real video of its tab.' : 'Real video: the shots show the real video of their tab.'
    : `Real video: ${real} of ${map.clips.length} shots show the real video of their tab. The others show the rebuilt page, because the video was not there or stood still when the page changed, or it was hidden.`) +
    (ms ? ` For ${ms / 1000} seconds the rebuilt page stands in for a real picture that could not be had.` : '');
}

// map: the timing file. report: the guide's text, or null. warnings: the sentences of the answer. film: { filmed, held, omitted, gaveWay }.
export function filmFacts({ map, report = null, warnings = [] }, film) {
  // one entry for each shot it falls in, with the tab and the moment of the recording
  const entries = spans => spans.flatMap(span => map.clips.filter(c => overlap(c, span)).map((c, i) => {
    const from = Math.max(span[0], c.outFromMs);
    return { lane: c.lane, outFromMs: from, outToMs: Math.min(span[1], c.outToMs), srcMs: !i && span[2] != null ? span[2] : Math.round(c.srcFromMs + (from - c.outFromMs) * (c.speed || 1)) };
  }));
  const { held: _, ...rest } = map, omitted = entries(film.omitted), held = entries(film.held), gaveWay = entries(film.gaveWay);
  const said = walkthroughOmission(map.clips, { omitted, omittedMs: omitted.reduce((ms, s) => ms + s.outToMs - s.outFromMs, 0) });
  const had = warnings.some(w => OMISSION.test(w));
  if (report) {
    for (const [label, list] of [['Missing', map.omitted], ['Held frame', map.held]]) for (const e of list || []) report = report.replace(footageLine(label, e) + '\n', '');
    const lines = [...omitted.map(e => footageLine('Missing', e)), ...held.map(e => footageLine('Held frame', e)), ...gaveWay.map(e => footageLine(GAVE_WAY, e))];
    report = report.replace(NO_EXCEPTIONS + '\n', '').replace(/(### Footage exceptions\n\n)([\s\S]*)$/, (all, head, others) => head + (lines.join('\n') + (lines.length ? '\n' : '') + others || NO_EXCEPTIONS + '\n'));
    report = report.replace(new RegExp(`^> ${OMISSION.source}\\n(\\n(?!>))?`, 'm'), '');
    if (said) report = report.replace(/^(?:# [^\n]+\n+)?/, heading => `${heading}> ${said}\n${report.slice(heading.length).startsWith('>') ? '' : '\n'}`);
  }
  return { map: { ...rest, omitted, ...(held.length && { held }), ...(gaveWay.length && { gaveWay }) }, report,
    warnings: had ? warnings.map(w => w.replace(OMISSION, () => said)).filter(Boolean) : [...warnings, ...(said ? [said] : [])] };
}
