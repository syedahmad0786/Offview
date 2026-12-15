const ops = { add: 'Added', update: 'Modified', delete: 'Deleted', move: 'Moved' };
const omissions = {
  sensitive: 'Contents withheld for a sensitive file.',
  unavailable: 'No changed lines were recorded.',
  limit: 'Contents omitted at the size limit.',
};
const size = value => new TextEncoder().encode(JSON.stringify(value)).length;
const start = n => Number.isSafeInteger(n) && n >= 0 ? n : undefined;
export const CODE_LIMITS = Object.freeze({ lines: 80, bytes: 8192, files: 64, total: 128 * 1024 });
const secretFile = /(?:^\.env|^\.?(?:npmrc|netrc|pgpass|git-credentials|htpasswd)$|^id_(?:rsa|dsa|ecdsa|ed25519)|\.(?:pem|key|p12|pfx|kdbx|keychain|jks|keystore|ovpn)$|^(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.azure|\.config)$|(?:^|[-_.])(?:keys?|auth)(?:[-_.]|$)|api[-_]?key|secret|token|passw|credential|cookie|login data|wallet|private)/i;
export const sensitivePart = part => part === '..' || secretFile.test(part);
export const changeTitle = change => ops[change.op] || 'Changed';
export const changeNote = change => omissions[change.hidden] || (change.truncated ? 'Some changes were omitted at the size limit.' : '');

export function mapChange(change, clean) {
  return {
    ...change, file: clean(change.file),
    hunks: change.hunks.map(h => ({ ...h, lines: h.lines.map(l => l[0] + clean(l.slice(1))) })),
  };
}

export function changeReader(clean = text => text) {
  let count = 0, bytes = 2;
  return data => {
    if (!data || count >= CODE_LIMITS.files || typeof data.op !== 'string' || !Object.hasOwn(ops, data.op) || typeof data.file !== 'string' ||
        !data.file || data.file.length > 300 || /[\\:\x00-\x1f]/.test(data.file) || data.file.startsWith('/') || data.file.split('/').length > 2) return;
    const sensitive = data.hidden === 'sensitive' || data.file.split('/').some(sensitivePart);
    const change = { op: data.op, file: sensitive ? 'Sensitive file' : data.file, hunks: [] };
    if (sensitive) change.hidden = 'sensitive';
    else if (typeof data.hidden === 'string' && Object.hasOwn(omissions, data.hidden)) change.hidden = data.hidden;
    else {
      let n = 0;
      if (!Array.isArray(data.hunks)) return;
      for (const h of data.hunks) {
        if (!Array.isArray(h?.lines) || !h.lines.length || (n += h.lines.length) > CODE_LIMITS.lines ||
            h.lines.some(l => typeof l !== 'string' || l.length > CODE_LIMITS.bytes || !/^[ +\-]/.test(l) || /[\r\n\0\u2028\u2029]/.test(l))) return;
        change.hunks.push({ oldStart: start(h.oldStart), newStart: start(h.newStart), lines: h.lines });
      }
      if (!n) change.hidden = 'unavailable';
      if (data.truncated === true) change.truncated = true;
    }
    const safe = mapChange(change, clean);
    let length = size(safe);
    if (length > CODE_LIMITS.bytes) {
      safe.hunks = [];
      safe.hidden = 'limit';
      length = size(safe);
    }
    const total = bytes + length + Number(count > 0);
    if (length > CODE_LIMITS.bytes || total > CODE_LIMITS.total) return;
    bytes = total;
    count++;
    return safe;
  };
}

export function changeStats(change) {
  let added = 0, removed = 0;
  for (const h of change.hunks) for (const line of h.lines) {
    if (line[0] === '+') added++;
    if (line[0] === '-') removed++;
  }
  return { added, removed };
}

export function changePanels(change) {
  const panels = [];
  for (const h of change.hunks) {
    for (const after of [false, true]) {
      const sign = after ? '+' : '-';
      let start = after ? h.newStart : h.oldStart;
      const rows = [];
      for (const line of h.lines) {
        if (line[0] !== ' ' && line[0] !== sign) continue;
        rows.push({ number: start ? start++ : '', mark: line[0], text: line.slice(1) });
      }
      if (rows.length) panels.push({ label: after ? 'After' : 'Before', rows, after });
    }
  }
  return panels;
}

export function changeMs(change) {
  const lines = changePanels(change).reduce((n, p) => n + 1 + p.rows.reduce((a, r) => a + Math.max(1, Math.ceil(r.text.length / 72)), 0), 0);
  return Math.min(20000, 3000 + 300 * lines);
}
