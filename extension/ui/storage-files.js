// The bytes of each recording's crash-safe files, for the storage figures (settings, library, replay).
import { safeUsage, safeName } from '../safe/files.js';

const CATALOG_KEY = 'abxSafeCatalog';

// ids: recording ids. Resolves with Map(id → { bytes, moved }); empty when the files cannot be read.
export async function recordingFiles(ids) {
  const out = new Map();
  try {
    const [usage, got] = await Promise.all([safeUsage(), chrome.storage.local.get(CATALOG_KEY)]);
    const catalog = got[CATALOG_KEY] || {};
    for (const id of ids) {
      const bytes = usage.recordings.get(await safeName(id)) || 0;
      // moved: the database holds none of its bytes (they rest in its sealed file, or were written to its files as they came)
      if (bytes) out.set(id, { bytes, moved: !!(catalog[id]?.moved || catalog[id]?.inFiles) });
    }
  } catch (e) { /* no files: the model alone */ }
  return out;
}
