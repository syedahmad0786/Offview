// The public release: the allowlisted, history-free snapshot carries no private material, every link in its docs
// resolves, and the build gives the same tagged ZIP, TGZ and checksums for the same commit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { published } from '../scripts/release/allowlist.mjs';
import { scan, links, anchors, reportHits } from '../scripts/release/check.mjs';
import { snapshot, build, extensionFiles } from '../scripts/release/build.mjs';
import { requireVersions } from '../scripts/release/versions.mjs';
import { sourceFiles } from './source-files.mjs';

const root = path.resolve(import.meta.dirname, '..');
const file = (p, s) => ({ path: p, data: Buffer.from(s) });
const why = (files) => scan(files).blocked.map((b) => b.why);

test('allowlist: internal planning and measurement logs stay out, attribution, docs and tests stay in', () => {
  for (const f of ['docs/' + 'BRIEF.md', 'docs/' + 'REVIEW.md', 'docs/' + 'PERFORMANCE.md', 'docs/' + 'LONG-SESSIONS.md', 'perf/results/v1-real.json',
    'perf/' + 'LONG_SESSIONS.md', 'perf/screen-spike/x1080.sh', 'cloud/.dev.vars', '.env', 'notes.txt', 'dist/x.zip']) assert.equal(published(f), false, f);
  for (const f of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'PRIVACY.md', 'SECURITY.md', 'README.md', 'docs/AGENT-CONTROL.md', 'docs/DIRECTOR.md',
    'docs/launch/task-view.png', '.github/ISSUE_TEMPLATE/bug_report.yml', 'extension/manifest.json', 'extension/handoff/NOTICE.txt', 'agent/offview.mjs', 'cloud/README.md',
    'tests/release.test.js', 'tests/e2e/run.mjs', 'samples/sample-session.json', 'perf/pages/media/clip.webm']) assert.equal(published(f), true, f);
});

test('scan: blocks personal mailboxes, owner handles, internal notes, private repos, work paths and credentials', () => {
  assert.deepEqual(why([file('a.js', '// e.g. someone.real@' + 'gmail.com')]), ['personal mailbox address']);
  assert.deepEqual(why([file('a.js', 'x.co' + 'm/Ahmadbukhari')]), ['owner mailbox or handle']);
  assert.deepEqual(why([file('a.md', 'Asked the Cap' + 'tain')]), ['internal collaboration note']);
  assert.deepEqual(why([file('a.md', 'see hand' + 'offs/x.md')]), ['internal collaboration note']);
  assert.deepEqual(why([file('a.json', '"/home/user/.ca' + 'py/work/run"')]), ['cloud work path']);
  assert.deepEqual(why([file('a.md', 'github.com/syedahmad0786/Offview' + '-dev')]), ['private repository']);
  assert.deepEqual(why([file('a.js', "const t = 'ghp_" + 'Zq8RkLw2mN4vXy7TbC1dE5fG' + "';")]), ['credential']);
  assert.deepEqual(why([file('a.js', 'C:\\Users\\Ah' + 'mad\\agent')]), ['personal machine path']);
  assert.deepEqual(why([file('docs/X.md', 'Fixed in ' + 'AH' + 'M-12.')]), ['internal issue reference']);
  // allowed: reserved test domains, lower-case "captain" (a dictionary word), alternating-run canaries, issue ids in code
  assert.deepEqual(why([file('a.js', "'tovanmirello@gmail.test', 'jane.doe@example.com', 'captain', 'ghp_" + 'A1b2C3d4E5f6G7h8I9j0' + "'")]), []);
  const r = scan([file('a.js', '// ' + 'AG' + 'EN-7 and ' + 'AH' + 'M-9'), file('logo.png', 'x')]);
  assert.deepEqual(r.blocked, []);
  assert.equal(r.notes.issueRefsInCode, 2);
  assert.deepEqual(r.notes.binaries, ['logo.png']);
});

