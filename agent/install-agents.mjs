import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from './vendor/smol-toml.mjs';

export const AGENTS = ['claude', 'codex', 'cursor', 'aside'];
export const SKILL_AGENTS = ['claude', 'codex', 'aside'];
export const SKILL = 'offview';
// Aside keeps the name its instructions were written under. Claude and Codex had it too, before the one skill.
export const ASIDE_SKILL = 'offview-record-this';
const file = (base, ...parts) => (/^(?:[a-z]:[\\/]|\\\\)/i.test(base) ? path.win32 : path).resolve(base, ...parts);

export function skillName(name) {
  if (name === ASIDE_SKILL || name.length > 64 || !/^offview-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error('Expected an exported offview-<name> skill (not the built-in recorder).');
  }
  return name;
}

export function exportedSkill(source) {
  const input = path.resolve(source);
  const folder = path.basename(input) === 'SKILL.md' ? path.dirname(input) : input;
  const name = skillName(path.basename(folder));
  const entries = fs.lstatSync(folder).isDirectory() ? fs.readdirSync(folder) : [];
  if (entries.length !== 1 || entries[0] !== 'SKILL.md') {
    throw new Error('Expected a skill folder containing only SKILL.md.');
  }
  const target = path.join(folder, 'SKILL.md');
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || (stat.mode & 0o111)) throw new Error('Expected a regular, non-executable SKILL.md.');
  const bytes = fs.readFileSync(target);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replaceAll('\r\n', '\n');
  const header = /^---\nname: ([a-z0-9-]+)\ndescription: ("[^\r\n]*")\n---\n\n# \S/.exec(text);
  let description;
  try { description = JSON.parse(header?.[2]); } catch {}
  if (header?.[1] !== name || !description?.trim() || [...description].length > 1024 || text.includes('\0')) {
    throw new Error('Expected an exported SKILL.md with matching folder, name and description.');
  }
  return { name, bytes, folder };
}

export function skillFile(agent, name, { home = os.homedir(), env = process.env, accountRoot } = {}) {
  switch (agent) {
    case 'claude': return file(env.CLAUDE_CONFIG_DIR || file(home, '.claude'), 'skills', name, 'SKILL.md');
    case 'codex': return file(home, '.agents', 'skills', name, 'SKILL.md');
    case 'aside': return file(accountRoot || file(home, '.aside', 'u', '0'), 'skills', 'user', name, 'SKILL.md');
    default: throw new Error('Unknown skill agent: ' + agent);
  }
}

export function agentFile(name, { home = os.homedir(), env = process.env, accountRoot } = {}) {
  switch (name) {
    case 'claude': return file(env.CLAUDE_CONFIG_DIR || home, '.claude.json');
    case 'codex': return file(env.CODEX_HOME || file(home, '.codex'), 'config.toml');
    case 'cursor': return file(home, '.cursor', 'mcp.json');
    case 'aside': return skillFile('aside', ASIDE_SKILL, { home, accountRoot });
    default: throw new Error('Unknown agent.');
  }
}

// The skill agents this account already uses: their settings folder is there.
export function presentAgents({ home = os.homedir(), env = process.env, accountRoot } = {}) {
  const there = { claude: [env.CLAUDE_CONFIG_DIR || file(home, '.claude'), agentFile('claude', { home, env })],
    codex: [env.CODEX_HOME || file(home, '.codex')], aside: [accountRoot || file(home, '.aside', 'u', '0')] };
  return SKILL_AGENTS.filter(name => there[name].some(f => fs.existsSync(f)));
}

