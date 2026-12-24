// Puts recorded H.264 pictures into an MP4 as they are (pure): nothing is decoded and nothing is encoded again. The
// recording holds a picture only where the screen changed, and one may stand for minutes. A file repeats such a picture
// every few seconds, so that a program that jumps to a moment finds it. The repeat is a picture of a few bytes that says
// "no block changed". It takes a place in the stream's own count of pictures, so the count in every later picture of the
// group goes up by one; that is a field of fixed size in the slice header, and no other bit is touched.
const START = 3;

// The NAL units of a picture with start codes (Annex B).
export function units(data) {
  const at = [];
  for (let i = 0; i + 2 < data.length; i++) {
    if (data[i + 2] > 1) i += 2;
    else if (!data[i] && !data[i + 1] && data[i + 2] === 1) { at.push(i); i += 2; }
  }
  return at.map((start, k) => {
    let end = k + 1 < at.length ? at[k + 1] : data.length;
    while (end > start + START && !data[end - 1]) end--;
    return data.subarray(start + START, end);
  });
}

const typeOf = (unit) => unit[0] & 31;

function unescaped(unit, limit = unit.length) {
  const out = [];
  for (let i = 0, zeros = 0; i < limit; i++) {
    if (zeros > 1 && unit[i] === 3) { zeros = 0; continue; }
    out.push(unit[i]);
    zeros = unit[i] ? 0 : zeros + 1;
  }
  return Uint8Array.from(out);
}

function escaped(bytes) {
  const out = [];
  for (let i = 0, zeros = 0; i < bytes.length; i++) {
    if (zeros > 1 && bytes[i] < 4) { out.push(3); zeros = 0; }
    out.push(bytes[i]);
    zeros = bytes[i] ? 0 : zeros + 1;
  }
  return Uint8Array.from(out);
}

function reader(bytes, at = 8) {
  const u = (n) => { let v = 0; while (n--) { if (at >= bytes.length * 8) throw new Error('short'); v = v * 2 + (bytes[at >> 3] >> (7 - (at & 7)) & 1); at++; } return v; };
  const ue = () => { let n = 0; while (!u(1)) if (++n > 31) throw new Error('code'); return 2 ** n - 1 + u(n); };
  return { u, ue, get at() { return at; } };
}

function writer(first) {
  const bits = [];
  const u = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push(Math.floor(v / 2 ** i) % 2); };
  return {
    u,
    ue(v) { const n = Math.floor(Math.log2(v + 1)); u(0, n); u(v + 1, n + 1); },
    done() {
      bits.push(1);
      while (bits.length % 8) bits.push(0);
      const out = [first];
      for (let i = 0; i < bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8).join(''), 2));
      return escaped(out);
    },
  };
}

const RICH = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

function readSps(unit) {
  const r = reader(unescaped(unit)), profile = r.u(8);
  r.u(16);
  r.ue();
  let chroma = 1, depths = [0, 0];
  if (RICH.includes(profile)) {
    chroma = r.ue();
    if (chroma === 3) r.u(1);
    depths = [r.ue(), r.ue()];
    r.u(1);
    if (r.u(1)) throw new Error('scaling');
  }
  const frameNumBits = r.ue() + 4, order = r.ue();
  if (order === 0) r.ue();
  else if (order === 1) throw new Error('order');
  const refs = r.ue();
  r.u(1);
  const blocks = (r.ue() + 1) * (r.ue() + 1), whole = r.u(1);
  return { profile, chroma, depths, frameNumBits, order, refs, blocks, whole };
}

function readPps(unit) {
  const r = reader(unescaped(unit));
  const id = r.ue();
  r.ue();
  const cabac = r.u(1), bottom = r.u(1), groups = r.ue();
  if (groups) throw new Error('groups');
  r.ue(); r.ue();
  const weighted = r.u(1);
  r.u(2);
  r.ue(); r.ue(); r.ue();
  const deblocking = r.u(1);
  r.u(1);
  return { id, cabac, bottom, weighted, deblocking, redundant: r.u(1) };
}

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// The stream's parameter sets, from its first picture, or null where a picture cannot be repeated without encoding:
// the repeat must be allowed to follow any picture, and to stand for the one before it.
export function avcStream(data) {
  const all = units(data), sps = all.find((x) => typeOf(x) === 7), pps = all.find((x) => typeOf(x) === 8);
  if (!sps || !pps) return null;
  try {
    const s = readSps(sps), p = readPps(pps);
    if (s.order !== 2 || s.refs !== 1 || !s.whole || s.chroma === 3 || p.cabac || p.bottom || p.weighted || p.redundant) return null;
    return { ...s, pps: p, sets: [sps.slice(), pps.slice()] };
  } catch { return null; }
}

