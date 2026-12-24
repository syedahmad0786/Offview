import { esc } from './core/format.js';
import { blurLabels, editableBlur, recordingBlur } from './core/studio-page.js';
import { icon } from './ui/icons.js';

const toggle = (label, attrs) => `<label>${label}<span class="switch"><input type="checkbox" role="switch" ${attrs}><span class="track"></span></span></label>`;
const category = key => key.split(':', 1)[0];

export function blurPanel(state, { change, privateView, pick, saveItems }) {
  const btn = document.querySelector('#blurMenu'), pop = document.querySelector('#blurPop');
  const items = new Map();
  let saved = 0, rendering = false;
  const prefs = () => recordingBlur(state.settings, state.model?.session);
  const controls = Object.entries(blurLabels).map(([key, label]) => toggle(esc(label), `data-category="${key}"`));
  btn.innerHTML = icon('chevron-down', 16);
  pop.innerHTML = `<div class="bp-title"><h3>Blur</h3><span>This recording</span></div>
    <div id="bpPages">
      <div class="bp-grid">${controls.slice(0, 7).join('')}</div>
      <div class="bp-grid bp-media">${controls.slice(7).join('')}</div>
      <details id="blurItems"><summary>Detected items <span class="num">0</span></summary>
        <p>Matches from pages you’ve viewed. Changing a category resets its exceptions.</p>
        <div class="bp-items"></div>
      </details>
      ${toggle('Blur all text on private sites', 'id="privateView"')}
      <p id="bpLegacy">Text removed during capture can’t be restored.</p>
    </div>
    <div class="bp-foot"><button type="button" class="btn btn-sm">${icon('crosshair', 15)}Manual blur <kbd class="kbd">X</kbd></button>
      <a href="settings.html#privacy">Privacy settings</a></div>
    <p id="bpHint"></p>`;
  const list = pop.querySelector('.bp-items');
  const count = pop.querySelector('summary span');
  const status = pop.querySelector('#bpHint');
  const append = (key, value) => {
    const label = `<span>${esc(value)}<small>${esc(blurLabels[category(key)])}</small></span>`;
    list.insertAdjacentHTML('beforeend', toggle(label, `data-item="${esc(key)}"`));
  };
  function sync() {
    const { categories, overrides } = prefs();
    const exceptions = new Map(overrides);
    for (const el of pop.querySelectorAll('[data-category]')) el.checked = categories[el.dataset.category];
    for (const el of list.querySelectorAll('input')) el.checked = exceptions.get(el.dataset.item) ?? categories[category(el.dataset.item)];
    pop.querySelector('#privateView').checked = state.privateView;
    count.textContent = items.size === 1000 ? '1,000+' : String(items.size);
    status.textContent = !state.blurOn ? 'Page blur is off. Changing a switch turns it back on.' :
      state.model.tabs.some(t => t.kind === 'screen') ? 'Video is not scanned. Use Manual blur to draw, move or remove boxes.' :
      'Not caught: some names in plain text and text inside pictures. Check the preview before sharing.';
  }
  pop.addEventListener('change', e => {
    const el = e.target;
    if (el.id === 'privateView') return privateView(el.checked);
    const next = prefs();
    const { item, category: group } = el.dataset;
    if (item) {
      const exceptions = new Map(next.overrides);
      if (el.checked === next.categories[category(item)]) exceptions.delete(item);
      else exceptions.set(item, el.checked);
      next.overrides = [...exceptions];
    } else {
      next.categories[group] = el.checked;
      next.overrides = next.overrides.filter(([key]) => category(key) !== group);
    }
    change({ ...next, enabled: true });
    sync();
  });
  pop.querySelector('button').onclick = () => { pop.hidePopover(); pick(); };
  function position() {
    const r = btn.getBoundingClientRect();
    Object.assign(pop.style, { left: `${Math.max(8, Math.min(innerWidth - 392, r.right - 384))}px`,
      top: `${r.bottom + 8}px`, maxHeight: `${innerHeight - r.bottom - 16}px` });
  }
  window.addEventListener('resize', () => { if (pop.matches(':popover-open')) position(); });
  pop.addEventListener('beforetoggle', e => {
    const open = e.newState === 'open';
    btn.setAttribute('aria-expanded', String(open));
    const session = state.model?.session;
    if (!session) return;
    if (!open) {
      if (editableBlur(session) && items.size > saved) { saveItems([...items]); saved = items.size; }
      list.replaceChildren();
      pop.querySelector('details').open = false;
      return;
    }
    position();
    pop.querySelector('#bpPages').hidden = !state.model.tabs.some(t => t.kind !== 'screen');
    pop.querySelector('#bpLegacy').hidden = !!session.originalFields && !session.settings?.strictPrivacy && !session.settings?.strictSites?.length;
    for (const [key, value] of session.pageDetections || []) if (items.size < 1000) items.set(key, value);
    saved = session.pageDetections?.length || 0;
    rendering = true;
    for (const b of state.blurs.values()) b.flush(16);
    for (const [key, value] of items) append(key, value);
    rendering = false;
    sync();
  });
  return (key, value) => {
    if (!value || items.size >= 1000 || items.has(key) || key.length > 320) return;
    items.set(key, value.slice(0, 256));
    if (!rendering && pop.matches(':popover-open')) {
      append(key, items.get(key));
      const { categories, overrides } = prefs();
      list.lastElementChild.querySelector('input').checked = new Map(overrides).get(key) ?? categories[category(key)];
      count.textContent = items.size === 1000 ? '1,000+' : String(items.size);
    }
  };
}
