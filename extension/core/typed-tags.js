// Which typed-word tags a body of text can ever match (pure). A recording keeps keyed tags of the words typed
// into it (shared/detect.js typedHashes) so the same words can be blurred later. A copy that leaves out part of
// the recording must not carry a tag for a word that is only in the part left out: such a tag would let its
// reader confirm a guess of that word. add(text) asks, for every token, run and long value of the text, the same
// questions the blur asks, and only the tags that answered yes are kept.
const NOTE_WORDS = /[\p{L}\p{N}\p{M}]+/gu;
const LONG_MIN = 128;
const ANCHOR_WORDS = 5;
const RUN_TOKENS = 64;
const MARKERS = ['f:2', 'a:present'];
const KINDS = ['n:', 'r:']; // tags only for blur, or only for what an agent reads (shared/detect.js typedHashes)
const numeric = (raw) => /^\+?[\d().-]*\d[\d().-]*$/.test(raw);
const glyphs = (s) => [...s].length;

export function tagUse(detect, key, tags) {
  const all = tags instanceof Set ? tags : new Set(tags || []);
  const used = new Set();
  if (!key || !all.size || !detect?.hmacFor) return { add() {}, addAll() {}, tags: () => [] };
  const mac = detect.hmacFor(key);
  const tagOf = (s) => {
    const bytes = mac(s).subarray(0, detect.TYPED_BYTES);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const kinds = ['', ...KINDS.filter(kind => all.has(tagOf(kind)))];
  const [formats, anchors] = MARKERS.map(mark => kinds.map(kind => tagOf(kind + mark)).filter(tag => all.has(tag))), anchored = anchors.length > 0;
  const memo = new Map();
  let long = false;
  const has = (s) => {
    let found = memo.get(s);
    if (found === undefined) {
      if (memo.size > 100000) memo.clear();
      memo.set(s, found = kinds.map(kind => tagOf(kind + s)).filter(tag => all.has(tag)));
    }
    for (const tag of found) used.add(tag);
    return found.length > 0;
  };
  const digitsOf = (raw) => raw.replace(/\D/g, '');

  function add(text) {
    if (typeof text !== 'string' || text.length < 3) return;
    const toks = detect.typedTokens(text);
    const n = toks.length;
    const hit = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const t = toks[i];
      if (numeric(t.raw)) { const d = digitsOf(t.raw); if (d.length >= 5 && d.length <= 15) has('d:' + d); }
      if (glyphs(t.n) < 3) continue;
      if (has('t:' + t.n)) { hit[i] = 1; has('v:' + t.n); }
    }
    for (let i = 0; i < n; i++) {
      if (hit[i]) {
        const parts = [toks[i].n];
        for (let j = i + 1; j < n && j - i < RUN_TOKENS; j++) {
          if (glyphs(toks[j].n) < 3) continue;
          if (!hit[j]) break;
          parts.push(toks[j].n);
          has('w:' + parts.join(' '));
        }
      }
      if (numeric(toks[i].raw)) {
        let d = digitsOf(toks[i].raw);
        for (let j = i + 1; j < n && j - i <= 5 && numeric(toks[j].raw); j++) {
          d += digitsOf(toks[j].raw);
          if (d.length > 15) break;
          if (d.length >= 5) has('d:' + d);
        }
      }
    }
    if (!anchored && text.length < LONG_MIN) return;
    const whole = text.trim().normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
    if (whole.length >= LONG_MIN && has('e:' + whole)) long = true;
    if (!anchored) return;
    const run = [];
    for (const m of whole.matchAll(NOTE_WORDS)) {
      run.push(m[0]);
      if (run.length < ANCHOR_WORDS) continue;
      if (has('a:' + run.join(' '))) long = true;
      run.shift();
    }
  }

  return {
    add,
    // every string inside a value (rows, parsed page events)
    addAll(value) {
      const stack = [value];
      while (stack.length) {
        const item = stack.pop();
        if (typeof item === 'string') add(item);
        else if (item && typeof item === 'object') for (const key of Object.keys(item)) stack.push(item[key]);
      }
    },
    // The markers name no word: they say how single words were tagged, that a long value was typed, and what tags are for.
    tags() {
      const out = new Set(used);
      if (used.size) for (const mark of [...formats, ...kinds.slice(1).map(tagOf)]) out.add(mark);
      if (long) for (const mark of anchors) out.add(mark);
      return [...out];
    },
  };
}
