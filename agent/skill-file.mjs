import fs from 'node:fs';
import path from 'node:path';
import { preparePrivateFile, writePrivateFile } from './files.mjs';

export function saveSkill({ name, markdown, steps, checks }, dir) {
  if (typeof name !== 'string' || name.length > 64 || !/^offview-[a-z0-9]+(?:-[a-z0-9]+)*-[a-f0-9]{8}$/.test(name) ||
      typeof markdown !== 'string' || !markdown.startsWith(`---\nname: ${name}\ndescription: `)) {
    throw new Error('Invalid Offview skill.');
  }
  const relative = path.join(name, 'SKILL.md');
  const options = { mcp: true, dir };
  const { file } = preparePrivateFile(relative, options);
  const folder = path.dirname(file);
  fs.mkdirSync(path.dirname(folder), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(folder, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || fs.readFileSync(file, 'utf8') !== markdown) {
      throw new Error('This skill folder already exists. Move it before exporting again.');
    }
    return { name, folder, file, steps, checks, redacted: true };
  }
  try { writePrivateFile(relative, markdown, options); }
  catch (error) {
    try { fs.rmdirSync(folder); } catch {}
    throw error;
  }
  return { name, folder, file, steps, checks, redacted: true };
}
