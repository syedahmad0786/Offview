// A distinct version everywhere, and a notice before Start for profiles updated from 1.0.x.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { olderVersion, priorVersion, upgradeRecord, upgradeText, TYPING_CHANGE_VERSION, UPGRADE_NOTICE_KEY } from '../extension/core/upgrade-notice.js';
import { SERVER_INFO } from '../agent/mcp.mjs';

const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');

test('the worker address changes with the release and consumers use the manifest', () => {
  const manifest = JSON.parse(read('extension/manifest.json'));
  assert.equal(manifest.background.service_worker, `sw-${manifest.version}.js`);
  assert.equal(read('extension/' + manifest.background.service_worker).trim(), "import './sw.js';");
  for (const dir of ['extension', 'agent', 'cloud/render']) {
    const files = readdirSync(new URL('../' + dir, import.meta.url), { recursive: true });
    for (const file of files.filter(f => /\.(m?js|html)$/.test(f) && !f.split(/[/\\]/).includes('node_modules'))) {
      if (dir === 'extension' && file.replaceAll('\\', '/') === manifest.background.service_worker) continue;
      const source = read(dir + '/' + file);
      assert.doesNotMatch(source, /['"`](?:[^'"`\n]*\/)?sw(?:-[\d.]+)?\.js['"`]/, file);
    }
  }
});

test('pages that run offscreen never call getManifest, which Chrome does not give them', () => {
  const seen = new Set();
  const visit = url => {
    if (seen.has(url.href) || !url.pathname.endsWith('.js')) return;
    seen.add(url.href);
    const source = readFileSync(url, 'utf8');
    assert.doesNotMatch(source, /runtime\.getManifest/, url.pathname);
    for (const [, from] of source.matchAll(/^\s*import\s[^'"]*['"](\.[^'"]+)['"]/gm)) visit(new URL(from, url));
  };
  for (const entry of ['export-host.js', 'screen/share.js']) visit(new URL('../extension/' + entry, import.meta.url));
  assert.ok(seen.size > 3);
});

test('a profile remembers the last version even without a browser update event', () => {
  assert.equal(priorVersion({}), null);
  assert.equal(priorVersion({ abxSettings: { quality: 'full' } }), null);
  assert.equal(priorVersion({ abxKeyProofV1: true }), '1.0.0');
  assert.equal(priorVersion({ abxSafeStore: {}, abxExportJobs: [] }), '1.1.0');
  assert.equal(priorVersion({ abxLastVersion: '1.2.0', abxSafeStore: {} }), '1.2.0');
  assert.equal(priorVersion({ abxLastVersion: '1.0.0', abxExportJobs: [] }), '1.0.0');
});

test('the extension, package, lock, bridge and MCP server carry one version, newer than 1.0.0', () => {
  const version = JSON.parse(read('extension/manifest.json')).version;
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(JSON.parse(read('package.json')).version, version);
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  assert.equal(SERVER_INFO.version, version);
  assert.equal(/const VERSION = '([^']+)'/.exec(read('agent/host-run.mjs'))?.[1], version);
  assert.ok(olderVersion('1.0.0', version), version);
  assert.ok(!olderVersion(version, TYPING_CHANGE_VERSION));
});

test('only an update from before the typing change owes a notice', () => {
  assert.equal(upgradeRecord({ reason: 'install' }, '1.1.0'), null);
  assert.equal(upgradeRecord({ reason: 'chrome_update', previousVersion: '1.0.0' }, '1.1.0'), null);
  assert.equal(upgradeRecord({ reason: 'update', previousVersion: '1.1.0' }, '1.1.0'), null);
  assert.equal(upgradeRecord({ reason: 'update', previousVersion: '1.2.3' }, '1.3.0'), null);
  assert.deepEqual(upgradeRecord({ reason: 'update', previousVersion: '1.0.0' }, '1.1.0', 5), { from: '1.0.0', to: '1.1.0', at: 5 });
  assert.ok(upgradeRecord({ reason: 'update', previousVersion: '0.9.12' }, '1.1.0'));
  assert.ok(upgradeRecord({ reason: 'update' }, '1.1.0'), 'an unknown previous version is treated as older');
  assert.ok(olderVersion('1.0.9', '1.1.0') && olderVersion('1.1', '1.1.1') && !olderVersion('1.10.0', '1.9.0'));
});

test('the notice says what is kept, what stays masked, and that exclusions and blur do not clean footage', () => {
  const t = upgradeText({ to: '1.1.0' });
  const all = [t.title, ...t.lines].join(' ');
  assert.match(t.title, /1\.1\.0/);
  for (const re of [/typed text/i, /editable content/, /previews/, /password fields/i, /card number/, /security code/, /Site exclusions and blur remove nothing from window or screen video/, /Blur applies when you watch or export/]) assert.match(all, re);
  assert.equal(upgradeText(null), null);
});

test('the worker stores the notice on update; the panel shows it above What to record and Start; Library shows it too', () => {
  const sw = read('extension/sw.js');
  assert.match(sw, /upgradeRecord\(details, chrome\.runtime\.getManifest\(\)\.version\)/);
  assert.match(sw, /\[UPGRADE_NOTICE_KEY\]: notice/);
  const panel = read('extension/popup.html');
  assert.ok(panel.indexOf('id="upgrade"') > 0 && panel.indexOf('id="upgrade"') < panel.indexOf('id="scope-block"') && panel.indexOf('id="upgrade"') < panel.indexOf('id="toggle"'));
  assert.match(read('extension/popup.js'), /mountUpgradeNotice\(\$\('upgrade'\)/);
  assert.match(read('extension/library.html'), /id="upgrade"/);
  assert.match(read('extension/library.js'), /mountUpgradeNotice\(\$\('upgrade'\)\)/);
  assert.equal(UPGRADE_NOTICE_KEY, 'abxUpgradeNotice');
  assert.match(read('CHANGELOG.md'), /## 1\.1\.0[\s\S]*typed text/);
  assert.match(read('README.md'), /Typed text is recorded \(since 1\.1\.0\)/);
});
