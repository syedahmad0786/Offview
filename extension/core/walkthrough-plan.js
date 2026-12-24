// One walkthrough: the director's cut (core/story.js) as the scene plan Studio's renderers play
// (core/export-scenes.js buildScenePlan's shape), so the task's own walkthrough, an agent's video with cut
// "walkthrough" and Studio's Length "Walkthrough" are the same clips, in the same order, for the same number of
// frames. Pure.
import { taskPlan } from './task-waits.js';
import { buildScenePlan } from './export-scenes.js';
import { plainScenePlan } from './plain-video.js';
import { EDIT_LIMITS, shorten } from './edit-list.js';
import { listBullets, saidText } from './aside-display.js';
import { CHAT_HIDDEN } from './conversation.js';

const reveal = c => c.asideThrough == null ? {} : { asideFrom: c.asideFrom, asideThrough: c.asideThrough, ...(c.asideBatch && { asideBatch: c.asideBatch }) };
const pageTiming = c => ({ ...(c.tool != null ? { tool: c.tool } : {}), ...(c.leadMs != null ? { leadMs: c.leadMs } : {}), ...(c.inclusiveEnd && { inclusiveEnd: true }) });

export function spanTime(span, elapsed) {
  if (span.leadMs == null) return span.from + elapsed;
  return Math.max(span.from, Math.min(span.inclusiveEnd ? span.to : span.to - 1, span.from + elapsed - span.leadMs));
}

// The edit played `speed` times faster: every clip's speed, cards as they are.
export function atSpeed(edit, speed = 1) {
  if (!(speed > 0) || speed === 1) return edit;
  return { ...edit, segments: edit.segments.map((s) => (s.card ? s : { ...s, speed: Math.min(EDIT_LIMITS.maxSpeed, Math.round((s.speed || 1) * speed * 100) / 100) })) };
}

// What the worker hands Studio (agent/media-router.js, the person's walkthrough): the compiled cut and what the
// plan needs besides. Plain data, so it travels in an export job.
//   compiled: compileEdit's result. lanes: [{ lane, tabId, site }]. start: the recording's start (epoch ms).
//   sources: for each item, where a card's text came from ({ note: ms, as: 'title' | 'text' | 'both' } |
//   { message: ms } | { message: ms, as: 'subtitle' } for the opening card | null), so an export that shows unblurred text can draw the person's own words in the same
//   card for the same frames (ownCard).
export function storyForPlan(compiled, { lanes, start, fps, speed = 1, sources = [] }) {
  return { fps, speed, start, lanes: lanes.map((l) => ({ lane: l.lane, tabId: l.tabId, site: l.site })),
    items: compiled.items.map((it, i) => (it.kind === 'card'
      ? { kind: 'card', role: it.role, title: it.title, text: it.text || '', frames: it.frames, ...(it.asideAt != null ? { asideAt: start + it.asideAt, ...reveal(it) } : {}), ...(sources[i] ? { src: sources[i] } : {}) }
      : { kind: 'clip', lane: it.lane, from: it.from, to: it.to, speed: it.speed, frames: it.frames, ...pageTiming(it) })) };
}

// the small line over a card: what kind of card it is
const labelOf = (c) => (c.role === 'title' ? 'Recording' : c.src?.message != null ? 'Conversation' : c.src?.note != null ? 'Note' : 'Walkthrough');

