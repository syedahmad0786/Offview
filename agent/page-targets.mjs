import { setTimeout as delay } from 'node:timers/promises';
import { EXTENSION_ID } from '../extension/agent/protocol.js';

const origin = 'chrome-extension://' + EXTENSION_ID;
const supported = frame => /^https?:/.test(frame.url) && !frame.unreachableUrl &&
  !/^https:\/\/(chromewebstore\.google\.com\/|chrome\.google\.com\/webstore\/)/.test(frame.url);

const merge = (a, b) => Object.fromEntries(['reason', 'since', 'clearAt', 'rich'].map(k => [k,
  k === 'clearAt' ? (a[k] == null || b[k] == null ? null : Math.max(a[k], b[k])) : a[k] || b[k]]));

// A frame whose address has given no page yet, or never gives one (no content, no answer), stands on the empty document
// it began with. No content script runs there, so Offview asks in a world of its own: that very document, a root with an
// empty head and body, no style sheet and no attributes but the margins Chrome copies from the frame, shows nothing.
// While a page has made anything else of it, and until that is off the screen again, it is unconfirmed.
const EMPTY = `(() => {
  const bare = () => {
    const root = document.documentElement;
    return root?.localName === 'html' && [...document.childNodes].every(n => n === root || n.nodeType === 10) &&
      [...root.childNodes].every(n => (n === document.head || n === document.body) && !n.hasChildNodes()) && !document.adoptedStyleSheets.length &&
      !document.body?.shadowRoot && !root.attributes.length && [...document.body?.attributes || []].every(a => a.name === 'marginwidth' || a.name === 'marginheight');
  };
  const mine = globalThis.__offviewEmpty ||= (() => {
    const mine = { clearAt: Date.now() + 100 };
    let turn = 0;
    mine.drawn = () => {
      const now = ++turn;
      let left = 3;
      mine.clearAt = null;
      const frame = () => { if (now === turn) { if (--left) requestAnimationFrame(frame); else mine.clearAt = Date.now() + 50; } };
      requestAnimationFrame(frame);
    };
    // One that was bare all along has shown nothing and waits for nothing: it may never be drawn. One that held something
    // waits until it has been drawn without it, however long that takes.
    mine.look = changes => {
      if (!bare()) { mine.filled = true; mine.clearAt = null; turn++; }
      else if (mine.filled) { mine.filled = false; mine.drawn(); }
      else if (changes && mine.clearAt != null) mine.clearAt = Date.now() + 100; // something unseen may have been there
    };
    new MutationObserver(mine.look).observe(document, { childList: true, subtree: true, attributes: true });
    return mine;
  })();
  mine.look();
  const clear = bare() && mine.clearAt != null;
  return { at: Date.now(), reason: clear ? null : 'unconfirmed', since: null, clearAt: clear ? mine.clearAt : null };
})()`;

