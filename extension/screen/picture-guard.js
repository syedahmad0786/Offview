// Runs in every frame of a page whose tab is filmed, from document start in an agent browser (agent/tab-video.mjs) and
// from the moment the page is known in a person's own browser (tab-pictures.js), and answers one question: may the
// picture of this frame taken at a given moment be kept? The answer is no until the
// worker has said the address may be pictured, while a password is shown as text, a card field holds a value or the
// private address or token of a task is on screen, and until the page has been drawn again after any of them ends.
// Nothing it reads leaves the page: it answers with a reason, times and what kind of content the frame holds.
(() => {
  if (globalThis.__offviewPictures) return;
  const PASSWORD = /pass(?:word|wd|code|phrase)|(?:^|[^a-z])pwd(?![a-z])/i;
  // Looser than the rules of the page recording: a doubt costs only a picture here, not what was typed.
  const CARD_NAME = /card[-_ ]?(?:num|no\b)|cc[-_ ]?(?:num|no\b|csc|cvc|cvv|exp)|cvv|cvc|(?:^|[^a-z])csc(?![a-z])|security[-_ ]?code/i;
  const NOT_TEXT = /^(?:hidden|file|checkbox|radio|button|submit|reset|image|range|color)$/;
  const KEPT_FIELDS = 20;
  const SHORTEST = 4;
  const PLAIN = 8;           // a password shorter than this counts only as a word of its own, not inside another word
  const WORD = /[\p{L}\p{N}]/u;
  const DRAWN_FRAMES = 3;    // a change is on screen once the page has started its third frame after it
  const DRAWN_MS = 50;
  const HELD_MS = 1000;      // a page that has not painted anything of its own: Chrome may show the page before it for half a second
  const LOOKED_MS = 200;     // the page was looked at so recently that nothing can have come and gone unseen
  const WATCH_MS = 3000;     // how long after the last question an empty secret field is still looked at every frame
  const ACTED_MS = 1000;
  const WALK_SHARE = 20;     // looking through the whole page may take a twentieth of the time

  const top = window === window.top;
  const secrets = (window.__abxSecretFields ||= new WeakSet());
  const passwords = new Map();   // a password field -> what it last held, for the same words shown elsewhere on the page
  const shownAt = new Set();     // text of the page that has a password in it
  const accessAt = new Set();    // text of the page that has a private address or token in it, on screen or not
  const cardKinds = new WeakMap(); // field -> { key, kind }
  const roots = new Set([document]);
  let rule = null, asking = null, recording = null; // recording: whose pictures these are, once it has asked
  let blocked = 'unconfirmed', since = Date.now(), clearAt = null, turn = 0, wasBlocked = false;
  let firstFrame = null, lookedAt = 0, onScreen = null, askedAt = 0, actedAt = 0, movedAt = 0, watching = false, walkAt = 0;

  // ---------- the address ----------
  const ruled = () => /^https?:$/.test(location.protocol);
  function ask() {
    const url = location.href, by = recording;
    if (asking === url) return;
    asking = url;
    chrome.runtime.sendMessage({ offviewPictures: 'rule', url }).then((answer) => {
      if (asking !== url || by !== recording) return;
      asking = null;
      if (answer?.url !== url || recording && answer.sessionId !== recording) return;
      rule = { url, reason: answer.ok ? null : answer.reason };
      look();
    }, () => { if (asking === url && by === recording) asking = null; });
  }
  function address() {
    if (!ruled()) return null;
    if (rule?.url === location.href) return rule.reason;
    ask();
    return 'unconfirmed';
  }

  // ---------- fields ----------
  const FIELD = 'input, textarea, select';
  const attributes = (el) => ['name', 'id', 'autocomplete', 'aria-label', 'placeholder'].map((a) => el.getAttribute(a) || '');
  function labelOf(el) {
    const texts = [];
    try { for (const l of el.labels || []) texts.push(l.textContent); } catch { /* has none */ }
    for (const id of (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean)) texts.push(el.getRootNode().getElementById?.(id)?.textContent || '');
    return [...texts, el.getAttribute('aria-label') || '', el.getAttribute('title') || ''].join(' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  }
  // The words beside a field without a label: the text just before it.
  function textBefore(el) {
    for (let n = el, i = 0; n && i < 2; n = n.parentElement, i++) {
      const before = n.previousElementSibling;
      if (!before) continue;
      const text = before.matches(FIELD) || before.querySelector(FIELD) ? '' : before.textContent.trim();
      return text.length <= 60 ? text : '';
    }
    return '';
  }
  // What the page says a field is, by the rules the page recording masks card fields with (shared/sanitize.js): 'card',
  // 'other' or '' where it does not say.
  function cardKind(el) {
    const named = attributes(el), label = labelOf(el), near = label ? '' : textBefore(el), maxlength = el.getAttribute('maxlength') || '';
    const key = [el.type, maxlength, ...named, label, near].join('\n'), known = cardKinds.get(el);
    if (known?.key === key) return known.kind;
    const [name, id, autocomplete, , placeholder] = named;
    let kind = ABX.sanitize.cardKind({ type: el.type, maxlength, autocomplete, name, id, label, near, placeholder });
    if (/^(?:number|code|expiry)/.test(kind) || [...named, label].some((t) => CARD_NAME.test(t))) kind = 'card';
    cardKinds.set(el, { key, kind });
    return kind;
  }
  function remember(el) {
    secrets.add(el);
    const { value } = el;
    if (value.length < SHORTEST || passwords.get(el) === value) return;
    passwords.set(el, value);
    walkAt = 0;
    if (passwords.size > KEPT_FIELDS) passwords.delete(passwords.keys().next().value);
  }
  function holds(text, p) {
    for (let at = text.indexOf(p); at >= 0; at = text.indexOf(p, at + 1)) {
      if (p.length >= PLAIN || !WORD.test(text[at - 1] || ' ') && !WORD.test(text[at + p.length] || ' ')) return true;
    }
    return false;
  }
  const holdsPassword = (text) => { for (const p of passwords.values()) if (holds(text, p)) return true; return false; };
  const UNSEEN = 'script, style, template';
  const showsAccess = (node) => ABX.sanitize.showsAccess(node);
  function readText(node) {
    const found = shownAt.size + accessAt.size, texts = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let n = node.nodeType === 3 ? node : texts.nextNode(); n; n = texts.nextNode()) {
      const password = passwords.size > 0 && holdsPassword(n.data), access = showsAccess(n);
      if (!password && !access || n.parentElement?.closest(UNSEEN)) continue;
      if (password) shownAt.add(n);
      if (access) accessAt.add(n);
    }
    return shownAt.size + accessAt.size > found;
  }
  // A chat page keeps the answer of a start for good. Its pictures stop only while that part of the page is on screen,
  // which is looked at before every frame is drawn; when nobody has looked for a moment, it counts as on screen.
  // Two answers must agree that it is cut off: the browser's own (which comes a frame late) and the one worked out here.
  const seen = new Map(); // element around such a text -> whether the browser says that a part of it can be seen
  const eyes = new IntersectionObserver((entries) => { for (const e of entries) if (seen.has(e.target)) seen.set(e.target, e.isIntersecting); look(); });
  function forget(n) {
    accessAt.delete(n);
    const kept = new Set([...accessAt].map((x) => x.parentElement));
    for (const el of seen.keys()) if (!kept.has(el)) { eyes.unobserve(el); seen.delete(el); }
  }
  function accessShown(list) {
    if (list.some((el) => el.localName !== 'select' && el.value && ABX.sanitize.hideAccess(el.value) !== el.value)) return true;
    for (const n of accessAt) if (!n.isConnected || !showsAccess(n)) forget(n);
    if (!accessAt.size) return false;
    watch();
    if (Date.now() - lookedAt > LOOKED_MS) return true;
    const range = document.createRange();
    for (const n of accessAt) {
      const el = n.parentElement;
      if (!el) return true;
      if (!seen.has(el)) { seen.set(el, true); eyes.observe(el); }
      if (seen.get(el)) return true;
      range.selectNodeContents(n);
      const rects = [...range.getClientRects()], clip = rects.length && clipOf(n);
      if (rects.some((r) => r.right > clip.left && r.bottom > clip.top && r.left < clip.right && r.top < clip.bottom)) return true;
    }
    return false;
  }
  // The part of the window a text can show in: what the boxes around it with their own scrolling leave of it. Only a box
  // that is sure to cut the text off counts. One that a positioned part of the page can stand out of does not.
  const BOX = /^(?:(?:inline-)?(?:block|flex|grid)|flow-root|list-item)$/;
  function clipOf(node) {
    const clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    let outside = false; // an absolute box below: only a positioned box holds it
    for (let el = node.parentElement || node.getRootNode().host; el; el = el.assignedSlot || el.parentElement || el.getRootNode().host) {
      const { position, display, overflowX, overflowY } = getComputedStyle(el);
      if (outside && (position === 'static' || !BOX.test(display))) continue;
      if (el !== document.body && el !== document.documentElement && BOX.test(display) && /auto|scroll|hidden/.test(overflowX) && /auto|scroll|hidden/.test(overflowY)) {
        const r = el.getBoundingClientRect();
        clip.left = Math.max(clip.left, r.left); clip.top = Math.max(clip.top, r.top); clip.right = Math.min(clip.right, r.right); clip.bottom = Math.min(clip.bottom, r.bottom);
      }
      if (position === 'fixed' || el.matches(':modal, :popover-open, :fullscreen')) break; // over everything around it
      outside = position === 'absolute';
    }
    return clip;
  }
  // A security code or an expiry date always counts: the card's number can be in another frame of the page. A number in
  // a field that does not say what it is for counts while it is a card number, and while it is typed and may still
  // become one.
  function isCard(el) {
    const kind = cardKind(el);
    if (kind === 'card') return true;
    if (kind === 'other' || el.localName === 'select') return false;
    const value = ABX.sanitize.cardValue(el.value);
    return value === 'card' || value === 'partial' && el.getRootNode().activeElement === el;
  }
  function isPassword(el) {
    if (el.localName === 'select') return false;
    return secrets.has(el) && cardKind(el) !== 'card' || attributes(el).some((t) => PASSWORD.test(t)) ||
      !!el.value && passwords.size > 0 && [...passwords.values()].includes(el.value);
  }
  function secretShown() {
    const list = [];
    for (const root of roots) {
      if (root !== document && !root.host.isConnected) roots.delete(root);
      else for (const el of root.querySelectorAll(FIELD)) {
        if (el.type === 'password') remember(el);
        else if (!NOT_TEXT.test(el.type)) list.push(el);
      }
    }
    let empty = false;
    for (const el of list) {
      const reason = isCard(el) ? 'card' : isPassword(el) ? 'password' : null;
      if (reason && el.value) return reason;
      empty ||= !!reason;
    }
    for (const n of shownAt) {
      if (n.isConnected && holdsPassword(n.data)) return 'password';
      shownAt.delete(n);
    }
    if (empty) watch();
    if (accessShown(list)) return 'access';
    return null;
  }
  // A script can fill and empty a field without any event: while one is there and pictures are being kept, it is looked
  // at before every frame is drawn.
  function watch() {
    if (watching || Date.now() - askedAt > WATCH_MS) return;
    watching = true;
    requestAnimationFrame(() => { watching = false; look(); });
  }

  // ---------- shadow roots ----------
  const shadowOf = (el) => { try { return chrome.dom.openOrClosedShadowRoot(el); } catch { return el.shadowRoot; } };
  function adopt(el) {
    const root = shadowOf(el);
    if (!root || roots.has(root)) return false;
    roots.add(root);
    changes.observe(root, OBSERVE);
    walk(root);
    return true;
  }
  function walk(root) {
    for (const el of root.querySelectorAll('*')) adopt(el);
    readText(root);
  }
  function walkAll() {
    const began = performance.now();
    if (began < walkAt) return;
    for (const root of [...roots]) walk(root);
    walkAt = performance.now() + (performance.now() - began) * WALK_SHARE;
  }
  const OBSERVE = { childList: true, subtree: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true, characterData: true };
  const changes = new MutationObserver((records) => {
    let fields = false;
    for (const r of records) {
      if (r.type === 'attributes') {
        if (r.target.localName !== 'input') continue;
        if (/^password$/i.test(r.oldValue || '')) remember(r.target);
        fields = true;
      } else if (r.type === 'characterData') fields = readText(r.target) || fields;
      else {
        for (const el of r.addedNodes) {
          fields = readText(el) || fields;
          if (el.nodeType !== 1) continue;
          if (el.shadowRoot || el.localName.includes('-')) fields = adopt(el) || fields;
          for (const inner of el.querySelectorAll('*')) if (inner.shadowRoot || inner.localName.includes('-')) fields = adopt(inner) || fields;
          fields ||= el.matches(FIELD) || !!el.querySelector(FIELD);
        }
      }
    }
    if (fields) look();
  });

  // ---------- the state ----------
  function drawn() {
    const mine = ++turn;
    let left = DRAWN_FRAMES;
    clearAt = null;
    const frame = () => {
      if (mine !== turn) return;
      if (--left) requestAnimationFrame(frame);
      else clearAt = Date.now() + DRAWN_MS;
    };
    requestAnimationFrame(frame);
  }
  function block(reason) {
    if (!blocked) since = Date.now();
    if (reason === 'card' || reason === 'password' || reason === 'access') wasBlocked = true;
    blocked = reason;
    clearAt = null;
    turn++;
  }
  function look() {
    const reason = address() || secretShown();
    lookedAt = Date.now();
    if (reason) block(reason);
    else if (blocked) { blocked = null; drawn(); }
  }
  // A frame that is not on screen is not drawn, so it never gets a frame of its own and shows nothing either.
  const unseen = () => !top && !wasBlocked && (!innerWidth || !innerHeight || onScreen === false);
  function clearSince() {
    if (!top) return unseen() ? 0 : clearAt;
    const paint = performance.getEntriesByName('first-paint')[0];
    if (clearAt == null || firstFrame == null) return null;
    if (paint) return Math.max(clearAt, performance.timeOrigin + paint.startTime);
    // A page that holds only frames of other pages never has a first paint: once Chrome no longer waits for one, frames
    // drawn from then on are this page's.
    if (clearAt >= firstFrame + HELD_MS) return clearAt;
    if (Date.now() >= firstFrame + HELD_MS) drawn();
    return null;
  }
  function rich() {
    for (const root of roots) {
      for (const el of root.querySelectorAll('canvas, video, iframe, embed, object')) {
        const { width, height } = el.getBoundingClientRect();
        if (width < 24 || height < 24) continue;
        if (el.localName !== 'iframe') return true;
        try { if (!el.contentDocument) return true; } catch { return true; }
      }
    }
    return false;
  }

  globalThis.__offviewPictures = {
    check(content, by = null) {
      askedAt = Date.now();
      if (by !== recording) { recording = by; rule = null; asking = null; }
      walkAll();
      look();
      const page = top && (globalThis.__offviewPage || globalThis.__offviewFilmed);
      return { at: Date.now(), reason: blocked, since: blocked ? since : null, clearAt: blocked ? null : clearSince(),
        seen: top || !unseen(),
        ...(content && { rich: rich() }),
        ...(page && { pageId: page.pageId, documentId: page.documentId, tabId: page.tabId, sessionId: page.sessionId, readyAt: page.readyAt }) };
    },
    redraw() { if (!blocked) drawn(); },
  };

  if (top) requestAnimationFrame(() => { firstFrame = Date.now(); });
  changes.observe(document, OBSERVE);
  for (const type of ['input', 'change', 'focusin']) {
    window.addEventListener(type, (e) => {
      const el = e.composedPath()[0];
      if (el?.nodeType !== 1) return;
      if (adopt(el) || el.matches(FIELD)) look();
    }, { capture: true, passive: true });
  }
  window.addEventListener('scroll', () => { if (accessAt.size) look(); }, { capture: true, passive: true });
  // The tab an agent works in is filmed first. An agent browser's keeper knows that from the commands it passes on.
  for (const type of ['pointerdown', 'keydown', 'wheel', 'click', 'input']) {
    window.addEventListener(type, () => {
      if (globalThis.__offviewPage || Date.now() - actedAt < ACTED_MS) return;
      actedAt = Date.now();
      chrome.runtime.sendMessage({ offviewPictures: 'acted' }).catch(() => {});
    }, { capture: true, passive: true });
  }
  // A script of the agent scrolls without any input. Only the page itself or a large part of it: a small one, such as a
  // row of pictures, moves by itself.
  if (top) window.addEventListener('scroll', (e) => {
    if (globalThis.__offviewPage || Date.now() - movedAt < ACTED_MS) return;
    const el = e.target;
    if (el !== document && !(el.clientWidth * el.clientHeight * 2 >= innerWidth * innerHeight)) return;
    movedAt = Date.now();
    chrome.runtime.sendMessage({ offviewPictures: 'moved' }).catch(() => {});
  }, { capture: true, passive: true });
  window.addEventListener('pagehide', () => block('page-change'));
  window.addEventListener('pageshow', (e) => { if (e.persisted) { block('page-change'); look(); } });
  chrome.runtime.onMessage.addListener((m) => { if (m?.offviewPictures === 'rule') { rule = null; asking = null; look(); } });
  if (!top) {
    new IntersectionObserver((entries) => { onScreen = entries.at(-1).isIntersecting; }).observe(document.documentElement);
  }
  look();
})();
