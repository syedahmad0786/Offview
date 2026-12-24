// How long an export will be, before it runs: the Length choice (Walkthrough, Full recording or the selection) and the
// video job it makes, apart from any markup so the Export dialog and a later inspector share it. The length comes from
// the same scene plan the export runs.
import { videoRangeStart } from './export-scenes.js';
import { scenePlanOf, storyAsk } from './walkthrough-plan.js';
import { cutRange, cutSummary, withCut } from './export-cut.js';
import { fmtTime } from './format.js';
import { codingOnly } from './conversation.js';
import { recordedEnd } from './recording-end.js';

export const LENGTHS = Object.freeze(['walkthrough', 'full', 'sel']);

// The one Length choice from its two remembered parts (the cut and the range): a selection wins while there is one.
export const lengthChoice = (p, sel) => (p.range === 'sel' && sel ? 'sel' : p.cut);
// Picking a length. The cut is kept when the selection is picked, so Whole recording comes back as it was.
export const chooseLength = (p, choice) => (choice === 'sel' ? { ...p, range: 'sel' } : LENGTHS.includes(choice) ? { ...p, range: 'all', cut: choice } : p);
// A selection plays every moment inside it.
export const jobCut = (p, sel) => (p.range === 'sel' && sel ? 'full' : p.cut);

// The recording time a video job covers. ctx: { sel, selected (tab ids), activity (videoActivity of the pages) }.
export function videoRange(model, p, { sel, selected, activity }) {
  return p.range === 'sel' && sel ? sel : cutRange(model, p.cut, videoRangeStart(model, selected, activity));
}

// The video job for a set of choices: the fields the scene plan reads. director: Director layout (or 9:16).
export function videoJob(model, p, ctx, { includeFailed = false, director = true } = {}) {
  const cut = jobCut(p, ctx.sel);
  // a title card per scene is Studio's own cut's: the walkthrough places its own cards
  return withCut({ ...p, cut, range: videoRange(model, p, ctx), tabIds: [...ctx.selected], includeFailed,
    ...(lengthChoice(p, ctx.sel) === 'full' && model.browserEnd && { settle: true }),
    titleCard: director && !!p.titleCard && cut !== 'walkthrough', layout: director ? 'director' : 'grid' }, cut);
}

// summary(job): the cut summary of a job, computed once per set of choices that change it.
export function lengthEstimator(model) {
  const cache = new Map();
  return (job) => {
    const key = JSON.stringify([job.cut, job.range, job.tabIds, job.speed, job.fps, job.notes, job.titleCard, job.layout, job.includeFailed, job.settle, job.story ? storyAsk(job) : 0]);
    if (!cache.has(key)) {
      if (cache.size > 32) cache.clear();
      cache.set(key, job.tabIds.length || codingOnly(model) ? cutSummary(scenePlanOf(model, job), job.range, { cut: job.cut, fps: job.fps, speed: job.speed, recordedTo: recordedEnd(model) }) : null);
    }
    return cache.get(key);
  };
}

// The line under the choice: "6:00 → 0:21" and what the cut did to get there. tabs: for Offview's walkthrough, how
// its tabs differ from the tabs chosen (walkthrough-plan.js storyTabs). simple: why this Walkthrough is Studio's
// simple cut and not Offview's directed walkthrough, or null.
export const SIMPLE_CUT = Object.freeze({
  long: 'This recording is too long for the directed walkthrough, so this is the simple cut: every action',
  none: 'The directed walkthrough could not be made for this recording, so this is the simple cut: every action',
  screen: 'Window and screen video use the simple cut. Select only page tabs for a directed walkthrough',
  failed: 'Including failed pages uses the simple cut. Exclude them for a directed walkthrough',
  grid: 'Grid uses the simple cut. Choose Director for a directed walkthrough',
  notes: 'Turning off note cards uses the simple cut. Turn them on for a directed walkthrough',
  saving: 'Simple cut while saving. Reopen Export when saving finishes',
  busy: 'Simple cut: the recording changed or Offview is busy. Reopen Export to retry',
  timeout: 'Simple cut: planning timed out. Reopen Export to retry',
  worker: 'Simple cut: the planner is unavailable. Reload Studio to retry',
  missing: 'Simple cut: recording unavailable. Check the library before exporting',
  index: 'Simple cut: page timing is missing. Record the pages again for a directed walkthrough',
  privacy: 'Simple cut: text protection could not be verified. Review the recording before exporting',
  pages: 'Simple cut: no selected page can be replayed. Select a loaded page for a directed walkthrough',
  plan: 'Simple cut: the selected tabs could not be directed together. Try fewer tabs',
});
export function lengthLine(s, choice, tabs = null, simple = null) {
  const arrow = `${fmtTime(s.sourceMs)} → ${fmtTime(s.videoMs)}`;
  const pace = s.speed > 1 ? `, at ${s.speed}x` : '';
  const cards = s.cardsMs >= 1000 ? `; ${fmtTime(s.cardsMs)} of title and note cards added` : '';
  if (choice === 'sel') return { arrow, detail: `The selection, every moment${pace}${cards}` };
  if (choice === 'full') return { arrow, detail: `Every recorded moment, start to end${pace}${cards}` };
  const waits = [s.shortenedMs > 0 && `${fmtTime(s.shortenedMs)} of waiting plays faster`, s.skippedMs >= 1000 && `${fmtTime(s.skippedMs)} left out`].filter(Boolean);
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const more = [tabs?.also > 0 && `also shows ${n(tabs.also, 'tab that was only read', 'tabs that were only read')}`,
    tabs?.without > 0 && `leaves out ${n(tabs.without, 'tab', 'tabs')} with nothing new (tick ${tabs.without === 1 ? 'it' : 'one'} again to show it)`,
    tabs?.cannot > 0 && `cannot show ${n(tabs.cannot, 'ticked tab', 'ticked tabs')}: no page to show (blank or failed to load)`].filter(Boolean);
  const lead = !s.story && Object.hasOwn(SIMPLE_CUT, simple) ? SIMPLE_CUT[simple] : 'Every action';
  return { arrow, detail: `${lead}${waits.length ? `; ${waits.join(', ')}` : ''}${pace}${cards}${more.length ? `; ${more.join(', ')}` : ''}` };
}
