// The colour scheme a page was shown in when it was recorded. The recorder writes a note after every full snapshot
// and at each change (content.js, tag 'abx-scheme': whether the system asked for dark). A frame takes its preferred
// scheme from the element that holds it, so the replay frame is given the noted scheme: a page that was dark because
// the system asked for dark replays dark, and one recorded light stays light whatever the viewer's own system asks.
// A recording without the note is shown light, and the frame says so itself: it does not follow the page around it
// or the viewer's system.
// This function is also written into the offline file as text (handoff/export.js), so it uses nothing outside itself.
export function holdScheme(replayer, events) {
  const note = (e) => (e && e.type === 5 && e.data && e.data.tag === 'abx-scheme' ? !!(e.data.payload && e.data.payload.dark === true) : null);
  const show = (dark) => { if (replayer.iframe) replayer.iframe.style.colorScheme = dark ? 'dark' : 'light'; };
  let seen = 0;
  const notes = []; // [time, dark] in order, gathered as the list of events grows
  const before = (limit) => {
    for (; seen < events.length; seen++) { const dark = note(events[seen]); if (dark !== null) notes.push([events[seen].timestamp, dark]); }
    let dark = false; // no note before this time: light
    for (const [time, d] of notes) { if (time >= limit) break; dark = d; }
    show(dark);
  };
  // A jump applies the page's events up to a time but passes over notes like this one, so each jump looks the scheme
  // up: the last note before that time (the recorder gives a snapshot's note the snapshot's own time).
  for (const name of ['play', 'pause']) {
    const go = replayer[name];
    if (typeof go !== 'function') continue;
    replayer[name] = function (offset) {
      const done = go.apply(this, arguments);
      if (typeof offset === 'number' && events.length) before(events[0].timestamp + offset);
      return done;
    };
  }
  if (typeof replayer.on !== 'function') return;
  // A page can also switch one of its sheets off, often its dark one. A linked sheet is replayed as a style element, on
  // which the recorded word "disabled" does nothing, so the sheet is switched here.
  let watch = null;
  const off = new WeakSet();
  const sheets = () => {
    const doc = replayer.iframe && replayer.iframe.contentDocument;
    if (!doc) return;
    for (const el of doc.querySelectorAll('style')) {
      const stop = el.hasAttribute('disabled');
      if (el.sheet && (stop || off.has(el)) && el.sheet.disabled !== stop) el.sheet.disabled = stop;
      if (stop) off.add(el); else off.delete(el);
    }
  };
  const watchSheets = () => {
    if (watch) watch.disconnect();
    const doc = replayer.iframe && replayer.iframe.contentDocument;
    if (!doc || typeof MutationObserver !== 'function') return;
    watch = new MutationObserver(sheets);
    watch.observe(doc, { subtree: true, childList: true, attributes: true, attributeFilter: ['disabled'] });
    sheets();
  };
  // a page is also built without a jump, when its replay is made: the note that came with that snapshot holds
  replayer.on('fullsnapshot-rebuilded', (snapshot) => { before(snapshot.timestamp + 1); watchSheets(); });
  // while the replay runs, a change of scheme arrives as its own event
  replayer.on('event-cast', (e) => { const dark = note(e); if (dark !== null) show(dark); });
}
