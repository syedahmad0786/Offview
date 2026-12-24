import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function sourceFiles(root, includeUntracked = false) {
  if (fs.existsSync(path.join(root, '.git'))) {
    const options = includeUntracked ? ['-co', '--exclude-standard'] : [];
    return execFileSync('git', ['ls-files', '-z', ...options], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  }
  const files = [];
  function visit(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const file = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', '.git'].includes(entry.name) && !['perf/.heavy', 'perf/.scratch', 'cloud/.wrangler'].includes(file)) visit(file);
      } else if (entry.isFile()) files.push(file);
    }
  }
  visit('');
  return files;
}
