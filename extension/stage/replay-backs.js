// Chrome 159 and 160 die, and Studio with them, when a page drawn into a canvas (drawElementImage) has
// `backface-visibility: hidden` inside an element that is part transparent. Many sites have the two together, as an old
// trick against flicker. A page that is drawn that way shows every back, and the ones that face away are left out here.
// The name nothing has makes the rule heavier than a page's own `!important`.
const ANY = ':not(#abx-none#abx-none)', BACK = `${ANY}, ${ANY}::before, ${ANY}::after`;
export const BACK_RULES = [`${BACK} { backface-visibility: visible !important; }`, `[data-abx-back]${ANY} { opacity: 0 !important; }`];

// The rules reach the page and its frames, but not a shadow root: each one gets them as it is made.
export function showBacks(replayer) {
  const proto = replayer.iframe?.contentWindow?.Element?.prototype, attach = proto?.attachShadow;
  if (!attach) return;
  proto.attachShadow = function attachShadow(...args) {
    const root = attach.apply(this, args), style = this.ownerDocument.createElement('style');
    style.textContent = BACK_RULES[0];
    root.append(style);
    return root;
  };
}

const turned = (el, win) => {
  let m = new win.DOMMatrix();
  for (let e = el; e; e = e.parentElement) {
    const { transform } = win.getComputedStyle(e);
    if (transform !== 'none') m = new win.DOMMatrix(transform).multiply(m);
    if (!e.parentElement || win.getComputedStyle(e.parentElement).transformStyle !== 'preserve-3d') break;
  }
  return m.m33 < 0;
};

// Before a still picture: the side of a flip card that faces away stays hidden, as its page has it.
export function hideTurned(doc) {
  const win = doc?.defaultView, rule = [...doc?.documentElement?.querySelector(':scope > style')?.sheet?.cssRules || []].find(r => r.style?.backfaceVisibility === 'visible' && r.selectorText?.includes('#abx-none'));
  if (!win || !rule) return;
  rule.style.removeProperty('backface-visibility');
  const own = [...doc.querySelectorAll('*')].filter(el => win.getComputedStyle(el).backfaceVisibility === 'hidden');
  rule.style.setProperty('backface-visibility', 'visible', 'important');
  const away = new Set(own.filter(el => turned(el, win)));
  for (const el of doc.querySelectorAll('[data-abx-back]')) if (!away.has(el)) el.removeAttribute('data-abx-back');
  for (const el of away) el.setAttribute('data-abx-back', '');
}
