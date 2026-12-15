import '../shared/privacy.js';
import { firstFrameAt, sourceTime } from '../core/edit-list.js';
import { upperBound, urlAt } from '../core/session.js';
import { plainClips } from '../core/plain-video.js';

const MAX_HOLD_MS = 1500;

export function reloadWindow(tile, before, t, { steps, session }, settings) {
  if (!before || before.tabId !== tile.tab.tabId || !tile.pages?.length) return null;
  const { tab, pages } = tile;
  const index = upperBound(pages, before.t);
  const previous = pages[index - 1], next = pages[index];
  if (!previous || !next || previous.until <= before.t || previous.until > t ||
      previous.until !== next.since || next.meta < next.since || t >= next.ts || next.ts - before.t > MAX_HOLD_MS) return null;
  let nav;
  for (let i = upperBound(steps, before.t); i < steps.length && steps[i].ts < next.ts; i++) {
    const s = steps[i];
    if (s.tabId !== tab.tabId) continue;
    if (!nav && s.ts === next.since && s.kind === 'nav') nav = s;
    else if (['nav', 'spa', 'excluded', 'click', 'key', 'type', 'select', 'toggle', 'scroll'].includes(s.kind)) return null;
  }
  if (!nav?.url || nav.urlPartial || !URL.canParse(nav.url) || new URL(nav.url).origin !== next.origin ||
      !URL.canParse(before.url) || new URL(before.url).origin !== previous.origin) return null;
  if (nav.url !== before.url && urlAt(tab, before.t) !== before.url) return null;
  const P = globalThis.ABX.privacy;
  if ([settings, session.settings].some(s => s && [before.url, nav.url].some(url => P.privateFor(url, s) || P.excludedBy(url, s)))) return null;
  return { ...next, url: nav.url };
}

export function validLanding(tab, before, page, t) {
  if (t < page.ts || t >= page.until || t - before.t > MAX_HOLD_MS || tab.closedAt && tab.closedAt <= t) return false;
  const intersects = span => span.t0 <= t && span.t1 >= before.t;
  return !tab.life?.some(intersects) && !tab.failed?.some(intersects) &&
    !tab.clicks?.some(c => c.ts > before.t && c.ts < page.ts) &&
    !tab.navs.some(n => n.ts > before.t && n.ts <= t && (n.urlPartial || n.url !== page.url));
}

export function pageBlock(o, lane, t) {
  const pages = lane.pages || [];
  const index = upperBound(pages, t, 'fromMs') - 1;
  const page = pages[index];
  if (page?.excluded) return { coverage: 'masked', site: '' };
  if (o.timeline.gaps.some(g => g.lane === lane.lane && g.fromMs <= t && t < g.toMs)) {
    return { coverage: 'omitted', site: '', reason: 'There is a gap in this recording.' };
  }
  if (!page || page.readyMs != null && t >= page.readyMs) return null;
  const P = globalThis.ABX.privacy;
  if (pages[index - 1]?.excluded || [o.settings, o.session.settings].some(s => s && (P.privateFor(page.url, s) || P.excludedBy(page.url, s)))) return { coverage: 'masked', site: '' };
  return { coverage: 'omitted', site: '', loading: page.readyMs != null };
}

function boundedLanding({ item, fps, k, lane, tab, start, blur }) {
  if (!k || !lane.pages) return null;
  const before = sourceTime(item, k - 1, fps);
  const index = upperBound(lane.pages, before, 'fromMs');
  const page = lane.pages[index];
  if (!page?.url || page.readyMs == null || page.fromMs > sourceTime(item, k, fps) || page.readyMs - before > MAX_HOLD_MS) return null;
  const end = firstFrameAt(item, fps, page.readyMs);
  if (end <= k || end === item.frames || (end - k) * 1000 > fps * MAX_HOLD_MS) return null;
  const after = sourceTime(item, end, fps);
  if (lane.pages[index + 1]?.fromMs <= after) return null;
  const intersects = s => s.t0 <= start + after && s.t1 >= start + before;
  if (tab.life?.some(intersects) || tab.failed?.some(intersects)) return null;
  if (blur?.some(b => (b.lane == null || b.lane === item.lane) && (b.from == null || b.from <= after && b.to > before))) return null;
  return { before, page, end, after };
}

