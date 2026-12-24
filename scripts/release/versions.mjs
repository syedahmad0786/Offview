// The product version is typed in more than one file. The release reads every place and refuses to build when
// they disagree. Lockfile copies are checked too, so a stale lock cannot ship a different version. Other mentions
// are listed only: they name a milestone, an example or a sentinel, not the version this build is.
const text = (files, file) => {
  const row = files.find((f) => f.path === file);
  return row ? Buffer.from(row.data).toString('utf8') : null;
};

export const PRODUCT_PLACES = [
  { file: 'package.json', label: 'package.json version', hand: true, read: (t) => JSON.parse(t).version },
  { file: 'package-lock.json', label: 'package-lock.json version', hand: false, read: (t) => JSON.parse(t).version },
  { file: 'package-lock.json', label: 'package-lock.json packages[""].version', hand: false, read: (t) => JSON.parse(t).packages?.['']?.version },
  { file: 'extension/manifest.json', label: 'extension/manifest.json version', hand: true, read: (t) => JSON.parse(t).version },
  { file: 'agent/host-run.mjs', label: 'agent/host-run.mjs const VERSION', hand: true, read: (t) => /const VERSION = '([^']+)'/.exec(t)?.[1] },
  { file: 'agent/mcp.mjs', label: 'agent/mcp.mjs SERVER_INFO.version', hand: true, read: (t) => /export const SERVER_INFO = \{[^}]*\bversion: '([^']+)'/.exec(t)?.[1] },
];

// Not required to equal the product version. Listed so a reviewer can see every place a version is typed by hand.
export const OTHER_MENTIONS = [
  { file: 'extension/core/upgrade-notice.js', label: 'TYPING_CHANGE_VERSION', note: 'milestone when typed text started to be kept', re: /TYPING_CHANGE_VERSION = '([^']+)'/ },
  { file: 'README.md', label: 'typing-change sentence', note: 'prose about that milestone', re: /since (\d+\.\d+\.\d+)/ },
  { file: 'docs/AGENT-CONTROL.md', label: 'offline archive example', note: 'example filename, not read as the product version', re: /offview-(\d+\.\d+\.\d+)\.tgz/ },
  { file: 'docs/AGENT-CONTROL.md', label: 'public checker example', note: 'example package spec, not read as the product version', re: /offview@(\d+\.\d+\.\d+)/ },
  { file: 'docs/TELEMETRY.md', label: 'app_version example', note: 'documentation example', re: /e\.g\. `(\d+\.\d+\.\d+)`/ },
  { file: 'docs/TELEMETRY.md', label: 'test sentinel', note: 'marks a test event, not a release', re: /`app_version` (\d+\.\d+\.\d+)/ },
  { file: 'extension/settings-telemetry.js', label: 'app_version help text', note: 'help-text example', re: /such as (\d+\.\d+\.\d+)/ },
];

export function readVersions(files) {
  const places = PRODUCT_PLACES.map((p) => {
    const src = text(files, p.file);
    if (src == null) return { file: p.file, label: p.label, hand: p.hand, version: null, error: 'missing file' };
    let version = null;
    try { version = p.read(src); } catch { return { file: p.file, label: p.label, hand: p.hand, version: null, error: 'unreadable' }; }
    if (typeof version !== 'string' || !version) return { file: p.file, label: p.label, hand: p.hand, version: null, error: 'version not found' };
    return { file: p.file, label: p.label, hand: p.hand, version, error: null };
  });
  const mentions = OTHER_MENTIONS.flatMap((spec) => {
    const src = text(files, spec.file);
    if (src == null) return [{ file: spec.file, line: 0, label: spec.label, note: spec.note, version: null, error: 'missing file' }];
    const found = [];
    src.split('\n').forEach((line, i) => {
      const m = spec.re.exec(line);
      if (m) found.push({ file: spec.file, line: i + 1, label: spec.label, note: spec.note, version: m[1], error: null });
    });
    return found.length ? found : [{ file: spec.file, line: 0, label: spec.label, note: spec.note, version: null, error: 'not found' }];
  });
  const present = places.map((p) => p.version).filter(Boolean);
  const unique = [...new Set(present)];
  const ok = places.every((p) => p.version && !p.error) && unique.length === 1;
  return { ok, version: ok ? unique[0] : null, places, mentions, message: ok ? '' : disagreeMessage(places) };
}

function disagreeMessage(places) {
  const lines = ['Version numbers disagree.'];
  for (const p of places) lines.push('  ' + p.label + ': ' + (p.version || p.error));
  lines.push('Hand-typed places: ' + places.filter((p) => p.hand).map((p) => p.label + ' (' + p.file + ')').join('; ') + '.');
  return lines.join('\n');
}

export function requireVersions(files) {
  const found = readVersions(files);
  if (!found.ok) throw new Error(found.message);
  return found;
}
