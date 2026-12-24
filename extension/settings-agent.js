// Settings > Agent control. The consent ({ enabled, allowRaw, allowLoosen, allowExport }) lives in a file only the extension can reach (agent/consent.js) and
// only the service worker writes it, on an 'agent.consent' message it accepts from this page alone: no agent
// command and no content script can turn agent control on, allow raw output or allow loosening. Shows the bridge
// state the worker keeps in chrome.storage.session (abxAgentBridge).
import { BRIDGE_KEY, SCREEN_ORIGIN_KEY, AGENT_DEFAULTS } from './agent/protocol.js';
import { esc, fmtBytes } from './core/format.js';

const $ = (id) => document.getElementById(id);
const windows = /^win(?:dows|32|64)$/i.test(navigator.userAgentData?.platform || navigator.platform);
const WINDOW_LABEL = 'Record real window video';
const WINDOW_HINT = 'Aside on Windows only. Records what you type without blur.';
const TAB_VIDEO_HINT = 'Save real video of the tabs an agent’s task works in, also in the background, never of your other tabs, and without blur.';
const WINDOW_WARNING = 'In Aside, personal recordings include the browser window. An Aside task asked to “Record this” also films the window it runs in. Other agent tasks record their tabs in the background unless they request window video. Everything visible in a recorded window, including what you type, is recorded and exported without automatic blur. Windows shows a capture border. This permission stays on until you turn it off here or in the panel; while it is on, the local bridge stays connected for the helper even with Agent control off, accepting no agent commands.<span id="window-video-cover">A window completely covered by other windows stops painting, so its video holds a frozen picture until part of it shows again. Studio marks those stretches “Window covered, picture frozen”. A window in view on another monitor is fine. To keep a covered window painting, add <code>--disable-features=CalculateNativeWinOcclusion</code> to the Aside shortcut’s Target and restart Aside.</span>';
const BRIDGE_TEXT = {
  off: 'Off.',
  connecting: 'Starting the command-line bridge…',
  connected: 'Connected. The offview command, the MCP server and the agent page work.',
  busy: 'Another browser or profile holds the bridge. The agent page in this browser still works.',
  not_installed: 'Not installed. The agent page still works. From source, run node agent/offview.mjs install and load the printed extension folder. For an offline package, follow its installation guide.',
  disconnected: 'The bridge stopped. Offview retries every minute.',
  error: 'The bridge could not start.',
};
const ago = (t) => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? s + ' s ago' : s < 3600 ? Math.round(s / 60) + ' min ago' : Math.round(s / 3600) + ' h ago'; };

// What the Aside switch covers, beside the switch: separate from the tabs a recording is started with.
export function asideScope(on) {
  return on ? 'Aside on: every recording you start from the panel also saves all active Aside tasks during it, with their commands and output, whichever tabs you choose. A task asked to “Record this” saves only itself and its subagents. Allowed until you turn it off here, with or without Agent control.'
    : null;
}

function sw(id, label, desc) {
  return '<div class="opt' + (desc ? ' top' : '') + '"><label class="txt" for="' + id + '"><b>' + label + '</b>' + (desc ? '<span>' + desc + '</span>' : '') + '</label>' +
    '<span class="switch"><input type="checkbox" role="switch" id="' + id + '"><span class="track"></span></span></div>';
}

