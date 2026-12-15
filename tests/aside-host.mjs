// Test entry for the Offview bridge, never installed or shipped: runs the bridge (agent/host-run.mjs) with a stand-in
// for the person's window, steered by files in OFFVIEW_TEST_ASIDE (a test's temporary folder):
//   answer   "pick <session end>" | "cancel" | "expire" | "fail"   (missing: cancel)
//   asked.jsonl   one line per window shown: { title, text, choices }
// install.mjs points the browser at agent/host.mjs; only tests rewrite a test profile's launcher to point here.
import fs from 'node:fs';
import path from 'node:path';
import { runHost } from '../agent/host-run.mjs';

const dir = process.env.OFFVIEW_TEST_ASIDE;
if (!dir) throw new Error('OFFVIEW_TEST_ASIDE is not set: this entry is for tests only');
const ask = async (spec) => {
  fs.appendFileSync(path.join(dir, 'asked.jsonl'), JSON.stringify({ title: spec.title, text: spec.text, choices: spec.choices }) + '\n');
  let answer = 'cancel';
  try { answer = fs.readFileSync(path.join(dir, 'answer'), 'utf8').trim(); } catch (e) { /* none: cancel */ }
  if (answer.startsWith('pick ')) {
    const end = answer.slice(5);
    const i = spec.choices.findIndex((c) => c.endsWith('…' + end) || c.endsWith('…' + end.slice(-4)));
    return i >= 0 ? { choice: i } : { code: 'denied', reason: 'test: no such task' };
  }
  if (answer === 'expire') return { code: 'expired', reason: 'Nobody answered within 60 seconds. Nothing was imported.' };
  if (answer === 'fail') throw new Error('test: the window failed');
  return { code: 'denied', reason: 'The import was cancelled. Nothing was imported.' };
};
runHost({ ask });
