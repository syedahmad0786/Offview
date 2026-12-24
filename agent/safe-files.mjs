// Where a client of the private address may take files from and put downloads: the folder the task was started in and the
// temporary folder. An agent picks these paths itself, so this is not a wall against it. It keeps text on a page that
// tricks an agent away from keys, sign-ins and the person's recordings.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentDir, IS_WIN } from './paths.mjs';

const MAX_ENTRIES = 10000;

function real(file) {
  try { return fs.realpathSync.native(file); } catch (e) {
    if (e.code !== 'ENOENT' || path.dirname(file) === file) throw e;
    return path.join(real(path.dirname(file)), path.basename(file));
  }
}

function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

const hiddenName = name => name.startsWith('.');

// The account's own session temporary folder on macOS. A service started without TMPDIR sees /tmp, while Playwright
// uses this folder. Looked up here, never taken from a path the client names.
function sessionTemporary() {
  if (process.platform !== 'darwin') return null;
  try {
    const found = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8', timeout: 1000 }).trim();
    return found || null;
  } catch { return null; }
}

function resolved(folder) {
  if (!folder) return null;
  try { return real(folder); } catch { return null; }
}

export function safeFiles({ cwd = process.cwd(), dir = agentDir(), env = process.env, home = os.homedir(), downloads, sessionTemp } = {}) {
  const exportsDir = path.resolve(env.OFFVIEW_EXPORT_DIR || path.join(home, 'Offview exports'));
  const own = [dir, agentDir(), exportsDir, ...(env.OFFVIEW_MEDIA_DIR ? [env.OFFVIEW_MEDIA_DIR] : [])].map(p => real(path.resolve(p)));
  const temp = [os.tmpdir(), ...(IS_WIN ? [] : ['/tmp']), sessionTemp ?? sessionTemporary()].map(resolved).filter(Boolean);
  // A task started in the home folder or above it would make everything the person has "the task's folder".
  const start = inside(real(cwd), real(home)) ? [] : [real(cwd)];
  const places = [...new Set([...start, ...temp])];
  const where = `${start.length ? `the folder where the task was started (${start[0]}) or ` : ''}the temporary folder (${temp.join(' or ')})`;

  const used = new Set();

  function place(file) {
    // Windows drops a trailing dot or space from each name, so "notes." is "notes". Refuse that shape on every system.
    if (typeof file !== 'string' || !path.isAbsolute(file) || (IS_WIN && /^[\\/]{2}/.test(file)) || file.split(/[\\/]/).some(part => /[. ]$/.test(part))) return null;
    let target;
    try { target = real(file); } catch { return null; }
    if (own.some(folder => inside(folder, target))) return null;
    const ok = places.some(folder => inside(folder, target) && !path.relative(folder, target).split(path.sep).some(hiddenName));
    return ok ? target : null;
  }

  // A whole folder goes up as one choice, so everything in it has to be allowed.
  function folderAllowed(folder, count = { left: MAX_ENTRIES }) {
    return fs.readdirSync(folder, { withFileTypes: true }).every(item => {
      const file = path.join(folder, item.name);
      if (--count.left < 0 || item.isSymbolicLink() || hiddenName(item.name) || own.some(o => inside(o, file))) return false;
      return !item.isDirectory() || folderAllowed(file, count);
    });
  }

  return {
    // The real path to hand to Chrome, or an error that says where files may come from.
    upload(file) {
      const target = place(file);
      let ok = false;
      try {
        const st = target && fs.statSync(target);
        ok = !!st && (st.isFile() || st.isDirectory() && folderAllowed(target));
      } catch (e) {
        if (e.code === 'ENOENT') throw new Error(`File not found: ${file}`);
      }
      if (ok) return target;
      throw new Error(`Offview did not upload ${file}. Files can come from ${where}, but not from links that lead elsewhere, names that start with a dot, or Offview's own folders. Copy the file there and try again.`);
    },
    // The page names the file, and Chrome writes over one that has the same name. In the task's folder that could be the
    // person's own work, so files that keep their names go to a folder with nothing in it but earlier downloads.
    download(folder, { named = true } = {}) {
      const target = place(folder);
      if (!target) {
        throw new Error(`Offview did not change the download folder to ${folder}. Downloads can go to ${where}, but not to names that start with a dot or Offview's own folders.`);
      }
      if (!named || used.has(target)) return target;
      // The keeper's scratch folder is created for this task. Anywhere else, including the temporary folder, a named
      // download may land only in a folder that is empty now, so it cannot replace a file that is already there.
      const scratchRoot = downloads ? real(path.resolve(downloads)) : null;
      const scratch = scratchRoot && (target === scratchRoot || inside(scratchRoot, target));
      let empty = false;
      try { empty = !fs.readdirSync(target).length; } catch (e) { empty = e.code === 'ENOENT'; }
      if (!scratch && !empty) throw new Error(`Offview did not change the download folder to ${folder}, because a download could replace a file there. Choose a new or empty folder in ${start.length ? start[0] : 'the task folder'}, or an empty folder in the temporary folder (${temp[0]}).`);
      used.add(target);
      return target;
    },
  };
}
