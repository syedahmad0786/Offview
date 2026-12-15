// The bridge's own window for the person's import of an Aside task's chat (agent/aside-import.mjs). It names the
// destination recording and lists the Aside tasks that wrote during it (times and message counts only); the person
// picks one and presses Import. Cancel is the default; nothing is chosen when the window is closed, cancelled or left
// for 60 seconds. It is an operating-system window opened by this process, outside the browser: the extension, the
// agent page, MCP and the SDK can ask for it (through the person's Studio or the CLI) but cannot answer it.
// What it does not protect against: a program or agent controlling this user's desktop can click it (TopMost and a
// modal window get attention, they do not authenticate). docs/CONVERSATION.md.
//
// Windows: Windows PowerShell (in System32) with a Windows Forms window; macOS: osascript "choose from list"; Linux:
// zenity. Each starts on Cancel or on an "Import nothing" row. Elsewhere there is no window and nothing is imported.
// Data reaches the helper only through environment variables or argv, never through a shell
// or a script string. The helper is killed at the deadline even if it hangs. No override: there is no switch that
// answers this window; tests pass their own dialog function to createAsideImporter.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const DIALOG_MS = 60000;
// control characters, zero-width and bidirectional formatting: a recording name cannot pose as instructions
const UNSAFE = /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF]/g;
export function cleanLabel(s, max = 60) {
  const t = String(s ?? '').replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
}

const WIN_SCRIPT = [
  'try {',
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  '$f = New-Object System.Windows.Forms.Form',
  '$f.Text = $env:OFFVIEW_DIALOG_TITLE; $f.TopMost = $true; $f.StartPosition = "CenterScreen"; $f.FormBorderStyle = "FixedDialog"; $f.MaximizeBox = $false; $f.MinimizeBox = $false',
  '$f.ClientSize = New-Object System.Drawing.Size(540, 350)',
  '$l = New-Object System.Windows.Forms.Label; $l.Text = $env:OFFVIEW_DIALOG_TEXT; $l.SetBounds(12, 10, 516, 150)',
  '$lb = New-Object System.Windows.Forms.ListBox; $lb.SetBounds(12, 166, 516, 136)',
  'foreach ($c in ($env:OFFVIEW_DIALOG_CHOICES -split "\n")) { if ($c) { [void]$lb.Items.Add($c) } }',
  '$ok = New-Object System.Windows.Forms.Button; $ok.Text = "Import"; $ok.SetBounds(352, 312, 84, 28); $ok.Enabled = $false; $ok.DialogResult = "OK"',
  '$no = New-Object System.Windows.Forms.Button; $no.Text = "Cancel"; $no.SetBounds(444, 312, 84, 28); $no.DialogResult = "Cancel"',
  '$lb.add_SelectedIndexChanged({ $ok.Enabled = ($lb.SelectedIndex -ge 0) })',
  '$f.CancelButton = $no; $f.Controls.AddRange(@($l, $lb, $ok, $no)); $f.ActiveControl = $no',
  '$t = New-Object System.Windows.Forms.Timer; $t.Interval = [int]$env:OFFVIEW_DIALOG_TIMEOUT_MS',
  '$t.add_Tick({ $t.Stop(); $f.Tag = "timeout"; $f.Close() }); $t.Start()',
  '$r = $f.ShowDialog()',
  'if ($f.Tag -eq "timeout") { "timeout" } elseif ($r -eq "OK" -and $lb.SelectedIndex -ge 0) { "choice " + $lb.SelectedIndex } else { "cancel" }',
  '} catch { "error" }',
].join('\n');

const MAC_SCRIPT = [
  'set c to paragraphs of (system attribute "OFFVIEW_DIALOG_CHOICES")',
  'set r to choose from list c with title (system attribute "OFFVIEW_DIALOG_TITLE") with prompt (system attribute "OFFVIEW_DIALOG_TEXT") default items {item 1 of c} OK button name "Import" cancel button name "Cancel" without multiple selections allowed',
  'if r is false then return "cancel"',
  'if (count of r) is 0 then return "cancel"',
  'return "pick " & (item 1 of r)',
].join('\n');

// zenity puts its cursor on the first row and Enter takes it, and macOS's list starts on its default item: that row is
// this one, so Enter or Import without a choice imports nothing (measured with zenity 4 under Xvfb)
const NOTHING = 'Import nothing';
const TRUSTED = ['/usr/bin', '/bin', '/usr/local/bin'];
// zenity's --text is Pango markup: the recording's name is shown as written, never as markup
const markup = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const findTool = (name, exists) => TRUSTED.map((d) => path.posix.join(d, name)).find((p) => exists(p)) || null;