export const sameStream = (a, b) => !!a && !!b && a.sets.every((set, i) => same(set, b.sets[i]));

// What an MP4 says of the stream (avcC).
export function avcConfig({ sets: [sps, pps], profile, chroma, depths }) {
  const length = (x) => [x.length >> 8, x.length & 255];
  return Uint8Array.from([1, sps[1], sps[2], sps[3], 0xff, 0xe1, ...length(sps), ...sps, 1, ...length(pps), ...pps,
    ...(RICH.includes(profile) ? [0xfc | chroma, 0xf8 | depths[0], 0xf8 | depths[1], 0] : [])]);
}

export function avcSets(config) {
  const at = 8, size = config[6] << 8 | config[7], next = at + size + 1;
  return [config.slice(at, at + size), config.slice(next + 2, next + 2 + (config[next] << 8 | config[next + 1]))];
}

// Where a slice says the number of its picture. Everything up to there is a few bits, so its first bytes are enough. The
// rest of what is read makes sure that the slice only builds on the picture before it, as the repeats need.
function sliceHead(stream, unit) {
  const r = reader(unescaped(unit, Math.min(unit.length, 32))), whole = typeOf(unit) === 5;
  r.ue();
  const kind = r.ue() % 5;
  if (r.ue() !== stream.pps.id || kind !== 2 && (kind || whole)) throw new Error('A recorded picture is of another kind.');
  const at = r.at, value = r.u(stream.frameNumBits);
  if (whole) { r.ue(); r.u(1); }
  if (!kind) {
    if (r.u(1)) r.ue();
    // an encoder may name the picture before this one, which is what it would get anyway
    if (r.u(1)) for (let what; (what = r.ue()) !== 3;) if (what !== 0 || r.ue() !== 0) throw new Error('A recorded picture builds on others.');
  }
  if (r.u(1)) throw new Error('A recorded picture is kept for later.');
  return { at, value };
}

function renumbered(stream, unit, by) {
  const { at, value } = sliceHead(stream, unit), bits = stream.frameNumBits, bytes = unescaped(unit);
  const next = (value + by) % 2 ** bits;
  for (let i = 0; i < bits; i++) {
    const bit = at + i, mask = 128 >> (bit & 7);
    if (Math.floor(next / 2 ** (bits - 1 - i)) % 2) bytes[bit >> 3] |= mask; else bytes[bit >> 3] &= ~mask;
  }
  return escaped(bytes);
}

function sample(list) {
  const out = new Uint8Array(list.reduce((n, x) => n + 4 + x.length, 0));
  let at = 0;
  for (const x of list) { new DataView(out.buffer).setUint32(at, x.length); out.set(x, at + 4); at += 4 + x.length; }
  return out;
}

// One group of pictures, first to last: add() turns a recorded picture into its MP4 sample, repeat() makes one more of
// the picture before it. add() throws for a picture that does not belong to the stream or that others do not build on.
export function avcGroup(stream) {
  let extra = 0, number = null;
  return {
    add(data) {
      const slices = [];
      for (const unit of units(data)) {
        const type = typeOf(unit);
        if (type === 7 || type === 8) { if (!same(unit, stream.sets[type - 7])) throw new Error('The video changed its encoding.'); continue; }
        if (type !== 1 && type !== 5) continue;
        if (!(unit[0] & 0x60) || (type === 5) !== (number === null)) throw new Error('A recorded picture is not in order.');
        slices.push(unit);
      }
      if (!slices.length) throw new Error('A recorded picture is empty.');
      const [value, ...others] = slices.map((unit) => sliceHead(stream, unit).value), size = 2 ** stream.frameNumBits;
      if (others.some((v) => v !== value)) throw new Error('A recorded picture is made of two.');
      if (number !== null && (value + extra) % size !== (number + 1) % size) throw new Error('A recorded picture is missing.');
      number = (value + extra) % size;
      return sample(extra ? slices.map((unit) => renumbered(stream, unit, extra)) : slices);
    },
    repeat() {
      extra++;
      number = (number + 1) % 2 ** stream.frameNumBits;
      const w = writer(0x61);
      w.ue(0); w.ue(5); w.ue(stream.pps.id);
      w.u(number, stream.frameNumBits);
      w.u(0, 3); // the usual references, in the usual order, kept in the usual way
      w.ue(0);
      if (stream.pps.deblocking) w.ue(1);
      w.ue(stream.blocks);
      return sample([w.done()]);
    },
  };
}
