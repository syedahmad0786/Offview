import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { OLD_LAUNCHER } from './legacy.mjs';

export function windowsLaunchers(dir) {
  return {
    host: path.join(dir, 'offview-host.exe'),
    mcp: path.join(dir, 'offview-mcp.exe'),
    cli: path.join(dir, 'offview.exe'),
    capture: path.join(dir, 'offview-window.exe'),
    legacy: path.join(dir, OLD_LAUNCHER),
  };
}

const quotedLiteral = (s) => '"' + s.split('').map((unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0')).join('') + '"';
export const compilerPath = () => {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return ['Framework64', 'Framework'].map((f) => path.join(root, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((f) => fs.existsSync(f));
};

export function installWindowsLaunchers({ dir, launchers, node, host, mcp, cli, customDir, previous }) {
  const template = fs.readFileSync(new URL('./windows-launcher.cs', import.meta.url), 'utf8');
  const config = Object.entries({ NodePath: node, HostScript: host, McpScript: mcp, CliScript: cli, AgentDirectory: customDir ? dir : '' });
  const source = template + '\ninternal static partial class Launcher {\n' +
    config.map(([name, value]) => '    private const string ' + name + ' = ' + quotedLiteral(value) + ';').join('\n') + '\n}\n';
  const fingerprint = createHash('sha256').update(source).digest('hex');
  const executables = [launchers.host, launchers.mcp, launchers.cli];
  if (previous === fingerprint && executables.every((file) => fs.existsSync(file))) return fingerprint;

  const compiler = compilerPath();
  if (!compiler) throw new Error('The Windows .NET Framework 4.x C# compiler is required to install the Offview launchers.');
  const staging = fs.mkdtempSync(path.join(dir, 'launcher-'));
  try {
    const input = path.join(staging, 'Launcher.cs');
    const compiled = path.join(staging, 'Launcher.exe');
    fs.writeFileSync(input, source);
    execFileSync(compiler, ['/noconfig', '/nologo', '/target:winexe', '/platform:anycpu',
      '/reference:' + path.join(path.dirname(compiler), 'System.dll'), '/out:' + compiled, input],
      { windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    for (const target of executables) {
      const next = path.join(staging, path.basename(target));
      fs.copyFileSync(compiled, next);
      try { fs.renameSync(next, target); }
      catch (error) {
        if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
          throw new Error('Cannot update ' + target + '. Disconnect Offview Agent control and stop any Offview MCP/CLI processes, then rerun install.');
        }
        throw error;
      }
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return fingerprint;
}
