export async function playHandoff(traceView, icon, fmtTime, upperBound, esc, fmtTimecode, problemTypes, traceMeasure, holdScroll, holdScheme) {
  const $ = id => document.getElementById(id);
  async function unpack(id) {
    const binary = atob($(id).textContent);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).json();
  }
  const data = await unpack('record');
  const { start, end, tabs, chat, chatLabel } = data;
  const time = ts => fmtTime(ts - start);
  const duration = Math.max(1, end - start);
  const page = $('page'), feed = $('conversation'), status = $('status'), lane = $('lane'), seek = $('seek');
  const date = new Date(data.recorded).toLocaleString(undefined, {
    year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  });
  $('recorded').textContent = `Recorded ${date} · ${time(end)}`;
  seek.max = duration;
  lane.hidden = !tabs.length;
  lane.add(new Option('Follow tabs', ''));
  tabs.forEach((tab, i) => lane.add(new Option(`${i + 1} · ${tab.label}`, tab.tabId)));
  const pages = new Map(tabs.map(t => [t.tabId, t]));
  const cuts = data.steps.filter(s => pages.has(s.tabId));
  let now = start, playing = false, last, speed = 1, pinned = null, frame;
  let selected, shown, stream, replay, first, replayStart, request = 0;

  function viewAt(tab, ts) {
    if (!tab?.views) return tab;
    const view = tab.views[upperBound(tab.views, ts) - 1];
    if (!view || ts >= view.until || tab.gaps.some(([from, to]) => ts >= from && ts < to)) return null;
    return view;
  }
  const labelAt = (tab, ts) => viewAt(tab, ts)?.label ?? tab?.label;

  const spans = m => m.spans.map(s => `<span class="${s.style}">${esc(s.text)}</span>`).join('');
  const speaker = m => m.role === 'person' ? 'You' : m.intent === 'command' ? 'Command' : m.intent === 'output' ? 'Output' : 'Agent';
  const turn = m => `<span class="who">${speaker(m)}<time>${time(m.ts)}</time></span><span class="words">${spans(m)}</span>`;
  const steps = data.steps.length ? data.steps : (data.trace?.steps || []).map(s => ({ ts: s.ts, label: s.title }));
  const beats = steps.length ? steps : chat;
  const trace = traceView && new (traceView({
    agentTrace: model => model.trace, traceMeasure, sourceLabel: s => s.value, hidePaths: s => s,
    problemTypes, fmtTimecode, problemRule: p => p.rule, traceProblems: model => model.trace.problems,
    asideSpans: m => m.spans, icon, fmtTime, upperBound,
  }))($('trace'), esc, jump);
  trace?.setModel(data);

  const reviews = new Map();
  function list(id, items, format) {
    const el = $(id);
    let offset = -1, current = -2;
    const size = 80;
    function render(from) {
      offset = from;
      const noun = id === 'chat' ? 'messages' : 'steps';
      const prev = from > 0 ? `<button class="more" data-dir="-1">Previous ${noun}</button>` : '';
      const next = from + size < items.length ? `<button class="more" data-dir="1">More ${noun}</button>` : '';
      el.innerHTML = prev + items.slice(from, from + size).map((s, i) =>
        `<button class="entry" data-i="${from + i}">${format(s, from + i)}</button>`).join('') + next;
      el.scrollTop = 0;
      highlight();
    }
    function highlight() {
      el.querySelector('[aria-current]')?.removeAttribute('aria-current');
      const target = el.querySelector(`[data-i="${current}"]`);
      target?.setAttribute('aria-current', 'time');
      if (target && !el.hidden && (target.offsetTop < el.scrollTop || target.offsetTop + target.offsetHeight > el.scrollTop + el.clientHeight)) {
        el.scrollTop = target.offsetTop - el.clientHeight / 3;
      }
    }
    el.onclick = e => {
      const button = e.target.closest('button');
      if (!button) return;
      if (button.dataset.dir) render(offset + size * Number(button.dataset.dir));
      else jump(items[Number(button.dataset.i)]);
    };
    reviews.set(id, force => {
      if (el.hidden) return;
      const index = upperBound(items, now) - 1;
      if (current === index && !force) return;
      current = index;
      const from = Math.floor(Math.max(0, index) / size) * size;
      if (offset !== from) render(from);
      else highlight();
    });
  }
  list('steps', steps, (s, i) => `<span class="number">${i + 1}</span>
    <span class="words">${esc(s.label)}<small>${esc(s.note || labelAt(pages.get(s.tabId), s.ts))}</small></span><time>${time(s.ts)}</time>`);
  list('chat', chat, turn);
  if (trace) reviews.set('trace', force => { if (force) trace.show(); trace.setTime(now); });
  const nav = document.querySelector('nav');
  let panel;
  function open(id) {
    panel = id;
    for (const button of nav.children) {
      const on = button.dataset.pane === id;
      button.setAttribute('aria-pressed', on);
      $(button.dataset.pane).hidden = !on;
    }
    reviews.get(id)(true);
  }
  for (const [id, title, name, show] of [
    ['steps', 'Steps', 'list', steps.length], ['trace', 'Trace', 'list-tree', trace], ['chat', 'Chat', 'message-square', chat.length],
  ]) {
    if (!show) continue;
    const button = document.createElement('button');
    button.dataset.pane = id;
    button.innerHTML = icon(name) + title;
    button.onclick = () => open(id);
    nav.append(button);
  }
  if (nav.children.length) open(trace ? 'trace' : nav.firstChild.dataset.pane);
  else nav.textContent = 'No recorded steps';

  function fit() {
    if (!replay || page.hidden) return;
    const { iframe, wrapper } = replay;
    const w = Number(iframe.width) || iframe.offsetWidth, h = Number(iframe.height) || iframe.offsetHeight;
    if (!w || !h) return;
    wrapper.style.width = w + 'px';
    wrapper.style.height = h + 'px';
    wrapper.style.transform = `translate(-50%, -50%) scale(${Math.min(page.clientWidth / w, page.clientHeight / h)})`;
  }
  new ResizeObserver(fit).observe(page);
  function sync() {
    if (!replay) return;
    const offset = Math.max(first, now - replayStart);
    if (playing) {
      replay.setConfig({ speed });
      replay.play(offset);
    } else replay.pause(now === end ? offset + 1 : offset); // the replayer applies only events strictly before its time
    fit();
  }
  async function show(tab, view) {
    const ticket = ++request;
    replay?.pause();
    replay = null;
    if (tab !== selected) stream = null;
    selected = tab;
    shown = view;
    page.replaceChildren();
    feed.hidden = !!tab;
    page.hidden = !view;
    status.hidden = !tab;
    if (!tab) return;
    if (!view) {
      status.textContent = 'Page not shown';
      return;
    }
    status.textContent = 'Opening page…';
    try {
      const laneEvents = await (stream ??= unpack(`lane-${tabs.indexOf(tab)}`));
      if (request !== ticket) return;
      const events = tab.views ? laneEvents.slice(view.offset, view.limit) : laneEvents;
      replayStart = events[0].timestamp;
      first = events.find(e => e.type === 2).timestamp - replayStart + 1;
      replay = new globalThis.rrweb.Replayer(events, {
        root: page, speed, skipInactive: false, showWarning: false, triggerFocus: false, mouseTail: false,
        blockClass: 'none:not(*), :where(.rr-block:empty[style^="width:"])', // as in stage/stage.js
        pauseAnimation: true, replayCanvas: false, insertStyleRules: ['img:not([src]) { background: #e6e5df }'],
      });
      holdScroll(replay);
      holdScheme(replay, events);
      replay.on('resize', fit);
      replay.iframe.tabIndex = -1;
      sync();
      status.hidden = true;
    } catch {
      replay = null;
      page.replaceChildren();
      status.textContent = 'This page could not be replayed.';
    }
  }
  const strip = document.querySelector('.strip');
  let lastMessage, lastStep, captions = true;
  function draw(force = false) {
    const cut = cuts[upperBound(cuts, now) - 1];
    const tab = pinned || pages.get(cut?.tabId) || tabs.findLast(t => t.start <= now) || (!chat.length && tabs[0]) || null;
    const view = viewAt(tab, now);
    for (const [i, t] of tabs.entries()) {
      if (!t.views) continue;
      const label = `${i + 1} · ${labelAt(t, now)}`;
      if (lane.options[i + 1].text !== label) lane.options[i + 1].text = label;
    }
    if (tab !== selected || view !== shown) {
      show(tab, view);
      lane.options[0].text = tab ? `Auto · ${labelAt(tab, now)}` : 'Follow tabs';
      force = true;
    } else if (force) sync();
    const i = upperBound(chat, now) - 1;
    const j = upperBound(steps, now) - 1;
    if (force || lastMessage !== i || lastStep !== j) {
      const m = chat[i], s = steps[j];
      if (!tab) {
        feed.innerHTML = `<div class="thread"><h2>${icon('message-square', 18)}${esc(chatLabel)}</h2>` +
          chat.slice(Math.max(0, i - 39), i + 1).map(item => `<div class="turn ${item.role} ${item.intent || ''}">${turn(item)}</div>`).join('') +
          (m ? '' : '<p>Waiting for the first message…</p>') + '</div>';
        feed.scrollTop = feed.scrollHeight;
      }
      const caption = captions && data.steps.length && s && (!s.tabId || s.tabId === tab?.tabId) && now - s.ts < 4000 &&
        (!tab?.views || (view && s.ts >= view.since));
      $('caption').textContent = caption ? s.label : '';
      $('caption').hidden = !caption;
      $('line').innerHTML = tab && m ? `<strong>${speaker(m)}</strong><span>${spans(m)}</span>` : '';
      $('line').hidden = !(tab && m);
      strip.hidden = !caption && !(tab && m);
      lastMessage = i;
      lastStep = j;
    }
    if (!$('caption').hidden && now - steps[j].ts >= 4000) {
      $('caption').hidden = true;
      strip.hidden = $('line').hidden;
    }
    if (panel) reviews.get(panel)(false);
    seek.value = now - start;
    seek.setAttribute('aria-valuetext', time(now));
    seek.style.setProperty('--progress', (now - start) * 100 / duration + '%');
    $('clock').textContent = time(now);
  }
  function tick(timestamp) {
    now = Math.min(end, now + Math.max(0, timestamp - last) * speed);
    last = timestamp;
    if (now === end) return setPlaying(false);
    draw();
    frame = requestAnimationFrame(tick);
  }
  function setPlaying(on) {
    cancelAnimationFrame(frame);
    playing = on;
    if (on && now >= end) now = start;
    $('play').innerHTML = icon(on ? 'pause' : 'play', 19);
    $('play').setAttribute('aria-label', on ? 'Pause' : 'Play');
    $('play').title = on ? 'Pause (Space)' : 'Play (Space)';
    draw(true);
    last = performance.now();
    if (on) frame = requestAnimationFrame(tick);
  }
  function jump({ ts, tabId }) {
    pinned = pages.get(tabId) || null;
    lane.value = pinned?.tabId ?? '';
    now = Math.min(end, Math.max(start, ts));
    setPlaying(false);
  }
  function step(dir) {
    const index = upperBound(beats, dir > 0 ? now : now - 1);
    jump((dir > 0 ? beats[index] : beats[index - 1]) || { ts: dir > 0 ? end : start });
  }
  lane.onchange = () => {
    pinned = pages.get(Number(lane.value)) || null;
    if (pinned) now = Math.max(now, pinned.start);
    draw(true);
  };
  seek.oninput = () => jump({ ts: start + Number(seek.value) });
  $('speed').onchange = e => { speed = Number(e.target.value); sync(); };
  $('play').onclick = () => setPlaying(!playing);
  $('prev').onclick = () => step(-1);
  $('next').onclick = () => step(1);
  $('cc').hidden = !data.steps.length;
  $('cc').onclick = () => {
    captions = !captions;
    $('cc').setAttribute('aria-pressed', captions);
    draw(true);
  };
  document.onkeydown = e => {
    if (e.altKey || e.metaKey || e.ctrlKey || e.target.closest('select,summary')) return;
    if (e.code === 'Space' && !e.target.closest('button')) setPlaying(!playing);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') jump({ ts: now + (e.key === 'ArrowLeft' ? -5000 : 5000) });
    else return;
    e.preventDefault();
  };
  draw(true);
}