test('links: relative files and heading fragments must exist; external URLs are not fetched', () => {
  assert.deepEqual([...anchors('# Offview\n## Install (one-time)\n## Install (one-time)\n\x60\x60\x60\n# not a heading\n\x60\x60\x60\n<a id="x"></a>')],
    ['offview', 'install-one-time', 'install-one-time-1', 'x']);
  const files = [file('README.md', '[a](docs/A.md#install) [b](docs/A.md#nope) [c](docs/GONE.md) ![d](docs/i.png) [e](https://x.test/) [f](#top) \x60[g](NOT.md)\x60'),
    file('docs/A.md', '# Top\n## Install\n[up](../README.md#top) <img src="../docs/i.png">'), file('docs/i.png', 'x')];
  files[0].data = Buffer.from('# Top\n' + files[0].data);
  const r = links(files);
  assert.equal(r.count, 7);
  assert.deepEqual(r.broken.map((b) => b.ref + ' ' + b.why), ['docs/A.md#nope missing heading', 'docs/GONE.md missing target']);
});

test('the public snapshot of this tree has no blocked finding and no broken link, also inside the extension ZIP', () => {
  const files = sourceFiles(root).filter((f) => published(f) && fs.existsSync(path.join(root, f)))
    .map((f) => ({ path: f, data: fs.readFileSync(path.join(root, f)) }));
  assert.ok(files.some((f) => f.path === 'docs/AGENT-CONTROL.md'));
  assert.deepEqual(scan(files).blocked, []);
  assert.deepEqual(links(files).broken, []);
  assert.deepEqual(links(extensionFiles(files)).broken, []);
});

test('release build: ZIP times are the UTC fields of the commit time on any host', async () => {
  const { utcAsLocal } = await import('../scripts/release/build.mjs');
  const t = Date.UTC(2026, 2, 8, 2, 30, 0) / 1000;
  const d = utcAsLocal(t);
  assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()], [2026, 2, 8, 2, 30, 0]);
  const out = execFileSync(process.execPath, ['-e', "import('./scripts/release/build.mjs').then(m => { const d = m.utcAsLocal(+process.argv[1]); console.log([d.getHours(), d.getMinutes()].join(':')); })", String(t)],
    { cwd: root, encoding: 'utf8', env: { ...process.env, TZ: 'America/New_York' } }).trim();
  assert.equal(out, '2:30');
});

