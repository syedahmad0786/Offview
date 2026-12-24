import * as dbm from '../db.js';
import { esc, fmtTime, fmtTimecode } from '../core/format.js';
import { problemTypes } from '../core/trace-problems.js';
import { buildSession, upperBound } from '../core/session.js';
import { recordingForExport } from '../core/studio-sop.js';
import { indexedSopOptions, sopOptions } from '../core/names.js';
import { icon, ICONS } from '../ui/icons.js';
import { traceView } from '../viewer-trace.js';
import { traceMeasure } from '../core/trace-time.js';
import { handHidden, uncovered } from '../core/studio-page.js';
import { handoffModel } from './model.js';
import { playbackPages } from './pages.js';
import { playHandoff } from './player.js';
import { holdScroll } from '../stage/replay-scroll.js';
import { holdScheme } from '../stage/replay-scheme.js';

async function local(path) {
  const response = await fetch(new URL(path, import.meta.url));
  if (!response.ok) throw new Error('Could not load the local player. Reload Offview and try again.');
  return response.text();
}

async function pack(value) {
  const stream = new Blob([JSON.stringify(value)]).stream().pipeThrough(new CompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  if (bytes.toBase64) return bytes.toBase64();
  let out = '';
  for (let i = 0; i < bytes.length; i += 24576) out += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)));
  return out;
}

async function documentFor(data, lanes) {
  const [css, traceCss, tokens, mark, notice, library] = await Promise.all([
    local('./player.css'), data.trace ? local('../ui/trace.css') : '', local('../ui/tokens.css'),
    local('../icons/offview.svg'), local('./NOTICE.txt'), lanes.length ? local('../lib/afr-replay.js') : '',
  ]);
  const names = ['play', 'pause', 'skip-back', 'skip-forward', 'captions', 'message-square', 'monitor', 'list',
    'list-tree', 'x', 'globe', 'file-text', 'search', 'cpu', 'layers', 'chevron-right', 'link', 'timer',
    'arrow-right', ...Object.values(problemTypes).map(p => p.icon)];
  const icons = Object.fromEntries(names.map(name => [name, ICONS[name]]));
  return `<!doctype html>
<html lang="en" class="studio">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src about:; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(data.title)} · Offview replay</title>
<style>${tokens.slice(tokens.indexOf(':root {'))}\n${traceCss}\n${css}</style>
<body>
<header>
  <div class="brand">${mark}<span>Made with <strong>Offview</strong></span></div>
  <div class="title"><h1>${esc(data.title)}</h1><span id="recorded"></span></div>
  <span class="offline">${icon('hard-drive')}Offline replay</span>
</header>
<main>
  <div class="stage">
    <div class="scene">
      <div id="page" inert hidden></div>
      <div id="conversation"></div>
      <p id="status" role="status">Opening recording…</p>
    </div>
    <div class="strip" hidden><span id="caption"></span><div id="line"></div></div>
    <div class="transport">
      <input type="range" min="0" step="1" value="0" id="seek" aria-label="Playhead">
      <div class="deck">
        <button id="prev" title="Previous step" aria-label="Previous step">${icon('skip-back', 18)}</button>
        <button id="play" title="Play (Space)" aria-label="Play">${icon('play', 19)}</button>
        <button id="next" title="Next step" aria-label="Next step">${icon('skip-forward', 18)}</button>
        <span class="time"><strong id="clock"></strong> / ${fmtTime(data.end - data.start)}</span>
        <div class="grow"></div>
        <select id="lane" aria-label="Page lane" hidden></select>
        <button id="cc" title="Captions" aria-label="Captions" aria-pressed="true">${icon('captions', 20)}</button>
        <select id="speed" aria-label="Playback speed">${[0.5, 1, 2, 4, 8].map(n => `<option value="${n}"${n === 1 ? ' selected' : ''}>${n}×</option>`).join('')}</select>
      </div>
    </div>
  </div>
  <aside aria-label="Recording details">
    <nav aria-label="Review"></nav>
    <div class="pane" id="steps" hidden></div>
    <div class="pane" id="trace" hidden></div>
    <div class="pane" id="chat" hidden></div>
    ${data.omittedPictures ? '<p class="notice">This file shows rebuilt pages. The recording also holds real video and still pictures of its tabs, which are not included.</p>' : ''}
    ${data.omittedScreens ? '<p class="notice">Screen and window video is not included in this file.</p>' : ''}
    ${data.hidden ? '<p class="notice">Conversation text was left out of this file.</p>' : ''}
  </aside>
</main>
<noscript>Turn on JavaScript to play this recording. No internet connection is needed.</noscript>
<script type="application/octet-stream" id="record">${await pack(data)}</script>
${lanes.map((lane, i) => `<script type="application/octet-stream" id="lane-${i}">${lane}</script>`).join('\n')}
<!--\n${notice}-->
${library ? `<script>${library}</script>` : ''}
<script>
const ICONS = ${JSON.stringify(icons)};
const fmtTime = ${fmtTime};
(${playHandoff})(${data.trace ? traceView : 'null'}, ${icon}, fmtTime, ${upperBound}, ${esc}, ${fmtTimecode}, ${JSON.stringify(problemTypes)}, ${traceMeasure}, ${holdScroll}, ${holdScheme})
  .catch(() => { document.getElementById('status').textContent = 'Could not open this recording. Try a current browser or a fresh copy.'; });
</script>
</body></html>`;
}

