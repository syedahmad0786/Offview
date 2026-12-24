// Checks on the public snapshot's bytes: a scan for private material and a resolver for every Markdown link.
// Both take [{ path, data }] (data: Buffer or Uint8Array) and return plain findings, so the release build and the
// unit tests run the same code.
import path from 'node:path';

const TEXT = /\.(?:md|js|mjs|cjs|json|jsonc|html|css|svg|txt|yml|yaml|cs|sh|ps1|sql|toml|example)$|(?:^|\/)(?:LICENSE|\.gitignore|Dockerfile[^/]*)$/i;
const text = (f) => Buffer.from(f.data).toString('utf8');

// Blocking rules. Each names what it stops; a hit fails the release build.
const BLOCK = [
  ['owner mailbox or handle', /ahmad[._-]?bukhari\d*(?:@|%40)|(?:x|twitter)\.com\/ahmad|@ahmadbukhari\b/i],
  ['personal mailbox address', /[\w.+-]+(?:@|%40)(?:gmail|googlemail|outlook|hotmail|live|yahoo|icloud|me|proton|protonmail|pm|aol|gmx)\.(?:com|net|me|co\.uk)\b/i],
  ['personal machine path', /(?:Users|home|desktop-\d+)(?:\\\\|\\|\/)+ahmad\b/i],
  ['internal collaboration note', /\bCaptain\b|\bcapy\.ai\b|\bCapy (?:bootstrap|drive)\b|\bhandoffs\/|\bCREW\.md\b/],
  ['cloud work path', /\/home\/user\/\.capy\b|\.capy\/(?:work|drive|files)\b|\/workspace\/offview/i],
  ['private repository', new RegExp('syedahmad0786/(?:Offview-dev|agent-' + 'black' + 'box)\\b|\\bOffview-dev\\b', 'i')],
  ['credential', /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|phx_|AKIA)[A-Za-z0-9_]{16,}|\bxox[abpr]-[A-Za-z0-9-]{10,}/],
];
// Test canaries shaped like a token but built from an alternating letter-digit run (ghp_A1b2C3d4...).
const SYNTHETIC = /\b(?:gh[pousr]_|github_pat_|phx_|AKIA)(?:[A-Za-z]\d){8,}/;
// Internal issue references: blocked in public prose (Markdown), counted elsewhere, and listed by the report in
// every text file (code, comments, tests) and in the extension archive.
const ISSUE = /\b(?:AHM|AGEN)-\d+\b/g;
// Unpublished planning documents, and the section numbers code uses to point at them.
const PRIVATE_DOC = /docs\/(?:BRIEF|REVIEW|PERFORMANCE|LONG-SESSIONS)\.md|\bperf\/LONG_SESSIONS\.md|\bREVIEW\s+\d+(?:\.\d+)*\b/;
// The owner's personal name. A licence, a notice and a name-detection test may keep it; those files are listed.
const OWNER_NAME = /\bAhmad\b|\bBukhari\b/;
export const NAME_ALLOW = [
  'LICENSE',
  'extension/LICENSE',
  'extension/handoff/NOTICE.txt',
  'tests/person-names.test.js',
  'tests/privacy-r3.test.js',
  'tests/detect.test.js',
];
// The exclusion list has to name the unpublished documents. This file holds the patterns and is skipped below.
export const PRIVATE_DOC_ALLOW = [
  'scripts/release/allowlist.mjs',
  'scripts/release/check.mjs',
];
// Third-party notices, the FSL text (its future grant says MIT), and the history of 1.0.0 may keep those words.
// A hit elsewhere means the new version is still being called MIT or open source.
export const LICENCE_CLAIM_ALLOW = [
  'LICENSE',
  'extension/LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'extension/THIRD_PARTY_NOTICES.md',
  'cloud/THIRD_PARTY_NOTICES.md',
  'extension/handoff/NOTICE.txt',
  'docs/PROVENANCE.md',
  'CHANGELOG.md',
  'package-lock.json',
  'extension/core/upgrade-notice.js',
  'extension/ui/upgrade-notice.js',
];
const OPEN_SOURCE = /\bopen[- ]source\b/i;
const PRODUCT_MIT = /MIT licen[cs]e|covered by the \[?MIT|under the MIT|"license"\s*:\s*"MIT"|own code is [^\n]{0,40}MIT/i;
const logical = (file) => file.startsWith('archive:') ? file.slice('archive:'.length) : file;
const repoPath = (file) => file.startsWith('archive:') ? 'extension/' + logical(file) : file;
const allowed = (list, file) => list.includes(file) || list.includes(repoPath(file)) || list.includes(logical(file));

function licenceClaim(line, file) {
  const rel = repoPath(file);
  if (allowed(LICENCE_CLAIM_ALLOW, file) || rel.startsWith('tests/') || rel.startsWith('agent/vendor/') || rel.includes('/afr-')) return null;
  if (OPEN_SOURCE.test(line) && !/1\.0\.0/.test(line)) return 'calls this version open source';
  if (PRODUCT_MIT.test(line) && !/1\.0\.0/.test(line) && !/becomes MIT after two years/.test(line)) return 'calls this version MIT';
  return null;
}

export function scan(files) {
  const blocked = [];
  const hits = [];
  const notes = { issueRefsInCode: 0, filesWithIssueRefs: 0, binaries: [] };
  for (const f of files) {
    if (f.path === 'scripts/release/check.mjs') continue;
    const rel = logical(f.path);
    if (!TEXT.test(rel)) { notes.binaries.push(f.path); continue; }
    const lines = text(f).split('\n');
    let refs = 0;
    lines.forEach((line, i) => {
      for (const [why, rule] of BLOCK) if (rule.test(line) && !(why === 'credential' && SYNTHETIC.test(line))) blocked.push({ file: f.path, line: i + 1, why });
      const claim = licenceClaim(line, f.path);
      if (claim) blocked.push({ file: f.path, line: i + 1, why: claim });
      const n = line.match(ISSUE)?.length || 0;
      if (n && rel.endsWith('.md')) blocked.push({ file: f.path, line: i + 1, why: 'internal issue reference' });
      if (n) hits.push({ file: f.path, line: i + 1, why: 'internal issue reference' });
      refs += n;
      // Listed, not a build failure: the tree still has these, and cleaning other files is a later change.
      if (!allowed(PRIVATE_DOC_ALLOW, f.path) && PRIVATE_DOC.test(line)) hits.push({ file: f.path, line: i + 1, why: 'private document reference' });
      if (!allowed(NAME_ALLOW, f.path) && OWNER_NAME.test(line)) hits.push({ file: f.path, line: i + 1, why: 'owner name' });
    });
    if (refs && !rel.endsWith('.md')) { notes.issueRefsInCode += refs; notes.filesWithIssueRefs++; }
  }
  return { blocked, notes, hits };
}

// The extension ZIP stores extension/ files without that prefix. Scan those bytes under archive: paths so a hit
// inside the archive is reported even when the same bytes were already scanned in the snapshot.
export function extensionArchive(files) {
  return files.filter((f) => f.path.startsWith('extension/')).map((f) => ({ path: 'archive:' + f.path.slice('extension/'.length), data: f.data }));
}

export function reportHits(files) {
  return [...scan(files).hits, ...scan(extensionArchive(files)).hits];
}

export function formatReport(hits, versions) {
  const lines = [];
  if (versions) {
    lines.push(versions.ok ? 'versions agree: ' + versions.version : 'versions disagree');
    for (const p of versions.places) lines.push('  ' + (p.hand ? 'hand-typed' : 'lockfile') + '  ' + p.label + ': ' + (p.version || p.error));
    lines.push('other hand-typed version mentions (not required to equal the product version):');
    for (const m of versions.mentions || []) lines.push('  ' + m.file + ':' + m.line + '  ' + m.label + ': ' + (m.version || m.error) + '  (' + m.note + ')');
    lines.push('');
  }
  const groups = new Map();
  for (const h of hits) {
    if (!groups.has(h.file)) groups.set(h.file, []);
    groups.get(h.file).push(h);
  }
  for (const file of [...groups.keys()].sort()) {
    lines.push(file);
    for (const h of groups.get(file)) lines.push('  ' + h.line + '  ' + h.why);
  }
  const tally = (why, archive) => hits.filter((h) => h.why === why && h.file.startsWith('archive:') === archive);
  lines.push('');
  for (const why of ['internal issue reference', 'private document reference', 'owner name']) {
    const tree = tally(why, false), zip = tally(why, true);
    lines.push(why + ': ' + tree.length + ' in ' + new Set(tree.map((h) => h.file)).size + ' files; extension archive: ' + zip.length + ' in ' + new Set(zip.map((h) => h.file)).size + ' files');
  }
  return lines.join('\n') + '\n';
}

// GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens, repeats numbered.
export function anchors(md) {
  const out = new Set(), seen = new Map();
  let fence = false;
  for (const line of md.split('\n')) {
    if (/^\s*(?:\x60{3}|~~~)/.test(line)) { fence = !fence; continue; }
    if (fence) continue;
    const h = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      const base = h[1].replace(/<[^>]*>/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim().toLowerCase()
        .replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
      const n = seen.get(base) || 0;
      seen.set(base, n + 1);
      out.add(n ? base + '-' + n : base);
    }
    for (const [, id] of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) out.add(id);
  }
  return out;
}

// Every relative link and image in every Markdown file must name a file in the same set, and a #fragment must name
// a heading of that file. External URLs are not fetched.
export function links(files) {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const dirs = new Set(files.flatMap((f) => f.path.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))));
  const cache = new Map();
  const ids = (p) => cache.get(p) || cache.set(p, anchors(text(byPath.get(p)))).get(p);
  const broken = [];
  let count = 0;
  for (const f of files) {
    if (!f.path.endsWith('.md')) continue;
    const src = text(f).replace(/^\s*(\x60{3}|~~~)[^]*?^\s*\1/gm, '').replace(/\x60[^\x60\n]*\x60/g, '');
    const refs = [...src.matchAll(/!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g), ...src.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    for (const ref of refs) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) continue;
      count++;
      const [file, frag] = ref.split('#');
      const target = file ? path.posix.normalize(path.posix.join(path.posix.dirname(f.path), decodeURIComponent(file))).replace(/\/$/, '') : f.path;
      if (!byPath.has(target) && !dirs.has(target)) broken.push({ file: f.path, ref, why: 'missing target' });
      else if (frag && target.endsWith('.md') && byPath.has(target) && !ids(target).has(decodeURIComponent(frag).toLowerCase())) broken.push({ file: f.path, ref, why: 'missing heading' });
    }
  }
  return { count, broken };
}