test('release build: tagged names, same bytes for the same commit, snapshot-only contents', { skip: !fs.existsSync(path.join(root, '.git')) }, (t) => {
  const snap = snapshot('HEAD');
  assert.match(snap.label, /^v\d+\.\d+\.\d+/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'extension/manifest.json'))).version !== undefined, true);
  if (!snap.files.every((f) => published(f.path))) assert.fail('unpublished file in snapshot');
  const blocked = scan(snap.files).blocked.length + links(snap.files).broken.length;
  if (blocked) return t.skip('HEAD has findings; the working-tree test above names them');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-release-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const a = build({ out: path.join(tmp, 'a') });
  const b = build({ out: path.join(tmp, 'b') });
  assert.equal(a.result.ok, true);
  assert.deepEqual(a.sums, b.sums);
  const name = 'offview-' + snap.label;
  assert.deepEqual(a.sums.map((s) => s.split('  ')[1]), [name + '-extension.zip', name + '-source.tar.gz']);
  const sums = fs.readFileSync(path.join(tmp, 'a', 'SHA256SUMS'), 'utf8');
  assert.equal(sums, a.sums.join('\n') + '\n');
  assert.deepEqual(execFileSync(process.execPath, ['-e', "import('./scripts/release/build.mjs').then(m => console.log(JSON.stringify(m.build({ out: process.argv[1] }).sums)))", path.join(tmp, 'tz')],
    { cwd: root, encoding: 'utf8', env: { ...process.env, TZ: 'Pacific/Kiritimati' } }).trim(), JSON.stringify(a.sums));
  const listed = execFileSync('tar', ['-tzf', path.join(tmp, 'a', name + '-source.tar.gz')], { encoding: 'utf8', maxBuffer: 1 << 26 }).trim().split('\n');
  assert.equal(listed.length, snap.files.length);
  assert.ok(listed.every((f) => f.startsWith(name + '/')));
  assert.ok(listed.includes(name + '/docs/AGENT-CONTROL.md') && listed.includes(name + '/package.json'));
  assert.ok(!listed.some((f) => /docs\/(?:BRIEF|REVIEW)\.md$|perf\/results\//.test(f)));
  const unpacked = path.join(tmp, 'x');
  fs.mkdirSync(unpacked);
  execFileSync('tar', ['-xzf', path.join(tmp, 'a', name + '-source.tar.gz'), '-C', unpacked]);
  for (const f of snap.files) assert.ok(fs.readFileSync(path.join(unpacked, name, f.path)).equals(f.data), f.path);
  if (process.platform !== 'win32') {
    const zip = execFileSync('unzip', ['-Z1', path.join(tmp, 'a', name + '-extension.zip')], { encoding: 'utf8' }).trim().split('\n');
    assert.ok(zip.includes('manifest.json') && zip.includes('LICENSE') && zip.includes('THIRD_PARTY_NOTICES.md'));
    assert.equal(zip.length, snap.files.filter((f) => f.path.startsWith('extension/')).length);
  }
});

test('npm package: every link in its Markdown files resolves inside the package', (t) => {
  let out;
  try {
    out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], shell: process.platform === 'win32' });
  } catch { return t.skip('npm is not available'); }
  const files = JSON.parse(out)[0].files.map((f) => f.path).map((p) => ({ path: p, data: fs.readFileSync(path.join(root, p)) }));
  assert.ok(files.some((f) => f.path === 'PRIVACY.md') && files.some((f) => f.path === 'docs/offview.svg'));
  assert.deepEqual(files.filter((f) => f.path.startsWith('docs/launch/')), [], 'the README loads its pictures from GitHub');
  assert.deepEqual(links(files).broken, []);
  assert.deepEqual(scan(files.filter((f) => published(f.path))).blocked, []);
  assert.deepEqual(files.filter((f) => !published(f.path)).map((f) => f.path), []);
});

test('the new version is not called MIT or open source, apart from the future grant, third-party notices and 1.0.0', () => {
  const planted = scan([
    file('README.md', 'Offview is open source.'),
    file('docs/ABOUT.md', 'Offview is covered by the MIT license.'),
    file('README.md', 'Each version becomes MIT after two years.'),
    file('CHANGELOG.md', '## 1.0.0\nPublic 1.0.0 stays MIT.'),
    file('tests/e2e/x.mjs', 'the open-source Chromium project'),
  ]);
  assert.deepEqual(planted.blocked.map((b) => b.why), ['calls this version open source', 'calls this version MIT']);
  const tree = scan(sourceFiles(root).filter(published).map((f) => ({ path: f, data: fs.readFileSync(path.join(root, f)) })));
  assert.deepEqual(tree.blocked.filter((b) => /MIT or open source|calls this version/.test(b.why)), []);
});

