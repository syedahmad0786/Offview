// Asks every frame of a filmed tab about a picture, in a person's own browser: one script call for all frames, with
// nothing switched on in them. (An agent browser asks over its debugging pipe: agent/page-targets.mjs.) The answers are
// picture-guard.js's. Same interface as pageTargets(): ids, session, check, close.
import { delay } from './delay.js';

// What the frames of a page say together: a reason of one is a reason of all, and all must have been drawn.
const merge = (a, b) => ({ reason: a.reason || b.reason, since: a.since || b.since, rich: a.rich || b.rich,
  clearAt: a.clearAt == null || b.clearAt == null ? null : Math.max(a.clearAt, b.clearAt) });

const SOON_MS = 30;          // several changes in one go are one change
const RETRY_MS = 500;
const LEFT_MS = 100;         // a frame that went is off the screen this long after Chrome told of it, where nobody could see it when asked
const TRIES = 8;             // questions in a row that one frame leaves without an answer, over at least
const SILENT_MS = 8000;      // this time: a frame that is just loading takes its time
const REST_MS = 15000;

const ask = (content, recording) => globalThis.__offviewPictures?.check(content, recording) ?? null;
const redraw = () => { globalThis.__offviewPictures?.redraw(); };

// guard(tabId, id): puts the guard into this document. Chrome tells of no document in a frame that never got a page, so
// only the question finds them. blank(ids): a frame was accepted that shows only Chrome's own error page.
export function tabFrames(pipe, { recording, guard = () => {}, blank = () => {}, silentMs = SILENT_MS }) {
  const pages = new Map();
  const run = (tabId, func, args = []) => chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func, args });

  async function watch(page) {
    const { sessionId } = await pipe.send('Target.attachToTarget', { targetId: page.target, flatten: true });
    await pipe.send('Page.enable', {}, sessionId);
    if (pages.get(page.target) === page) page.session = sessionId;
  }

  // What was drawn before a frame went or changed can stay on screen until everything is drawn again. Until every frame
  // has been told so, each picture is refused; from then on the guards refuse those taken before it was done.
  function changed(target) {
    const page = pages.get(target);
    if (!page) return;
    page.version++;
    page.anew = true;
    page.redrawing ||= (async () => {
      while (page.anew && pages.get(target) === page) {
        await delay(SOON_MS);
        page.anew = false;
        const told = await run(Number(target), redraw).then(() => true, () => false);
        if (told) continue;
        page.anew = true;
        await delay(RETRY_MS);
      }
      page.redrawing = null;
    })();
  }

  // Chrome's own page for an address that failed takes no script and shows nothing of the site. Only Chrome can say that a
  // frame holds it, asked for that one document at that moment; any other refusal is a no.
  async function failed(tabId, { documentId }) {
    const why = await chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, func: ask, args: [] }).then(() => '', (e) => e.message);
    return /is showing error page/.test(why);
  }

  function event({ method, params, sessionId }) {
    if (method === 'Target.targetCreated') {
      const target = params.targetInfo.targetId, page = { target, version: 0, anew: false, redrawing: null, silent: new Map(), restUntil: 0, guarded: new Map(), known: new Map(), unlisted: new Set(), young: new Set(), filled: new Set(), leftAt: 0, session: null };
      pages.set(target, page);
      watch(page).catch(() => {});
    } else if (method === 'Target.targetDestroyed') pages.delete(params.targetId);
    const page = pages.get(sessionId);
    if (!page) return;
    // A new frame that a picture can show is in the list the next question compares with, and must answer.
    if (method === 'Page.frameAttached') page.young.add(params.frameId);
    else if (method === 'Page.frameDetached' && params.reason !== 'swap') {
      // One that came and went between two questions was never asked. Of any other, the next list tells.
      page.leftAt = Date.now();
      if (page.young.delete(params.frameId)) changed(sessionId);
    } else if (method === 'Page.frameNavigated' && !params.frame?.parentId) committed(sessionId, 0);
  }

  // Another document is in a frame. No picture taken until now counts then: the earlier one cannot be asked any more. Only
  // one that could be seen when it was last asked also makes the whole page draw again, or advertising, which loads all
  // the time, would leave a page without pictures. The first document of a new frame takes the place of nothing.
  function committed(target, frameId) {
    const page = pages.get(target);
    if (!page) return;
    if (page.filled.has(frameId)) page.leftAt = Date.now();
    page.filled.add(frameId);
    if (frameId === 0) Object.assign(page, { silent: new Map(), restUntil: 0, guarded: new Map() });
    if (frameId === 0 || [...page.known.values()].some((f) => f.frameId === frameId && f.seen)) changed(target);
  }
  const resting = (page) => Date.now() < page.restUntil;

  // A frame that does not answer, or that came or went meanwhile, is a no.
  async function check(target, { content = false, timeout = 2000 } = {}) {
    const page = pages.get(target), tabId = Number(target);
    if (!page?.session) return { reason: 'unconfirmed' };
    if (resting(page)) return { reason: 'unconfirmed', resting: true };
    if (page.redrawing) return { reason: 'page-change' };
    const { version } = page, young = [...page.young];
    let timer, asked;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, timeout, null); });
    try {
      asked = await Promise.race([late, Promise.all([chrome.webNavigation.getAllFrames({ tabId }), run(tabId, ask, [content, recording])])]);
    } catch { return { reason: 'page-change' }; } finally {
      clearTimeout(timer);
    }
    if (!asked) return { reason: 'busy' };
    if (page.version !== version || pages.get(target) !== page) return { reason: 'page-change' };
    const frames = (asked[0] || []).filter((f) => !f.documentLifecycle || f.documentLifecycle === 'active');
    const answers = new Map(asked[1].map((a) => [a.documentId, a.result]));
    for (const [id, value] of answers) {
      const tries = page.guarded.get(id) || 0;
      if (value || tries >= 3) continue;
      page.guarded.set(id, tries + 1);
      guard(tabId, id);
    }
    // Chrome's list leaves out a frame that never got a page of its own. Its answer counts like any other, once it was
    // there the time before too: until then one of the two may have been read before a change.
    const unlisted = asked[1].filter((a) => !frames.some((f) => f.documentId === a.documentId)), before = page.unlisted;
    page.unlisted = new Set(unlisted.map((a) => a.documentId));
    if (unlisted.some((a) => !before.has(a.documentId))) return { reason: 'page-change' };
    frames.push(...unlisted.map(({ frameId, documentId }) => ({ frameId, documentId })));
    // Every frame answers, or Chrome says that it shows its error page. After a few tries any other page is left alone.
    const mute = frames.filter((f) => !answers.get(f.documentId)), empty = mute.every((f) => !answers.has(f.documentId)) &&
      (await Promise.all(mute.map((f) => failed(tabId, f)))).every(Boolean);
    if (page.version !== version || pages.get(target) !== page) return { reason: 'page-change' };
    if (!frames.length || !empty) {
      page.silent = new Map(mute.map(({ documentId: id }) => [id, { since: Date.now(), tries: 0, ...page.silent.get(id) }]));
      for (const s of page.silent.values()) if (++s.tries >= TRIES && Date.now() - s.since >= silentMs) page.restUntil = Date.now() + REST_MS;
      return { reason: 'unconfirmed', resting: resting(page) };
    }
    page.silent.clear();
    if (mute.length) blank(mute.map((f) => f.documentId));
    const gone = [...page.known].some(([id, f]) => f.seen && !frames.some((now) => now.documentId === id));
    if ([...page.known.keys()].some((id) => !frames.some((now) => now.documentId === id))) page.leftAt = Date.now();
    page.known = new Map(frames.map((f) => [f.documentId, { frameId: f.frameId, seen: answers.get(f.documentId)?.seen !== false }]));
    for (const id of young) page.young.delete(id);
    for (const f of frames) page.filled.add(f.frameId);
    if (gone) {
      changed(target);
      return { reason: 'page-change' };
    }
    const top = frames.find((f) => f.frameId === 0), own = top && answers.get(top.documentId);
    if (!own) return { reason: 'unconfirmed' };
    const { pageId, documentId, tabId: tab, sessionId, readyAt, at } = own;
    const all = frames.map((f) => answers.get(f.documentId)).filter(Boolean).reduce(merge);
    if (!readyAt || documentId !== top.documentId || !sessionId || !Number.isInteger(tab)) all.reason ||= 'unconfirmed';
    if (all.clearAt != null && page.leftAt) all.clearAt = Math.max(all.clearAt, page.leftAt + LEFT_MS);
    return { ...all, at, pageId, documentId, tabId: tab, sessionId, readyAt };
  }

  function close() {
    pipe.off('event', event);
    for (const page of pages.values()) if (page.session) pipe.send('Target.detachFromTarget', { sessionId: page.session }).catch(() => {});
    pages.clear();
  }
  pipe.on('event', event);
  return { check, committed, close, ids: () => [...pages.keys()], session: (target) => pages.get(target)?.session };
}
