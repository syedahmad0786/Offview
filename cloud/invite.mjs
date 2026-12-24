import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';

if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('Pair from a private interactive terminal.');
const code = randomBytes(16).toString('hex');
const hash = createHash('sha256').update(code).digest('hex');
const expires = Date.now() + 600000;
execFileSync('wrangler', ['d1', 'execute', 'offview-index', '--config', 'wrangler.private.jsonc', '--remote',
  '--command', `INSERT INTO invites (digest, expires) VALUES ('${hash}', ${expires})`],
{ cwd: import.meta.dirname, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: 'ignore' });
const terminal = createInterface({ input: process.stdin, output: process.stdout });
try {
  await terminal.question(`Single-use pairing code (10 minutes): ${code}   Press Enter to clear.`);
  process.stdout.write('\x1b[1A\r\x1b[2K');
} finally { terminal.close(); }
