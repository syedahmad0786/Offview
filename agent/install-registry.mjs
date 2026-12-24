import { execFileSync } from 'node:child_process';
import { powershellPath, registry } from './winacl.mjs';

// Windows Chrome keeps checksums of a profile's settings in the registry under the profile's name alone, whatever
// folder the profile is in. A name of our own keeps browsers Offview opens off the entries of the person's profiles.
export const PROFILE_NAME = 'Offview';

export function removeProfileEntries(run = registry) {
  for (const product of ['Google\\Chrome', 'Google\\Chrome for Testing', 'Chromium', 'Microsoft\\Edge']) {
    const key = `HKCU\\Software\\${product}\\PreferenceMACs\\${PROFILE_NAME}`;
    try { run(['query', key]); } catch { continue; }
    run(['delete', key, '/f']);
  }
}

function currentUserKey(key, action) {
  const script = `
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    $root = [Microsoft.Win32.Registry]::CurrentUser
    $path = $env:OFFVIEW_REG_KEY
    ${action}
  `;
  return execFileSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 15000, env: { ...process.env, OFFVIEW_REG_KEY: key.slice(5) },
  });
}

export function inspect(key) {
  const output = currentUserKey(key, `
    $missing = @()
    $value = $null
    while ($path -and -not ($k = $root.OpenSubKey($path))) {
      $missing += $path
      $path = $path.Substring(0, $path.LastIndexOf('\\'))
    }
    if ($missing.Count -eq 0 -and $k.GetValueNames() -contains '') {
      if ($k.GetValueKind('') -ne 'String') { throw 'Expected a REG_SZ native messaging registration.' }
      $value = $k.GetValue('')
    }
    ConvertTo-Json -Compress -InputObject @{ value = $value; missing = $missing }
  `);
  return JSON.parse(output.trim());
}

function set(key, value, missing) {
  if (value !== null) return registry(['add', key, '/ve', '/t', 'REG_SZ', '/d', value, '/f']);
  currentUserKey(key, `
    $hostKey = $root.OpenSubKey($path, $true)
    $hostKey.DeleteValue('')
    $hostKey.Dispose()
    for ($i = 0; $i -lt ${missing.length}; $i++) {
      $k = $root.OpenSubKey($path)
      $empty = $k.ValueCount -eq 0 -and $k.SubKeyCount -eq 0
      $k.Dispose()
      if (-not $empty) { break }
      $root.DeleteSubKey($path)
      $path = $path.Substring(0, $path.LastIndexOf('\\'))
    }
  `);
}

export function register(state, key, manifest, rollback) {
  const current = inspect(key);
  const existing = state.registry.find(r => r.key === key);
  if (!existing) state.registry.push({ key, ...current });
  if (current.value === manifest) return;
  if (existing && current.value !== null) throw new Error('Registration changed since install: ' + key);
  set(key, manifest);
  rollback.push(() => set(key, current.value, current.missing));
}

export function unregister(record, manifest, rollback) {
  const { key, value, missing } = record;
  const current = inspect(key);
  if (current.value === value) return;
  if (current.value !== manifest) throw new Error('Registration changed since install: ' + key);
  rollback.push(() => set(key, manifest));
  set(key, value, missing);
}
