import { readCleanFolder, sharedPlayback } from './core/clean-playback.js';
import { recordReplay } from './core/replay-recording.js';

const $ = id => document.getElementById(id);
const folders = [null, null], tracks = [];
const play = $('play'), status = $('status'), open = $('open');
const record = $('record'), consent = $('record-note');
let take, finish;
let duration, elapsed = 0, started, timer, worst = 0;

document.querySelectorAll('.folder').forEach((row, i) => {
  const input = row.querySelector('input'), button = row.querySelector('button');
  button.onclick = () => input.click();
  input.onchange = async () => {
    button.disabled = open.disabled = true;
    folders[i] = null;
    status.textContent = '';
    const label = row.querySelector('span');
    try {
      const folder = await readCleanFolder(input.files);
      folders[i] = folder;
      label.textContent = `${folder.pages.length} page videos · ${folder.fps} fps`;
    } catch (error) {
      label.textContent = 'No folder selected';
      status.textContent = error.message;
    }
    input.value = '';
    button.disabled = false;
    open.disabled = !folders.every(Boolean);
  };
});

function layout() {
  const count = tracks.length;
  const columns = count === 16 ? 4 : count === 17 || count === 18 ? 6 : 5;
  const rows = Math.ceil(count / columns);
  $('pages').style.gridTemplateColumns = `repeat(${columns}, 1fr)`;
  const height = Math.max(80, Math.floor((innerHeight - $('pages').getBoundingClientRect().top - 16) / rows) - 27);
  for (const { video } of tracks) video.style.maxHeight = `${height}px`;
}

function mount(page) {
  const figure = document.createElement('figure'), caption = document.createElement('figcaption');
  const video = document.createElement('video');
  caption.textContent = page.label;
  video.muted = video.disablePictureInPicture = true;
  video.oncontextmenu = e => e.preventDefault();
  figure.append(video, caption);
  $('pages').append(figure);
  tracks.push({ video, offset: page.offset });
  return new Promise((resolve, reject) => {
    video.onerror = reject;
    video.onloadedmetadata = () => {
      if (video.videoWidth !== 1920 || video.videoHeight !== 1080 || !Number.isFinite(video.duration) ||
          Math.abs(video.duration * 1000 - page.videoMs) > 2) return reject();
      resolve();
    };
    video.src = URL.createObjectURL(page.file);
  });
}

async function readyWithinLimit(tasks) {
  let timeout;
  try {
    await Promise.race([Promise.all(tasks), new Promise((_, reject) => { timeout = setTimeout(reject, 30000); })]);
  } finally { clearTimeout(timeout); }
}

function align() {
  return readyWithinLimit(tracks.map(({ video, offset }) => new Promise((resolve, reject) => {
    video.onseeked = resolve;
    video.onerror = reject;
    video.currentTime = (offset + elapsed) / 1000;
  })));
}

function playbackError() {
  pause('Video unavailable. Start over with the original folders.');
  play.disabled = record.disabled = true;
}

function dispose() {
  clearInterval(timer);
  for (const { video } of tracks.splice(0)) {
    video.onerror = null;
    URL.revokeObjectURL(video.src);
    video.removeAttribute('src');
    video.load();
  }
  $('pages').replaceChildren();
}
window.addEventListener('pagehide', dispose);

open.onclick = async () => {
  let plan;
  try { plan = sharedPlayback(...folders); } catch (error) { status.textContent = error.message; return; }
  duration = plan.duration;
  $('setup').hidden = $('pages').hidden = true;
  status.textContent = 'Aligning page videos…';
  try {
    await readyWithinLimit(plan.pages.map(mount));
    await align();
  } catch {
    dispose();
    $('setup').hidden = false;
    status.textContent = 'Could not load matching page videos. Check the original folders and try again.';
    return;
  }
  for (const { video } of tracks) video.onerror = playbackError;
  $('controls').hidden = $('pages').hidden = consent.hidden = false;
  $('summary').textContent = `${tracks.length} pages · Shared time · 1×`;
  status.textContent = '';
  window.addEventListener('resize', layout);
  layout();
  update();
  play.focus();
};

function update() {
  const drops = tracks.reduce((n, t) => n + t.video.getVideoPlaybackQuality().droppedVideoFrames, 0);
  $('quality').textContent = `${drops} dropped frames · ${Math.round(worst)} ms peak drift`;
  $('clock').textContent = `${(elapsed / 1000).toFixed(1)} / ${(duration / 1000).toFixed(1)} s`;
}

