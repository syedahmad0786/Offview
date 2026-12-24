// What the person is told after Offview restored its recordings (the worker's abxSafeReport), as plain sentences.
// Pure: no DOM, no chrome.*. A sentence is a list of parts: strings, and { name, id } for a recording that can be
// opened in Studio (its id is only ever used for the link, never shown). Names are shortened and quoted here;
// the caller escapes and may pass clean() to redact names (emails, keys) before they are shortened.

import { UNFINISHED, leftUnfinished } from './password-cleaning.js';

export const NAME_MAX = 40;
const LIST_MAX = 3;

export const HEADLINES = Object.freeze({
  store_recreated: 'The browser closed without warning and its recording store had to be rebuilt.',
  settings_lost: 'Offview\u2019s saved state in this browser was cleared, so it checked every recording again.',
  first_run: 'Offview started with empty storage and found copies of earlier recordings.',
  backup: 'Recordings were brought back from the backup folder.',
  damaged: '',
});

const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);

export function shortName(name, max = NAME_MAX) {
  const s = String(name || '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return s.slice(0, max - 1).replace(/[\s.,;:\u00b7-]+$/, '') + '\u2026';
}

function formatters(opts) {
  const base = { ...(opts.timeZone ? { timeZone: opts.timeZone } : {}) };
  const loc = opts.locale;
  const time = new Intl.DateTimeFormat(loc, { ...base, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const day = new Intl.DateTimeFormat(loc, { ...base, day: 'numeric', month: 'short' });
  const dayYear = new Intl.DateTimeFormat(loc, { ...base, day: 'numeric', month: 'short', year: 'numeric' });
  const ymd = new Intl.DateTimeFormat('en-CA', { ...base, year: 'numeric', month: '2-digit', day: '2-digit' });
  const now = opts.now ?? Date.now();
  const year = (t) => ymd.format(t).slice(0, 4);
  return {
    date: (t) => (year(t) === year(now) ? day : dayYear).format(t),
    // a time today needs no date; another day gets one
    moment: (t) => (ymd.format(t) === ymd.format(now) ? '' : (year(t) === year(now) ? day : dayYear).format(t) + ', ') + time.format(t),
  };
}

// The text of a "kept up to" note for an interrupted recording, as shown on its mark.
export function keptUntilText(t, opts = {}) {
  if (!(t > 0)) return 'Recording interrupted';
  return 'Kept up to ' + formatters(opts).moment(t);
}

function listParts(items, total, othersWord) {
  const out = [];
  items.forEach((it, i) => {
    if (i) out.push(i === items.length - 1 && total === items.length ? ' and ' : ', ');
    out.push(...it);
  });
  const more = total - items.length;
  if (more > 0) out.push(' and ' + plural(more, othersWord[0], othersWord[1]));
  return out;
}

// report: the worker's abxSafeReport. opts: { only?: id (Studio replay: only what concerns this recording),
// nameOf?: (item) => display name, clean?: (name) => name, now?, locale?, timeZone? }.
// Returns null when there is nothing to tell, else { reason, sentences: [[part]], ids: [...], tone: 'info' | 'warn' }
// (warn when something was lost or damaged).
export function safeNotice(report, opts = {}) {
  if (!report || typeof report !== 'object') return null;
  const reason = report.reason in HEADLINES ? report.reason : 'store_recreated';
  const fmt = formatters(opts);
  const only = opts.only != null ? String(opts.only) : null;
  const clean = typeof opts.clean === 'function' ? opts.clean : (x) => x;
  const nameOf = (it) => shortName(clean(String((opts.nameOf && opts.nameOf(it)) || it.name || '').trim()));
  const quoted = (it) => { const n = nameOf(it); return n ? "'" + n + "'" : ''; };
  const link = (it) => { const n = nameOf(it); return n ? ["'", { name: n, id: it.id }, "'"] : [{ name: 'an untitled recording', id: it.id }]; };
  const linkStart = (it) => { const p = link(it); if (p.length === 1) p[0] = { ...p[0], name: 'An untitled recording' }; return p; };

  const recovered = (Array.isArray(report.recovered) ? report.recovered : []).filter((r) => r && r.id && (!only || r.id === only));
  const lost = only ? [] : (Array.isArray(report.lost) ? report.lost : []).filter(Boolean);
  const damagedRaw = (Array.isArray(report.damaged) ? report.damaged : []).filter(Boolean);
  const damaged = new Map();
  for (const d of damagedRaw) if (d.id && (!only || d.id === only)) damaged.set(d.id, d);
  for (const r of recovered) if (r.damaged && !damaged.has(r.id)) damaged.set(r.id, { id: r.id, name: r.name, startedAt: r.startedAt, all: false });
  const unreadable = only ? 0 : damagedRaw.filter((d) => !d.id).length;

  if (!recovered.length && !lost.length && !damaged.size && !unreadable) return null;
  const sentences = [];
  const ids = new Set();

  if (only) {
    const r = recovered[0];
    if (r && r.interrupted) {
      sentences.push(['This recording was still running when the browser or the computer stopped without warning. It was kept up to ' + fmt.moment(r.keptUntil || r.endedAt) + '; the last moments may be missing.']);
    } else if (r) sentences.push(['This recording was restored after the browser closed without warning.']);
  } else if (HEADLINES[reason] && (recovered.length || lost.length || unreadable)) sentences.push([HEADLINES[reason]]);

  if (!only && recovered.length) {
    const shown = recovered.slice(0, LIST_MAX);
    shown.forEach((r) => ids.add(r.id));
    sentences.push([plural(recovered.length, 'recording was', 'recordings were') + ' restored: ', ...listParts(shown.map(link), recovered.length, ['other', 'others']), '.']);
    const live = recovered.filter((r) => r.interrupted);
    for (const r of live.slice(0, LIST_MAX)) {
      ids.add(r.id);
      sentences.push([...linkStart(r), ' was still recording: it was kept up to ' + fmt.moment(r.keptUntil || r.endedAt) + ', the last moments may be missing.']);
    }
    if (live.length > LIST_MAX) {
      const n = live.length - LIST_MAX;
      sentences.push([plural(n, 'other recording was', 'other recordings were') + ' still recording and end' + (n === 1 ? 's' : '') + ' at the last moment that was saved.']);
    }
  }

  if (lost.length || unreadable) {
    const one = (l) => {
      const n = quoted(l);
      const when = l.startedAt > 0 ? fmt.date(l.startedAt) : '';
      if (n) return n + (when ? ', ' + when : '') + (l.live ? ' (it was still recording)' : '');
      if (l.live && !when) return 'the recording that was in progress';
      return 'an untitled recording' + (when ? ' from ' + when : '');
    };
    if (lost.length) {
      const shown = lost.slice(0, LIST_MAX).map(one);
      const rest = lost.length - shown.length;
      sentences.push([plural(lost.length, 'recording', 'recordings') + ' could not be restored: ' + shown.join('; ') + (rest ? '; and ' + plural(rest, 'other', 'others') : '') + '.']);
    }
    if (unreadable) sentences.push([plural(unreadable, 'more recording was', 'more recordings were') + ' found but could not be read from disk, so ' + (unreadable === 1 ? 'it was' : 'they were') + ' not restored.']);
  }

  for (const d of [...damaged.values()].slice(0, LIST_MAX)) {
    ids.add(d.id);
    if (only) sentences.push([d.all ? 'Nothing in this recording can be read from disk any more. Its details are still here, and you can delete it.' : 'Part of this recording can no longer be read from disk. The rest still plays.']);
    else if (d.all) sentences.push(['Nothing in ', ...link(d), ' can be read from disk any more. You can still open it to see its details, or delete it.']);
    else sentences.push(['Part of ', ...link(d), ' can no longer be read from disk. The rest still plays.']);
  }
  if (damaged.size > LIST_MAX) {
    const n = damaged.size - LIST_MAX;
    sentences.push([plural(n, 'other recording', 'other recordings') + ' can no longer be read from disk in full.']);
  }
  if (!sentences.length) return null;
  return { reason, sentences, ids: [...ids], tone: lost.length || unreadable || damaged.size ? 'warn' : 'info' };
}

// The same sentences as plain text (for tests, screen readers and logs).
export const noticeText = (notice) => notice ? notice.sentences.map((s) => s.map((p) => typeof p === 'string' ? p : p.name).join('')).join(' ') : '';

// Marks for a recording row (library card, Studio header). s: a session row.
export function recordingMarks(s, opts = {}) {
  const out = [];
  if (!s) return out;
  if (s.damaged) {
    out.push({ kind: 'damaged', label: 'Damaged', detail: s.damaged.all ? 'Nothing can be played' : 'Part of this recording can no longer be read from disk. The rest still plays.' });
  }
  if (s.interrupted || s.stopReason === 'interrupted') {
    const t = s.interrupted?.keptUntil || s.endedAt;
    out.push({ kind: 'interrupted', label: 'Interrupted', detail: keptUntilText(t, opts) });
  }
  if (leftUnfinished(s)) out.push({ kind: 'cleaning', label: 'May show a password', detail: UNFINISHED });
  return out;
}
