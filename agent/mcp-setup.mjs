import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WIN } from './paths.mjs';
import { windowsLaunchers } from './windows-launcher.mjs';

export function mcpSetup(dir, node) {
  const command = IS_WIN ? windowsLaunchers(dir).mcp : node;
  const args = IS_WIN ? [] : [fileURLToPath(new URL('./mcp.mjs', import.meta.url))];
  const quote = s => '"' + (IS_WIN ? s.replace(/[`"$]/g, '`$&') : s.replace(/[\\`"$]/g, '\\$&')) + '"';
  const launch = [command, ...args].map(quote).join(' ');
  return { command, args, setup: {
    codex: 'codex mcp add offview -- ' + launch,
    claude: 'claude mcp add --scope user offview -- ' + launch,
  } };
}

export function installedSetup(dir) {
  try {
    const { node, host } = JSON.parse(fs.readFileSync(path.join(dir, 'install.json'), 'utf8'));
    if (!node || host !== fileURLToPath(new URL('./host.mjs', import.meta.url))) return null;
    const { command, setup } = mcpSetup(dir, node);
    if (/[\r\n]/.test(setup.codex) || (IS_WIN && !fs.existsSync(command))) return null;
    return setup;
  } catch { return null; }
}
