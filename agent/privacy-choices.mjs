// One private file per browser of the person with their site and privacy choices (extension/core/privacy-choices.js).
// Only the native bridge that such a browser started writes here; browsers opened for agents never can.
import fs from 'node:fs';
import path from 'node:path';
import { cleanChoices, strictest } from '../extension/core/privacy-choices.js';
import { ensureDir } from './paths.mjs';
import { writeRecord } from './tasks.mjs';

export const choicesDir = dir => path.join(dir, 'privacy');

export function saveChoices(dir, browser, choices) {
  if (!/^[0-9a-f-]{36}$/.test(browser || '')) return false;
  const clean = cleanChoices(choices);
  if (!clean) return false;
  writeRecord(path.join(ensureDir(choicesDir(dir)), browser + '.json'), { v: 1, choices: clean });
  return true;
}

// null: no browser of the person has told Offview its choices. An unreadable file stops the start instead of being
// ignored, because ignoring it could record a site the person excluded.
export function readChoices(dir) {
  let names;
  try { names = fs.readdirSync(choicesDir(dir)).filter(f => /^[0-9a-f-]{36}\.json$/.test(f)); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  return strictest(names.map(name => {
    const file = path.join(choicesDir(dir), name);
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      const choices = record.v === 1 && cleanChoices(record.choices);
      if (choices) return choices;
    } catch { /* said below */ }
    throw new Error('Offview cannot read your privacy choices: ' + file + '. Open the browser you use Offview in, or remove that file, then start again.');
  }));
}
