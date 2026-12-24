import { esc, fmtTime, fmtTimecode } from './core/format.js';
import { isMinorStep, roiFor, sizeAt, stepText, upperBound } from './core/session.js';
import { CAMERA, clampCenter, decideTab } from './core/director.js';
import { initialClips, keptZooms, nextKept, removeRange, splitClip, trimEdge, zoomLimit } from './core/timeline-cut.js';
import { EDIT_LIMITS } from './core/edit-list.js';
import { W, H, placement } from './media/paint.js';
import { icon } from './ui/icons.js';

function zoomFocus(tab, from, to) {
  const { w, h } = sizeAt(tab, from);
  const inside = a => a.ts >= from && a.ts < to && Number.isFinite(a.x) && Number.isFinite(a.y) &&
    a.x >= 0 && a.x < w && a.y >= 0 && a.y < h;
  const click = tab.clicks.find(c => inside(c) && !c.frames);
  const rois = (tab.rois || []).filter(r => inside(r) && !r.grow && r.w > 0 && r.h > 0 && r.x + r.w <= w && r.y + r.h <= h);
  const roi = click ? roiFor({ rois }, click.ts, click.x, click.y) : rois[0];
  const fit = roi ? Math.min(w / (roi.w + 2 * CAMERA.pad), h / (roi.h + 2 * CAMERA.pad)) : CAMERA.zoom;
  const depth = Math.max(1.2, Math.min(CAMERA.zoom, Math.floor(fit * 10) / 10));
  return { w, h, depth, roi, x: click?.x, y: click?.y };
}

function zoomRect({ w, h, depth, roi, x, y }) {
  const focusX = roi && (x == null || roi.w + 2 * CAMERA.pad <= w / depth) ? roi.x + roi.w / 2 : x ?? w / 2;
  const focusY = roi && (y == null || roi.h + 2 * CAMERA.pad <= h / depth) ? roi.y + roi.h / 2 : y ?? h / 2;
  const { cx, cy } = clampCenter(focusX, focusY, depth, w, h);
  const { page } = placement(w, h);
  const width = Math.max(0.02, page.w / W / depth), height = Math.max(0.02, page.h / H / depth);
  return [(page.x + cx * page.fit) / W - width / 2, (page.y + cy * page.fit) / H - height / 2, width, height];
}