// -> { bin, args, env, parse(stdout, code) -> index | 'cancel' | 'timeout' } or null when this platform has no window
export function dialogCommand({ title, text, choices, timeoutMs = DIALOG_MS }, { platform = process.platform, env = process.env, exists = fs.existsSync } = {}) {
  const labels = choices.map((c, i) => (i + 1) + '. ' + cleanLabel(c, 90));
  // the window closes itself a second before the host's deadline, which kills it if it did not
  const own = Math.max(1000, timeoutMs - 1000);
  const data = { OFFVIEW_DIALOG_TITLE: cleanLabel(title, 80), OFFVIEW_DIALOG_TEXT: String(text).split('\n').slice(0, 8).map((l) => cleanLabel(l, 200)).join('\n'), OFFVIEW_DIALOG_CHOICES: labels.join('\n'), OFFVIEW_DIALOG_TIMEOUT_MS: String(own) };
  const index = (s) => { const n = Number(s); return Number.isInteger(n) && n >= 0 && n < choices.length ? n : 'cancel'; };
  if (platform === 'win32') {
    const bin = path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (!exists(bin)) return null;
    return { bin, args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64')], env: { ...env, ...data },
      parse: (out, code) => { if (code !== 0) return 'error'; const s = out.trim().split(/\r?\n/).pop() || ''; return s === 'timeout' ? 'timeout' : s === 'cancel' ? 'cancel' : /^choice \d+$/.test(s) ? index(s.slice(7)) : 'error'; } };
  }
  if (platform === 'darwin') {
    const bin = '/usr/bin/osascript';
    if (!exists(bin)) return null;
    return { bin, args: ['-e', MAC_SCRIPT], env: { ...env, ...data, OFFVIEW_DIALOG_CHOICES: '0. ' + NOTHING + '\n' + data.OFFVIEW_DIALOG_CHOICES },
      parse: (out, code) => { if (code !== 0) return 'error'; const t = out.trim(), m = /^pick (\d+)\. /.exec(t); return m ? index(Number(m[1]) - 1) : t === 'cancel' ? 'cancel' : 'error'; } };
  }
  const zenity = findTool('zenity', exists);
  if (zenity) {
    const rows = ['0', NOTHING, ...labels.flatMap((l, i) => [String(i + 1), l])];
    return { bin: zenity, args: ['--list', '--title=' + data.OFFVIEW_DIALOG_TITLE, '--text=' + markup(data.OFFVIEW_DIALOG_TEXT), '--column=#', '--column=Aside task', '--hide-column=1', '--print-column=1',
      '--ok-label=Import', '--cancel-label=Cancel', '--width=560', '--height=380', '--timeout=' + Math.max(1, Math.floor(own / 1000)), '--', ...rows], env,
      parse: (out, code) => (code === 5 ? 'timeout' : code === 0 && /^\d+$/.test(out.trim()) ? index(Number(out.trim()) - 1) : code === 0 || code === 1 ? 'cancel' : 'error') };
  }
  return null;
}

// Shows the window and waits for the person. -> { choice: index } | { code: 'denied'|'expired'|'no_confirm', reason }
export function askPerson(spec, { platform, env, exists, spawnFn = spawn } = {}) {
  const timeoutMs = spec.timeoutMs || DIALOG_MS;
  const cmd = dialogCommand({ ...spec, timeoutMs }, { platform, env, exists });
  if (!cmd) return Promise.resolve({ code: 'no_confirm', reason: 'This computer has no way for the Offview bridge to show its confirmation window (on Linux it needs zenity). Nothing was imported.' });
  return new Promise((resolve) => {
    let out = '', done = false, timer = null;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let child;
    try { child = spawnFn(cmd.bin, cmd.args, { env: cmd.env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: false, shell: false }); } catch (e) {
      return finish({ code: 'no_confirm', reason: 'The confirmation window could not be opened. Nothing was imported.' });
    }
    // the deadline is the host's, whatever the helper does
    timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* gone */ } finish({ code: 'expired', reason: 'Nobody answered within ' + Math.round(timeoutMs / 1000) + ' seconds. Nothing was imported.' }); }, timeoutMs);
    child.stdout?.on('data', (c) => { if (out.length < 4096) out += c; });
    child.on('error', () => finish({ code: 'no_confirm', reason: 'The confirmation window could not be opened. Nothing was imported.' }));
    child.on('close', (code) => {
      const r = cmd.parse(out, code);
      if (r === 'timeout') finish({ code: 'expired', reason: 'Nobody answered within ' + Math.round(timeoutMs / 1000) + ' seconds. Nothing was imported.' });
      else if (r === 'cancel') finish({ code: 'denied', reason: 'The import was cancelled. Nothing was imported.' });
      else if (r === 'error') finish({ code: 'no_confirm', reason: 'The confirmation window could not be shown here (exit ' + code + '). Nothing was imported.' });
      else finish({ choice: r });
    });
  });
}
