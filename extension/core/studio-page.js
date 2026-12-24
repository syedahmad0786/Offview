import { HIDDEN_ROOM } from './session-row.js';

export const blurLabels = {
  names: 'Names', emails: 'Emails', companies: 'Companies', amounts: 'Amounts',
  phones: 'Phones', addresses: 'Addresses', ids: 'IDs & accounts', images: 'Images', logos: 'Logos',
};

export const editableBlur = session => !!session?.pageBlur || !!session?.originalFields && !session.imported;

export const mediaKey = (tab, T, id) => `${tab.tabId}:${tab.spans?.findLast?.(s => s.t0 <= T)?.pageId ?? ''}:${id}`;

// Whether blur is on for a recording. The first that says something decides:
//   1. what the person chose for it in Studio (pageBlur.chosen), 2. what they chose in Settings for all (blur.chosen),
//   3. how it opened before: an upgrade never uncovers a recording. Versions before 24 Dec 2026 stored on or off with it;
//      1.0.0 stored nothing with it and went by its Settings, where on was the start (blur.unset: nothing stored there),
//   4. a recording or import made since then is shown and exported as it was, with its real video, unless Settings
//      still hold the "on" of an older version.
function blurOn(settings, session) {
  const saved = session?.pageBlur, all = settings?.blur;
  if (saved?.chosen === true) return saved.enabled !== false;
  if (all?.chosen === true) return all.enabled === true;
  if (typeof saved?.enabled === 'boolean') return saved.enabled;
  return all?.enabled === true || !saved && !session?.startsClear && (all?.enabled !== false || all.unset === true);
}
export const blurChosen = (settings, session) => session?.pageBlur?.chosen === true || settings?.blur?.chosen === true || session?.pageBlur?.enabled === false;

// What the person hid by hand: listed words, single items and marked elements. It stays hidden while blur is off.
// words: something may stand on any page; hides(tabId): the tab's own video would show it, because video has no blur.
export function handHidden(settings, session) {
  const nodes = session?.blurNodes || [];
  const overrides = (session?.pageBlur?.overrides || []).filter(o => o[1] === true);
  const words = !!settings?.blur?.terms?.length || !!overrides.length || nodes.some(n => (typeof n?.text === 'string' && n.text.trim().length >= 2) || n?.words?.length);
  return { any: words || nodes.length > 0, words, overrides, hides: tabId => words || nodes.some(n => n.tabId === tabId) };
}

// What a place the person hides by hand says, text by text: a name and an address in one row also stand alone elsewhere.
// The names and addresses in a text and what stands around an address count too. A few ordinary words ("Signed out") are no such text, and
// neither is a number of up to three digits: hidden everywhere, they would empty the rest of the recording.
// Nothing is left out for its length: a place with more than a recording can keep is refused (session-row.js hideRefusal),
// and so the reading of one stops where it is surely too much.
const PART = 200;
const EMAIL = /[\w.+%-]+@[\w-]+(?:\.[\w-]+)+/g;
export function hiddenWords(texts) {
  const { commonWords, givenNames, detect } = globalThis.ABX || {}, out = new Set();
  const ordinary = word => commonWords?.has(word) && !givenNames?.has(word);
  let letters = 0;
  const add = (text) => {
    const t = text.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''), words = t.toLowerCase().split(' ');
    if (t.length >= 2 && !/^\d{1,3}$/.test(t) && !(words.length <= 3 && words.every(ordinary)) && !out.has(t)) { out.add(t); letters += t.length; }
  };
  for (const text of texts) {
    for (const part of String(text ?? '').replace(/\s+/g, ' ').match(new RegExp(`\\S.{0,${PART - 2}}(?=\\s|$)|\\S{1,${PART}}`, 'gu')) || []) {
      if (letters > HIDDEN_ROOM) return [...out];
      add(part);
      const emails = part.match(EMAIL);
      if (emails) for (const piece of [...emails, ...part.split(EMAIL)]) add(piece);
      for (const { start, end } of detect?.findAll(part, { names: true, companies: true, amounts: true }) || []) add(part.slice(start, end));
    }
  }
  return [...out];
}
// Every text of an element: its own and those inside it, also the ones only a screen reader says.
export function textsOf(el) {
  const out = [];
  const visit = (node) => {
    if (node.nodeType === 3) { if (node.data.trim()) out.push(node.data); return; }
    if (node.nodeType === 1) {
      if (/^(?:script|style|noscript|template)$/i.test(node.localName)) return;
      for (const name of ['alt', 'title', 'aria-label', 'placeholder']) if (node.getAttribute(name)?.trim()) out.push(node.getAttribute(name));
      if (/^(?:input|textarea)$/i.test(node.localName) && node.type !== 'password' && node.value) out.push(node.value);
      if (node.shadowRoot) visit(node.shadowRoot);
    }
    for (const child of node.childNodes) visit(child);
  };
  visit(el);
  return [...out, el.textContent || ''];
}