// frames: also follow every frame of a page, so that check() can ask all of them about a picture.
//
// A frame of another site is a target of its own. Offview attaches to each one itself when Chrome announces it. It
// must not ask Chrome to attach it automatically (Target.setAutoAttach): when that request arrives while such a frame
// is just starting, Chrome ends every session on the frame, also the one of the agent's own client. That client has
// asked for the frame to wait until it says go, and can then never say it: the frame does not load, and the page's
// load never comes.
export async function pageTargets(pipe, gap, { frames = false } = {}) {
  const pages = new Map();
  const sessions = new Map();
  const owners = new Map(); // the target of a frame -> the page it is in
  const waiting = new Map(); // a frame announced before the page or frame it is in -> what Chrome said of it
  let closed = false;

  function replace(page, doc) {
    page.pending = null;
    page.doc = doc;
  }

  function commit(page, frame) {
    if (frame.parentId || page.doc?.loaderId === frame.loaderId) return;
    const doc = { loaderId: frame.loaderId, frameId: frame.id, skip: !supported(frame) };
    if (page.doc) replace(page, doc);
    else page.doc = doc;
  }

  async function watch(page) {
    const { targetId } = page;
    const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
    if (closed || pages.get(targetId) !== page) {
      await pipe.send('Target.detachFromTarget', { sessionId });
      return;
    }
    page.session = sessionId;
    sessions.set(sessionId, page);
    await pipe.send('Page.enable', {}, sessionId);
    const { frameTree } = await pipe.send('Page.getFrameTree', {}, sessionId);
    if (!page.doc) commit(page, frameTree.frame);
    if (frames) {
      page.frames = new Map();
      follow(page, sessionId, frameTree);
    }
    await pipe.send('Runtime.enable', {}, sessionId);
  }

  function follow(page, sessionId, tree) {
    const add = ({ frame, childFrames = [] }) => {
      if (!page.frames.has(frame.id)) page.frames.set(frame.id, { session: sessionId });
      if (frame.unreachableUrl) page.frames.get(frame.id).failed = true;
      if (!frame.url) page.frames.get(frame.id).empty = true;
      childFrames.forEach(add);
    };
    add(tree);
  }

  async function followChild(page, sessionId, frameId) {
    sessions.set(sessionId, page);
    page.frames.set(frameId, { session: sessionId });
    await pipe.send('Page.enable', {}, sessionId);
    const { frameTree } = await pipe.send('Page.getFrameTree', {}, sessionId);
    follow(page, sessionId, frameTree);
    await pipe.send('Runtime.enable', {}, sessionId);
  }

  // A frame of another site was announced: its page is found through the page or frame it is in, and Offview attaches.
  async function adopt(info) {
    const { targetId, parentId } = info;
    const page = pages.get(parentId) || owners.get(parentId);
    if (!page) return void waiting.set(targetId, info);
    waiting.delete(targetId);
    owners.set(targetId, page);
    // From now until this frame answers for itself, no picture of the page is confirmed: what the other frames say
    // does not cover it, and a check that is under way ends.
    (page.adopting ||= new Set()).add(targetId);
    changed(page);
    for (const later of [...waiting.values()]) if (later.parentId === targetId) adopt(later).catch(() => {});
    // A frame Offview could not attach to stays unanswered until Chrome says that it is gone.
    await page.watching;
    const mine = () => !closed && owners.get(targetId) === page && pages.get(page.targetId) === page && !!page.frames;
    if (!mine()) return;
    const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
    if (!mine()) return void pipe.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    await followChild(page, sessionId, targetId);
    page.adopting.delete(targetId);
    changed(page);
  }

  // What was drawn before a frame went or changed can stay on screen until everything is drawn again.
  function changed(page, stale) {
    page.version = (page.version || 0) + 1;
    for (const stop of page.checks || []) stop();
    if (!stale) return;
    for (const { context, session } of page.frames.values()) {
      if (context) pipe.send('Runtime.evaluate', { uniqueContextId: context, expression: '__offviewPictures?.redraw()' }, session).catch(() => {});
    }
  }

  function frameEvent(page, method, params, sessionId) {
    const { frames } = page;
    if (method === 'Page.frameAttached') {
      if (frames.get(params.frameId)?.session !== sessionId) frames.set(params.frameId, { session: sessionId, empty: true });
      changed(page);
    } else if (method === 'Page.frameNavigated') {
      const { id, unreachableUrl, parentId } = params.frame;
      if (!parentId && sessionId === page.session) for (const other of [...frames.keys()]) if (other !== id) frames.delete(other);
      frames.set(id, Object.assign(frames.get(id) || {}, { session: sessionId, failed: !!unreachableUrl, empty: false }));
      changed(page, !!parentId);
    } else if (method === 'Page.frameDetached') {
      if (params.reason !== 'swap') frames.delete(params.frameId);
      else if (frames.get(params.frameId)?.session === sessionId) frames.set(params.frameId, {});
      changed(page, true);
    } else if (method === 'Target.detachedFromTarget') {
      sessions.delete(params.sessionId);
      for (const [id, frame] of frames) if (frame.session === params.sessionId) frames.set(id, {});
      changed(page, true);
    } else if (method === 'Runtime.executionContextCreated') {
      const c = params.context;
      if (c.origin !== origin || c.auxData?.type !== 'isolated') return;
      const frame = frames.get(c.auxData.frameId);
      // A frame of another site starts empty in its parent's process. That short-lived document can be told of after
      // the real one, and must not take the frame from the session that has it.
      if (frame && (!frame.session || frame.session === sessionId)) Object.assign(frame, { context: c.uniqueId, session: sessionId });
    } else if (method === 'Runtime.executionContextDestroyed' || method === 'Runtime.executionContextsCleared') {
      for (const frame of frames.values()) {
        if (frame.session === sessionId && (method.endsWith('Cleared') || frame.context === params.executionContextUniqueId)) frame.context = null;
      }
    }
  }

  async function askEmpty(frameId, session, timeout) {
    const { executionContextId: contextId } = await pipe.send('Page.createIsolatedWorld', { frameId, worldName: 'offview-empty' }, session, { timeout });
    const { result } = await pipe.send('Runtime.evaluate', { contextId, returnByValue: true, expression: EMPTY }, session, { timeout });
    return result?.value;
  }

  // Asks every frame of a page about pictures taken until now. The page's own identity comes from the same answer, so
  // what it allows belongs to that document. A frame that cannot answer, or that came or went meanwhile, is a no.
  async function check(targetId, { content = false, timeout = 2000 } = {}) {
    const page = pages.get(targetId);
    if (!page) return { reason: 'unconfirmed' };
    const { version, doc } = page;
    if (!doc || doc.skip || !page.frames) return { reason: doc?.skip ? 'page' : 'unconfirmed' };
    if (page.adopting?.size) return { reason: 'unconfirmed' };
    const asked = [...page.frames].filter(([, frame]) => !frame.failed);
    if (!asked.every(([, frame]) => frame.context || frame.empty)) return { reason: 'unconfirmed' };
    // Chrome never answers for a frame that goes while it is asked, so a change ends the wait too.
    let stop;
    const moved = new Promise((_, reject) => { stop = () => reject(new Error('The page changed.')); });
    (page.checks ||= new Set()).add(stop);
    let answers;
    try {
      answers = await Promise.race([moved, Promise.all(asked.map(async ([id, { context, session, empty }]) => {
        const { result } = !context ? {} : await pipe.send('Runtime.evaluate', { uniqueContextId: context, returnByValue: true,
          expression: `globalThis.__offviewPictures?.check(${content})` }, session, { timeout });
        return [id, result?.value || (empty ? await askEmpty(id, session, timeout) : null)];
      }))]);
    } catch (error) {
      return { reason: /timed out/.test(error.message) ? 'busy' : 'page-change' };
    } finally { page.checks.delete(stop); }
    if (page.version !== version || page.doc !== doc || pages.get(targetId) !== page) return { reason: 'page-change' };
    const own = answers.find(([id]) => id === doc.frameId)?.[1];
    if (!own || !answers.every(([, value]) => value)) return { reason: 'unconfirmed' };
    const { pageId, documentId, tabId, sessionId, readyAt, at } = own;
    const all = answers.map(([, value]) => value).reduce(merge);
    if (!readyAt || !documentId || !sessionId || !Number.isInteger(tabId)) all.reason ||= 'unconfirmed';
    return { ...all, at, pageId, documentId, tabId, sessionId, readyAt, loaderId: doc.loaderId };
  }

  function event({ method, params, sessionId }) {
    if (!sessionId && method === 'Target.targetCreated' && params.targetInfo.type === 'page') {
      const { targetId } = params.targetInfo;
      const page = { targetId };
      pages.set(targetId, page);
      page.watching = watch(page).catch(() => {});
      for (const later of [...waiting.values()]) if (later.parentId === targetId) adopt(later).catch(() => {});
    } else if (!sessionId && method === 'Target.targetCreated' && params.targetInfo.type === 'iframe' && frames) {
      adopt(params.targetInfo).catch(() => {});
    } else if (!sessionId && method === 'Target.targetDestroyed') {
      const page = pages.get(params.targetId);
      for (const [id, owner] of sessions) if (owner === page) sessions.delete(id);
      for (const [id, owner] of owners) if (owner === page) owners.delete(id);
      pages.delete(params.targetId);
      const inPage = owners.get(params.targetId);
      if (inPage?.adopting?.delete(params.targetId)) changed(inPage);
      owners.delete(params.targetId);
      waiting.delete(params.targetId);
    } else if (!sessionId && method === 'Target.detachedFromTarget') {
      // a frame Offview attached to by itself has gone, or moved to another process
      const owner = sessions.get(params.sessionId);
      if (owner?.frames && params.sessionId !== owner.session) frameEvent(owner, method, params);
    }
    const page = sessions.get(sessionId);
    if (!page) return;
    if (page.frames) frameEvent(page, method, params, sessionId);
    if (sessionId !== page.session) return;
    if (method === 'Page.frameNavigated') commit(page, params.frame);
    const doc = page.doc;
    if (!doc) return;
    if (method === 'Page.navigatedWithinDocument' && params.frameId === doc.frameId) {
      replace(page, { ...doc, released: false, invalid: false });
    }
    if (method === 'Runtime.executionContextCreated') {
      const c = params.context;
      if (c.origin === origin && c.auxData?.type === 'isolated' && c.auxData.frameId === doc.frameId) {
        doc.context = c.uniqueId;
      }
    }
    if (method === 'Runtime.executionContextsCleared' ||
        method === 'Runtime.executionContextDestroyed' && params.executionContextUniqueId === doc.context) {
      replace(page, { ...doc, released: false, context: null });
    }
  }

  async function inspect(page, doc, timeout = 1000, expired = false) {
    if (!doc?.context || doc.skip) return;
    const { result } = await pipe.send('Runtime.evaluate', {
      uniqueContextId: doc.context, returnByValue: true,
      expression: `(() => {
        const p = globalThis.__offviewPage;
        if (!p) return;
        if (${expired}) p.timeout();
        const { pageId, documentId, tabId, sessionId, readyAt, skip } = p;
        return { pageId, documentId, tabId, sessionId, readyAt, skip };
      })()`,
    }, page.session, { timeout }).catch(() => ({}));
    if (page.doc === doc && pages.get(page.targetId) === page) return result?.value;
  }

  async function identity(targetId) {
    const page = pages.get(targetId);
    if (!page) return null;
    await page.watching;
    const doc = page.doc;
    const state = await inspect(page, doc);
    if (!state?.readyAt || !state.documentId || !state.sessionId || !Number.isInteger(state.tabId) || state.skip) return null;
    return { targetId, loaderId: doc.loaderId, ...state };
  }

  async function wait(page, before, sessionId) {
    const deadline = Date.now() + 1000;
    const original = !before && pipe.send('Page.getFrameTree', {}, sessionId, { timeout: 1000 }).catch(() => null);
    await Promise.race([page.watching, delay(1000, null, { ref: false })]);
    const doc = before || page.doc;
    if (original && (!doc || (await original)?.frameTree.frame.loaderId !== doc.loaderId)) return false;
    const current = () => !closed && !!doc && pages.get(page.targetId) === page && page.doc === doc;
    let timedOut = !doc?.skip;
    while (current() && !doc.skip && Date.now() < deadline) {
      const state = await inspect(page, doc, Math.max(1, deadline - Date.now()));
      if (state?.readyAt || state?.skip) {
        timedOut = false;
        break;
      }
      const left = deadline - Date.now();
      if (left > 0) await delay(Math.min(15, left));
    }
    if (!current()) return false;
    if (timedOut) {
      gap('capture_timeout');
      void inspect(page, doc, 1000, true);
    }
    doc.released = true;
    return doc;
  }

  const ANSWER_MS = 500;
  function dispatch(targetId, method, sessionId, run) {
    const page = pages.get(targetId);
    if (page?.doc && (method === 'Page.navigate' || method === 'Page.reload' || method === 'Page.navigateToHistoryEntry')) {
      const previous = page.doc;
      page.doc = { ...previous, released: false, skip: false, invalid: true };
      page.pending = null;
      return Promise.resolve(run()).finally(() => {
        if (page.doc?.invalid && page.doc.loaderId === previous.loaderId) page.doc = previous;
      });
    }
    const input = method.startsWith('Input.') || method === 'DOM.setFileInputFiles';
    // The old page's ready or skip state is gone. Wait for the new document, then decide. Do not time that wait out
    // as a missed capture, and do not hold anything but input.
    if (input && page?.doc?.invalid) {
      const doc = page.doc;
      const started = Date.now();
      return new Promise((resolve, reject) => {
        const tick = () => {
          try {
            if (pages.get(targetId) !== page || Date.now() - started > 1000) return resolve(run());
            if (page.doc !== doc) return resolve(dispatch(targetId, method, sessionId, run));
          } catch (error) { return reject(error); }
          setTimeout(tick, 15);
        };
        tick();
      });
    }
    if (!page || !page.pending && (!input || page.doc?.skip || page.doc?.released)) return run();
    const previous = page.pending || wait(page, page.doc, sessionId);
    const call = previous.then(doc => {
      if (!doc || page.doc !== doc || pages.get(targetId) !== page) throw new Error('Page changed before capture was ready.');
      return run();
    });
    if (input) {
      // What comes meanwhile goes after this one, in the order it came, and once Chrome has answered this one: what
      // follows a click must see what the click did, and Chrome does not keep that order by itself (a script sent
      // right behind a click can run before the click arrives in the page). The wait for the answer has an end: a
      // click that opens a dialog is answered only when the dialog is closed, and the command that closes the dialog
      // would wait for that click for ever.
      const answered = call.then(() => {}, () => {});
      const pending = previous.then(doc => Promise.race([answered, delay(ANSWER_MS)]).then(() => doc));
      page.pending = pending;
      const clear = () => { if (page.pending === pending) page.pending = null; };
      pending.then(clear, clear);
    }
    return call;
  }

  function close() {
    closed = true;
    pipe.off('event', event);
    for (const sessionId of sessions.keys()) pipe.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    sessions.clear();
    pages.clear();
  }
  pipe.on('event', event);
  await pipe.send('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }, ...(frames ? [{ type: 'iframe' }] : [])] });
  return { identity, dispatch, close, check, ids: () => [...pages.keys()], session: targetId => pages.get(targetId)?.session };
}
