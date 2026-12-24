const port = chrome.runtime.connect({ name: 'owner-export' });
const section = document.querySelector('section');
const title = document.querySelector('h1');
let answered = false;
const SURFACE = { chat: 'Chat', terminal: 'Command output', task: 'Task view', page: 'Page tab', monitor: 'Entire screen', app: 'App window', aside: 'Aside window', window: 'Shared window', tab: 'Tab video' };
const REASON = { hidden: 'hidden in Studio', 'conversation-hidden': 'the conversation is hidden', 'chat-left-out': 'left out in Settings', 'window-left-out': 'left out', 'not-blurred': 'left out because it is not blurred', 'hidden-by-hand': 'left out because it would show what you hid by hand', blank: 'blank', 'failed-to-load': 'failed to load', 'too-short': 'too short' };
const CATEGORY = { names: 'names', emails: 'emails', companies: 'company names', amounts: 'amounts', phones: 'phone numbers', addresses: 'addresses', ids: 'IDs', images: 'images', logos: 'logos' };
const el = (tag, text, cls) => Object.assign(document.createElement(tag), text != null ? { textContent: text } : {}, cls ? { className: cls } : {});
const clock = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;

function blurLine(b) {
  if (!b?.editable) return 'Page blur: on, as this recording was saved (it predates editable blur).';
  if (!b.enabled) return 'Page blur: OFF. Names, emails, amounts, company names and other detected text show unblurred in page lanes.';
  const cats = (b.categories || []).map(c => CATEGORY[c] || c);
  const edits = [b.revealed && `${plural(b.revealed, 'item')} revealed`, b.added && `${plural(b.added, 'item')} added`].filter(Boolean);
  return `Page blur: on (${cats.join(', ') || 'no categories'})${edits.length ? '; ' + edits.join(', ') : ''}.`;
}
function laneLine(l) {
  const parts = [(SURFACE[l.surface] || SURFACE.page) + (l.video ? ' with its real video, not blurred' : '')];
  if (l.name) parts.push(l.name);
  if (l.from != null) parts.push(clock(l.to - l.from));
  if (l.kind === 'window') parts.push(l.masks ? plural(l.masks, 'mask') : 'no masks');
  if (l.reason) parts.push(REASON[l.reason] || l.reason);
  return parts.join(' · ');
}
// One recording: its id and revision, the page blur and reveals, every lane the ZIP will hold and every lane left out.
function reviewItem(id, r) {
  const item = el('li');
  item.append(el('b', id, 'mono'), el('span', r?.revision ? ` · revision ${String(r.revision).slice(0, 8)}` : '', 'mono'));
  if (!r) return item;
  item.append(el('p', blurLine(r.pageBlur), r.pageBlur?.editable && !r.pageBlur.enabled ? 'rv-off' : null));
  const lanes = el('ul', null, 'rv-lanes');
  lanes.setAttribute('aria-label', `Lanes of ${id}`);
  for (const l of r.lanes) lanes.append(el('li', laneLine(l), l.kind === 'window' || l.video ? 'rv-raw' : null));
  item.append(lanes);
  if (r.skipped?.length) item.append(el('p', 'Not included: ' + r.skipped.map(laneLine).join('; ') + '.', 'rv-left'));
  return item;
}

const size = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
port.onMessage.addListener(({ ids, clean, reviews, cloud }) => {
  title.textContent = cloud ? 'Upload this original to Offview Cloud?' : `${clean ? 'Clean export of' : 'Export'} ${ids.length} recording${ids.length === 1 ? '' : 's'}?`;
  if (cloud) {
    document.title = 'Offview cloud render';
    section.querySelector('#what').textContent = `An agent asked to render this recording on your Offview Cloud Worker. Only approve if you requested it. ` +
      `${cloud.mode === 'full' ? 'Full recording' : 'Walkthrough'} at ${cloud.fps} fps · ${size(cloud.bytes)} to ${cloud.origin} · review ${cloud.digest}.`;
    section.querySelector('#warn').textContent = cloud.review;
    section.querySelector('#allow').textContent = 'Upload original and render';
  }
  if (clean) {
    const surfaces = new Set((reviews || []).flatMap(r => r?.lanes || []).map(l => l.surface));
    section.querySelector('#what').textContent = 'Only approve if you requested these IDs. Offview will save exactly the lanes listed below, one video each, start to end at 1×, as a ZIP with index.json in your export folder, and return its path to the caller. If a lane, mask or blur choice changes before its render, that recording is refused and you are asked again.';
    const warn = section.querySelector('#warn');
    warn.replaceChildren(Object.assign(document.createElement('strong'), { textContent: 'Window lanes are raw video.' }),
      ' Only the X-box masks you drew in Studio are applied; anything else on screen, typed text included, can appear.' +
      (surfaces.has('monitor') ? ' An entire-screen lane also shows every other app and notification on that monitor.' : '') +
      ' Page lanes follow the blur shown for each recording; password fields stay masked.');
    section.querySelector('#allow').textContent = 'Export clean lanes';
  }
  const list = section.querySelector('ul');
  ids.forEach((id, i) => list.append(clean ? reviewItem(id, reviews?.[i]) : Object.assign(document.createElement('li'), { textContent: id })));
  section.hidden = false;
});
port.onDisconnect.addListener(() => {
  section.hidden = true;
  title.textContent = 'This export request has ended.';
  if (answered) window.close();
});
for (const button of section.querySelectorAll('button')) {
  button.onclick = event => {
    if (answered || !event.isTrusted || !navigator.userActivation.isActive || document.hidden) return;
    answered = true;
    port.postMessage({ approve: button.id === 'allow' });
  };
}