// The words of the elements the person hid by hand: they also stand in step names, messages and titles. A recording from
// before the single texts were kept has only the first letters of the whole.
export const handWords = session => [...new Set((session?.blurNodes || []).flatMap(n => {
  const text = typeof n?.text === 'string' ? n.text.trim() : '';
  return [...(text.length >= 2 && text.length <= 60 ? [text] : []), ...(Array.isArray(n?.words) ? n.words.filter(w => typeof w === 'string' && w.length >= 2) : hiddenWords([text]))];
}))];

// Whether an export is covered. asked: the caller wanted the covered version of a recording that is not blurred.
export const exportBlurred = (settings, session, asked) => asked === true || recordingBlur(settings, session).enabled;

// Whether what was typed into a page's fields is drawn as it was recorded: always without blur, as Studio shows it. With
// blur on only for a recording whose blur the person can edit.
export const fieldsAsTyped = (job, session) => !!(job.unblurred || job.handOnly || job.personalLayer && session?.originalFields);

// Detector options for what leaves uncovered: secrets and the words the person listed or marked stay hidden. Typed words
// are not looked for (bare), so nothing waits for their key.
export const uncovered = (opts, overrides = []) => ({ ...opts, names: true, typed: null, bare: true, pageBlur: { categories: Object.fromEntries(Object.keys(blurLabels).map(key => [key, false])), overrides: new Map(overrides) } });

function categoriesOf(settings, session) {
  const names = settings?.blur?.names !== false;
  const extra = !!(session?.originalFields || session?.imported);
  return { names, emails: true, companies: names, amounts: settings?.studioAmounts !== false,
    phones: extra, addresses: extra, ids: extra, images: false, logos: false };
}

// What a new recording starts with: which kinds of text blur covers, and nothing about whether it is on.
export const startingBlur = settings => ({ categories: categoriesOf(settings, { originalFields: true }), overrides: [] });

export function recordingBlur(settings, session) {
  const saved = session?.pageBlur;
  return {
    enabled: blurOn(settings, session),
    categories: { ...categoriesOf(settings, session), ...saved?.categories },
    overrides: saved?.overrides || [],
    ...(saved?.chosen && { chosen: true }),
  };
}

// What Studio shows and its Export tab starts with. An imported recording keeps no choice of its own, only this view does.
export const studioBlur = (state, session) => (editableBlur(session) ? null : state.blurOn) ?? recordingBlur(state.settings, session).enabled;

// Prices and amounts for agent surfaces (frames, sheets, renders, the agent video, step text): the recording's own
// choice from Studio, else the Settings switch. A single amount the owner chose to blur on the recording turns
// amount detection on; agents never get a per-item reveal.
export const settingsAmounts = settings => typeof settings?.studioAmounts === 'boolean' ? settings.studioAmounts : !!settings?.blur?.amounts;

export function agentAmounts(settings, session) {
  const saved = session?.pageBlur;
  if (!saved) return settingsAmounts(settings);
  if ((saved.categories?.amounts ?? settingsAmounts(settings)) === true) return true;
  return (saved.overrides || []).some(o => Array.isArray(o) && o[1] === true && String(o[0]).startsWith('amounts:'));
}

export function studioPageOptions(opts, settings, session) {
  if (editableBlur(session)) {
    const { categories, overrides } = recordingBlur(settings, session);
    return { ...opts, studioPage: true, names: true, amounts: true,
      pageBlur: { categories, overrides: new Map(overrides), originals: !!session.originalFields } };
  }
  if (session?.imported) return opts;
  return { ...opts, studioPage: true, amounts: settings?.studioAmounts !== false };
}

export function studioVideoSettings(settings, session, privateView) {
  if (session?.imported) return undefined;
  const privateSites = [...new Set([...(settings.privateSites || []), ...(session?.settings?.privateSites || [])])];
  return { privateSites, privateSuggested: !!privateView && settings.privateSuggested !== false };
}
