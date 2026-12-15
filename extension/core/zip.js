// Minimal store-only ZIP writer (no compression; PNG/JPEG are already compressed). Pure.
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function updateCRC(c, bytes) {
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return c;
}

export function crc32(bytes) {
  return (updateCRC(0xFFFFFFFF, bytes) ^ 0xFFFFFFFF) >>> 0;
}

function dosTime(d) {
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (Math.floor(d.getSeconds() / 2)),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

// Local headers, data and central directory as a list of parts. files: [{ name, data: Uint8Array | string | Blob,
// crc?, size? }]; a Blob needs its crc and size up front (blobEntry), so its bytes are never held twice.
function zipParts(files, now) {
  const enc = new TextEncoder();
  const { time, date } = dosTime(now);
  const locals = [], centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data;
    const isBytes = data instanceof Uint8Array;
    const size = isBytes ? data.length : f.size;
    const crc = isBytes ? crc32(data) : f.crc;
    if (!Number.isFinite(size) || !Number.isFinite(crc)) throw new Error('zip entry without size or crc: ' + f.name);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, time, true); lh.setUint16(12, date, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, size, true); lh.setUint32(22, size, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    locals.push(new Uint8Array(lh.buffer), name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, time, true); ch.setUint16(14, date, true); ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true);
    ch.setUint16(28, name.length, true); ch.setUint16(30, 0, true); ch.setUint16(32, 0, true); ch.setUint16(34, 0, true); ch.setUint16(36, 0, true);
    ch.setUint32(38, 0, true); ch.setUint32(42, offset, true);
    centrals.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + size;
  }
  const cdSize = centrals.reduce((n, a) => n + a.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return [...locals, ...centrals, new Uint8Array(end.buffer)];
}

// files: [{ name: string, data: Uint8Array | string }] -> Uint8Array
export function makeZip(files, now = new Date()) {
  const parts = zipParts(files, now);
  const out = new Uint8Array(parts.reduce((n, a) => n + a.length, 0));
  let p = 0;
  for (const a of parts) { out.set(a, p); p += a.length; }
  return out;
}

// The same archive as a Blob made of the parts: image Blobs are referenced, not copied into one buffer.
export function makeZipBlob(files, now = new Date()) {
  return new Blob(zipParts(files, now), { type: 'application/zip' });
}

// A zip entry for a Blob: checksums bounded slices and keeps only the Blob.
export async function blobEntry(name, blob, onChunk) {
  const chunk = 4 << 20;
  let crc = 0xFFFFFFFF;
  for (let p = 0; p < blob.size; p += chunk) {
    const bytes = new Uint8Array(await blob.slice(p, p + chunk).arrayBuffer());
    crc = updateCRC(crc, bytes);
    onChunk?.();
  }
  return { name, data: blob, crc: (crc ^ 0xFFFFFFFF) >>> 0, size: blob.size };
}
