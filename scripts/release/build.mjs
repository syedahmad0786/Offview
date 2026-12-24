#!/usr/bin/env node
// Builds the public release from one commit, never from the working tree:
//   node scripts/release/build.mjs [--ref v1.2.3|HEAD] [--out dist] [--test]
//   node scripts/release/build.mjs --report [--ref HEAD]
// 1. Lists the commit's files and keeps those scripts/release/allowlist.mjs publishes (a history-free snapshot).
// 2. Scans the snapshot for private material and checks every Markdown link in it and in the extension ZIP.
//    Any finding stops the build and nothing is written.
// 3. Writes offview-<tag>/ (the snapshot), offview-<tag>-extension.zip (extension/, for Load unpacked),
//    offview-<tag>-source.tar.gz (the snapshot under one offview-<tag>/ root) and SHA256SUMS. Times inside both
//    archives are the commit time, so the same commit gives the same bytes.
// 4. --test runs the unit tests inside the written snapshot, which has no .git and no node_modules.
// A tag must be v<version> of package.json and extension/manifest.json at that commit.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { published } from './allowlist.mjs';
import { scan, links, reportHits, formatReport } from './check.mjs';
import { readVersions } from './versions.mjs';
import { makeZip } from '../../extension/core/zip.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const git = (args, input) => execFileSync('git', args, { cwd: repo, input, maxBuffer: 1 << 30 });

export function snapshot(ref = 'HEAD', { enforceVersions = true } = {}) {
  const commit = git(['rev-parse', '--verify', ref + '^{commit}']).toString().trim();
  const time = Number(git(['show', '-s', '--format=%ct', commit]).toString().trim());
  const tags = git(['tag', '--points-at', commit]).toString().split('\n').filter((t) => /^v\d/.test(t));
  const rows = git(['ls-tree', '-r', '-z', '--full-tree', commit]).toString().split('\0').filter(Boolean).map((row) => {
    const [meta, file] = row.split('\t');
    const [mode, type, sha] = meta.split(' ');
    return { mode, type, sha, path: file };
  }).filter((r) => published(r.path));
  const odd = rows.filter((r) => r.type !== 'blob' || !['100644', '100755'].includes(r.mode));
  if (odd.length) throw new Error('Not a regular file: ' + odd.map((r) => r.path).join(', '));
  const out = git(['cat-file', '--batch'], rows.map((r) => r.sha).join('\n') + '\n');
  let p = 0;
  for (const r of rows) {
    const nl = out.indexOf(10, p);
    const size = Number(out.subarray(p, nl).toString().split(' ')[2]);
    r.data = out.subarray(nl + 1, nl + 1 + size);
    p = nl + 2 + size;
  }
  const versions = readVersions(rows);
  if (enforceVersions && !versions.ok) throw new Error(versions.message);
  const version = versions.version || JSON.parse(rows.find((r) => r.path === 'package.json').data.toString()).version;
  const tag = ref.startsWith('v') ? ref : tags.find((t) => t === 'v' + version);
  if (tag && tag !== 'v' + version) throw new Error('Tag ' + tag + ' does not match version ' + version + '.');
  return { commit, time, version, versions, label: tag || 'v' + version + '+' + commit.slice(0, 7), files: rows };
}

// ZIP stores wall-clock fields read through getHours() and friends; hand it the commit time's UTC fields so the bytes
// never depend on the host's timezone or its daylight-saving rules.
export function utcAsLocal(seconds) {
  const d = new Date(seconds * 1000);
  return { getFullYear: () => d.getUTCFullYear(), getMonth: () => d.getUTCMonth(), getDate: () => d.getUTCDate(),
    getHours: () => d.getUTCHours(), getMinutes: () => d.getUTCMinutes(), getSeconds: () => d.getUTCSeconds() };
}

export function extensionFiles(files) {
  return files.filter((f) => f.path.startsWith('extension/')).map((f) => ({ ...f, path: f.path.slice('extension/'.length) }));
}

