// Loaded into Offview's own processes (NODE_OPTIONS) by tests/e2e/late-chat.mjs: every look for an agent's log takes as
// many milliseconds as the file SLOW_LOG says, as on a computer whose virus scanner is at work.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';

const { readdir } = fsp;
fsp.readdir = async (dir, ...rest) => {
  if (/[\\/]projects$/.test(String(dir))) await delay(Number(fs.readFileSync(process.env.SLOW_LOG, 'utf8')) || 0);
  return readdir(dir, ...rest);
};
syncBuiltinESMExports();
