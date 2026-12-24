import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { configureAgent, SKILL_AGENTS, skillName, undoAgent } from './install-agents.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');

export function readFile(file) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Expected a regular file: ' + file);
  return fs.readFileSync(file);
}

export function includesSkillPath({ receipt, state }, dir) {
  return receipt.startsWith(dir + path.sep) || state.files.some(r => r.file.startsWith(dir + path.sep));
}

export function skillReceipts(dir, selected) {
  const names = selected ? [selected] : !fs.existsSync(dir) ? [] : fs.readdirSync(dir)
    .map(file => /^skill-(offview-[a-z0-9-]+)\.json$/.exec(file)?.[1]).filter(Boolean);
  return names.map(name => {
    const receipt = path.resolve(dir, `skill-${skillName(name)}.json`);
    const data = readFile(receipt);
    const state = data ? JSON.parse(data) : { name, files: [], dirs: [] };
    const validBackup = b => path.dirname(b.file) === dir && b.file.startsWith(receipt + '.offview-') &&
      /^[0-9a-f-]{36}\.bak$/.test(b.file.slice(receipt.length + '.offview-'.length)) && /^[a-f0-9]{64}$/.test(b.hash);
    const valid = r => SKILL_AGENTS.includes(r.client) && path.resolve(r.file) === r.file &&
      r.file.endsWith(path.join(path.sep, 'skills', r.client === 'aside' ? 'user' : '', name, 'SKILL.md')) &&
      !r.agent && !r.existed && Array.isArray(r.backups) && r.backups.length && r.backups.every(validBackup) && /^[a-f0-9]{64}$/.test(r.hash);
    if (state.name !== name || !Array.isArray(state.files) || !state.files.every(valid) || !Array.isArray(state.dirs) ||
        state.dirs.some(d => !includesSkillPath({ receipt, state }, d))) {
      throw new Error('Invalid skill receipt: ' + receipt);
    }
    return { receipt, state };
  });
}

export function skillFolder(file) {
  const folder = path.dirname(file);
  for (let dir = folder; ; dir = path.dirname(dir)) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Expected a regular skill folder: ' + dir);
    if (path.basename(dir) === 'skills' || dir === path.dirname(dir)) return folder;
  }
}

export function skillMatches({ file, hash }) {
  skillFolder(file);
  const bytes = readFile(file);
  return !!bytes && digest(bytes) === hash;
}

export function transaction(log, apply) {
  const rollback = [];
  try {
    return apply(rollback);
  } catch (error) {
    for (const revert of rollback.reverse()) {
      try { revert(); } catch (e) { log('Could not roll back: ' + e.message); }
    }
    throw error;
  }
}

function replace(file, bytes, mode) {
  if (bytes === null) return fs.rmSync(file, { force: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, bytes, { flag: 'wx', mode });
    if (process.platform !== 'win32') fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

export function removeEmpty(dirs) {
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try { if (!fs.lstatSync(dir).isSymbolicLink()) fs.rmdirSync(dir); } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
    }
  }
}

export class SetupFiles {
  constructor(state, rollback, log) {
    this.state = state;
    this.rollback = rollback;
    this.log = log;
  }

  creating(dir) {
    const created = [];
    for (let d = dir; !fs.existsSync(d); d = path.dirname(d)) {
      if (!this.state.dirs.includes(d)) this.state.dirs.push(d);
      created.push(d);
    }
    if (created.length) this.rollback.push(() => removeEmpty(created));
  }

  change(file, bytes, mode = 0o600) {
    const old = readFile(file);
    if (old === null && bytes === null) return;
    const oldMode = old === null ? null : fs.statSync(file).mode & 0o777;
    const parent = path.dirname(file);
    if (!fs.existsSync(parent)) {
      this.creating(parent);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    replace(file, bytes, mode);
    this.rollback.push(() => replace(file, old, oldMode));
  }

  track(file, agent) {
    let record = this.state.files.find(r => r.file === file);
    if (record) {
      if (record.agent !== agent) throw new Error('Overlapping install paths: ' + file);
      return record;
    }
    const old = readFile(file);
    record = { file, agent, backups: [], existed: old !== null };
    if (old !== null) record.mode = fs.statSync(file).mode & 0o777;
    this.state.files.push(record);
    if (!agent && old !== null) this.backup(record, old);
    return record;
  }

  backup(record, bytes, base = record.file) {
    const file = base + '.offview-' + randomUUID() + '.bak';
    this.change(file, bytes);
    record.backups.push({ file, hash: digest(bytes) });
    if (record.agent || record.client) this.log(`  Backup: ${file}` + (record.existed || bytes.length ? '' : ' (new file)'));
  }

  put(file, bytes, mode, agent, launch) {
    if (typeof bytes === 'string') bytes = Buffer.from(bytes);
    const record = this.track(file, agent);
    const current = readFile(file);
    const changed = record.hash && current && digest(current) !== record.hash;
    if (agent) {
      try {
        bytes = Buffer.from(configureAgent(agent, current?.toString() ?? null, launch));
      } catch (error) { throw new Error(file + ': ' + error.message); }
      if (changed) record.edited = true;
      if (!current?.equals(bytes) || !record.backups.length) this.backup(record, current ?? Buffer.alloc(0));
      record.launch = launch;
    } else if (changed) throw new Error('Changed since install; not overwriting ' + file);
    if (bytes === null) {
      record.hash = 'absent';
      if (current) this.change(file, null);
      return record;
    }
    record.hash = digest(bytes);
    if (!current?.equals(bytes)) this.change(file, bytes, mode ?? record.mode);
    return record;
  }

  restore(record) {
    const { file, backups, existed, agent, hash, launch, mode } = record;
    const originals = backups.map(b => {
      const bytes = readFile(b.file);
      if (!bytes || digest(bytes) !== b.hash) throw new Error('Missing or changed backup: ' + b.file);
      return bytes;
    });
    let original = existed ? originals[0] : null;
    const current = readFile(file);
    if (current && hash && (digest(current) !== hash || record.edited)) {
      if (!agent) throw new Error('Changed since install; not overwriting ' + file);
      try { original = undoAgent(agent, current.toString(), original?.toString() ?? null, launch); }
      catch (error) { throw new Error(file + ': ' + error.message); }
    }
    this.change(file, original, mode);
    for (const b of backups) this.change(b.file, null);
  }
}
