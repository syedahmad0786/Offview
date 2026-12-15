// Manual blur box editor drawn over a screen lane's video tile.
import { activeBoxes, BLUR_MIN_PX, boxAt, boxToRect, containFit, dragToBox, moveBox } from '../core/screen-blur.js';
import { icon } from '../ui/icons.js';

export function createBlurEditor(host, { laneId, video, boxes, onChange, now, selection }) {
  const doc = host.ownerDocument;
  const make = (tag, className) => {
    const node = doc.createElement(tag);
    node.className = className;
    return node;
  };
  const layer = make('div', 'blur-editor');
  layer.tabIndex = -1;
  layer.hidden = true;
  const outlines = make('div', 'blur-editor__outlines');
  outlines.setAttribute('aria-hidden', 'true');
  const toolbar = make('div', 'blur-editor__toolbar');
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', 'Blur box controls');
  toolbar.hidden = true;
  const scopes = make('div', 'blur-editor__scopes');
  scopes.setAttribute('role', 'group');
  scopes.setAttribute('aria-label', 'Blur box scope');

  function button(label, handler, className = 'blur-editor__button') {
    const node = make('button', className);
    node.type = 'button';
    node.setAttribute('aria-label', label);
    node.textContent = label;
    node.addEventListener('click', handler);
    return node;
  }

  let active = false, selectedId = null, gesture = null, destroyed = false;
  const laneBoxes = () => boxes().filter((box) => box.laneId === laneId);
  const isSelected = (box) => box.laneId === laneId && box.id === selectedId;
  const selectedBox = () => boxes().find(isSelected);
  const trackFit = () => {
    const { w, h } = video();
    return containFit(w, h, host.clientWidth, host.clientHeight);
  };
  const scope = (from, to) => changeSelected((box) => ({ ...box, from, to }));
  const whole = button('Whole lane', () => scope(null, null));
  const onward = button('From here on', () => scope(now(), null));
  const range = button('Selection', () => {
    const span = selection();
    if (span) scope(span.from, span.to);
  });
  const remove = button('Delete blur box', deleteSelected, 'blur-editor__button blur-editor__delete');
  remove.innerHTML = icon('trash-2', 16);
  scopes.append(whole, onward, range);
  toolbar.append(scopes, remove);
  layer.append(outlines, toolbar);
  host.append(layer);

  function changeSelected(update) {
    const all = boxes();
    if (all.some(isSelected)) onChange(all.map((box) => isSelected(box) ? update(box) : box));
    render();
  }

  function deleteSelected() {
    if (selectedId === null) return;
    const all = boxes();
    const next = all.filter((box) => !isSelected(box));
    selectedId = null;
    if (next.length !== all.length) onChange(next);
    render();
  }

  function point({ clientX, clientY }) {
    const rect = layer.getBoundingClientRect();
    return {
      x: rect.width ? (clientX - rect.left) * layer.clientWidth / rect.width : 0,
      y: rect.height ? (clientY - rect.top) * layer.clientHeight / rect.height : 0,
    };
  }

  function drag(end) {
    const a = point(gesture.start), b = point(end);
    const dx = b.x - a.x, dy = b.y - a.y;
    return { a, b, dx, dy, moved: Math.max(Math.abs(dx), Math.abs(dy)) >= BLUR_MIN_PX };
  }

  function outline(box, fit, { selected = false, faint = false, draft = false } = {}) {
    const node = make('div', 'blur-editor__outline');
    const { x, y, w, h } = boxToRect(box, fit);
    Object.assign(node.style, { left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px` });
    if (!draft) node.dataset.boxId = box.id;
    node.classList.toggle('is-selected', selected);
    node.classList.toggle('is-faint', faint);
    return node;
  }

  function hideToolbar() {
    if (active && toolbar.contains(doc.activeElement)) layer.focus({ preventScroll: true });
    toolbar.hidden = true;
  }

  function render() {
    if (destroyed) return;
    const fit = active ? trackFit() : null;
    if (!fit?.w || !fit.h) {
      outlines.replaceChildren();
      hideToolbar();
      return;
    }

    const own = laneBoxes();
    const applied = new Set(activeBoxes(own, laneId, now()));
    const selected = own.find(isSelected);
    if (!selected) selectedId = null;
    let preview = selected, draft = null;
    if (gesture?.end) {
      const { a, b, dx, dy, moved } = drag(gesture.end);
      if (!gesture.move) {
        draft = dragToBox(a.x, a.y, b.x, b.y, fit, 0);
      } else if (selected && moved) {
        preview = moveBox(selected, dx / fit.w, dy / fit.h);
      }
    }

    const marks = own.filter((box) => box !== selected).map((box) => outline(box, fit, { faint: !applied.has(box) }));
    if (preview) marks.push(outline(preview, fit, { selected: true, faint: !applied.has(selected) }));
    if (draft) marks.push(outline(draft, fit, { draft: true }));
    outlines.replaceChildren(...marks);

    if (!preview) {
      hideToolbar();
      return;
    }
    whole.setAttribute('aria-pressed', String(selected.from == null && selected.to == null));
    onward.setAttribute('aria-pressed', String(selected.from != null && selected.to == null));
    range.setAttribute('aria-pressed', String(selected.from != null && selected.to != null));
    range.disabled = !selection();
    range.title = range.disabled ? 'Select a time range in the timeline first' : '';
    toolbar.hidden = false;
    const { x, y, w, h } = boxToRect(preview, fit);
    const gap = 6, tw = toolbar.offsetWidth, th = toolbar.offsetHeight;
    const width = host.clientWidth, height = host.clientHeight;
    const left = Math.max(0, Math.min(x + (w - tw) / 2, width - tw));
    const top = y + h + gap + th <= height ? y + h + gap : Math.max(0, Math.min(y - gap - th, height - th));
    Object.assign(toolbar.style, { left: `${left}px`, top: `${top}px` });
  }

  function cancelGesture() {
    const current = gesture;
    gesture = null;
    if (current && layer.hasPointerCapture(current.id)) layer.releasePointerCapture(current.id);
  }

  layer.addEventListener('pointerdown', (event) => {
    if (!active || gesture || event.button !== 0 || toolbar.contains(event.target)) return;
    const fit = trackFit();
    if (!fit.w || !fit.h) return;
    const start = { clientX: event.clientX, clientY: event.clientY };
    const { x, y } = point(start);
    const selected = selectedBox();
    gesture = { id: event.pointerId, start, move: !!selected && !!boxAt([selected], x, y, fit) };
    event.preventDefault();
    layer.focus({ preventScroll: true });
    layer.setPointerCapture(gesture.id);
  });
  layer.addEventListener('pointermove', (event) => {
    if (event.pointerId !== gesture?.id) return;
    gesture.end = event;
    render();
  });
  layer.addEventListener('pointerup', (event) => {
    if (event.pointerId !== gesture?.id) return;
    const fit = trackFit();
    const { a, b, dx, dy, moved } = drag(event);
    const { move } = gesture;
    cancelGesture();
    if (fit.w && fit.h) {
      if (move) {
        if (moved) {
          return changeSelected((box) => moveBox(box, dx / fit.w, dy / fit.h));
        }
      } else {
        const drawn = dragToBox(a.x, a.y, b.x, b.y, fit);
        if (!drawn) {
          selectedId = boxAt(laneBoxes(), b.x, b.y, fit)?.id ?? null;
        } else {
          selectedId = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
          onChange([...boxes(), { id: selectedId, laneId, ...drawn, from: null, to: null }]);
        }
      }
    }
    render();
  });
  for (const type of ['pointercancel', 'lostpointercapture']) {
    layer.addEventListener(type, (event) => {
      if (event.pointerId !== gesture?.id) return;
      cancelGesture();
      render();
    });
  }

  function setActive(value) {
    if (destroyed || active === !!value) return;
    active = !!value;
    layer.hidden = !active;
    if (active) {
      layer.focus({ preventScroll: true });
    } else {
      cancelGesture();
      selectedId = null;
    }
    render();
  }

  layer.addEventListener('keydown', (event) => {
    if (!active) return;
    const { key } = event;
    if (key === 'Escape') {
      const hadSelection = selectedId !== null;
      cancelGesture();
      if (hadSelection) {
        selectedId = null;
        render();
      } else {
        setActive(false);
        host.dispatchEvent(new doc.defaultView.CustomEvent('blur-editor-exit'));
      }
    } else if (selectedId !== null && (key === 'Delete' || key === 'Backspace')) {
      cancelGesture();
      deleteSelected();
    } else if (selectedId !== null && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)) {
      const step = event.shiftKey ? 0.05 : 0.01;
      const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
      const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
      changeSelected((box) => moveBox(box, dx, dy));
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  });

  const observer = new ResizeObserver(render);
  observer.observe(host);
  return {
    setActive,
    render,
    destroy() {
      setActive(false);
      destroyed = true;
      observer.disconnect();
      layer.remove();
    },
    get active() { return active; },
    get selectedId() { return selectedId; },
  };
}
