// Aside's ad blocker blocks any URL containing "rrweb". This test keeps the repo safe:
// no tracked path or file name may contain it, and no URL-bearing string may either
// (src/href/url()/import/getURL/sourceMappingURL/manifest values/plain URLs).
// Minified identifiers inside the vendored libraries (e.g. __rrweb_original__) are fine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sourceFiles } from './source-files.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = sourceFiles(root, true).filter(f => fs.existsSync(path.join(root, f)));
const WORD = /rrweb/i;
const TEXT = /\.(js|mjs|cjs|json|html|css|md|txt|svg|yml|yaml)$/i;

test('no tracked path or file name contains the blocked word', () => {
  const bad = files.filter((f) => WORD.test(f));
  assert.deepEqual(bad, []);
});

test('extension controls and their containers avoid cosmetic-filter ID and class tokens', () => {
  const risky = /^(?:share|shares|sharing|sharethis|addthis|addtoany|social|ad|ads|adv|advert|advertising|advertisement|adsense|banner|sponsor|sponsored|promo|promotion|popup|popunder|popover|tracking|tracker|cookie|cookies|consent|gdpr|newsletter|subscribe|paywall)$/i;
  const names = /(?:\b(?:id|class|className)\s*=\s*|\bclassList\.(?:add|toggle)\(\s*|\bsetAttribute\(\s*['"](?:id|class)['"]\s*,\s*|\bsw\(\s*)(['"`])([^'"`\n]+)\1/g;
  const hits = [];
  for (const f of files.filter(f => /^extension\/(?!lib\/).*\.(?:js|html)$/.test(f))) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    for (const [, , value] of src.matchAll(names)) {
      for (const name of value.split(/\s+/)) {
        const tokens = name.replace(/([a-z\d])([A-Z])/g, '$1-$2').split(/[^a-z\d]+/i);
        if (tokens.some(t => risky.test(t))) hits.push(`${f}: ${name}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

const URL_CONTEXTS = [
  /sourceMappingURL\s*=\s*\S*rrweb/i,
  /\b(?:src|href|action|poster)\s*=\s*["'][^"']*rrweb/i,
  /url\(\s*["']?[^)"']*rrweb/i,
  /\bimport\s+(?:[^'"]*from\s+)?["'][^"']*rrweb/i,
  /\bimport\(\s*["'][^"']*rrweb/i,
  /getURL\(\s*["'][^"']*rrweb/i,
  /importScripts\([^)]*rrweb/i,
  /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]*rrweb/i,
  /["'`][^"'`\s]*rrweb[^"'`\s]*\.(?:js|mjs|css|map|html|json|wasm)["'`]/i,
  /\]\([^)]*rrweb[^)]*\)/i, // markdown links
];

test('no URL-bearing string contains the blocked word', () => {
  const hits = [];
  for (const f of files) {
    if (!TEXT.test(f)) continue;
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    if (!WORD.test(src)) continue;
    src.split('\n').forEach((line, i) => {
      if (!WORD.test(line)) return;
      for (const re of URL_CONTEXTS) {
        const m = line.match(re);
        if (m) hits.push(`${f}:${i + 1}: ${m[0].slice(0, 120)}`);
      }
    });
  }
  assert.deepEqual(hits, []);
});

test('the manifest references no blocked file', () => {
  const manifest = fs.readFileSync(path.join(root, 'extension/manifest.json'), 'utf8');
  assert.ok(!WORD.test(manifest));
});

test('every file the extension loads exists (manifest, HTML and module imports)', () => {
  const ext = path.join(root, 'extension');
  const missing = [];
  const check = (from, ref) => {
    if (/^[a-z]+:/i.test(ref) || ref.startsWith('#') || ref.startsWith('data:')) return;
    const p = path.resolve(path.dirname(from), ref.split(/[?#]/)[0]);
    if (!fs.existsSync(p)) missing.push(`${path.relative(root, from)} -> ${ref}`);
  };
  const m = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  const mf = path.join(ext, 'manifest.json');
  check(mf, m.background.service_worker);
  if (m.action.default_popup) check(mf, m.action.default_popup);
  if (m.options_page) check(mf, m.options_page);
  for (const cs of m.content_scripts || []) for (const j of cs.js) check(mf, j);
  for (const v of Object.values(m.icons)) check(mf, v);
  for (const f of files.filter((x) => x.startsWith('extension/') && /\.(html|js|css)$/.test(x) && !x.startsWith('extension/lib/'))) {
    const abs = path.join(root, f);
    const src = fs.readFileSync(abs, 'utf8');
    const refs = [];
    if (f.endsWith('.html')) for (const mm of src.matchAll(/\b(?:src|href)="([^"]+)"/g)) refs.push(mm[1]);
    if (f.endsWith('.js')) for (const mm of src.matchAll(/(?:^|\n)\s*import\s+(?:[^'"]*?from\s+)?['"](\.[^'"]+)['"]/g)) refs.push(mm[1]);
    if (f.endsWith('.css')) for (const mm of src.matchAll(/url\(\s*["']?([^)"']+)["']?\s*\)/g)) refs.push(mm[1]);
    for (const r of refs) check(abs, r);
  }
  assert.deepEqual(missing, []);
});

// No network: extension code must not reference remote URLs except XML namespaces, match patterns and comments.
test('extension code references no remote URLs', () => {
  const hits = [];
  const allowed = [
    /^\s*(\/\/|\*|\/\*|<!--)/,            // comments
    /http:\/\/www\.w3\.org\//,           // SVG/XML namespaces
    /"https?:\/\/\*\/\*"/,               // manifest match patterns
  ];
  // The documented exceptions (docs/TELEMETRY.md): PostHog's ingest host, in the one constant the opt-in
  // analytics sender uses, and the link to the full event list. Each is allowed in exactly one file, as exactly this line.
  const documented = new Map([
    ['extension/core/telemetry.js', ["export const HOST = 'https://us.i.posthog.com';"]],
    ['extension/settings-telemetry.js', ["const DOCS = 'https://github.com/syedahmad0786/Offview/blob/main/docs/TELEMETRY.md';"]],
  ]);
  const used = [];
  for (const f of files.filter((x) => x.startsWith('extension/') && /\.(html|js|css|json)$/.test(x) && !x.startsWith('extension/lib/'))) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    src.split('\n').forEach((line, i) => {
      if (!/https?:\/\//.test(line)) return;
      if (allowed.some((re) => re.test(line))) return;
      if ((documented.get(f) || []).includes(line.trim())) { used.push(f); return; }
      // The welcome sample is a recording of made-up pages: its addresses are data, not code, and every one must be on
      // a reserved .test host, which no network can reach.
      if (f === 'extension/samples/task-sample.json' && [...line.matchAll(/https?:\/\/([^/"\\\s:]+)/g)].every((m) => /\.test$/.test(m[1]))) return;
      hits.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(hits, []);
  assert.deepEqual(used.sort(), [...documented.keys()].sort(), 'each documented address appears once');
});
