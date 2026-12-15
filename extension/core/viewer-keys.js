// Studio's keyboard model as one pure lookup: a keydown event in, an action name out, so the page and
// the tests read the same table. Letters work in both cases; a letter with Ctrl, Cmd or Alt held is left to the
// browser (Ctrl+F stays find, Ctrl+C stays copy). K plays and pauses as in every editor; J and L change speed.
export const isMacPlatform = (nav = globalThis.navigator) =>
  /mac|iphone|ipad/i.test(String(nav?.userAgentData?.platform || nav?.platform || ''));

const LETTERS = {
  k: 'play', j: 'slower', l: 'faster', d: 'director', g: 'grid', i: 'in', o: 'out', f: 'fit', t: 'lanes',
  b: 'blur', x: 'blurPick', e: 'export', c: 'copySop', s: 'split', z: 'addZoom',
};
const PLAIN = {
  Backspace: 'removeClip', Delete: 'removeClip',
  ',': 'prevStep', '.': 'nextStep', Home: 'start', End: 'end', Escape: 'escape', '+': 'zoomIn', '=': 'zoomIn',
  '-': 'zoomOut', '_': 'zoomOut', '/': 'search', '?': 'help', '\\': 'chat', ']': 'panes', '0': 'unpin',
};

// e: { key, code, shiftKey, ctrlKey, metaKey, altKey }; mac: whether Cmd (not Ctrl) is the command key.
export function keyAction(e, { mac = false } = {}) {
  const k = e.key;
  const mod = mac ? e.metaKey : e.ctrlKey;
  const other = mac ? e.ctrlKey : e.metaKey;
  if (mod && !e.altKey && !other) {
    const lower = String(k).toLowerCase();
    if (lower === 'k' && !e.shiftKey) return 'commands';
    if (lower === 'z') return e.shiftKey ? 'redo' : 'undo';
    if (!mac && lower === 'y' && !e.shiftKey) return 'redo';
    return null;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.code === 'Space' || k === ' ') return 'play';
  if (k === 'ArrowRight' || k === 'ArrowLeft') return (k === 'ArrowRight' ? 'forward' : 'back') + (e.shiftKey ? '1' : '5');
  if (/^[1-9]$/.test(k)) return 'pin:' + k;
  const letter = typeof k === 'string' && k.length === 1 ? LETTERS[k.toLowerCase()] : null;
  if (letter) return letter;
  return Object.hasOwn(PLAIN, k) ? PLAIN[k] : null;
}

// Display form of a chord: ['⌘', 'K'] on a Mac, ['Ctrl', 'K'] elsewhere.
export function modKeys(key, { mac = false, shift = false } = {}) {
  return [mac ? '\u2318' : 'Ctrl', ...(shift ? [mac ? '\u21e7' : 'Shift'] : []), key];
}
