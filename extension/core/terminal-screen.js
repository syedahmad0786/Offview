// The lines a command's output leaves on a terminal, up to a moment. What commands print to an agent goes to a file or
// a pipe, not to a real terminal, so there is no width and no full screen: colours, and lines that are written over
// (progress bars), are what there is to follow. Pure.
import { inflate } from './terminal.js';

const KEEP = 400;            // finished lines kept: more than any view shows
const SNAP = 128 * 1024;     // text between two places a step back can start from, or more:
const SNAPS = 16;            // each keeps up to 400 lines, so a long output has about this many
const LONG = 4000;           // cells of one line
const PLAIN = '';
const CODE = /\x1b(?:\[([0-9;:?<=>]*)([ -/]*)([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[ -/]*[0-OQ-WYZ\\`-~])/y;

const cube = n => (n < 16 ? String(n) : n < 232 ? '#' + [36, 6, 1].map(d => { const v = Math.floor((n - 16) / d) % 6; return (v ? 55 + v * 40 : 0).toString(16).padStart(2, '0'); }).join('')
  : '#' + (8 + (n - 232) * 10).toString(16).padStart(2, '0').repeat(3));
const byte = v => Math.max(0, Math.min(255, Number(v) || 0));

// Style as a short key: f<colour> b<colour> and the letters B(old) D(im) I(talic) U(nderline) V(inverse) S(trike).
function sgr(style, args) {
  const s = { ...style }, p = args.replaceAll(':', ';').split(';').map(Number);
  for (let i = 0; i < p.length; i++) {
    const n = p[i] || 0;
    if (n === 0) for (const k of Object.keys(s)) delete s[k];
    else if (n === 1) s.B = 1; else if (n === 2) s.D = 1; else if (n === 3) s.I = 1; else if (n === 4) s.U = 1; else if (n === 7) s.V = 1; else if (n === 9) s.S = 1;
    else if (n === 22) { delete s.B; delete s.D; } else if (n === 23) delete s.I; else if (n === 24) delete s.U; else if (n === 27) delete s.V; else if (n === 29) delete s.S;
    else if (n >= 30 && n <= 37) s.f = String(n - 30); else if (n >= 90 && n <= 97) s.f = String(n - 82); else if (n === 39) delete s.f;
    else if (n >= 40 && n <= 47) s.b = String(n - 40); else if (n >= 100 && n <= 107) s.b = String(n - 92); else if (n === 49) delete s.b;
    else if (n === 38 || n === 48) {
      const k = n === 38 ? 'f' : 'b';
      if (p[i + 1] === 5) { s[k] = cube(byte(p[i + 2])); i += 2; }
      else if (p[i + 1] === 2) { s[k] = '#' + p.slice(i + 2, i + 5).map(v => byte(v).toString(16).padStart(2, '0')).join('').padEnd(6, '0'); i += 4; }
    }
  }
  return s;
}
const keyOf = s => Object.keys(s).sort().map(k => (k === 'f' || k === 'b' ? k + s[k] : k)).join(' ');

export class Lines {
  constructor(from) {
    // a line: { c: [characters], s: [style keys], by }. A copy shares the lines: whoever writes into one copies it first.
    this.by = {};
    if (from) from.by = {};
    this.lines = from ? from.lines.slice() : [this.blank()];
    this.row = from?.row ?? 0; this.col = from?.col ?? 0; this.style = { ...from?.style }; this.key = from?.key ?? PLAIN;
    this.dropped = from?.dropped ?? 0; this.rest = from?.rest ?? '';
  }

  blank() { return { c: [], s: [], by: this.by }; }
  line(n = this.row) {
    while (this.lines.length <= n) this.lines.push(this.blank());
    const l = this.lines[n];
    return l.by === this.by ? l : this.lines[n] = { c: l.c.slice(), s: l.s.slice(), by: this.by };
  }

  write(text) {
    if (this.rest) { text = this.rest + text; this.rest = ''; }
    for (let i = 0; i < text.length;) {
      const ch = text[i];
      if (ch === '\x1b') {
        CODE.lastIndex = i;
        const m = CODE.exec(text);
        if (!m) {
          if (text.length - i < 4096) { this.rest = text.slice(i); return; }
          i++;
          continue;
        }
        if (m[3] && !/[?<=>]/.test(m[1]) && !m[2]) this.control(m[3], m[1]);
        i += m[0].length;
        continue;
      }
      i++;
      if (ch === '\n') { this.row++; this.col = 0; this.line(); this.trim(); }
      else if (ch === '\r') this.col = 0;
      else if (ch === '\b') this.col = Math.max(0, this.col - 1);
      else if (ch === '\t') this.put(' '.repeat(8 - this.col % 8).split(''));
      else if (ch < ' ' || ch === '\x7f') continue;
      else {
        const code = text.codePointAt(i - 1);
        if (code > 0xffff) { this.put([text.slice(i - 1, i + 1)]); i++; }
        else this.put([ch]);
      }
    }
  }

  put(chars) {
    const l = this.line();
    while (l.c.length < this.col) { l.c.push(' '); l.s.push(PLAIN); }
    for (const c of chars) {
      if (this.col >= LONG) return;
      l.c[this.col] = c;
      l.s[this.col] = this.key;
      this.col++;
    }
  }

  control(final, args) {
    const n = Math.max(1, parseInt(args, 10) || 1), l = this.line(), what = parseInt(args, 10) || 0;
    if (final === 'm') { this.style = sgr(this.style, args); this.key = keyOf(this.style); }
    else if (final === 'A') this.row = Math.max(0, this.row - n);
    else if (final === 'B') { this.row = Math.min(this.lines.length - 1, this.row + n); }
    else if (final === 'C') this.col = Math.min(LONG, this.col + n);
    else if (final === 'D') this.col = Math.max(0, this.col - n);
    else if (final === 'E') { this.row = Math.min(this.lines.length - 1, this.row + n); this.col = 0; }
    else if (final === 'F') { this.row = Math.max(0, this.row - n); this.col = 0; }
    else if (final === 'G') this.col = Math.min(LONG, n - 1);
    else if (final === 'K') {
      if (what === 0) { l.c.length = Math.min(l.c.length, this.col); l.s.length = l.c.length; }
      else if (what === 2) { l.c = []; l.s = []; }
      else for (let i = 0; i <= Math.min(this.col, l.c.length - 1); i++) { l.c[i] = ' '; l.s[i] = PLAIN; }
    } else if (final === 'J') {
      if (what === 2 || what === 3) { this.lines = [this.blank()]; this.row = this.col = 0; }
      else if (what === 0) { l.c.length = Math.min(l.c.length, this.col); l.s.length = l.c.length; this.lines.length = this.row + 1; }
    } else if (final === 'H' || final === 'f') { const [r, c] = args.split(';').map(v => parseInt(v, 10) || 1); this.row = Math.min(this.lines.length - 1, (r || 1) - 1); this.col = Math.min(LONG, (c || 1) - 1); }
  }

  trim() {
    const extra = this.lines.length - KEEP;
    if (extra < KEEP / 4) return;
    this.lines.splice(0, extra);
    this.row = Math.max(0, this.row - extra);
    this.dropped += extra;
  }

  // The last n lines as [{ text, runs: [[length, style], ...] }]. An empty last line, where the next output goes, is left out.
  tail(n) {
    let end = this.lines.length;
    if (end && !this.lines[end - 1].c.length) end--;
    return this.lines.slice(Math.max(0, end - n), end).map(({ c, s }) => {
      let last = c.length;
      while (last && c[last - 1] === ' ' && !/[bVU]/.test(s[last - 1])) last--;
      const runs = [];
      let text = '';
      for (let i = 0; i < last; i++) {
        text += c[i];
        const run = runs.at(-1);
        if (run && run[1] === s[i]) run[0] += c[i].length; else runs.push([c[i].length, s[i]]);
      }
      return { text, runs };
    });
  }
}

// One command's output, ready to be asked for any moment. load() reads what was saved; before it, nothing is shown.
export class Output {
  constructor(terminal) { this.t = terminal; this.events = null; this.at = -1; this.lines = new Lines(); this.snaps = []; this.reads = 0; }

  async load() {
    if (this.events && this.reads === this.t.rows.length) return this;
    const rows = this.t.rows.slice();
    let out = [];
    for (const row of rows) {
      const parts = await inflate(row.z).catch(() => []);
      const events = row.late ? [{ t: row.late.to, text: parts.map(p => p[1]).join(''), late: true }] : parts.map(([dt, text]) => ({ t: row.ts + dt, text }));
      if (row.whole) out = events; else if (row.before) out = [...events, ...out]; else out.push(...events);
    }
    // text put in front is shown no later than what follows it
    for (let i = out.length - 2; i >= 0; i--) out[i].t = Math.min(out[i].t, out[i + 1].t);
    this.events = out;
    this.size = out.reduce((n, e) => n + e.text.length, 0);
    this.reads = rows.length;
    this.at = -1; this.lines = new Lines(); this.snaps = [];
    return this;
  }

  // How many of its pieces have been printed at T: a picture's own number.
  index(T) {
    let lo = 0, hi = this.events?.length ?? 0;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.events[mid].t <= T) lo = mid + 1; else hi = mid; }
    return lo;
  }

  tail(T, n) {
    const want = this.index(T);
    if (!want) return [];
    if (want - 1 < this.at) {
      const snap = this.snaps.findLast(s => s.at < want);
      this.at = snap?.at ?? -1;
      this.lines = new Lines(snap?.lines);
    }
    let since = 0;
    const space = Math.max(SNAP, this.size / SNAPS);
    while (this.at < want - 1) {
      this.at++;
      this.lines.write(this.events[this.at].text);
      since += this.events[this.at].text.length;
      if (since >= space && this.at > (this.snaps.at(-1)?.at ?? -1)) { this.snaps.push({ at: this.at, lines: new Lines(this.lines) }); since = 0; }
    }
    return this.lines.tail(n);
  }

  // The next moment after T when more is printed, or null.
  next(T) { return this.events?.[this.index(T)]?.t ?? null; }
}
