// Runs every real-browser suite in sequence (Chromium via Playwright, unpacked extension where needed).
// The suites are the files in this folder, in name order: a new suite runs without being listed here. A file that
// is not a suite (a helper, a measurement, a suite that needs something this runner does not set up) is listed in
// NOT_SUITES with the reason; a file that is neither run nor listed there fails the run before anything starts.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const dir = path.dirname(fileURLToPath(import.meta.url));

const NOT_SUITES = {
  'run.mjs': 'this runner',
  // helpers other suites import or start
  'agent-media-lib.mjs': 'helper', 'agent-video-browser.mjs': 'helper', 'agent-video-jobs-lib.mjs': 'helper', 'blur-lib.mjs': 'helper', 'blur-on.mjs': 'helper',
  'crash-safe-lib.mjs': 'helper', 'export-lib.mjs': 'helper', 'inside-door.mjs': 'helper', 'popup-lib.mjs': 'helper', 'safe-files-lib.mjs': 'helper', 'toolbar-lib.mjs': 'helper',
  'window-helper-lib.mjs': 'helper', 'library-lib.mjs': 'helper', 'held-tabs.mjs': 'helper', 'aside-addresses.mjs': 'helper', 'task-view-lib.mjs': 'helper', 'tab-video-lib.mjs': 'helper',
  'library-preload.mjs': 'loaded into Offview\'s own processes by agent-library.mjs',
  'pages.mjs': 'mock page server (started for pages-audit.mjs)', 'pages-mock.js': 'mock page script',
  'many-tabs.mjs': 'fixture generator', 'long-background-sites.mjs': 'fixture', 'leveldb-log.mjs': 'diagnostic tool',
  'viewer-shots.mjs': 'design screenshots',
  // measurements, run by hand
  'attach-time.mjs': 'measurement', 'crash-safe-cost.mjs': 'measurement', 'crash-safe-idb-cost.mjs': 'measurement',
  'crash-safe-live-cost.mjs': 'measurement', 'export-beside-recording.mjs': 'measurement', 'export-sizes.mjs': 'measurement', 'perf-heavy.mjs': 'measurement (npm run test:perf)', 'tab-video-load.mjs': 'measurement', 'own-tab-video-load.mjs': 'measurement', 'tab-video-probe.mjs': 'measurement',
  // suites that need what this runner does not provide
  'studio-shortcut.mjs': 'needs Xvfb, Python 3 and XTest',
  'sealed-owner-recovery.mjs': 'node --test acceptance test, run on its own', 'indexed-video-selection.mjs': 'run on its own',
};
// suites that need more than `node <suite>`
const NEEDS = {
  'pages-audit.mjs': 'mock', // reads the mock pages served by pages.mjs
  'agent-video.mjs': 'display', // a real display: Xvfb on Linux when there is none
};

const files = fs.readdirSync(dir).filter((f) => /\.m?js$/.test(f)).sort();
const suites = files.filter((f) => f.endsWith('.mjs') && !Object.hasOwn(NOT_SUITES, f));
const stale = Object.keys(NOT_SUITES).concat(Object.keys(NEEDS)).filter((f) => !files.includes(f));
const unknown = files.filter((f) => !f.endsWith('.mjs') && !Object.hasOwn(NOT_SUITES, f));
if (stale.length || unknown.length) {
  if (stale.length) console.error('tests/e2e/run.mjs names files that do not exist: ' + stale.join(', '));
  if (unknown.length) console.error('tests/e2e/run.mjs neither runs nor excludes: ' + unknown.join(', ') + ' (a suite must end in .mjs; otherwise list it in NOT_SUITES)');
  process.exit(2);
}
if (process.argv.includes('--list')) { console.log(suites.join('\n')); process.exit(0); }

let failed = 0;
for (const s of suites) {
  console.log(`\n=== ${s}`);
  const mock = NEEDS[s] === 'mock' ? spawn(process.execPath, [path.join(dir, 'pages.mjs'), '--serve', '8787'], { stdio: 'ignore' }) : null;
  if (mock) await new Promise((r) => setTimeout(r, 2500));
  const virtualDisplay = NEEDS[s] === 'display' && process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
  const script = [path.join(dir, s)];
  const r = virtualDisplay
    ? spawnSync('xvfb-run', ['-a', process.execPath, ...script], { stdio: 'inherit' })
    : spawnSync(process.execPath, script, { stdio: 'inherit' });
  if (mock) mock.kill();
  if (r.status !== 0) { failed++; console.log(`=== ${s} FAILED (exit ${r.status})`); }
}
console.log(`\n${suites.length - failed}/${suites.length} suites passed`);
process.exit(failed ? 1 : 0);
