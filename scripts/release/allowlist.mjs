// The public, history-free source snapshot: which tracked files it carries. A path is published only when it matches
// an INCLUDE pattern and no EXCLUDE pattern. Patterns are repository paths with * (within one path segment) and
// ** (any depth). scripts/release/build.mjs applies this to one commit, scans the result and packages it.
export const INCLUDE = [
  'LICENSE', 'EXPORTS.md', 'CONTRIBUTING.md', 'README.md', 'PRIVACY.md', 'SECURITY.md', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md',
  '.gitignore', 'package.json', 'package-lock.json',
  '.github/workflows/*.yml', '.github/ISSUE_TEMPLATE/*.yml',
  'extension/**', 'agent/**', 'cloud/**', 'samples/**', 'scripts/**', 'tests/**',
  'docs/*.md', 'docs/offview.svg', 'docs/launch/*',
  'perf/*.mjs', 'perf/lib/**', 'perf/heavy/**', 'perf/pages/**',
];

// Internal planning, review notes and measurement logs. They name private workflows, people, machines or paths, or
// describe superseded behaviour. docs/AGENT-CONTROL.md stays: agent/install-agents.mjs builds the Aside skill from it.
export const EXCLUDE = [
  'docs/BRIEF.md', 'docs/REVIEW.md', 'docs/PERFORMANCE.md', 'docs/LONG-SESSIONS.md',
  'perf/results/**', 'perf/screen-spike/**', 'perf/*.md',
  '**/.env', '**/.env.*', '**/.dev.vars*', '**/*.offview', '**/*.pem', '**/*.key',
];

const re = (glob) => new RegExp('^' + glob.split('/').map((seg) => seg === '**' ? '(?:.+)'
  : seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('/').replace('(?:.+)/', '(?:.+/)?') + '$');
const inc = INCLUDE.map(re), exc = EXCLUDE.map(re);

export const published = (file) => inc.some((r) => r.test(file)) && !exc.some((r) => r.test(file));
