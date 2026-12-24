import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeZip } from '../extension/core/zip.js';

const root = path.resolve(import.meta.dirname, '..');
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');

test('standalone extension ZIP carries all licenses, notices and local assets', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-package-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const src = path.join(root, 'extension');
  const entries = fs.readdirSync(src, { recursive: true }).filter(f => fs.statSync(path.join(src, f)).isFile())
    .map(f => ({ name: f.split(path.sep).join('/'), data: fs.readFileSync(path.join(src, f)) }));
  fs.writeFileSync(path.join(tmp, 'extension.zip'), makeZip(entries));
  const dir = path.join(tmp, 'unpacked');
  fs.mkdirSync(dir);
  if (process.platform === 'win32') execFileSync('tar', ['-xf', '../extension.zip'], { cwd: dir });
  else execFileSync('unzip', ['-q', '../extension.zip'], { cwd: dir });

  assert.equal(read(dir, 'LICENSE'), read(root, 'LICENSE'));
  const notices = read(dir, 'THIRD_PARTY_NOTICES.md');
  const extensionNotices = read(root, 'THIRD_PARTY_NOTICES.md')
    .replace(/^\| smol-toml .*?\n/m, '').replace(/^## smol-toml [^]*?(?=^## )/m, '')
    .replace(/^\| ws .*?\n/m, '').replace(/^## ws [^]*?(?=^## )/m, '')
    .replaceAll('`extension/', '`');
  assert.equal(notices, extensionNotices);
  for (const owner of ['SmartX Inc.', 'Vanilagy', 'Lucide Icons', 'Cole Bemis', 'Kevin Atkinson', 'OpenCut', 'PostHog Inc.']) {
    assert.ok(notices.split(/^##+ /m).some(section => section.match(/^ +Copyright .*$/m)?.[0].includes(owner)
      && section.includes('Permission') && /"as is"/i.test(section)), owner);
  }
  for (const file of ['ui/fonts/InstrumentSans-OFL.txt', 'ui/fonts/Inter-OFL.txt', 'ui/fonts/JetBrainsMono-OFL.txt', 'shared/words-SCOWL-Copyright.txt', 'handoff/NOTICE.txt']) {
    assert.ok(notices.includes('`' + file + '`'), file);
    assert.match(read(dir, file), /copyright/i);
  }
  for (const file of ['lib/afr-mp4.js', 'core/ruler.js', 'core/tick-pack.js', 'shared/words.js']) {
    assert.match(read(dir, file), /\.\.\/THIRD_PARTY_NOTICES\.md/);
  }

  const files = new Set(fs.readdirSync(dir, { recursive: true }).map(f => f.split(path.sep).join('/')));
  const check = (from, ref, base = path.posix.dirname(from)) => {
    if (/^(?:[a-z]+:|#)/i.test(ref)) return;
    const file = path.posix.join(ref.startsWith('/') ? '.' : base, ref.split(/[?#]/)[0]);
    assert.ok(files.has(file) && fs.statSync(path.join(dir, file)).isFile(), `${from} -> ${ref}`);
  };
  const manifest = JSON.parse(read(dir, 'manifest.json'));
  for (const ref of [manifest.background.service_worker, manifest.action.default_popup, manifest.options_page,
    ...manifest.sandbox.pages, ...Object.values(manifest.icons), ...Object.values(manifest.action.default_icon),
    ...(manifest.content_scripts || []).flatMap(cs => [...cs.js, ...(cs.css || [])])]) check('manifest.json', ref);
  for (const [, file] of notices.matchAll(/`((?:core|lib|shared|ui|handoff)\/[^`]+?\.\w+)`/g)) check('THIRD_PARTY_NOTICES.md', file);
  for (const file of files) {
    if (!/\.(html|js|css)$/.test(file)) continue;
    const src = read(dir, file);
    if (file.endsWith('.html')) for (const [, ref] of src.matchAll(/\b(?:src|href)=["']([^"']+)["']/g)) check(file, ref);
    if (file.endsWith('.css')) for (const [, ref] of src.matchAll(/url\(\s*["']?([^)"']+)["']?\s*\)/g)) check(file, ref);
    if (!file.endsWith('.js') || file.startsWith('lib/')) continue;
    for (const [, worker, ref] of src.replace(/^\s*\/\/.*$/gm, '').matchAll(/(new Worker\(\s*)?['"`]([\w./-]+\.(?:js|mjs|css|html|woff2|txt|svg|png))[?#'"`]/g)) {
      if (file === 'viewer-export.js' && ['chapters.txt', 'offview-replay.html'].includes(ref)) continue;
      check(file, ref, ref.startsWith('.') || worker ? path.posix.dirname(file) : '.');
    }
  }
});