export function landingFrame(ctx) {
  const window = boundedLanding(ctx);
  if (!window) return null;
  const { before, after, page, end } = window;
  if (ctx.tab.navs.some(n => n.ts > ctx.start + before && n.ts <= ctx.start + after && n.url !== page.url)) return null;
  return end;
}

export function redirectedLoad(o, ctx, omittedFrames) {
  const window = boundedLanding(ctx);
  if (!window) return null;
  const { before, after, page, end } = window;
  const { lane, tab, start, k, fps } = ctx;
  if ((omittedFrames + end - k) * 1000 > fps * MAX_HOLD_MS || after !== page.readyMs || after >= lane.openToMs ||
      before < lane.firstPageMs || pageBlock(o, lane, before) || pageBlock(o, lane, after) ||
      o.timeline.gaps.some(g => g.lane === lane.lane && g.fromMs <= after && g.toMs > before)) return null;
  const changes = tab.navs.filter(n => n.ts > start + before && n.ts <= start + after && n.url !== page.url);
  const P = globalThis.ABX.privacy;
  if (!changes.length || changes.some(n => !n.url || n.urlPartial || n.ts < start + page.fromMs ||
      !URL.canParse(page.url) || !URL.canParse(n.url) || new URL(n.url).origin !== new URL(page.url).origin ||
      [o.settings, o.session.settings].some(s => s && (P.privateFor(n.url, s) || P.excludedBy(n.url, s))) ||
      !o.timeline.steps.some(s => s.lane === lane.lane && s.t === n.ts - start && s.kind === 'spa'))) return null;
  if (o.timeline.steps.some(s => s.t > before && s.t < after && !['nav', 'spa'].includes(s.kind)) ||
      o.plainActivity.some(a => a.ts > start + before && a.ts < start + after)) return null;
  return end;
}

export function unavailableSample(o, item, fps, loading) {
  const lane = o.timeline.lanes[item.lane - 1];
  const tab = o.model.tabs[item.lane - 1];
  for (let k = 0; k < item.frames; k++) {
    const t = sourceTime(item, k, fps);
    const block = pageBlock(o, lane, t);
    if (!block) continue;
    if (block.loading) {
      const ctx = { item, fps, k, lane, tab, start: o.model.start };
      let end = landingFrame(ctx);
      if (end == null && loading) {
        end = redirectedLoad(o, ctx, loading.frames);
        if (end != null) loading.frames += end - k;
      }
      if (end == null) return { t, reason: 'loading' };
      k = end - 1;
    } else {
      return { t, reason: block.coverage === 'masked' ? 'masked' : block.loading === false ? 'no_snapshot' : 'gap' };
    }
  }
  return null;
}

