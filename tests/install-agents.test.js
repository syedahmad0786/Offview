import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AGENTS, agentFile, agentMatches, configureAgent, undoAgent } from '../agent/install-agents.mjs';

const launch = { command: '/usr/bin/node', args: ['/Tools & More/mcp.mjs'], env: { OFFVIEW_AGENT_DIR: '/My bridge' } };
const win = { command: String.raw`C:\Users\O'Brien\App Data\offview-mcp.exe`, args: [] };

test('only user-scoped files, honoring per-agent and Aside account overrides', () => {
  const home = path.resolve('example home');
  const config = { home, env: {} };
  assert.deepEqual(AGENTS, ['claude', 'codex', 'cursor', 'aside']);
  assert.equal(agentFile('claude', config), path.join(home, '.claude.json'));
  assert.equal(agentFile('codex', config), path.join(home, '.codex', 'config.toml'));
  assert.equal(agentFile('cursor', config), path.join(home, '.cursor', 'mcp.json'));
  assert.equal(agentFile('aside', config), path.join(home, '.aside', 'u', '0', 'skills', 'user', 'offview-record-this', 'SKILL.md'));
  const env = { CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex') };
  assert.equal(agentFile('claude', { home, env }), path.join(env.CLAUDE_CONFIG_DIR, '.claude.json'));
  assert.equal(agentFile('codex', { home, env }), path.join(env.CODEX_HOME, 'config.toml'));
  assert.equal(agentFile('aside', { accountRoot: 'D:\\Aside\\u\\2' }), 'D:\\Aside\\u\\2\\skills\\user\\offview-record-this\\SKILL.md');
  assert.throws(() => agentFile('unknown'));
  assert.throws(() => configureAgent('unknown', null, launch));
});

test('only the requested command, arguments and environment are serialized', () => {
  for (const name of ['claude', 'codex', 'cursor']) {
    const installed = configureAgent(name, null, { ...launch, other: 'unrelated' });
    assert.ok(!installed.includes('unrelated'));
    assert.equal(agentMatches(name, installed, win), false);
    for (const bad of [{ command: 'not-absolute' }, { args: [null] }, { env: { secret: 1 } }]) {
      assert.throws(() => configureAgent(name, null, { ...launch, ...bad }), e => !e.message.includes('secret'));
    }
  }
});

for (const name of AGENTS) {
  test(`${name}: install twice is a byte-stable no-op; edits to our entry prevent removal`, () => {
    const installed = configureAgent(name, null, win);
    assert.equal(configureAgent(name, installed, win), installed);
    assert.equal(agentMatches(name, installed, win), true);
    assert.equal(agentMatches(name, null, win), false);
    assert.equal(undoAgent(name, installed, null, win), null);
    const changed = installed.replace(name === 'aside' ? 'record this' : 'offview-mcp.exe', 'owner-edit');
    assert.notEqual(changed, installed);
    assert.equal(agentMatches(name, changed, win), false);
    assert.throws(() => undoAgent(name, changed, null, win), /changed/i);
  });
}

for (const name of ['claude', 'cursor']) {
  test(`${name}: preserve project config, other servers, raw numbers and changed preferences`, () => {
    const other = '"project": { "mcpServers": {"offview": {"url": "keep"}}, "id": 9007199254740993 }';
    const original = `{\r\n\t${other},\r\n\t"mcpServers": {"a":{"args":["}",":",",","\\""]},"b":{}}\r\n}`;
    const installed = configureAgent(name, original, launch);
    const data = JSON.parse(installed);
    assert.deepEqual(data.mcpServers.offview, name === 'cursor' ? { type: 'stdio', ...launch } : launch);
    assert.ok(installed.includes(other));
    assert.deepEqual(Object.keys(data.mcpServers), ['a', 'b', 'offview']);
    const current = installed.replace('"keep"', '"edited"');
    assert.ok(agentMatches(name, current, launch));
    assert.equal(undoAgent(name, current, original, launch), original.replace('"keep"', '"edited"'));
  });

  test(`${name}: restore the original Offview value, not the whole backup`, () => {
    const previous = '{"args" : [ "prior" ], "command":"old" }';
    const original = `{"mcpServers":{"off\\u0076iew":${previous},"other":{}},"usage":1}`;
    const current = configureAgent(name, original, launch).replace('"usage":1', '"usage":2');
    assert.equal(undoAgent(name, current, original, launch), original.replace('"usage":1', '"usage":2'));
    const rewritten = JSON.stringify({ ...JSON.parse(current), prefs: { theme: 'light' } }, null, 4);
    assert.ok(agentMatches(name, rewritten, launch));
    assert.equal(JSON.parse(undoAgent(name, rewritten, original, launch)).prefs.theme, 'light');
  });

  test(`${name}: if we created the file, later servers or preferences still survive uninstall`, () => {
    const data = JSON.parse(configureAgent(name, null, win));
    data.pref = 'new';
    assert.deepEqual(JSON.parse(undoAgent(name, JSON.stringify(data), null, win)), { pref: 'new' });
    data.mcpServers.new = { command: 'another' };
    assert.deepEqual(JSON.parse(undoAgent(name, JSON.stringify(data), null, win)), { pref: 'new', mcpServers: { new: { command: 'another' } } });
    data.mcpServers.offview.disabled = true;
    assert.throws(() => undoAgent(name, JSON.stringify(data), null, win), /changed/i);
  });

  test(`${name}: distinguish an absent server map from a pre-existing empty one`, () => {
    for (const original of ['\uFEFF{\n  "theme": "day"\n}\n', '{"mcpServers":{},"theme":"day"}']) {
      const current = configureAgent(name, original, win).replace('day', 'night');
      assert.equal(undoAgent(name, current, original, win), original.replace('day', 'night'));
    }
  });

  test(`${name}: refuse malformed, ambiguous or non-object files without quoting input`, () => {
    for (const text of ['', '[]', 'null', '{"key": secret}', '{"mcpServers":[]}', '{"mcpServers":null}', '{"mcpServers":{"offview":false}}',
      '{"mcpServers":{},"mcpServers":{}}', '{"mcpServers":{"offview":{},"off\\u0076iew":{}}}',
      '{"mcpServers":{"offview":{"command":"prior","command":"other"}}}', '{"mcpServers":{"offview":{"env":{"X":"one","X":"two"}}}}']) {
      assert.throws(() => configureAgent(name, text, launch), e => /JSON/.test(e.message) && !e.message.includes('secret'));
      assert.equal(agentMatches(name, text, launch), false);
    }
  });
}

test('Codex: append valid TOML without changing other servers, array tables, projects or CRLFs', () => {
  const original = `developer_instructions = """
[mcp_servers.offview]
"""
# [mcp_servers.offview]
[projects.'C:\\my.project']
trust_level = "trusted"
[[skills.config]]
path = 'docs'
[mcp_servers.another]
args = [
  "# ]", # [mcp_servers.offview]
  "other",
]
`.replaceAll('\n', '\r\n');
  const installed = configureAgent('codex', original, win);
  assert.ok(installed.startsWith(original));
  assert.ok(installed.includes(`[mcp_servers.offview]\r\ncommand = "C:\\\\Users\\\\O'Brien\\\\App Data\\\\offview-mcp.exe"\r\nargs = []`));
  const extra = '# added\r\n[features]\r\nsomething = true\r\n';
  assert.ok(agentMatches('codex', installed + extra, win));
  assert.equal(undoAgent('codex', installed + extra, original, win), original + extra);
  const first = configureAgent('codex', null, win);
  assert.equal(undoAgent('codex', first + extra, null, win), extra);
});

test('Codex: restore a previous section verbatim while keeping later edits and comments', () => {
  const old = `[mcp_servers.offview] # previous\ncommand = 'old'\nargs = ["prior"]\n`;
  const before = 'model = "test"\n\n';
  const after = '\n# user notes\n[mcp_servers.other]\ncommand = "preserve"\n';
  const installed = configureAgent('codex', before + old + after, launch);
  assert.ok(installed.includes('args = ["/Tools & More/mcp.mjs"]'));
  assert.ok(installed.includes('"OFFVIEW_AGENT_DIR" = "/My bridge"'));
  const current = installed.replace('preserve', 'changed');
  assert.equal(undoAgent('codex', current, before + old + after, launch), before + old + after.replace('preserve', 'changed'));
  const disabled = installed.replace('command =', 'enabled = false\ncommand =');
  assert.throws(() => undoAgent('codex', disabled, null, launch), /changed/i);
});

test('Codex: refuse malformed or conflicting representations instead of appending a duplicate', () => {
  for (const text of ['bad secret', 'model = "secret', 'args = [', '[mcp_servers.offview', '[[mcp_servers.offview]]', 'x = "\x01secret"',
    'developer_instructions = """secret\n[mcp_servers.offview]', '["secret\tkey"] = "no"',
    'mcp_servers = { offview = {} }', '"mcp_servers".offview.command = "secret"', '[mcp_servers]\noffview = {}',
    `[mcp_servers.'offview'.env]\nX = "secret"`, '[mcp_servers.offview]\n[ "mcp_servers" . "offview" ]']) {
    assert.throws(() => configureAgent('codex', text, launch), e => /TOML/.test(e.message) && !e.message.includes('secret'));
    assert.equal(agentMatches('codex', text, launch), false);
  }
});

test('Aside: gated user skill uses the complete shipped task instructions, not MCP launch settings', () => {
  const skill = configureAgent('aside', null, launch);
  assert.equal(configureAgent('aside', null, null), skill);
  const docs = fs.readFileSync(new URL('../docs/AGENT-CONTROL.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const prompt = docs.split('For an Aside task, copy this')[1].split('```')[1].trim();
  assert.match(skill, /^---\nname: "offview-record-this"\ndescription: .*Use only when .*record this/);
  assert.ok(skill.includes('do not start a recording'));
  assert.match(skill, /cmd=stop&key=KEY&agent=aside&export=walkthrough&presentation=plain/);
  assert.match(skill, /cmd=direct&key=KEY&agent=aside&presentation=plain/);
  assert.match(skill, /presentation=guided/);
  assert.match(skill, /cmd=open&key=KEY&start=true&screen=window&workspace=true/);
  assert.match(skill, /cmd=start&scope=tabs&tabIds=ID&key=KEY&screen=window&workspace=true/);
  assert.match(skill, /pages-only request, use screen=off/);
  assert.match(skill, /command and work tabs inactive/);
  assert.match(skill, /screen=window/);
  assert.match(skill, /windowCapture\.frames/);
  assert.ok(skill.endsWith(prompt + '\n'));
  assert.equal(undoAgent('aside', skill, 'previous version', launch), 'previous version');
});
