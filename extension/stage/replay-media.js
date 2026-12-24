// Keeps recorded video and audio where they stood. A seek skips every play, pause and jump in between, so the
// replayer leaves an element as the last full copy of the page had it, and it runs on while the replay is paused.
// The place at a moment is the last recorded place plus the time played since; the recorded rate is not known.
const MEDIA = 7;

export function holdMedia(replayer) {
  const mirror = replayer.getMirror(), start = replayer.getMetaData().startTime;
  // a seek does not report these events, so they are read from the recording itself
  const played = replayer.service.state.context.events.filter(e => e.type === 3 && e.data?.source === MEDIA);
  const waiting = new WeakSet();
  let media = new Map(), queued = false;

  function read(node, time) {
    const a = node.attributes;
    if (a?.rr_mediaState || /^(video|audio)$/i.test(node.tagName)) media.set(node.id, { at: Number(a?.rr_mediaCurrentTime) || 0, time, playing: a?.rr_mediaState === 'played' });
    else media.delete(node.id);
    for (const child of node.childNodes || []) read(child, time);
  }

  function place(m, time, node) {
    const at = m.at + (m.playing ? Math.max(0, time - m.time) / 1000 : 0), length = node.duration;
    if (!(length > 0 && length < Infinity)) return at;
    return node.loop && m.playing ? at % length : Math.min(at, length);
  }

  function stateAt(id, now) {
    let m = media.get(id);
    for (const { data, timestamp } of played) {
      if (timestamp > now) break;
      if (data.id !== id || timestamp < m.time) continue;
      const at = Number.isFinite(data.currentTime) ? data.currentTime : place(m, timestamp, {});
      m = { at, time: timestamp, playing: data.type === 0 || (data.type !== 1 && m.playing), volume: data.volume ?? m.volume, muted: data.muted ?? m.muted };
    }
    return m;
  }

  function sync() {
    queued = false;
    if (!media.size) return;
    const running = replayer.service.state.matches('playing'), speed = replayer.config.speed || 1;
    const now = start + replayer.getCurrentTime();
    for (const id of media.keys()) {
      const node = mirror.getNode(id);
      if (!node?.play) continue;
      const m = stateAt(id, now);
      if (m.volume != null) node.volume = m.volume;
      if (m.muted != null) node.muted = m.muted;
      const at = place(m, now, node);
      if (Math.abs(node.currentTime - at) > (running ? 0.3 : 0.05)) node.currentTime = at;
      if (running && m.playing && !(at >= node.duration)) {
        node.playbackRate = Math.min(16, Math.max(0.0625, speed));
        node.play().catch(() => {});
      } else node.pause();
      // the length of an element that has just been put in is known a moment later
      if (!node.readyState && !waiting.has(node)) {
        waiting.add(node);
        node.addEventListener('loadedmetadata', later, { once: true });
      }
    }
  }
  function later() {
    if (queued) return;
    queued = true;
    queueMicrotask(sync);
  }

  replayer.on('fullsnapshot-rebuilded', ({ data, timestamp }) => {
    media = new Map();
    read(data.node, timestamp);
    later();
  });
  replayer.on('event-cast', ({ type, data, timestamp }) => {
    if (type !== 3) return;
    if (data.source === 0) {
      for (const { node } of data.adds || []) read(node, timestamp);
      // another clip in the same element starts at its beginning, paused until a play is recorded
      for (const { id, attributes } of data.attributes || []) {
        if (media.has(id) && 'src' in attributes) media.set(id, { ...stateAt(id, timestamp), at: 0, time: timestamp, playing: false });
      }
    }
    if (data.source === MEDIA) later();
  });
  for (const name of ['start', 'pause', 'flush']) replayer.on(name, later);
  // the stage slows a page that is ahead of the clock
  replayer.on('state-change', change => { if (change?.speed) later(); });
}