function completeReload(o, clips, i, fps, t, gestures) {
  const item = clips[i], next = clips[i + 1], after = clips[i + 2];
  if (!next) return false;
  const lane = o.timeline.lanes[item.lane - 1], other = o.timeline.lanes[next.lane - 1];
  const page = lane.pages[upperBound(lane.pages, t, 'fromMs') - 1];
  const ready = page.readyMs;
  const loading = firstFrameAt(item, fps, page.fromMs);
  if (ready < item.to || ready >= lane.openToMs || !loading) return false;
  const before = sourceTime(item, loading - 1, fps);
  if (o.model.tabs[lane.lane - 1].navs.findLast(n => n.ts <= o.model.start + before)?.url !== page.url ||
      o.timeline.gaps.some(g => g.lane === lane.lane && g.fromMs <= ready && g.toMs > before)) return false;
  const origin = clips[0].from;
  const frame = Math.floor((ready - origin) * fps / 1000);
  const cut = origin + Math.round((frame + 1) * 1000 / fps);
  const count = frame + 1 - next.outFrame;
  const join = count >= next.frames;
  if (count <= 0 || cut > lane.openToMs || join && (after?.lane !== lane.lane || ready >= after.to)) return false;
  const first = sourceTime(next, 0, fps);
  const resume = join ? clips.find((c, j) => j > i + 1 && c.lane === next.lane) : next;
  if (!resume) return false;
  const later = sourceTime(resume, join ? 0 : count, fps);
  const tab = o.model.tabs[other.lane - 1], start = o.model.start;
  const intersects = s => s.t0 <= start + later && s.t1 >= start + next.from;
  if (pageBlock(o, other, first) || pageBlock(o, other, later) || later >= other.openToMs ||
      other.pages?.some(p => p.fromMs > first && p.fromMs <= later) ||
      tab.navs.some(n => n.ts > start + first && n.ts <= start + later) ||
      o.timeline.gaps.some(g => g.lane === other.lane && g.fromMs <= later && g.toMs > next.from) ||
      tab.life?.some(intersects) || tab.failed?.some(intersects)) return false;
  const displaced = s => s.lane === next.lane && s.t >= next.from && s.t < later;
  if (gestures.some(displaced) || o.timeline.steps.some(s => displaced(s) && !(s.kind === 'spa' && s.t < first))) return false;
  const extended = { ...item, to: join ? after.to : cut, frames: (join ? after.outFrame + after.frames : frame + 1) - item.outFrame,
    samples: { ...item.samples } };
  const tail = join ? extended : { ...next, from: cut, outFrame: frame + 1, frames: next.frames - count, samples: {} };
  const retained = join ? after : next;
  for (const [k, sample] of Object.entries(retained.samples)) {
    const index = retained.outFrame + Number(k) - tail.outFrame;
    if (index >= 0) tail.samples[index] = sample;
  }
  extended.samples[frame - item.outFrame] ??= ready;
  if (unavailableSample(o, extended, fps) || !join && unavailableSample(o, tail, fps)) return false;
  if (join) clips.splice(i, 3, extended);
  else clips.splice(i, 2, extended, tail);
  return true;
}

export function protectedPlainPlan(o, fps) {
  const tl = o.timeline;
  const pages = tl.lanes.filter(l => l.kind === 'page').map(l => ({ ...l, snapshots: l.pages?.map(p => p.readyMs) }));
  const lanes = new Map(pages.map(l => [l.tabId, l.lane]));
  const gestures = o.plainActivity.map(a => ({ lane: lanes.get(a.tabId), t: a.ts - o.model.start }));
  const unfinished = [];
  for (const lane of pages) {
    const last = lane.pages?.at(-1);
    if (!last?.url || last.readyMs != null || last.fromMs >= tl.durationMs || lane.openToMs < tl.durationMs) continue;
    const tab = o.model.tabs[lane.lane - 1];
    const since = o.model.start + last.fromMs;
    if (tab.navs.findLast(n => n.ts < since)?.url !== last.url || tab.life?.some(s => s.t1 >= since) ||
        pageBlock(o, lane, last.fromMs)?.loading !== false) continue;
    if (gestures.some(g => g.lane === lane.lane && g.t >= last.fromMs) ||
        tl.steps.some(s => s.lane === lane.lane && s.t >= last.fromMs && s.kind !== 'nav')) continue;
    unfinished.push({ lane: lane.lane, t: last.fromMs });
  }
  const steps = tl.steps.filter(s => !unfinished.some(u => u.lane === s.lane && u.t === s.t));
  const clips = plainClips(pages, steps, tl.durationMs, fps, gestures);
  const loading = { frames: 0 };
  for (const [i, item] of (clips || []).entries()) {
    const issue = unavailableSample(o, item, fps, loading);
    if (issue?.reason === 'loading' && completeReload(o, clips, i, fps, issue.t, gestures)) continue;
    if (issue) return { issue: { ...issue, lane: item.lane } };
  }
  return { clips, unfinished, ...(loading.frames && { partial: true }) };
}