const asideSkill = () => fs.readFileSync(new URL('skills/offview/aside.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const invalidJson = () => { throw new Error('Invalid or ambiguous JSON MCP configuration.'); };

function jsonFields(text, open) {
  const tokens = /"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s"{}\[\],:]+/g;
  tokens.lastIndex = open + 1;
  const next = () => tokens.exec(text);
  const fields = new Map();
  for (let k = next(); k[0] !== '}'; k = next()) {
    const name = JSON.parse(k[0]);
    if (fields.has(name)) invalidJson();
    next();
    let token = next(), depth = 0;
    const start = token.index;
    for (;;) {
      if (token[0] === '{' || token[0] === '[') depth++;
      if (token[0] === '}' || token[0] === ']') depth--;
      if (!depth) break;
      token = next();
    }
    fields.set(name, { key: k.index, start, end: tokens.lastIndex });
    if (next()[0] === '}') break;
  }
  return fields;
}

function member(text, open, key) {
  const fields = jsonFields(text, open);
  const field = fields.get(key);
  const list = [...fields.values()];
  return {
    start: field?.start, raw: field && text.slice(field.start, field.end), only: fields.size === 1,
    set(raw) {
      if (!field) {
        const at = list.at(-1)?.end ?? open + 1;
        const gap = list.length ? ',' + text.slice(open + 1, list[0].key) : '';
        return text.slice(0, at) + gap + `"${key}": ${raw}` + text.slice(at);
      }
      if (raw !== undefined) return text.slice(0, field.start) + raw + text.slice(field.end);
      const i = list.indexOf(field);
      if (i) return text.slice(0, list[i - 1].end) + text.slice(field.end);
      return text.slice(0, field.key) + text.slice(list[1]?.key ?? field.end);
    },
  };
}

function jsonConfig(text) {
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { invalidJson(); }
  if (!object(data) || ('mcpServers' in data && !object(data.mcpServers))) invalidJson();
  const value = data.mcpServers?.offview;
  if (value !== undefined && !object(value)) invalidJson();
  const servers = member(text, text.indexOf('{'), 'mcpServers');
  const entry = servers.raw && member(text, servers.start, 'offview');
  if (value) {
    const env = jsonFields(text, entry.start).get('env');
    if (object(value.env)) jsonFields(text, env.start);
  }
  return { servers, entry, value };
}

function codexConfig(text) {
  const sections = {};
  let active;
  try {
    const config = parse(text, { onStatement(start, end, header) {
      if (header) {
        active = undefined;
        if (header[0] !== 'mcp_servers' || header[1] !== 'offview') return;
        if (header.length === 2) active = 'server';
        if (header.length === 3 && header[2] === 'env') active = 'env';
        if (active) {
          const line = text.lastIndexOf('\n', start) + 1;
          sections[active] = { start: line || Number(text.startsWith('\uFEFF')) };
        }
      }
      if (active) sections[active].end = end + (text.startsWith('\r\n', end) ? 2 : Number(text[end] === '\n'));
    } });
    const servers = config.mcp_servers;
    if (servers !== undefined && (!object(servers) || (servers.offview !== undefined && !sections.server) ||
        Array.isArray(servers.offview) || (sections.env && Array.isArray(servers.offview.env)))) throw new Error();
    for (const section of Object.values(sections)) section.raw = text.slice(section.start, section.end);
    return sections;
  } catch {
    throw new Error('Invalid or unsupported TOML. Use a single [mcp_servers.offview] table.');
  }
}

function editCodex(text, sections, edits) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const at = name => sections[name]?.start ?? text.length;
  for (const name of Object.keys(edits).sort((a, b) => at(b) - at(a))) {
    const current = sections[name];
    const raw = edits[name] ?? '';
    if (current?.raw === raw) continue;
    const before = text.slice(0, at(name));
    const after = text.slice(current?.end ?? text.length);
    const gap = before && before !== '\uFEFF' && !before.endsWith('\n') ? newline : '';
    text = before + gap + raw + (after && raw && !raw.endsWith('\n') ? newline : '') + after;
  }
  try { parse(text); } catch { throw new Error('Conflicting TOML configuration.'); }
  return text;
}

export function configureAgent(name, original, launch) {
  if (!AGENTS.includes(name)) throw new Error('Unknown agent.');
  if (name === 'aside') return asideSkill();
  const { command, args, env } = launch ?? {};
  const valid = s => typeof s === 'string' && !/[\0\ud800-\udfff]/u.test(s);
  if (!valid(command) || !path.win32.isAbsolute(command) || !Array.isArray(args) || !args.every(valid) ||
      (env !== undefined && (!object(env) || !Object.entries(env).every(([k, v]) => valid(k) && valid(v))))) {
    throw new Error('Invalid MCP launch configuration.');
  }
  if (name === 'codex') {
    const text = original ?? '';
    const sections = codexConfig(text);
    const newline = text.includes('\r\n') ? '\r\n' : '\n';
    const quote = s => JSON.stringify(s).replaceAll('\x7f', '\\u007f');
    const lines = ['[mcp_servers.offview]', `command = ${quote(command)}`, `args = [${args.map(quote).join(', ')}]`];
    const vars = Object.entries(env ?? {}).map(([k, v]) => `${quote(k)} = ${quote(v)}`);
    const edits = {};
    if (sections.env) edits.env = ['[mcp_servers.offview.env]', ...vars, ''].join(newline);
    else if (env) lines.push('env = { ' + vars.join(', ') + ' }');
    edits.server = [...lines, ''].join(newline);
    return editCodex(text, sections, edits);
  }
  const desired = { ...(name === 'cursor' && { type: 'stdio' }), command, args, ...(env && { env }) };
  if (original === null) return JSON.stringify({ mcpServers: { offview: desired } }, null, 2) + '\n';
  const { servers, entry, value } = jsonConfig(original);
  if (isDeepStrictEqual(value, desired)) return original;
  return entry ? entry.set(JSON.stringify(desired)) : servers.set(JSON.stringify({ offview: desired }));
}

export function agentMatches(name, text, launch) {
  try { return text !== null && configureAgent(name, text, launch) === text; } catch { return false; }
}

export function undoAgent(name, current, original, launch) {
  const changed = () => { throw new Error('Offview entry changed or missing. Refusing to overwrite it.'); };
  if (name === 'codex') {
    const installed = configureAgent(name, original, launch);
    if (current === installed) return original;
    const sections = codexConfig(current ?? '');
    const expected = codexConfig(installed);
    const prior = codexConfig(original ?? '');
    const edits = {};
    for (const key of Object.keys(expected)) {
      const normalize = s => s?.raw.replaceAll('\r\n', '\n').trimEnd();
      if (normalize(sections[key]) !== normalize(expected[key])) changed();
      edits[key] = prior[key]?.raw;
    }
    const result = editCodex(current, sections, edits);
    return original === null && !result.trim() ? null : result;
  }
  if (!agentMatches(name, current, launch)) changed();
  if (name === 'aside' || current === configureAgent(name, original, launch)) return original;
  const { servers, entry } = jsonConfig(current);
  const prior = original === null ? null : jsonConfig(original);
  if (entry.only && !prior?.entry) return original === null && servers.only ? null : servers.set(undefined);
  return entry.set(prior?.entry?.raw);
}
