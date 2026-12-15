// Adds the settled on-disk IndexedDB size (measured after the browser closed) to result files
// that lack it, by finding each run's temporary profile (by its recorded path, else by creation time).
//   node perf/settle.mjs [--force] [profiles dir, default os.tmpdir()]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectIdb } from './lib/idbdisk.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const force = process.argv.includes('--force');
const tmp = process.argv.slice(2).find((a) => !a.startsWith('--')) || os.tmpdir();
const profiles = fs.readdirSync(tmp).filter((f) => f.startsWith('abx-perf-')).map((f) => {
  const p = path.join(tmp, f);
  const st = fs.statSync(p);
  return { p, born: st.birthtimeMs || st.ctimeMs };
});
const dir = path.join(here, 'results');
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
  const file = path.join(dir, f);
  const r = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (r.storageSettled && !force) continue;
  const extId = r.extId || (r.startReply && null);
  let prof = r.profileDir && fs.existsSync(r.profileDir) ? r.profileDir : null;
  if (!prof) {
    const t = Date.parse(r.startedAtIso);
    const c = profiles.filter((x) => x.born <= t && t - x.born < 30000).sort((a, b) => b.born - a.born)[0];
    prof = c && c.p;
  }
  if (!prof) { console.log(`${f}: no profile found`); continue; }
  const idb = path.join(prof, 'Default', 'IndexedDB');
  const id = extId || (fs.existsSync(idb) ? (fs.readdirSync(idb).find((d) => d.startsWith('chrome-extension_')) || '').replace(/^chrome-extension_|_0$/g, '') : '');
  const s = await inspectIdb(prof, id);
  if (r.storageSettled && r.storageSettled.diskBytes && s && Math.abs(s.diskBytes - r.storageSettled.diskBytes) > 65536 && !r.profileDir) { console.log(`${f}: profile changed since the run, skipped`); continue; }
  if (!s) { console.log(`${f}: no IndexedDB in ${prof}`); continue; }
  r.storageSettled = { ...s, profileDir: prof, matchedBy: r.profileDir ? 'path' : 'creation time' };
  if (r.storageSettledBefore && r.storageSettledBefore.sqlite && !r.storageSettledBefore.databases) delete r.storageSettledBefore.sqlite; // measured before multi-database support
  fs.writeFileSync(file, JSON.stringify(r, null, 1));
  console.log(`${f}: ${(s.diskBytes / 1e6).toFixed(2)} MB settled (${prof})`);
}
