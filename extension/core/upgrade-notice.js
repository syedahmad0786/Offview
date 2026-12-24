// The upgrade notice for returning users: from 1.1.0 new recordings keep what people type. A profile updated from an
// earlier version gets a notice in the control panel and Library before its next Start, until the person dismisses it.
// Fresh installs get the welcome instead. Pure apart from the storage key the worker sets and the pages clear.
export const UPGRADE_NOTICE_KEY = 'abxUpgradeNotice';
export const LAST_VERSION_KEY = 'abxLastVersion';
export const TYPING_CHANGE_VERSION = '1.1.0';

const parts = v => String(v || '').split('.').map(n => Number.parseInt(n, 10));
// true when version a is earlier than b (missing or malformed a counts as earlier)
export function olderVersion(a, b) {
  const x = parts(a), y = parts(b);
  if (x.some(n => !Number.isFinite(n))) return true;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d < 0;
  }
  return false;
}

// What the worker stores on chrome.runtime.onInstalled; null when no notice is owed.
export function upgradeRecord(details, version, now = Date.now()) {
  if (details?.reason !== 'update' || !olderVersion(details.previousVersion, TYPING_CHANGE_VERSION) || olderVersion(version, TYPING_CHANGE_VERSION)) return null;
  return { from: String(details.previousVersion || '').slice(0, 20), to: String(version).slice(0, 20), at: now };
}

export function priorVersion(profile) {
  if (profile[LAST_VERSION_KEY]) return profile[LAST_VERSION_KEY];
  if ('abxExportJobs' in profile) return TYPING_CHANGE_VERSION;
  if ('abxKeyProofV1' in profile || 'abxSafeStore' in profile || 'afrState' in profile) return '1.0.0';
  return null;
}

export function upgradeText(record) {
  if (!record) return null;
  return {
    title: `Offview ${record.to}: new recordings keep what you type`,
    lines: [
      'Typed text, editable content and previews are saved as they appear. Password fields and recognized card number and security code fields stay masked. Earlier recordings are unchanged.',
      'Blur applies when you watch or export; the saved recording keeps the original. Site exclusions and blur remove nothing from window or screen video.',
    ],
  };
}