// POSIX ustar, regular files only, owner 0, fixed time; names over 100 bytes use the prefix field.
export function tar(files, root, time) {
  const blocks = [];
  const field = (buf, off, len, value) => buf.write(value, off, len, 'utf8');
  const octal = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  for (const f of files) {
    const name = root + '/' + f.path;
    let prefix = '', base = name;
    if (Buffer.byteLength(name) > 100) {
      const cut = name.lastIndexOf('/', name.length - 1 - 0);
      let i = name.indexOf('/');
      while (i >= 0 && Buffer.byteLength(name.slice(i + 1)) > 100) i = name.indexOf('/', i + 1);
      if (i < 0 || i > 155 || cut < 0) throw new Error('Path too long for tar: ' + name);
      prefix = name.slice(0, i); base = name.slice(i + 1);
    }
    const h = Buffer.alloc(512);
    field(h, 0, 100, base);
    field(h, 100, 8, octal(f.mode === '100755' ? 0o755 : 0o644, 8));
    field(h, 108, 8, octal(0, 8)); field(h, 116, 8, octal(0, 8));
    field(h, 124, 12, octal(f.data.length, 12));
    field(h, 136, 12, octal(time, 12));
    h.fill(32, 148, 156);
    h[156] = 48;
    field(h, 257, 6, 'ustar\0'); field(h, 263, 2, '00');
    field(h, 345, 155, prefix);
    let sum = 0;
    for (const b of h) sum += b;
    field(h, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
    blocks.push(h, Buffer.from(f.data), Buffer.alloc((512 - (f.data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks), { level: 9 });
}

export function check(files) {
  const s = scan(files);
  const l = links(files);
  const z = links(extensionFiles(files));
  return { blocked: s.blocked, notes: s.notes, hits: reportHits(files), links: l, zipLinks: z, ok: !s.blocked.length && !l.broken.length && !z.broken.length };
}

export function build({ ref = 'HEAD', out = path.join(repo, 'dist'), test = false } = {}) {
  const snap = snapshot(ref);
  const result = check(snap.files);
  if (!result.ok) return { ...snap, files: undefined, result };
  const name = 'offview-' + snap.label;
  const dir = path.join(out, name);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const f of snap.files) {
    const file = path.join(dir, f.path);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, f.data, { mode: f.mode === '100755' ? 0o755 : 0o644 });
  }
  const sorted = [...snap.files].sort((a, b) => (a.path < b.path ? -1 : 1));
  const artifacts = {
    [name + '-extension.zip']: Buffer.from(makeZip(extensionFiles(sorted).map((f) => ({ name: f.path, data: f.data })), utcAsLocal(snap.time))),
    [name + '-source.tar.gz']: tar(sorted, name, snap.time),
  };
  const sums = Object.entries(artifacts).map(([file, data]) => {
    fs.writeFileSync(path.join(out, file), data);
    return createHash('sha256').update(data).digest('hex') + '  ' + file;
  });
  fs.writeFileSync(path.join(out, 'SHA256SUMS'), sums.join('\n') + '\n');
  let tests;
  if (test) {
    const r = spawnSync(process.execPath, ['--import', './tests/no-network.mjs', '--test', 'tests/**/*.test.js'], { cwd: dir, encoding: 'utf8' });
    tests = { status: r.status, summary: (r.stdout.match(/^ℹ (?:tests|pass|fail|skipped) \d+$/gm) || []).join(', ') };
  }
  return { commit: snap.commit, label: snap.label, files: snap.files.length, dir, sums, result, tests, versions: snap.versions };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  if (process.argv.includes('--report')) {
    const snap = snapshot(arg('--ref') || 'HEAD', { enforceVersions: false });
    process.stdout.write(formatReport(reportHits(snap.files), snap.versions));
    process.exit(snap.versions.ok ? 0 : 1);
  }
  let r;
  try {
    r = build({ ref: arg('--ref') || 'HEAD', out: path.resolve(arg('--out') || path.join(repo, 'dist')), test: process.argv.includes('--test') });
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  const { result } = r;
  for (const b of result.blocked) console.error('blocked ' + b.file + ':' + b.line + ' ' + b.why);
  for (const b of [...result.links.broken, ...result.zipLinks.broken.map((b) => ({ ...b, file: 'ZIP ' + b.file }))]) console.error('broken link ' + b.file + ' -> ' + b.ref + ' (' + b.why + ')');
  console.log(JSON.stringify({ commit: r.commit, label: r.label, files: r.files, links: result.links.count, zipLinks: result.zipLinks.count,
    issueRefsInCode: result.notes.issueRefsInCode, filesWithIssueRefs: result.notes.filesWithIssueRefs, binaries: result.notes.binaries.length,
    reportHits: result.hits.length, version: r.versions?.version,
    sums: r.sums, tests: r.tests }, null, 2));
  process.exit(result.ok && (!r.tests || r.tests.status === 0) ? 0 : 1);
}
