import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { agentDir, IS_WIN } from './paths.mjs';
import { restrictToUser } from './winacl.mjs';

function inside(dir, file) {
  const rel = path.relative(dir, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function realLocation(file) {
  try {
    return fs.realpathSync.native(file);
  } catch (e) {
    if (e.code !== 'ENOENT' || path.dirname(file) === file) throw e;
    return path.join(realLocation(path.dirname(file)), path.basename(file));
  }
}

function badPath(message, hint) {
  return Object.assign(new Error(message), { code: 'bad_request', hint });
}

export function requireHandoffFile(out) {
  if (typeof out !== 'string' || path.extname(out).toLowerCase() !== '.html') {
    throw badPath('A handoff requires a local .html file (CLI: --out FILE.html).');
  }
}

export function preparePrivateFile(out, { dir = agentDir(), mcp = false } = {}) {
  if (typeof out !== 'string' || !out.trim() || out.includes('\0')) throw badPath('Output must be a non-empty file path');
  const cwd = process.cwd();
  const folder = mcp ? path.resolve(process.env.OFFVIEW_EXPORT_DIR || path.join(os.homedir(), 'Offview exports')) : null;
  const target = path.resolve(folder || cwd, out);
  const parent = realLocation(path.dirname(target));
  const file = path.join(parent, path.basename(target));
  let hint;
  if (folder) {
    const roots = path.isAbsolute(out) ? [folder, cwd] : [folder];
    hint = 'Use a relative path under ' + folder + ', or an absolute path under ' + folder + ' or ' + cwd + '.';
    if (!roots.some((root) => inside(realLocation(root), realLocation(target)) && inside(realLocation(root), parent))) {
      throw badPath('Export is outside the allowed folders', hint);
    }
  }
  const agent = path.resolve(dir);
  if (inside(agent, target) || inside(realLocation(agent), file)) {
    throw badPath('Output cannot be inside the Offview agent folder', hint);
  }
  return { file, folder: folder && inside(folder, target) ? folder : null };
}

// A new file only the current user can open, returned as an open descriptor to write through: mode 0600 on Unix;
// on Windows a verified owner-only access list is set before any data is written, and the descriptor must still be
// the file at that path. Fails closed (the file is removed).
export function createPrivate(file, { win = IS_WIN, restrict = restrictToUser } = {}) {
  const fd = fs.openSync(file, 'wx', 0o600);
  if (!win) return fd;
  try {
    restrict(file);
    if (fs.fstatSync(fd).ino !== fs.statSync(file).ino) throw new Error('The file changed while it was being secured: ' + file);
    return fd;
  } catch (e) { fs.closeSync(fd); fs.rmSync(file, { force: true }); throw e; }
}
const writeAll = (fd, data, file) => { try { fs.writeFileSync(fd, data); } catch (e) { fs.closeSync(fd); fs.rmSync(file, { force: true }); throw e; } fs.closeSync(fd); };

export function writePrivateFile(out, data, { overwrite = false, dir, mcp = false } = {}) {
  const { file, folder } = preparePrivateFile(out, { dir, mcp });
  if (folder) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (overwrite !== true) {
    writeAll(createPrivate(file), data, file);
    return file;
  }
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw badPath('Output is not a regular file: ' + file);
  const tmp = path.join(path.dirname(file), '.offview-' + crypto.randomUUID());
  writeAll(createPrivate(tmp), data, tmp);
  try {
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return file;
}