async function render() {
  const [c, r, helper, seen] = await Promise.all([
    chrome.runtime.sendMessage({ cmd: 'agent.consent' }).catch(() => null),
    chrome.storage.session.get(BRIDGE_KEY),
    chrome.runtime.sendMessage({ cmd: 'screen.native' }).catch(() => null),
    chrome.storage.local.get(SCREEN_ORIGIN_KEY).catch(() => ({})),
  ]);
  const a = Object.assign({}, AGENT_DEFAULTS, c && !c.error ? c : {});
  const b = r[BRIDGE_KEY] || {};
  $('agent-on').checked = !!a.enabled;
  $('aside-chat').checked = a.asideChat === true;
  $('aside-scope').textContent = asideScope(a.asideChat === true) || '';
  $('aside-scope').hidden = a.asideChat !== true;
  for (const kind of ['claude', 'codex']) {
    $(kind + '-chat').checked = a[kind + 'Chat'] === true;
    $(kind + '-chat').disabled = !a.enabled;
  }
  const video = $('window-video');
  // Only where the helper found Aside started its bridge: now, or (with Agent control off) when it last ran.
  const supported = helper?.available === true || (windows && !a.enabled && (!b.state || b.state === 'off') && seen?.[SCREEN_ORIGIN_KEY] === 'aside');
  video.dataset.revokeOnly = String(!supported);
  video.checked = a.windowVideo === true;
  video.disabled = !supported && !video.checked;
  video.closest('.opt').classList.toggle('hidden', video.disabled);
  $('window-video-warning').innerHTML = supported ? WINDOW_WARNING
    : 'Window video needs Aside on Windows with the Offview helper. You can turn off the saved permission here. For personal recordings, choose “Share for personal recordings” in the panel.';
  $('tab-video').checked = a.tabVideo === true;
  $('agent-raw').checked = !!a.allowRaw;
  $('agent-raw').disabled = !a.enabled;
  $('agent-loosen').checked = !!a.allowLoosen;
  $('agent-loosen').disabled = !a.enabled;
  $('agent-export').checked = !!a.enabled && a.allowExport !== false;
  $('agent-export').disabled = !a.enabled;
  for (const [id, key] of [['agent-frames', 'allowFrames'], ['agent-edit', 'allowEdit']]) {
    $(id).checked = !!a.enabled && a[key] !== false;
    $(id).disabled = !a.enabled;
  }
  for (const [id, key] of [['agent-auto-video', 'autoExportVideo'], ['agent-auto-sop', 'autoExportSop']]) {
    $(id).checked = !!a.enabled && a[key] === true;
    $(id).disabled = !a.enabled || a.allowExport === false;
  }
  const idle = $('agent-auto-stop');
  if (document.activeElement !== idle) idle.value = a.enabled && a.autoStopMinutes > 0 ? String(a.autoStopMinutes) : '';
  idle.disabled = !a.enabled;
  const st = a.enabled ? (b.state || 'connecting') : 'off';
  const last = b.last && b.last.at ? 'Last command: <span class="mono">' + esc(b.last.cmd) + '</span>' + (b.last.agent ? ' from ' + esc(b.last.agent) : '') + ' via ' + esc(b.last.via === 'native' ? 'the bridge' : 'the agent page') + ', ' + ago(b.last.at) + (b.last.ok ? '' : ' (' + esc(b.last.code || 'error') + ')') + '.' : '';
  $('agent-bridge').innerHTML = '<b>Bridge:</b> ' + esc(BRIDGE_TEXT[st] || st) + (a.enabled && b.error && st !== 'connected' ? ' <span class="mono">' + esc(b.error) + '</span>' : '') + (last ? '<br>' + last : '');
  renderBackup(b);
}

// "Back up finished recordings to a folder" (safe/backup.js): written only by the worker, on a message from this page.
async function renderBackup(b) {
  const s = await chrome.runtime.sendMessage({ cmd: 'backup.status' }).catch(() => null);
  if (!s || s.error) return;
  $('backup-on').checked = !!s.enabled;
  const waiting = s.owedPuts + s.owedRemoves;
  const line = b.state === 'not_installed' ? 'Backups need the local bridge. Follow the installation instructions above.'
    : !s.connected ? 'The backup needs the bridge connected: turn on Agent control above.' + (s.enabled && waiting ? ' ' + waiting + ' change' + (waiting === 1 ? '' : 's') + ' will be copied when it connects.' : '')
    : s.enabled ? 'Backed up: ' + s.recordings + ' recording' + (s.recordings === 1 ? '' : 's') + ', ' + esc(fmtBytes(s.bytes || 0)) + '.' + (s.error ? ' Last error: <span class="mono">' + esc(s.error) + '</span>' : '')
    : 'Off. Nothing is copied.';
  $('backup-state').innerHTML = (s.dir ? 'Folder: <span class="mono">' + esc(s.dir) + '</span><br>' : '') + line;
}

