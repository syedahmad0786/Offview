import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

test('Codex: TOML scalar forms, escaped keys and nested tables survive install and edited undo', () => {
  const values = String.raw`when = 1979-05-27 07:32:00.999-07:00
numbers = [0xCA_FE, 0o775, 0b1101, +inf, -inf, nan, -nan]
text = "\U0001F680"
[[tools.config]]
created = 2026-12-17
[tools.config.env]
today = 07:32:01
`;
  const server = String.raw`["mcp_servers"."\U0000006fffview"]
command = 'old'
`;
  const middle = '# separate server\n[mcp_servers.other]\nargs = ["\\U0001f31e"]\n';
  const child = `[mcp_servers.'offview'.env]\nX = 'previous'\n`;
  for (const client of [win, launch]) {
    const crlf = s => s.replaceAll('\n', '\r\n');
    const original = '\uFEFF' + crlf(values + server + middle + child);
    const installed = configureAgent('codex', original, client);
    assert.ok(installed.startsWith('\uFEFF' + crlf(values)));
    assert.ok(installed.includes(crlf(middle)));
    assert.ok(agentMatches('codex', installed, client));
    const edited = installed.replace('0o775', '0o776') + '# untouched\r\n';
    assert.equal(undoAgent('codex', edited, original, client), original.replace('0o775', '0o776') + '# untouched\r\n');
    const first = configureAgent('codex', null, client);
    assert.equal(undoAgent('codex', values + first, null, client), values);
  }
});

test('Codex: an added nested table survives undo without removing its contents', () => {
  const child = '[mcp_servers.offview.env]\nX = "new"\n';
  const installed = configureAgent('codex', null, win);
  assert.equal(undoAgent('codex', installed + child, null, win), child);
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
  assert.equal(createHash('sha256').update(skill).digest('hex'), 'b605d872b62bd15cf2f3677bee844ff951891773f94ae636cf1a547d726d17cf',
    'the Aside instructions change only together with a live Aside run of the new text');
  assert.doesNotMatch(fs.readFileSync(new URL('../agent/install-agents.mjs', import.meta.url), 'utf8'), /docs\//);
  const [, name, description] = skill.match(/^---\nname: "([^"]+)"\ndescription: "(.*)"\n---\n/);
  assert.equal(name, 'offview-record-this');
  for (const words of ['record this', 'offview this', 'use Offview', 'record with offview', 'off view', 'ofview', 'in any capitals', 'Not for a question about Offview', 'not to open, show or export a recording that exists already', 'a quote, a refusal']) assert.ok(description.includes(words), words);
  assert.ok(skill.length < 4000, 'a long text makes an agent slow and careless: ' + skill.length);
  assert.match(skill, /offviewPage \+ 'stop&export=none'/);
  assert.match(skill, /export=walkthrough&presentation=plain/);
  assert.match(skill, /presentation=guided/);
  assert.equal(undoAgent('aside', skill, 'previous version', launch), 'previous version');
});