function pause(message = '', ended = false) {
  clearInterval(timer);
  timer = null;
  for (const t of tracks) {
    t.video.cancelVideoFrameCallback(t.callback);
    t.video.pause();
  }
  play.textContent = elapsed >= duration ? 'Replay' : 'Play';
  record.disabled = !!take;
  if (take) {
    if (ended) finish();
    else take.abort(message);
    message = '';
  }
  status.textContent = message;
  update();
  layout();
}

function tick() {
  const now = performance.now();
  elapsed = Math.min(duration, now - started);
  if (tracks.some(t => now - t.last > 300) || tracks.some(t => t.drift > 250)) {
    pause('Paused: a page stalled or fell out of sync. Try 15 fps exports.');
  } else if (elapsed >= duration) pause('End of shared time.', true);
  else update();
}

play.onclick = async () => {
  if (timer) return pause();
  if (document.hidden || take) return;
  record.disabled = true;
  if (elapsed) {
    if (elapsed >= duration) elapsed = 0;
    play.disabled = true;
    status.textContent = 'Aligning page videos…';
    try { await align(); } catch {
      status.textContent = 'Could not align the videos. Start over with the original folders.';
      return;
    }
    for (const { video } of tracks) video.onerror = playbackError;
    play.disabled = false;
    if (document.hidden) return pause('Paused while the replay was hidden.');
  }
  start();
};

function start() {
  play.textContent = 'Pause';
  status.textContent = '';
  layout();
  started = performance.now() - elapsed;
  timer = setInterval(tick, 40);
  const run = timer;
  for (const t of tracks) {
    const { video, offset } = t;
    t.last = performance.now();
    t.drift = 0;
    function frame(now, info) {
      if (run !== timer) return;
      t.last = now;
      t.drift = Math.max(t.drift, Math.abs(info.mediaTime * 1000 - offset - (info.expectedDisplayTime - started)));
      worst = Math.max(worst, t.drift);
      t.callback = video.requestVideoFrameCallback(frame);
    }
    t.callback = video.requestVideoFrameCallback(frame);
    video.play().catch(() => { if (run === timer) pause('Playback stopped. Check the page videos and try again.'); });
  }
}

record.onclick = async event => {
  if (!event.isTrusted || !navigator.userActivation.isActive || document.hidden || take || timer || play.disabled) return;
  take = new AbortController();
  const { signal } = take;
  play.disabled = record.disabled = true;
  status.textContent = '';
  try {
    const file = await recordReplay({
      take, duration,
      async prepare() {
        if (elapsed) {
          elapsed = 0;
          try { await align(); } finally {
            for (const { video } of tracks) video.onerror = playbackError;
          }
        }
        signal.throwIfAborted();
        record.hidden = consent.hidden = true;
        update();
        layout();
        await new Promise(resolve => setTimeout(resolve, 300));
        if (scrollX || scrollY || document.documentElement.scrollHeight > innerHeight ||
            document.documentElement.scrollWidth > innerWidth) {
          throw new Error('Enlarge the tab to fit all pages before recording.');
        }
        if (tracks.some(({ video, offset }) => video.readyState < 2 || video.seeking || !video.paused ||
            video.error || Math.abs(video.currentTime * 1000 - offset) > 100)) {
          throw new Error('Page videos are not ready. Start over with the original folders.');
        }
      },
      play(done) {
        finish = done;
        start();
      },
    });
    signal.throwIfAborted();
    const link = document.createElement('a');
    link.download = `offview-replay-${Date.now()}.webm`;
    link.href = URL.createObjectURL(file);
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    status.textContent = 'End of shared time. Check Downloads for the silent WebM.';
  } catch (error) {
    if (timer) pause();
    if (typeof signal.reason === 'string' && signal.reason) status.textContent = `${signal.reason} No video saved.`;
    else status.textContent = error?.name === 'Error' ? error.message : 'Recording canceled or unavailable. No video saved.';
  } finally {
    take.abort();
    take = finish = null;
    record.hidden = consent.hidden = false;
    play.disabled = record.disabled = tracks.some(({ video }) => video.error);
    layout();
  }
};

document.addEventListener('visibilitychange', () => {
  if (document.hidden && timer) pause('Paused while the replay was hidden.');
});