export function installAgentSettings(hideCode) {
  const sec = $('agent');
  if (!sec) return;
  const id = chrome.runtime.id;
  sec.innerHTML = '<h2 id="h-agent">Agent control</h2>' +
    '<div class="st-card">' +
      sw('agent-on', 'Allow agents to control Offview', 'Agents can start recordings and read redacted step logs. <span id="agent-bridge" role="status"></span>') +
      '<div class="st-block" role="group" aria-labelledby="task-label"><div class="txt"><b id="task-label">Record agent tasks</b>' +
        '<span id="task-scope">Reports include chats, commands and output. Claude Code and Codex also record code changes with nearby lines. Hide code keeps changes out of view until you show them in Studio.</span></div>' +
        '<div class="st-clients">' + sw('aside-chat', 'Aside') + sw('claude-chat', 'Claude Code') + sw('codex-chat', 'Codex') + hideCode + '</div>' +
        '<p class="st-scope" id="aside-scope" role="status"></p></div>' +
      sw('window-video', WINDOW_LABEL, WINDOW_HINT + '<span id="window-video-warning"></span>') +
    '</div>' +
    '<details class="st-advanced"><summary>Advanced<span class="sr-only"> agent control settings</span></summary><div class="st-more-body">' +
    '<p class="st-intro">Let AI agents on this computer control Offview without you clicking: Claude Code, Codex or scripts through the <span class="mono">offview</span> command, and agents that drive this browser through the agent page. Off by default.</p>' +
    '<div class="st-card">' +
      '<div class="st-block"><div class="txt"><b>Task recordings</b><span>Trace and the guide show recorded sites, searches, file names, tools and skills. Hidden reasoning and checklists stay in Studio. Aside panel recordings include all active tasks. A linked task includes its own opening request through its reply up to 3 minutes after Stop. Requires the local bridge and Node 22.13 or later.</span></div></div>' +
      '<div class="st-block"><div class="txt"><b>What agents can do and see</b><span id="agent-on-desc">Agents can start and stop recordings (the icon shows "AI" while an agent\'s recording runs), add markers, read recordings\' step logs and guides, open Studio, delete recordings and make the settings on this page stricter (never this section). They see emails, numbers and names as placeholders when detected. Only programs running as you on this computer can connect, and every command is written to the diagnostics log.</span></div></div>' +
      sw('tab-video', 'Film agent tabs', TAB_VIDEO_HINT) +
      sw('agent-export', 'Agents can export', 'Agents can save a guide, session JSON with all page text masked, or a protected video. Plain shows pages only. Guided adds explanations. The CLI and MCP can also save offline HTML with readable page text after redaction. The agent page never offers unredacted output. An agent\'s Offview Cloud render of an original uploads nothing until you approve that exact upload in an Offview tab.') +
      sw('agent-frames', 'Agents can view frames', 'Agents can ask for pictures and contact sheets of a recording they made or one you shared with them. Offview draws them with sensitive text covered and inputs and images left out. Frames an agent views are sent to that agent\'s model provider.') +
      sw('agent-edit', 'Agents can edit', 'Agents can save an edit list (cuts, order, captions, zoom, blur boxes) for a recording they made or one you shared with them. The recording itself never changes; Studio lists every edit and you can remove it.') +
      '<div class="st-block" role="group" aria-labelledby="agent-auto-h"><div class="txt"><b id="agent-auto-h">When an agent\'s recording stops, export automatically</b>' +
        '<span>Off unless you choose. Agents can still ask for an export, and every recording has Export video and Copy SOP in the Library.</span></div>' +
        sw('agent-auto-video', 'Video', 'Render a protected video of the recording.') +
        sw('agent-auto-sop', 'SOP', 'Save the step-by-step guide, redacted.') + '</div>' +
      '<div class="st-block"><label class="txt" for="agent-auto-stop"><b>Stop an agent\'s recording after this many minutes without activity</b>' +
        '<span>1 to 240 minutes. Leave empty to keep recording until the agent stops it.</span></label>' +
        '<input class="input" id="agent-auto-stop" type="number" inputmode="numeric" min="1" max="240" step="1" placeholder="Off" aria-describedby="agent-auto-stop-err">' +
        '<div class="st-err hidden" id="agent-auto-stop-err" role="alert">Enter a whole number from 1 to 240, or leave it empty.</div></div>' +
      sw('agent-raw', 'Let agents read unredacted recordings', 'Raw output contains everything the pages showed, including email bodies and client data. Agents also have to ask for it explicitly. Keep this off unless you need it.') +
      sw('agent-loosen', 'Let agents loosen privacy settings', 'Without this, agents can only make privacy stricter: add excluded, strict or private sites, turn Strict or blur on, keep recordings for less time. With it, they can also remove those and turn detection off. Keep this off unless you need it.') +
      '<div class="st-block"><p>From the source folder, run <span class="mono">node agent/offview.mjs install</span>. If you received an offline package, follow its guide instead. Load the printed extension folder. To uninstall, export recordings first, turn off Agent control, close the clients and browser, then run the printed Undo command. This extension’s ID is <span class="mono">' + esc(id) + '</span>. ' +
      '<a href="agent.html">Open the agent page</a> · the full guide is <span class="mono">docs/AGENT-CONTROL.md</span>.</p></div>' +
    '</div>' +
    '<div class="st-card">' +
      sw('backup-on', 'Back up finished recordings to a folder', 'Keeps a second copy of each finished recording in a folder on this computer, so it survives the browser losing its data. It uses about as much extra disk space as the recordings themselves. Deleting a recording deletes its copy too.') +
      '<div class="st-block"><p id="backup-state" role="status"></p></div>' +
    '</div></div></details>';
  $('agent-on').setAttribute('aria-describedby', 'agent-on-desc');
  $('window-video').disabled = true;
  $('window-video').closest('.opt').classList.add('hidden');
  $('window-video').setAttribute('aria-label', WINDOW_LABEL);
  $('window-video').setAttribute('aria-describedby', 'window-video-warning');
  for (const control of sec.querySelectorAll('.st-clients input')) control.setAttribute('aria-describedby', 'task-scope');
  const write = async (patch) => { await chrome.runtime.sendMessage({ cmd: 'agent.consent', set: patch }).catch(() => null); render(); };
  $('agent-on').addEventListener('change', (e) => write({ enabled: e.target.checked }));
  $('aside-chat').addEventListener('change', (e) => write({ asideChat: e.target.checked }));
  for (const kind of ['claude', 'codex']) $(kind + '-chat').addEventListener('change', e => write({ [kind + 'Chat']: e.target.checked }));
  $('tab-video').addEventListener('change', (e) => write({ tabVideo: e.target.checked }));
  $('window-video').addEventListener('change', (e) => {
    if (e.target.dataset.revokeOnly === 'true') e.target.disabled = true;
    write({ windowVideo: e.target.checked });
  });
  $('backup-on').addEventListener('change', async (e) => { await chrome.runtime.sendMessage({ cmd: 'backup.set', enabled: e.target.checked }).catch(() => null); render(); });
  $('agent-raw').addEventListener('change', (e) => write({ allowRaw: e.target.checked }));
  $('agent-loosen').addEventListener('change', (e) => write({ allowLoosen: e.target.checked }));
  $('agent-export').addEventListener('change', (e) => write({ allowExport: e.target.checked }));
  $('agent-frames').addEventListener('change', (e) => write({ allowFrames: e.target.checked }));
  $('agent-edit').addEventListener('change', (e) => write({ allowEdit: e.target.checked }));
  $('agent-auto-video').addEventListener('change', (e) => write({ autoExportVideo: e.target.checked }));
  $('agent-auto-sop').addEventListener('change', (e) => write({ autoExportSop: e.target.checked }));
  $('agent-auto-stop').addEventListener('change', (e) => {
    const raw = e.target.value.trim();
    const n = raw === '' ? 0 : Number(raw);
    const ok = Number.isInteger(n) && n >= 0 && n <= 240;
    $('agent-auto-stop-err').classList.toggle('hidden', ok);
    e.target.setAttribute('aria-invalid', String(!ok));
    if (ok) write({ autoStopMinutes: n });
  });
  chrome.storage.onChanged.addListener((ch, area) => { if ((area === 'session' && ch[BRIDGE_KEY]) || (area === 'local' && ch[SCREEN_ORIGIN_KEY])) render(); });
  render();
  setInterval(render, 15000);
}
