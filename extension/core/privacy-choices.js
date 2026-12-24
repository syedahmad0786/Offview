// The person's own site and privacy choices, followed by the browsers Offview opens for agents. The person's browser
// hands them to the native bridge (sw-agent.js), which keeps one private file per browser (agent/privacy-choices.mjs);
// the next browser opened for an agent starts with the strictest of them. Pure.
const LISTS = ['exclusions', 'presets', 'strictSites', 'privateSites', 'blur.terms'];
// each switch with its stricter value
const SWITCHES = { strictPrivacy: true, privateSuggested: true, studioAmounts: true, recordIframes: false, saveImages: false,
  'blur.enabled': true, 'blur.chosen': true, 'blur.names': true, 'blur.amounts': true };
const read = (s, key) => key.startsWith('blur.') ? s.blur?.[key.slice(5)] : s[key];
const union = (...lists) => [...new Set(lists.flat())];

export function choicesOf(settings) {
  return Object.fromEntries([...LISTS, ...Object.keys(SWITCHES)].map(key => [key, read(settings, key)]));
}

// Anything that is not a list of text or a switch is dropped, so a damaged file cannot loosen anything.
export function cleanChoices(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const key of LISTS) if (Array.isArray(value[key])) out[key] = value[key].filter(x => typeof x === 'string' && x.length <= 500).slice(0, 5000);
  for (const key of Object.keys(SWITCHES)) if (typeof value[key] === 'boolean') out[key] = value[key];
  return out;
}

export function strictest(all) {
  const known = all.filter(Boolean);
  if (!known.length) return null;
  const out = {};
  for (const key of LISTS) out[key] = union(...known.map(c => c[key] || []));
  for (const [key, strict] of Object.entries(SWITCHES)) {
    const values = known.map(c => c[key]).filter(v => v !== undefined);
    if (values.length) out[key] = values.includes(strict) ? strict : !strict;
  }
  return out;
}

// The settings of a browser opened for an agent, after following the person. `last` is what it followed before: what
// was added or tightened in that browser since stays, and what the person has since taken back goes.
export function followChoices(settings, last, person) {
  const next = { ...settings, blur: { ...settings.blur } };
  const set = (key, value) => { if (key.startsWith('blur.')) next.blur[key.slice(5)] = value; else next[key] = value; };
  for (const key of LISTS) {
    const old = new Set(last[key] || []);
    set(key, union((read(settings, key) || []).filter(x => !old.has(x)), person[key] || []));
  }
  for (const [key, strict] of Object.entries(SWITCHES)) {
    if (person[key] === undefined) continue;
    const here = read(settings, key);
    set(key, here === strict && last[key] === !strict ? strict : person[key]);
  }
  return next;
}
