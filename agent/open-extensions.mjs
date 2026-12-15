import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { powershellPath } from './winacl.mjs';

const windowsPage = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class OffviewWindow {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint msg, int key, int flags);
}
'@
$element = [Windows.Automation.AutomationElement]
$condition = [Windows.Automation.PropertyCondition]::new($element::ClassNameProperty, 'OmniboxViewViews')
for ($i = 0; $i -lt 35; $i++) {
  Start-Sleep -Milliseconds 150
  $handle = [OffviewWindow]::GetForegroundWindow()
  if (!$handle.ToInt64()) { continue }
  $window = $element::FromHandle($handle)
  if (!$window.Current.Name.Contains($env:OFFVIEW_GUIDE)) { continue }
  if ((Get-Process -Id $window.Current.ProcessId).Path -ne $env:OFFVIEW_BROWSER) { continue }
  $address = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
  if (!$address) { continue }
  $pattern = $address.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
  if (!$pattern.Current.Value.Contains($env:OFFVIEW_GUIDE)) { continue }
  $address.SetFocus()
  $pattern.SetValue($env:OFFVIEW_PAGE)
  if ($handle -ne [OffviewWindow]::GetForegroundWindow() -or !$address.Current.HasKeyboardFocus -or
      !$window.Current.Name.Contains($env:OFFVIEW_GUIDE) -or $pattern.Current.Value -ne $env:OFFVIEW_PAGE) { exit 1 }
  [void][OffviewWindow]::PostMessage($handle, 256, 13, 1)
  [void][OffviewWindow]::PostMessage($handle, 257, 13, -1073741823)
  exit 0
}
exit 1`;

export async function openExtensions(browser, guide, log) {
  const { exe, name, page } = browser;
  const fallback = () => log(`If ${name} did not open Extensions, paste ${page} in its address bar.`);
  if (!exe) return fallback();
  try {
    if (process.platform === 'darwin') {
      execFileSync('/usr/bin/osascript', ['-e', `tell application "${name}"
        activate
        if (count of windows) = 0 then make new window
        make new tab at end of tabs of front window with properties {URL:"${page}"}
      end tell`], { timeout: 10000, stdio: 'ignore' });
    } else {
      await new Promise((resolve, reject) => {
        const child = spawn(exe, ['--new-window', pathToFileURL(guide).href], { detached: true, stdio: 'ignore' });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
      });
      if (process.platform === 'win32') {
        execFileSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', windowsPage], {
          env: { ...process.env, OFFVIEW_BROWSER: exe, OFFVIEW_GUIDE: guide.split('\\').pop(), OFFVIEW_PAGE: page },
          timeout: 15000, windowsHide: true, stdio: 'ignore',
        });
      }
    }
  } catch {}
  fallback();
}