// The scene plan of a story. range: the recording time the video is said to cover ({ from, to }, epoch ms), for
// what was left out. Cards lead the scene of the clip after them; cards after the last clip are a scene of their
// own on the last clip's tab (spans: [], at: the moment its page stands at).
// cards: false leaves the cards out (the protected text renderer draws none).
export function planFromStory(story, { range = null, cards: withCards = true } = {}) {
  const { fps, speed = 1, start } = story;
  const dt = 1000 / fps * speed;
  const plan = { dt, frames: 0, skippedMs: 0, failedMs: 0, fastMs: 0, fastFrames: 0, scenes: [], story: true };
  const tabOf = new Map(story.lanes.map((l) => [l.lane, l]));
  const shown = [];
  let cards = [], scene = null;
  const card = (c) => ({ label: labelOf(c), title: c.title, text: c.text, frames: c.frames, ...(c.asideAt != null ? { asideAt: c.asideAt, ...reveal(c) } : {}), ...(c.src ? { src: c.src } : {}) });
  const open = (tabId, site, at) => {
    const cardFrames = cards.reduce((sum, c) => sum + c.frames, 0);
    scene = { tabId, site, outputFrame: plan.frames, cardFrames, frames: cardFrames, spans: [], ...(cards.length ? { notes: cards.map(card) } : {}), ...(at != null ? { at } : {}) };
    plan.scenes.push(scene);
    plan.frames += cardFrames;
    cards = [];
  };
  for (const it of story.items) {
    if (it.kind === 'card') { if (withCards) cards.push(it); continue; }
    const l = tabOf.get(it.lane);
    if (!l) continue;
    if (!scene || scene.tabId !== l.tabId || cards.length) open(l.tabId, l.site);
    // rate: recording ms per frame over the plan's own step, as a walkthrough wait has it
    const rate = it.speed / speed;
    const from = start + it.from, to = start + it.to;
    scene.spans.push({ from, to, frames: it.frames, ...(Math.abs(rate - 1) > 1e-9 ? { rate } : {}), ...pageTiming(it) });
    scene.frames += it.frames;
    plan.frames += it.frames;
    shown.push([from, to]);
    if (rate > 1 + 1e-9) { plan.fastMs += to - from; plan.fastFrames += it.frames; }
  }
  if (cards.length && scene) open(scene.tabId, scene.site, scene.spans.at(-1)?.to ?? scene.at);
  else if (cards.length && cards.every(c => c.asideAt != null)) open(null, 'Conversation', cards[0].asideAt);
  // recording time the video does not show: the range less the union of what the clips show
  if (range) {
    let covered = 0, end = -Infinity;
    for (const [a, b] of shown.map(([a, b]) => [Math.max(a, range.from), Math.min(b, range.to)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
      covered += Math.max(0, b - Math.max(a, end));
      end = Math.max(end, b);
    }
    plan.skippedMs = Math.max(0, range.to - range.from - covered);
  }
  return plan;
}

// A card's lines as the recording has them, for an export the person chose to make without blur: the note or the
// message the card was made from, cut to the card's limits. The card keeps its frames: nothing is timed from this
// text. model: Studio's model (steps, chat). -> { title, text } or null when the card has no source in the model.
export function ownCard(card, model, start) {
  const src = card?.src;
  if (!src || !model) return null;
  const near = (ts, t) => Math.abs(Math.round(ts - start) - t) <= 1;
  if (src.message != null) {
    // a message said after the last page change stands at the end on the timeline
    const m = (model.chat || []).find((c) => near(Math.min(model.end ?? c.ts, c.ts), src.message));
    // the agent's own words as the story's card has them (core/story.js): a list's items apart, no Markdown marks
    const words = m && (m.role === 'person' ? String(m.text || '') : saidText({ ...m, text: listBullets(String(m.text || '')) }));
    // the opening card: the recording's name with the request under it (core/story.js narration)
    // A name that repeats the conversation was hidden with it (CHAT_HIDDEN, core/conversation.js): it stays hidden.
    if (m && src.as === 'subtitle') {
      const name = typeof model.session?.name === 'string' && card.title !== CHAT_HIDDEN ? model.session.name.trim() : '';
      return { title: name ? shorten(name, EDIT_LIMITS.maxText) : card.title, text: shorten(words.replace(/\s+/g, ' '), EDIT_LIMITS.maxText) };
    }
    return m ? { title: card.title, text: shorten(words.replace(/\s+/g, ' '), EDIT_LIMITS.maxCardText) } : null;
  }
  if (src.note == null) return null;
  const n = (model.steps || []).find((s) => s.kind === 'note' && near(s.ts, src.note));
  if (!n) return null;
  const text = String(n.text || '').replace(/\s+/g, ' ').trim(), title = String(n.title || n.target || n.label || '').replace(/\s+/g, ' ').trim();
  if (src.as === 'title') return { title: shorten(text, EDIT_LIMITS.maxText), text: card.text };
  if (src.as === 'text') return { title: card.title, text: shorten(text, EDIT_LIMITS.maxCardText) };
  return { title: shorten(title, EDIT_LIMITS.maxText) || card.title, text: card.text ? shorten(text, EDIT_LIMITS.maxCardText) : '' };
}

// The plan of a video job: the director's cut when the job carries its story (Length Walkthrough, one lane at a
// time), else Studio's own scene plan (Full recording, a selection, the grid).
export const storyApplies = (job) => !!job && job.skip === true && job.layout === 'director' && !!job.story;
export function scenePlanOf(model, job) {
  if (job.presentation === 'task' && !job.whole) return taskPlan(model, job);
  if (job.presentation === 'plain') {
    const plan = plainScenePlan(model, job);
    if (plan) return plan;
  }
  return storyApplies(job) ? planFromStory(job.story, { range: job.range, cards: job.notes !== false }) : buildScenePlan(model, job);
}
// Whether a video job asks for Offview's walkthrough: Length Walkthrough, one tab at a time, with its notes, pages
// that failed to load left out and no title card per scene. Any other choice is Studio's own cut.
export const wantsStory = (job) => !!job && job.kind !== 'sop' && job.skip === true && job.layout === 'director' && job.notes !== false && !job.includeFailed && !job.titleCard;
// The job with its story: it shows the story's tabs (a tab that was only read is in the walkthrough too).
export function withStory(job, story) {
  if (!story) return job;
  const lanes = new Set(story.items.filter((it) => it.kind === 'clip').map((it) => it.lane));
  return { ...job, story, tabIds: story.lanes.filter((l) => lanes.has(l.lane) && l.tabId != null).map((l) => l.tabId) };
}
// How the walkthrough's tabs differ from the tabs chosen for the video (page tab ids). A person's ticks bind: a tab
// they left out is never shown, and a tab they ticked by hand (job.kept) is shown at least once.
//   also: tabs it shows that were not chosen (a tab that was only read gets a short look)
//   without: tabs ticked by default that it leaves out (nothing new on them); the director decides those
//   cannot: tabs ticked by hand that have no page to show (blank, failed to load), so no walkthrough can show them
export function storyTabs(job, chosen) {
  if (!job?.story) return { also: 0, without: 0, cannot: 0 };
  const shown = new Set(job.tabIds), picked = new Set(chosen), kept = new Set(job.kept || []);
  const out = [...picked].filter((id) => !shown.has(id));
  return { also: [...shown].filter((id) => !picked.has(id)).length, without: out.filter((id) => !kept.has(id)).length, cannot: out.filter((id) => kept.has(id)).length };
}
// What Studio asks the worker for: the frame rate, the speed, the tabs the person left out (job.left) and the tabs
// they ticked by hand (job.kept).
const ids = (list) => [...new Set(list || [])].sort((a, b) => a - b);
export const storyAsk = (job) => ({ fps: job.fps === 30 ? 30 : 15, speed: [1, 2, 4].includes(job.speed) ? job.speed : 1, hidden: ids(job.left), keep: ids(job.kept) });

// What the plan plays, for a result an agent reads and for comparing two surfaces: clips and cards in output order.
export function planOutline(plan, fps) {
  const out = [];
  for (const s of plan.scenes) {
    for (const c of s.notes || (s.cardFrames ? [{ title: s.site, frames: s.cardFrames }] : [])) out.push({ card: c.title, frames: c.frames });
    for (const p of s.spans) out.push({ tabId: s.tabId, fromMs: Math.round(p.from), toMs: Math.round(p.to), frames: p.frames, ...(p.rate ? { rate: Math.round(p.rate * 100) / 100 } : {}) });
  }
  return { frames: plan.frames, durationMs: Math.round(plan.frames * 1000 / fps), items: out };
}
