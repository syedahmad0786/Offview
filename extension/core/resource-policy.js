function localIPv4(a, b) {
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168);
}

function localHost(hostname) {
  const host = hostname.replace(/\.+$/, '');
  if (host.startsWith('[')) {
    const mapped = /^\[(?:64:ff9b::|::(?:ffff:(?:0:)?)?)([a-f\d]{1,4}):[a-f\d]{1,4}\]$/.exec(host);
    if (mapped) {
      const high = parseInt(mapped[1], 16);
      return localIPv4(high >> 8, high & 255);
    }
    return /^\[(?:(?:64:ff9b)?::(?:[a-f\d]{1,4})?\]|f[cdf][a-f\d]{2}:|fe[89ab][a-f\d]:)/.test(host);
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return localIPv4(...host.split('.').map(Number));
  return /(^|\.)(localhost|local|internal|home\.arpa)$/.test(host) ||
    host === 'metadata' || host === 'metadata.goog' || host === 'instance-data';
}

export function allowsResource(address, pages) {
  try {
    const target = new URL(address);
    if (!/^https?:$/.test(target.protocol) || target.username || target.password) return false;
    const local = localHost(target.hostname);
    return pages.length > 0 && pages.every(page => {
      const source = new URL(page);
      return /^https?:$/.test(source.protocol) && (!local || localHost(source.hostname));
    });
  } catch { return false; }
}