export function installCuts({ state, edits, seek, setPlaying, expand, undoable, toast, showZoom }) {
  const tl = state.tl;
  const { view, lanes, labels } = tl.e;
  const bar = document.createElement('div');
  bar.className = 'cut-bar';
  bar.hidden = true;
  bar.innerHTML = `<button class="btn btn-sm btn-ghost" data-split>${icon('scissors', 15)}Split <kbd>S</kbd></button>
    <button class="btn btn-sm btn-ghost" data-add-zoom>${icon('zoom-in', 15)}Add zoom <kbd>Z</kbd></button>
    <button class="btn btn-sm btn-ghost" data-remove disabled>${icon('trash-2', 15)}Remove <kbd>⌫</kbd></button>
    <button class="btn btn-sm btn-ghost" data-reset>Reset cut</button>
    <span class="cut-tip">Select a clip or drag its edges to trim. The recording stays unchanged.</span>
    <span class="grow"></span><span class="cut-duration num" role="status"></span>
    <button class="btn btn-sm btn-ink" data-save>Save cut</button>`;
  document.querySelector('#tlBody').before(bar);
  const split = bar.querySelector('[data-split]'), remove = bar.querySelector('[data-remove]');
  const reset = bar.querySelector('[data-reset]'), save = bar.querySelector('[data-save]');
  const duration = bar.querySelector('.cut-duration');
  const exportLabel = document.querySelector('#export .lbl');
  let base, clips, actions, model, notice, selected = -1, drag, saving = false;
  let zooms = [], activeZoom = null;
  const dirty = () => clips !== base || zooms.length > 0;
  const length = () => (tl.m.recordedTo ?? tl.m.end) - tl.m.start; // a cut is made of what was recorded, not of the hold after it
  const time = t => Math.round(t - tl.m.start);
  const focus = () => view.focus({ preventScroll: true });
  const summary = () => {
    bar.hidden = tl.collapsed && !dirty();
    remove.disabled = !(activeZoom || state.sel || clips[selected] && clips.length > 1);
    save.disabled = saving || !dirty();
    reset.hidden = !dirty();
    const total = clips.reduce((n, c) => n + c.to - c.from, 0);
    duration.textContent = `Cut ${fmtTimecode(total)}`;
    exportLabel.textContent = dirty() ? 'Export original' : 'Export';
  };
  const settings = document.createElement('div');
  const inspector = document.querySelector('#inspector');
  settings.className = 'cut-zoom-settings';
  settings.hidden = true;
  settings.innerHTML = `<b>Zoom at <span></span></b>
    <label>Depth (×)<input class="input" type="number" min="1.1" max="${EDIT_LIMITS.maxZoom}" step="0.1" data-depth></label>
    <label>Duration (s)<input class="input" type="number" min="0.001" step="any" data-duration></label>`;
  document.querySelector('#insStyle').prepend(settings);
  const depth = settings.querySelector('[data-depth]'), seconds = settings.querySelector('[data-duration]');
  function selectZoom(zoom) {
    activeZoom = zoom;
    settings.hidden = !zoom;
    if (!zoom) return;
    selected = -1;
    settings.querySelector('span').textContent = fmtTimecode(zoom.from);
    depth.value = zoom.depth;
    seconds.max = zoomLimit(clips, zooms, zoom.from) / 1000;
    seconds.value = (zoom.to - zoom.from) / 1000;
  }
  function editZoom(label, zoom) {
    const list = zooms.filter(z => z !== activeZoom);
    if (zoom) list.push(zoom);
    change(label, clips, -1, list.sort((a, b) => a.from - b.from), zoom);
    if (zoom) seek(model.start + zoom.from);
  }
  settings.onchange = e => {
    const z = activeZoom;
    if (!z) return;
    if (!e.target.value || !e.target.checkValidity()) {
      e.target.reportValidity();
      selectZoom(z);
      return;
    }
    const to = z.from + Math.round(seconds.valueAsNumber * 1000);
    if (to !== z.to || depth.valueAsNumber !== z.depth) editZoom('Change zoom', { ...z, to, depth: depth.valueAsNumber });
  };
  function addZoom() {
    const from = time(state.T);
    const current = zooms.find(z => z.from <= from && from < z.to);
    if (current) { openZoom(current); return; }
    const ms = Math.min(2000, zoomLimit(clips, zooms, from));
    if (!ms) { toast('Move the playhead inside a kept clip.', 'info'); return; }
    if (zooms.length >= EDIT_LIMITS.maxZooms) { toast(`A cut can have up to ${EDIT_LIMITS.maxZooms} zooms.`, 'info'); return; }
    const start = model.start + from;
    const { stage, speed } = state;
    const source = stage.cutModel.tabs.length ? stage.cutModel : stage.model;
    const id = stage.mainId ?? decideTab({ ...stage.dir }, source, start, { speed, pinned: stage.pinned });
    const tab = stage.tiles.get(id)?.tab;
    if (!tab?.sizes.length) { toast('Move the playhead to a recorded page.', 'info'); return; }
    const zoom = { from, to: from + ms, ...zoomFocus(tab, start, start + ms) };
    change('Add zoom', clips, -1, [...zooms, zoom].sort((a, b) => a.from - b.from), zoom);
    showZoom();
  }
  function openZoom(zoom) {
    setPlaying(false);
    tl.setSelection(null);
    selectZoom(zoom);
    seek(model.start + zoom.from);
    showZoom();
    render();
    focus();
  }
  bar.querySelector('[data-add-zoom]').onclick = addZoom;
  state.stage.setOptions({ cutZoom: (t, size) => {
    if (!zooms.length || inspector.dataset.tab === 'export') return null;
    const zoom = zooms.find(z => z.from <= t - model.start && t - model.start < z.to);
    if (!zoom) return null;
    const { page, view, scale } = placement(size.w, size.h, zoomRect(zoom));
    return { z: scale, cx: (view.x + view.w / 2 - page.x) / page.fit, cy: (view.y + view.h / 2 - page.y) / page.fit };
  } });
  const name = clip => {
    if (clip.idle) return `Idle ${fmtTime(clip.to - clip.from)}`;
    const action = actions[upperBound(actions, tl.m.start + clip.from - 1)];
    if (!action || action.ts >= tl.m.start + clip.to) return 'Recording';
    const tab = tl.m.tabs.find(t => t.tabId === action.tabId);
    return [tab?.name, stepText(action) || action.kind].filter(Boolean).join(' · ');
  };
  function render() {
    if (model !== tl.m) {
      model = tl.m;
      actions = model.steps.filter(s => !isMinorStep(s) && s.kind !== 'note');
      if (!base) base = clips = initialClips(length(), actions.map(s => time(s.ts)));
    }
    summary();
    if (tl.collapsed) return;
    if (!labels.querySelector('.cut-label')) labels.insertAdjacentHTML('afterbegin', `<div class="tl-lab cut-label">${icon('film', 15)}Video</div><div class="tl-lab cut-label">${icon('zoom-in', 15)}Zoom</div>`);
    if (!lanes.querySelector('.cut-row')) lanes.insertAdjacentHTML('afterbegin', '<div class="cut-row"></div><div class="cut-row cut-zooms"></div>');
    lanes.querySelector('.cut-zooms').innerHTML = zooms.map((z, i) => {
      const left = Math.max(0, tl.x(model.start + z.from)), width = Math.min(tl.width(), tl.x(model.start + z.to)) - left;
      if (width <= 0) return '';
      const label = `${z.depth}× zoom, ${fmtTimecode(z.from)} to ${fmtTimecode(z.to)}`;
      return `<button class="cut-clip" data-zoom="${i}" style="left:${left}px;width:${width}px" aria-pressed="${z === activeZoom}" aria-label="${label}" title="${label}">${z.depth}×</button>`;
    }).join('') || (zooms.length ? '' : 'Press Z to zoom in at the playhead');
    let html = '', last = 0;
    function piece(from, to, i) {
      const x = tl.x(model.start + from), end = tl.x(model.start + to);
      const left = Math.max(0, x), width = Math.min(tl.width(), end) - left;
      if (width <= 0) return;
      const style = `left:${left}px;width:${width}px`;
      if (i == null) {
        html += `<div class="cut-gap" style="${style}">Cut ${fmtTime(to - from)}</div>`;
        return;
      }
      const label = name(clips[i]), range = `${fmtTimecode(from)} to ${fmtTimecode(to)}`;
      html += `<button class="cut-clip${clips[i].idle ? ' idle' : ''}" style="${style}" data-clip="${i}" aria-pressed="${i === selected}" title="${esc(tl.attr(label))} · ${range}">
        ${x >= 0 && width > 25 ? '<span data-edge="from"></span>' : ''}
        <span class="cut-name">${tl.html(label)}</span>
        ${end <= tl.width() && width > 25 ? '<span data-edge="to"></span>' : ''}</button>`;
    }
    clips.forEach((clip, i) => {
      if (clip.from > last) piece(last, clip.from);
      piece(clip.from, clip.to, i);
      last = clip.to;
    });
    if (last < length()) piece(last, length());
    lanes.querySelector('.cut-row').innerHTML = html;
  }
  function apply(next, index, list = zooms, zoom = null) {
    setPlaying(false);
    drag = null;
    clips = next;
    selected = index;
    zooms = list;
    selectZoom(zoom);
    if (state.sel) tl.setSelection(null);
    if (tl.collapsed) expand();
    render();
    if (!settings.contains(document.activeElement)) focus();
  }
  function change(label, next, index = -1, list = keptZooms(next, zooms), zoom = null) {
    if (list.length > EDIT_LIMITS.maxZooms) { render(); toast('Remove a zoom before cutting through another.', 'info'); return; }
    const before = [clips, selected, zooms, activeZoom], after = [next, index, list, zoom];
    apply(...after);
    notice?.close();
    notice = undoable({ label, undo: () => apply(...before), redo: () => apply(...after) }, label, 'scissors').toast;
  }
  split.onclick = () => {
    const at = time(state.T), next = splitClip(clips, at);
    if (next === clips) { toast('Split inside a clip, at least 0.1 s from either edge.', 'info'); return; }
    change('Split clip', next, next.findIndex(c => c.from === at));
  };
  remove.onclick = () => {
    if (activeZoom && !state.sel) { editZoom('Remove zoom', null); return; }
    const range = state.sel ? { from: time(state.sel.from), to: time(state.sel.to) } : clips[selected];
    if (!range) return;
    const next = removeRange(clips, range.from, range.to);
    if (next === clips) { toast('Keep at least one clip in the video.', 'info'); return; }
    change('Remove from cut', next);
    seek(model.start + (nextKept(next, range.from) ?? next.at(-1).to - 1));
  };
  reset.onclick = () => change('Reset cut', base, -1, []);
  save.onclick = async () => {
    setPlaying(false);
    saving = true;
    summary();
    const id = state.sessionId;
    const hidden = [...new Set([...(state.prefs['exportHidden:' + id] || []), ...state.removedLanes])].filter(Number.isSafeInteger);
    const segments = clips.map(({ from, to }) => ({ from, to }));
    try {
      const zoom = zooms.map(z => ({ from: z.from, to: z.to, rect: zoomRect(z) }));
      const r = await chrome.runtime.sendMessage({ cmd: 'agent.media', op: 'timeline-edit', id, segments, hidden, zoom });
      if (!r?.ok) { toast(r?.errors?.[0] || r?.error || 'Could not save this cut.', 'triangle-alert'); return; }
      if (!state.disposed) await edits.open(r.version);
    } catch { toast('Could not open the saved edit. Check your edits before retrying.', 'triangle-alert'); }
    finally { saving = false; summary(); }
  };
  const at = e => time(tl.t(e.clientX - view.getBoundingClientRect().left));
  const listen = (type, fn) => view.addEventListener(type, fn, { capture: true, signal: tl.listeners.signal });
  listen('pointerdown', e => {
    if (e.target.closest('[data-zoom]')) { e.stopPropagation(); return; }
    const button = e.target.closest('[data-clip]');
    if (!button || e.shiftKey || e.button !== 0 || drag) return;
    e.preventDefault();
    e.stopPropagation();
    setPlaying(false);
    tl.setSelection(null);
    selectZoom(null);
    selected = Number(button.dataset.clip);
    focus();
    const edge = e.target.dataset.edge;
    if (edge) {
      view.setPointerCapture(e.pointerId);
      drag = { edge, start: at(e), before: clips, pointer: e.pointerId };
    } else seek(model.start + at(e));
    render();
  });
  listen('pointermove', e => {
    if (drag?.pointer !== e.pointerId) return;
    e.stopPropagation();
    const t = drag.before[selected][drag.edge] + at(e) - drag.start;
    clips = trimEdge(drag.before, selected, drag.edge, t, length());
    render();
  });
  const end = e => {
    if (drag?.pointer !== e.pointerId) return;
    const next = clips;
    clips = drag.before;
    drag = null;
    if (e.type === 'pointerup' && clips !== next) change('Trim clip', next, selected);
    else render();
  };
  listen('pointerup', end);
  listen('pointercancel', end);
  listen('click', e => {
    const chip = e.target.closest('[data-zoom]');
    if (chip) { openZoom(zooms[Number(chip.dataset.zoom)]); return; }
    const button = e.target.closest('[data-clip]');
    if (!button || e.detail) return;
    apply(clips, Number(button.dataset.clip));
    seek(model.start + clips[selected].from);
  });
  tl.cut = {
    render, summary, addZoom, split: () => split.click(), remove: () => remove.click(),
    get end() { return dirty() ? model.start + clips.at(-1).to - 1 : model.end; },
    get start() { return dirty() ? model.start + clips[0].from : model.playStart; },
    playback(t) {
      if (!dirty()) return t;
      const next = nextKept(clips, t - model.start);
      return next == null ? this.end : next + model.start;
    },
  };
  render();
}