// covered: false leaves names, emails and amounts readable; what the person hid by hand is still replaced.
export async function buildHandoff({ db, id, model, settings, opts, exclude = new Set(), omittedScreens, covered = true }) {
  const { detect, privacy } = globalThis.ABX;
  let indexed = false;
  if (db && id) {
    const saved = await dbm.get(db, 'sessions', id);
    if (saved?.endedAt && !saved.sourceRevision && saved.indexedReplay) {
      const grace = Math.min(dbm.CHUNK_GRACE_MS, saved.endedAt + dbm.CHUNK_GRACE_MS - Date.now());
      if (!saved.sealedAt && grace > 0) await new Promise(resolve => setTimeout(resolve, grace));
      await dbm.finalizeReplaySource(db, id);
    }
    const stored = await chrome.storage.local.get([privacy.SETTINGS_KEY, 'abxViewer']);
    const visibleSession = model?.session;
    const visibleSettings = settings;
    settings = privacy.withDefaults(stored[privacy.SETTINGS_KEY]);
    if (visibleSettings) {
      settings.chatInVideo &&= visibleSettings.chatInVideo !== false;
      settings.privateSuggested ||= visibleSettings.privateSuggested;
      settings.privateSites = [...new Set([...settings.privateSites, ...visibleSettings.privateSites])];
    }
    for (const tabId of stored.abxViewer?.['exportHidden:' + id] || []) exclude.add(tabId);
    const current = await recordingForExport(db, id, { dbm, settings, D: detect, hold: true, covered });
    indexed = current.replay;
    model = current.model;
    if (visibleSession?.chatHidden && !model.session.chatHidden) throw new Error('Conversation visibility changed. Reopen the recording and try again.');
    if (visibleSession?.blurNodes?.some(n => !model.session.blurNodes?.some(other => n.tabId === other.tabId && n.nodeId === other.nodeId))) {
      throw new Error('A blur is not saved yet. Try again in a moment.');
    }
    opts = {
      ...current.opts, knownNames: opts?.knownNames || [],
      amounts: current.opts.amounts || !!opts?.amounts, names: current.opts.names || !!opts?.names,
      self: [...current.opts.self, ...(opts?.self || [])], terms: [...current.opts.terms, ...(opts?.terms || [])],
    };
  }
  if (!model.session.endedAt) throw new Error('Stop the recording before exporting it.');
  if (!covered) settings = { ...settings, privateSuggested: false };
  const privateSites = new Map();
  const isPrivate = url => {
    if (!privateSites.has(url)) privateSites.set(url, !!url && privacy.privateFor(url, settings));
    return privateSites.get(url);
  };
  const learned = indexed ? await indexedSopOptions(opts, model, detect, dbm.sopChunks(db, model.session)) : sopOptions(opts, model, detect);
  const { data, tabs, project, redact } = handoffModel(model, {
    opts: covered ? learned : uncovered(learned, handHidden(settings, model.session).overrides), exclude, isPrivate, detect, omittedScreens, hideChat: settings.chatInVideo === false,
  });
  const captured = model.session.settings;
  const blocked = url => isPrivate(url) || privacy.excludedBy(url, settings) ||
    (captured && (privacy.privateFor(url, captured) || privacy.excludedBy(url, captured)));
  const lanes = [];
  for (const [i, tab] of tabs.entries()) {
    const source = indexed ? await dbm.loadSession(db, id, { tabIds: [tab.tabId] }) : null;
    const page = source ? buildSession(source, { density: false }).tabs[0] : tab;
    if (page?.tabId !== tab.tabId) throw new Error('A recorded page could not be read.');
    const { events, ...timing } = playbackPages(page, project(page, source), {
      steps: source?.steps ?? model.raw?.steps ?? model.steps, start: data.start, end: data.end, blocked, redact,
    });
    Object.assign(data.tabs[i], timing);
    lanes.push(await pack(events));
  }
  const html = await documentFor(data, lanes);
  if (db && id) {
    const current = await dbm.get(db, 'sessions', id);
    if (!current || current.discardedAt || current.sourceRevision !== model.session.sourceRevision ||
      current.chatHidden !== model.session.chatHidden || JSON.stringify(current.blurNodes) !== JSON.stringify(model.session.blurNodes)) {
      throw new Error('The recording changed. Reopen it and export again.');
    }
  }
  return html;
}
