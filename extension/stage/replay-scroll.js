// Holds every scrolling panel, and each page, where the recording last put it. On its own the replayer loses a
// position when a seek also moved the panel in the page, when a panel was already scrolled as it was put in, when the
// page scrolls smoothly, and when pictures, styles or fonts arrive after the seek and change the height. A field
// that was moved and then typed into loses its value the same way.
// The offline HTML player carries this function as text: it must not use anything declared outside it.
export function holdScroll(replayer) {
  const mirror = replayer.getMirror();
  let places = new Map(), fields = new Map(), changed = new Set(), watched = new WeakSet();
  let queued = false, moved = false, rebuilt = false;

  function put(id, whole) {
    const node = mirror.getNode(id), at = places.get(id);
    if (!node?.isConnected) {
      if (whole) places.delete(id);
      return;
    }
    const page = node.nodeType === 9;
    const view = page ? node.defaultView : node;
    if (!view?.scrollTo) return;
    const x = page ? view.scrollX : view.scrollLeft, y = page ? view.scrollY : view.scrollTop;
    if (Math.abs(x - at.x) >= 1 || Math.abs(y - at.y) >= 1) view.scrollTo({ left: at.x, top: at.y, behavior: 'instant' });
  }
  const putAll = () => { for (const id of places.keys()) put(id, true); };

  function watch(root) {
    if (!root || watched.has(root)) return;
    watched.add(root);
    root.addEventListener('load', putAll, true);
    root.fonts?.addEventListener('loadingdone', putAll);
  }

  function read(node, roots) {
    const a = node.attributes, x = Number(a?.rr_scrollLeft) || 0, y = Number(a?.rr_scrollTop) || 0;
    if (x || y || places.has(node.id)) {
      places.set(node.id, { x, y });
      changed.add(node.id);
    }
    fields.delete(node.id);
    if (node.type === 0 || node.isShadow) roots.push(node.id);
    for (const child of node.childNodes || []) read(child, roots);
  }

  function readAll(nodes) {
    const roots = [];
    for (const node of nodes) read(node, roots);
    for (const id of roots) watch(mirror.getNode(id)?.getRootNode());
  }

  // Positions wait for the end of a seek, or in playback for the end of this turn, when the page is whole again.
  function settle() {
    if (!moved) return;
    moved = rebuilt = false;
    for (const [id, { text, isChecked }] of fields) {
      const field = mirror.getNode(id);
      if (!field) continue;
      try {
        if (field.checked !== isChecked) field.checked = isChecked;
        if (field.value !== text) field.value = text;
      } catch { /* a file field takes no value */ }
    }
    fields.clear();
    changed.clear();
    putAll();
  }
  // A page scroll glides in playback: only a page that was just built is put in place at once.
  function settlePlayed() {
    queued = false;
    if (rebuilt) putAll();
    else for (const id of changed) if (places.has(id) && mirror.getNode(id)?.nodeType !== 9) put(id);
    rebuilt = false;
    changed.clear();
    fields.clear();
  }

  replayer.on('fullsnapshot-rebuilded', ({ data }) => {
    places = new Map();
    fields = new Map();
    changed = new Set();
    watched = new WeakSet();
    readAll([data.node]);
    places.set(data.node.id, { x: data.initialOffset?.left || 0, y: data.initialOffset?.top || 0 });
    moved = rebuilt = true;
    later();
  });
  const later = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(settlePlayed);
  };

  replayer.on('event-cast', ({ type, data }) => {
    if (type !== 3 || data.id === -1 || [1, 2, 6].includes(data.source)) return;
    moved = true;
    if (data.source === 0) readAll((data.adds || []).map(add => add.node));
    else if (data.source === 3) {
      places.set(data.id, { x: data.x, y: data.y });
      changed.add(data.id);
    } else if (data.source === 5) fields.set(data.id, data);
    if (changed.size || fields.size) later();
  });
  replayer.on('flush', settle);
  replayer.on('resize', () => queueMicrotask(putAll));
  return putAll;
}

// A drawn frame shows a panel in its place only once the pictures that give it its height are in. Waits, up to
// waitMs, for the ones just put in the page, each once, and puts the panels in place. null: no new picture.
export function picturesIn(replayer, seen, waitMs = 300) {
  const fresh = [...replayer.iframe?.contentDocument?.images || []].filter(img => !seen.has(img));
  if (!fresh.length) return null;
  const waits = [];
  for (const img of fresh) {
    seen.add(img);
    if (!img.complete && img.loading !== 'lazy') waits.push(new Promise(done => { img.addEventListener('load', done); img.addEventListener('error', done); }));
  }
  return Promise.race([Promise.all(waits), new Promise(done => setTimeout(done, waitMs))]).then(() => replayer.putScroll?.());
}