test('report: internal codes, private documents and the owner name are caught in code, comments, tests and the extension archive', () => {
  const who = 'Ah' + 'mad';
  const code = 'AH' + 'M-4';
  const section = 'REV' + 'IEW 8.9';
  const hidden = 'docs/' + 'REVIEW.md';
  const hits = reportHits([
    file('extension/a.js', 'const who = "' + who + '"; // ' + section + ' ' + code),
    file('tests/c.js', '// see ' + hidden),
    file('LICENSE', 'Copyright (c) 2026 Syed ' + who + ' Buk' + 'hari'),
    file('extension/LICENSE', 'Copyright (c) 2026 Syed ' + who + ' Buk' + 'hari'),
    file('extension/handoff/NOTICE.txt', 'Copyright (c) 2026 Syed ' + who + ' Buk' + 'hari'),
    file('tests/person-names.test.js', "names('" + who + " Buk" + "hari')"),
    file('tests/privacy-r3.test.js', "wordOk('" + who + "')"),
    file('tests/detect.test.js', "knownNames: ['" + who + "']"),
  ]);
  const whyOf = (p) => hits.filter((h) => h.file === p).map((h) => h.why).sort();
  assert.deepEqual(whyOf('extension/a.js'), ['internal issue reference', 'owner name', 'private document reference']);
  assert.deepEqual(whyOf('archive:a.js'), ['internal issue reference', 'owner name', 'private document reference']);
  assert.deepEqual(whyOf('tests/c.js'), ['private document reference']);
  assert.deepEqual(whyOf('LICENSE'), []);
  assert.deepEqual(whyOf('extension/LICENSE'), []);
  assert.deepEqual(whyOf('archive:LICENSE'), []);
  assert.deepEqual(whyOf('extension/handoff/NOTICE.txt'), []);
  assert.deepEqual(whyOf('archive:handoff/NOTICE.txt'), []);
  assert.deepEqual(whyOf('tests/person-names.test.js'), []);
  assert.deepEqual(whyOf('tests/privacy-r3.test.js'), []);
  assert.deepEqual(whyOf('tests/detect.test.js'), []);
  for (const p of ['LICENSE', 'extension/LICENSE', 'extension/handoff/NOTICE.txt', 'tests/person-names.test.js', 'tests/privacy-r3.test.js', 'tests/detect.test.js']) {
    assert.equal(scan([file(p, fs.readFileSync(path.join(root, p)))]).hits.filter((h) => h.why === 'owner name').length, 0, p);
  }
});

test('release refuses to build when hand-typed version numbers disagree, and names each place', () => {
  const same = [
    file('package.json', '{"version":"1.2.3"}'),
    file('package-lock.json', '{"version":"1.2.3","packages":{"":{"version":"1.2.3"}}}'),
    file('extension/manifest.json', '{"version":"1.2.3"}'),
    file('agent/host-run.mjs', "const VERSION = '1.2.3';"),
    file('agent/mcp.mjs', "export const SERVER_INFO = { name: 'offview', version: '1.2.3' };"),
  ];
  assert.equal(requireVersions(same).version, '1.2.3');
  const drifted = same.map((f) => f.path === 'agent/mcp.mjs' ? file(f.path, "export const SERVER_INFO = { name: 'offview', version: '9.9.9' };") : f);
  assert.throws(() => requireVersions(drifted), (e) => {
    assert.match(e.message, /Version numbers disagree/);
    for (const place of ['package.json version', 'package-lock.json version', 'package-lock.json packages[""].version',
      'extension/manifest.json version', 'agent/host-run.mjs const VERSION', 'agent/mcp.mjs SERVER_INFO.version']) assert.match(e.message, new RegExp(place.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(e.message, /9\.9\.9/);
    assert.match(e.message, /Hand-typed places/);
    return true;
  });
  assert.throws(() => requireVersions([file('package.json', '{"version":"1.2.3"}')]), /missing file/);
});

test('renderer module loads without playwright-core installed', () => {
  const src = fs.readFileSync(path.join(root, 'cloud/render/server.mjs'), 'utf8');
  assert.doesNotMatch(src, /^import\s.+\sfrom\s+['"]playwright-core['"]/m);
  assert.match(src, /import\(['"]playwright-core['"]\)/);
  const r = execFileSync(process.execPath, ['--input-type=module', '-e', "await import('./cloud/render/server.mjs')"], { cwd: root, encoding: 'utf8' });
  assert.equal(r, '');
});
