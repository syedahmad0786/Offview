import { existsSync, readFileSync, watch } from 'node:fs';
import { join, resolve } from 'node:path';

const [directory, secondsText = '14400'] = process.argv.slice(2);
const seconds = Number(secondsText);
if (!directory || !Number.isFinite(seconds) || seconds <= 0 || seconds > 21600) {
  throw new Error('Usage: node perf/soak-await.mjs <existing run directory> [observer seconds<=21600]');
}
const out = resolve(directory);
const resultPath = join(out, 'result.json');
const ledgerPath = join(out, 'driver.jsonl');
const done = await new Promise((resolve) => {
  const finish = (complete) => {
    clearTimeout(timer);
    watcher.close();
    resolve(complete);
  };
  const timer = setTimeout(() => finish(existsSync(resultPath)), seconds * 1000);
  const watcher = watch(out, (_, name) => { if (name === 'result.json' && existsSync(resultPath)) finish(true); });
  if (existsSync(resultPath)) finish(true);
});
if (done) {
  const result = JSON.parse(readFileSync(resultPath, 'utf8'));
  console.log(JSON.stringify({ state: 'finished', ...result }));
  process.exitCode = result.passed ? 0 : 1;
} else {
  const lines = existsSync(ledgerPath) ? readFileSync(ledgerPath, 'utf8').trimEnd().split('\n') : [];
  console.log(JSON.stringify({ state: 'observer-deadline', records: lines.length, last: lines.at(-1) || null }));
}
