import { SPOOL_KEY_DB } from './legacy.js';

const MAX_PRIVACY_BYTES = 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let keyPromise;

function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function privacyKey() {
  return keyPromise ||= (async () => {
    const candidate = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(SPOOL_KEY_DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('keys');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('keys', 'readwrite', { durability: 'strict' });
        const store = tx.objectStore('keys');
        const get = store.get('checkpoint');
        get.onsuccess = () => { if (!get.result) store.put(candidate, 'checkpoint'); };
        tx.oncomplete = () => { db.close(); resolve(get.result || candidate); };
        tx.onabort = () => { db.close(); reject(tx.error); };
      };
    });
  })();
}

export async function sealPrivacyState(state, identity) {
  const data = encoder.encode(JSON.stringify(state));
  if (data.length > MAX_PRIVACY_BYTES) throw new Error('The export privacy checkpoint exceeds its local size limit.');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(identity) }, await privacyKey(), data);
  return { iv: toBase64(iv), data: toBase64(new Uint8Array(ciphertext)) };
}

export async function openPrivacyState(sealed, identity) {
  const data = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: fromBase64(sealed.iv), additionalData: encoder.encode(identity),
  }, await privacyKey(), fromBase64(sealed.data));
  const state = JSON.parse(decoder.decode(data));
  if (![state.names, state.self].every((list) => Array.isArray(list) && list.every((word) => typeof word === 'string'))) {
    throw new Error('Invalid export privacy checkpoint.');
  }
  return state;
}
