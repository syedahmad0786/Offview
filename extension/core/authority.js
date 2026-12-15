// Authority fields: what lets a caller act on a recording through the agent surface (its caller key, and any proof
// nonce or token kept with a row). They belong to this browser's store and never to the recording. Everything that
// leaves the store as a file (the Library's .offview.json, the agent's raw export, the crash-safe and backup files)
// passes its rows through withoutAuthority, and so does every row read back from a file: a key found in a file never
// grants anything. A new authority field is added to AUTHORITY_FIELDS, and every path follows.
// Page data (the events of a batch) is the recording itself and is not touched: a page may have an attribute named
// token or nonce of its own.
export const AUTHORITY_FIELDS = Object.freeze(['callerKey', 'sessionKey', 'editHandle', 'proof', 'nonce', 'token']);
const AUTHORITY = new Set(AUTHORITY_FIELDS);
const plain = (v) => { const p = Object.getPrototypeOf(v); return p === Object.prototype || p === null; };

// A copy of a row (or a list of rows) without authority fields, at any depth of plain objects and arrays.
export function withoutAuthority(value) {
  if (Array.isArray(value)) return value.map(withoutAuthority);
  if (!value || typeof value !== 'object' || !plain(value)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) if (!AUTHORITY.has(k)) out[k] = withoutAuthority(v);
  return out;
}

// The proof a keyed record keeps of its key (startedBy.keyTag): an HMAC-SHA-256 of the key under the browser's own
// secret (an HMAC CryptoKey that never leaves extension storage), base64url. It is not an authority field: it stays
// with the record in the crash-safe copy, so the original key can prove itself after a restore. A portable export
// drops it (db.js); another browser has another secret, so a tag from a file proves nothing there.
export async function keyTag(secret, key) {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', secret, new TextEncoder().encode(key)));
  return btoa(String.fromCharCode(...mac)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// A keyed task's public grant handle (startedBy.handle): how another task names it in a grant (tabs.grant `to`).
// It is an HMAC of the key under the same browser secret with its own label, so it differs from the key tag and
// cannot be turned back into the key; knowing it authorizes nothing. An owner never needs another task's key.
export const HANDLE_RE = /^task-[A-Za-z0-9_-]{22}$/;
export async function grantHandle(secret, key) {
  return 'task-' + (await keyTag(secret, 'grant-handle\0' + key)).slice(0, 22);
}
