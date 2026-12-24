#!/usr/bin/env node
// offview: command-line control of the Offview extension for agents (Claude Code, Codex, scripts).
// Prints JSON on stdout (the SOP prints Markdown). Exit codes: 0 ok, 1 command error, 2 usage error,
// 3 Offview not reachable. Run "offview help" for the commands, "offview help --advanced" for all of them.
import './check-node.mjs';
import { COMMANDS, BY_CLI, BY_NAME, checkValue, coerceArgs, coerceFlags, describeCommands, PROTOCOL } from '../extension/agent/protocol.js';
import { Offview, OffviewError, telemetryForcedOff } from './client.mjs';
import { doctor } from './doctor.mjs';
import { isMain, noScreen } from './paths.mjs';
import { readFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { preparePrivateFile, requireHandoffFile, writePrivateFile } from './files.mjs';
import { saveSkill } from './skill-file.mjs';
import { CLEAN_PROMPT, cleanExport } from './clean-export.mjs';
import { EIGHT_BY_NAME, HELP, commandHelp, explain, runCommand } from './commands.mjs';

const USAGE = [
  'Usage: offview [--agent NAME] [--session-key KEY] <command> [arguments]',
  '',
  'Recording',
  '  record "NAME"                       Start one named task. Then open your pages in new tabs and add them (add-tabs). No screen or auto-export.',
  '        [--workspace]                  Report partial coverage for a whole-workspace request. Does not enable screen capture.',
  '  coverage [ID] [--tabs ID,ID]         Verify page snapshots and report recordingAlert before continuing.',
  '  save ID                             Stop this task and confirm stored data without exporting.',
  '                                      These three commands require --session-key KEY or OFFVIEW_SESSION_KEY.',
  '  status                              Is this caller recording?',
  '  health [ID] [--check pages|delegated] [--tab-ids ID,ID]  Check saved activity. Tell the person about recordingAlert before continuing.',
  '  tabs                                Open tabs with ids (titles and URLs redacted).',
  '  start [--group ID | --window ID | --url PATTERN ... | --all] [--quality lite|balanced|full] [--strict] [--label TEXT]',
  '        [--follow PATTERN,PATTERN] [--autopilot \'{"idleMinutes":15,"maxMinutes":480,"exportVideo":true,"exportSop":true}\']',
  '        [--screen off|window|app]     No live screen by default. Only on request: window for an approved task window; app for app-only takeover. Check status for frames.',
  '                                      Only one Aside window and no other recording? --screen window films that whole window. Otherwise use offview tabs, then --screen window --window ID.',
  '                                      No scope: only tabs you open afterwards and add (add-tabs). A tab that is already open is never taken;',
  '                                      --group, --window, --url and --all take tabs opened after the start.',
  '  mark "agent: starting invoice task" [--id ID] [--tab-id ID]',
  '  takeover "Calculator" [--release]   Request app recording, not control. Only add --share if the person agreed to choose that window.',
  '  note "Checked the total" [--title TEXT] [--tab-id ID] [--id ID]   Agent-supplied narration (4000 chars).',
  '  say "Opening Gmail to find the March invoices" [--role agent|person] [--kind instruction|plan|action|result] [--at ISO]',
  '                                      One turn of the conversation with the person (call it on every turn).',
  '  chat-import [ID] --file TRANSCRIPT [--replace]   A whole transcript after the fact: JSON, JSON Lines (Claude Code),',
  '                                      ChatGPT export or "Speaker: text" lines. "-" reads standard input.',
  '  aside-import [ID]                    For a person: Offview opens its own window to pick an Aside task and import',
  '                                      its chat into the recording (default: latest). Nothing without your Import.',
  '  add-tabs [TAB_ID,TAB_ID] [--url PATTERN ...] [--share] [--id ID]   Add tabs you opened yourself after the start.',
  '  grant-tabs HANDLE [--tab-ids ID,ID] [--revoke]   Let the task with that handle (task-…, its status startedBy.handle) record this caller’s tabs too, or take it back.',
  '  stop [ID] [--open] [--export none|video,sop|walkthrough] [--presentation plain|guided] [--cut walkthrough|full] [--zoom false]',
  '                                      --open shows the recording in Studio. --export walkthrough: check walkthrough.status for done, then video, sop (report) and sidecar (timings).',
  '',
  'Recordings (omitted ID selects the caller’s own recording; video-status requires an explicit ID)',
  '  list [--limit N]',
  '  show [ID] [--no-steps] [--limit N]  Summary, tabs and step log as JSON.',
  '  sop [ID] [--out FILE]               Step-by-step guide as Markdown.',
  '  skill [ID]                          Save a redacted skill folder under Offview exports. Does not install it.',
  '  export [ID] --out FILE              Session file, every page text masked. --raw needs the person\'s setting.',
  '  handoff [ID] --out FILE.html        Offline HTML from a stopped recording. Always redacted; some page text',
  '                                      stays readable. No screen or app video.',
  '  keep ID [--off]',
  '  delete ID [--force]                 --force also deletes a recording marked Keep.',
  '  open [ID] [--t MS]                  Open Studio for the person.',
  '  video [ID] [--presentation plain|guided] [--cut walkthrough|full] [--zoom false]   Render a protected DOM video from a stopped recording.',
  '                                      --cut full: every recorded moment, start to end; walkthrough (default): waits',
  '                                      shortened. --zoom false: the whole page, no automatic zoom or pan.',
  '                                      Hidden Studio: returns a jobId at once; the render continues as a job.',
  '  video-status ID JOB_ID [--wait]     Poll once, or wait locally for the existing export (up to 60 minutes).',
  '',
  'Media (see docs/AGENT-MEDIA.md; pictures and videos are drawn by the protected renderer and saved in the Offview media folder)',
  '  timeline [ID] [--steps false] [--limit N] [--offset N] [--edit VERSION]   Lanes, scenes, steps, notes, gaps and saved edits as JSON.',
  '  frame [ID] --t MS[,MS...] [--lane N] [--width PX] [--edit VERSION]        Up to 4 pictures at those times.',
  '  sheet [ID] [--from MS] [--to MS] [--scene N] [--lane N] [--tiles N] [--cols N] [--edit VERSION]   One contact sheet.',
  '  edit-schema                         The edit list format, limits and an example.',
  '  edit-save [ID] --file EDIT.json [--label TEXT] [--dry-run]   Save an edit list as a new version (the recording never changes).',
  '  edit-list [ID]    edit-get [ID] --version N    edit-delete [ID] --version N',
  '  render [ID] [--edit VERSION] [--fps 15|30] [--sop false] [--wait]   MP4, sidecar JSON and SOP in the media folder. Starts a job.',
  '  render ID [ID ...] --owner          Approve once in Offview for local page MP4s with saved canvas. No window video. Waits for files.',
  '                                      video --owner is the same file export. Use exact IDs, without a session key.',
  '  video ID [ID ...] --clean --per-lane [--fps 15|30]   Approve once in Offview: one raw MP4 per page tab and window lane,',
  '                                      start to end at 1×, no overlays (page blur only; window lanes keep only X-box masks).',
  '                                      One ZIP with index.json in the export folder. Waits for files.',
  '  storyboard [ID] [--sheets N] [--from MS] [--to MS] [--cut walkthrough|full]   The recording as a story: beats, waits, conversation, the proposed cut and why.',
  '  direct [ID] [--file DIRECTION.json] [--presentation plain|guided] [--cut walkthrough|full] [--zoom false] [--render false] [--dry-run] [--wait]',
  '                                      For a browser task use --presentation plain with direct or stop --export walkthrough: protected pages, full length, 1×, report separate. Guided keeps the edit options.',
  '                                      The finished walkthrough in one call: the director\'s cut, or your direction, saved and rendered.',
  '  direction-schema                    The direction format, its rules and an example.',
  '  Studio Edit with AI: use --edit-handle HANDLE on storyboard, direction-schema and direct --file FILE --render false instead of a session key.',
  '  job JOB_ID [--wait]                 Status of a render job; --wait polls until it ends (up to 40 minutes).',
  '  cancel-job JOB_ID',
  '',
  'Settings and support',
  '  install [--help]                    Set up the extension, browser bridge and optional coding agents.',
  '  uninstall                           Undo the one-command install.',
  '  settings                            Show settings.',
  '  settings set KEY=VALUE ...          e.g. quality=lite strictPrivacy=true exclusions=bank.com,x.com',
  '  diagnostics [--out FILE]',
  '  File output refuses existing files unless --force is passed.',
  '  telemetry [status|on|off|show]      Off by default. Only Offview Settings > Usage data can turn sharing on.',
  '                                      show prints the last payloads sent, verbatim. DO_NOT_TRACK=1 or OFFVIEW_TELEMETRY=0 forces it off.',
  '  doctor                              Check the install, the bridge and the connection.',
  '  schema                              Every command with its JSON schema.',
  '  cloud setup [--render] [--pair|--no-pair] [--dry-run]',
  '                                      Create or update Offview Cloud on your own Cloudflare account, using',
  '                                      CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID from the environment only.',
  '                                      Storage only by default; --render adds the renderer (Workers Paid, Docker, Wrangler).',
  '  cloud pair [--replace]              Pair this computer with the Worker on that account (--replace: only a revoked pairing).',
  '  cloud invite                        Show a single-use pairing code for another computer (private terminal).',
  '  cloud teardown [--confirm CODE]     Show the plan and its code, then delete exactly that plan\'s Worker, renderer, videos and database.',
  '  cloud ... --dir DIR                 Any cloud command: use the bridge folder DIR (as with install --dir).',
  '  cloud list [PAGE]                   List private exports after pairing in Settings.',
  '  cloud upload FILE.mp4 [--confirm HASH]  Review locally, then upload the MP4 and numeric timings from FILE.json.',
  '  cloud link ID                       Five-minute MP4 and timing links for a cloud ID.',
  '  cloud get ID --out FILE [--timing]  Save to a new .mp4 or, with --timing, .json file.',
  '  cloud delete ID --confirm           Delete only the cloud copy.',
  '  cloud render ID [--mode walkthrough|full] [--fps 15|30] [--confirm HASH]',
  '                                      Review, then request approval in Offview to send the unblurred original',
  '                                      (included pages and typed text) to your Worker. Default walkthrough 15.',
  '  cloud render-status RENDER_ID       State, progress and finished cloud video IDs.',
  '  cloud render-cancel RENDER_ID --confirm  Cancel a cloud render.',
  '  call COMMAND [JSON]                 Send any command, e.g. call recording.get \'{"id":"latest","steps":false}\'',
  '',
  'Global: --agent NAME (default $OFFVIEW_AGENT or "cli"), --raw (unredacted, needs the person\'s setting), --timeout SECONDS',
  'Set --session-key KEY (or OFFVIEW_SESSION_KEY) to the same unique task key on every command.',
].join('\n');

const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

export function parse(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      let [k, v] = a.slice(2).split(/=(.*)/s, 2);
      k = camel(k);
      if (v === undefined) {
        const nx = argv[i + 1];
        const takesValue = !['all', 'strict', 'workspace', 'raw', 'open', 'off', 'force', 'noSteps', 'help', 'json', 'wait', 'share', 'dryRun', 'replace', 'owner', 'clean', 'perLane', 'attach', 'connect', 'show', 'foreground', 'keepOpen', 'withVideo', 'blurred', 'unblurred', 'list', 'cancel', 'advanced', 'agentBrowser'].includes(k) && !((k === 'window' || k === 'tab') && !(nx && /^\d+$/.test(nx)));
        if (takesValue && nx !== undefined && !nx.startsWith('--')) { v = nx; i++; } else v = '';
      }
      if (k === 'url' || k === 'urls') (flags.urls = flags.urls || []).push(...v.split(',').filter(Boolean));
      else flags[k] = v;
    } else pos.push(a);
  }
  return { flags, pos };
}

// CLI words -> { cmd, args, client }. Throws a usage Error.
export function toRequest(argv) {
  return fromParsed(parse(argv));
}

// The eight commands' words -> { name, args, client }: their own options here, the shared ones as before.
export function toCommand(argv) {
  const { flags, pos } = parse(argv);
  const name = pos[0];
  const command = EIGHT_BY_NAME.get(name);
  const own = {};
  for (const key of command.own) if (flags[key] !== undefined && key !== 'out') { own[key] = flags[key]; delete flags[key]; }
  if (name === 'start' && pos.length > 1) own.name = pos.splice(1).join(' ').trim();
  if (name === 'job' && pos.length > 1) own.jobId = pos.splice(1, 1)[0];
  if (name === 'studio' && pos.length > 1 && !/^s\d{1,16}$/.test(pos[1])) own.file = pos.splice(1, 1)[0];
  const shared = name === 'export' ? sharedExport(flags, pos) : fromParsed({ flags, pos: [name === 'studio' ? 'open' : name, ...pos.slice(1)] });
  return { name, client: shared.client, args: { ...shared.args, ...coerceFlags(command.properties, own) } };
}

function sharedExport(flags, pos) {
  if (pos.length > 2) throw new Error('Too many arguments for export');
  const client = clientOptions(flags, true);
  return { client, args: coerceArgs('recording.export', { ...flags, ...(pos[1] !== undefined && { id: pos[1] }), ...(client.out !== undefined && { out: client.out }) }) };
}

function clientOptions(flags, overwrite) {
  const client = { agent: flags.agent, out: flags.out, timeout: flags.timeout, dir: flags.dir };
  if (flags.sessionKey !== undefined) client.sessionKey = flags.sessionKey;
  for (const k of ['agent', 'sessionKey', 'out', 'timeout', 'dir']) delete flags[k];
  if (client.out && client.out !== '-' && overwrite) {
    client.overwrite = flags.force === '' || flags.force === 'true';
    delete flags.force;
  }
  return client;
}

function fromParsed({ flags, pos }) {
  const verb = pos.shift();
  if (flags.editHandle !== undefined && (!['storyboard', 'direct', 'direction-schema'].includes(verb) || flags.sessionKey !== undefined)) throw new Error('Use --edit-handle only with storyboard, direction-schema or direct, without --session-key.');
  const client = clientOptions(flags, verb !== 'delete');
  if (!verb || verb === 'help' || flags.help !== undefined) return { help: true };
  if (flags.clean !== undefined || flags.perLane !== undefined) {
    if (verb !== 'video' || flags.clean !== '' || flags.perLane !== '' || client.sessionKey !== undefined || client.out !== undefined ||
        Object.keys(flags).some(k => !['clean', 'perLane', 'owner', 'fps'].includes(k)) || (flags.owner !== undefined && flags.owner !== '') || !pos.length) {
      throw new Error('Use offview video ID [ID ...] --clean --per-lane [--fps 15|30] without a session key.');
    }
    const fps = flags.fps === undefined ? undefined : Number(flags.fps);
    if (fps !== undefined && fps !== 15 && fps !== 30) throw new Error('Use --fps 15 or --fps 30.');
    return { ownerIds: pos, clean: true, ...(fps !== undefined && { fps }), client };
  }
  if (flags.owner !== undefined) {
    if (!['render', 'video'].includes(verb) || client.sessionKey !== undefined || client.out !== undefined ||
        Object.entries(flags).some(([k, v]) => !['owner', 'wait'].includes(k) || v !== '') || !pos.length) {
      throw new Error('Use offview render ID [ID ...] --owner without a session key or edit options.');
    }
    return { ownerIds: pos, client };
  }
  if (['record', 'coverage', 'save'].includes(verb)) {
    const allowed = verb === 'record' ? ['tabs', 'strict', 'quality', 'workspace'] : verb === 'coverage' ? ['tabs'] : [];
    if (client.out !== undefined || Object.keys(flags).some(k => !allowed.includes(k))) throw new Error('Unsupported option for ' + verb + '. Run: offview help');
    if (pos.length > 1 || (verb !== 'coverage' && !pos[0]?.trim()) || (verb === 'save' && pos[0] === 'latest')) {
      throw new Error(verb === 'record' ? 'record needs one safe task name.' : verb + ' expects ' + (verb === 'save' ? 'the exact session ID.' : 'at most one session ID.'));
    }
    client.task = verb;
    if (flags.tabs !== undefined) { flags.tabIds = flags.tabs; delete flags.tabs; }
    if (verb === 'record') return { cmd: 'start', args: coerceArgs('start', {
      ...flags, name: pos[0].trim(), screen: 'off', autopilot: { exportVideo: false, exportSop: false },
    }), client };
    if (verb === 'save') return { cmd: 'stop', args: { id: pos[0], export: { video: false, sop: false } }, client };
    return { cmd: 'health', args: coerceArgs('health', { ...flags, check: 'pages', ...(pos[0] ? { id: pos[0] } : {}) }), client };
  }
  if (verb === 'handoff' || (verb === 'call' && pos[0] === 'recording.handoff')) {
    requireHandoffFile(client.out);
    if (flags.raw !== undefined || flags.unredacted !== undefined) throw new Error('Handoffs are always redacted.');
  }
  // for a person at a terminal: Offview's bridge opens its own window to pick the Aside task and confirm
  if (verb === 'aside-import') {
    if (pos.length > 1 || Object.keys(flags).length) throw new Error('aside-import takes one recording id (default: latest) and no options');
    return { asideImport: pos[0] || 'latest', client };
  }
  if (flags.wait !== undefined) {
    if (!['video-status', 'render', 'job', 'direct'].includes(verb) || flags.wait !== '') throw new Error('--wait applies only to video-status, render, job and direct, and takes no value');
    client.wait = true;
    delete flags.wait;
  }
  if (verb === 'doctor') return { doctor: true, client };
  if (verb === 'telemetry') {
    const sub = pos.shift() || 'status';
    if (!['status', 'on', 'off', 'show'].includes(sub) || pos.length) throw new Error('telemetry takes one of: status, on, off, show');
    return { telemetry: sub, client };
  }
  if (verb === 'call') {
    const cmd = pos.shift();
    if (!cmd) throw new Error('call needs a command name');
    if (cmd.startsWith('owner.')) throw new Error('Use offview render ID --owner.');
    let args = {};
    if (pos[0]) { try { args = JSON.parse(pos[0]); } catch (e) { throw new Error('call: the arguments must be JSON'); } }
    return { cmd, args, client };
  }
  let c;
  if (verb === 'settings' && pos[0] === 'set') { pos.shift(); c = BY_CLI.get('settings-set'); }
  else c = BY_CLI.get(verb);
  if (!c) throw new Error('Unknown command "' + verb + '". Run: offview help');
  let flat = {};
  if (c.name === 'settings.set') {
    for (const kv of pos.splice(0)) {
      const m = /^([A-Za-z.]+)=(.*)$/s.exec(kv);
      if (!m) throw new Error('settings set takes KEY=VALUE pairs');
      const [k, v] = [m[1], m[2]];
      if (k.includes('.')) { const [a, b] = k.split('.'); const val = /^(true|false)$/.test(v) ? v === 'true' : /^\d+$/.test(v) ? Number(v) : v; flat[a] = Object.assign(typeof flat[a] === 'object' ? flat[a] : {}, { [b]: val }); }
      else flat[k] = v;
    }
    const args = coerceArgs(c.name, Object.fromEntries(Object.entries(flat).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])));
    return { cmd: c.name, args, client };
  }
  if (c.positional) c.positional.forEach((name, i) => { if (pos[i] !== undefined) flat[name] = pos[i]; });
  if (c.name === 'mark' && pos.length > 1) flat.label = pos.join(' ');
  if ((c.name === 'note' || c.name === 'say') && pos.length > 1) flat.text = pos.join(' ');
  if (pos.length > (c.positional || []).length && c.name !== 'mark' && c.name !== 'note' && c.name !== 'say') throw new Error('Too many arguments for ' + verb);
  Object.assign(flat, flags);
  if (c.name === 'edit.save' && flat.file !== undefined) {
    if (flat.edit !== undefined) throw new Error('edit-save takes --file FILE or --edit JSON, not both');
    try { flat.edit = readFileSync(flat.file, 'utf8'); } catch (e) { throw new Error('edit-save: cannot read ' + flat.file + ' (' + (e.code || e.message) + ')'); }
    try { JSON.parse(flat.edit); } catch (e) { throw new Error('edit-save: ' + flat.file + ' is not JSON'); }
    delete flat.file;
  }
  if (c.name === 'media.direct' && flat.file !== undefined) {
    if (flat.direction !== undefined) throw new Error('direct takes --file FILE or --direction JSON, not both');
    try { flat.direction = readFileSync(flat.file, 'utf8'); } catch (e) { throw new Error('direct: cannot read ' + flat.file + ' (' + (e.code || e.message) + ')'); }
    try { JSON.parse(flat.direction); } catch (e) { throw new Error('direct: ' + flat.file + ' is not JSON'); }
    delete flat.file;
  }
  if (c.name === 'chat.import' && flat.file !== undefined) {
    if (flat.transcript !== undefined || flat.messages !== undefined) throw new Error('chat-import takes --file FILE, --transcript TEXT or --messages JSON, one of them');
    if (!flat.file) throw new Error('chat-import: --file needs a file name ("-" reads standard input)');
    client.file = flat.file;
    delete flat.file;
  }
  if (c.name === 'start') {
    if (flat.all !== undefined) { flat.scope = 'all'; delete flat.all; }
    if (flat.window !== undefined) { flat.scope = 'window'; if (flat.window) flat.windowId = flat.window; delete flat.window; }
    if (flat.tab !== undefined) { flat.scope = 'tab'; if (flat.tab) flat.tabIds = flat.tab; delete flat.tab; }
    if (flat.tabs !== undefined) { flat.scope = 'tabs'; flat.tabIds = flat.tabs; delete flat.tabs; }
    if (flat.group !== undefined) { flat.scope = 'group'; if (flat.group) flat.groupId = flat.group; delete flat.group; }
    if (flat.urls) { flat.scope = flat.scope || 'urls'; flat.urls = JSON.stringify(flat.urls); }
  }
  if (c.name === 'tabs.add' && flat.urls) flat.urls = JSON.stringify(flat.urls);
  if (c.name === 'recording.keep' && flat.off !== undefined) { flat.keep = 'false'; delete flat.off; }
  if (c.name === 'recording.get' && flat.noSteps !== undefined) { flat.steps = 'false'; delete flat.noSteps; }
  const args = coerceArgs(c.name, flat);
  if (c.name === 'recording.export' && !client.out) throw new Error('export needs --out FILE (use --out - for stdout)');
  return { cmd: c.name, args, client };
}

function print(obj) { process.stdout.write(JSON.stringify(obj, null, 2) + '\n'); }

// offview aside-import [recording]: the person's import of an Aside task's chat (docs/CONVERSATION.md). The bridge
// shows its own window naming the recording and the tasks; nothing is imported unless the person picks one and
// presses Import within 60 seconds. The answer has counts and a status, never the messages.
async function asideImport(id, opts) {
  const offview = new Offview({ ...opts, client: 'cli' });
  process.stderr.write('offview: an Offview window asks which Aside task to import into ' + (id === 'latest' ? 'the latest recording' : id) + '. Answer it within 60 seconds.\n');
  try {
    const r = await offview.call('aside.import', { id }, { timeoutMs: 160000 });
    print(r);
    return r && r.state === 'done' ? 0 : 1;
  } catch (e) {
    print({ ok: false, error: { code: e.code || 'internal', message: e.message, ...(e.hint ? { hint: e.hint } : {}) } });
    return 1;
  }
}

// offview telemetry status|on|off|show: the extension holds the one switch (Settings > Usage data); this command
// reads it or turns it off over the bridge. The offview command and the MCP server send nothing themselves.
async function telemetry(sub, opts, env = process.env) {
  const forced = telemetryForcedOff(env);
  const docs = 'https://github.com/syedahmad0786/Offview/blob/main/docs/TELEMETRY.md';
  try {
    if (sub === 'on' && forced) throw new OffviewError('forbidden', forced + ' is set in this environment, so usage data sharing stays off here.', 'Unset it, or turn sharing on in Offview Settings > Usage data.');
    if (sub === 'on') throw new OffviewError('forbidden', 'To share usage data, turn it on in Offview Settings > Usage data.');
    const offview = new Offview({ ...opts, client: 'cli', env });
    const res = sub === 'off' ? await offview.call('telemetry.set', { enabled: false }) : await offview.call('telemetry.status');
    const { sent, ...state } = res;
    if (sub === 'show') { print({ sent: sent || [] }); return 0; }
    print({ ...state, ...(forced ? { forcedOffHere: forced } : {}), sentPayloads: (sent || []).length, docs });
    return 0;
  } catch (e) {
    const err = e instanceof OffviewError ? e.toJSON() : { code: 'internal', message: e.message };
    if (err.code === 'unavailable' || err.code === 'disabled') err.hint = 'The switch lives in the extension: Offview Settings > Usage data. Without a connection this command sends nothing.';
    process.stderr.write('offview: ' + err.message + (err.hint ? '\n  ' + err.hint : '') + '\n');
    print({ ok: false, error: err });
    return err.code === 'unavailable' ? 3 : 1;
  }
}

// One of the eight. Work in the agent's browser and the library ends here; for the person's browser the request
// goes on to run() below, as the older commands do.
async function eight(argv, parts) {
  let r;
  const refuse = (error, code) => {
    const err = explain(error);
    process.stderr.write('offview: ' + err.message + '\n  ' + err.hint + '\n');
    print({ ok: false, error: err });
    return code ?? (err.code === 'unavailable' ? 3 : 1);
  };
  try { r = toCommand(argv); } catch (e) {
    return refuse(Object.assign(new OffviewError('usage', e.message), { hint: 'Run: offview help ' + parse(argv).pos[0] }), 2);
  }
  const opts = clientOpts(r.client);
  const stopping = new AbortController();
  const cancel = () => stopping.abort();
  if (r.args.wait) process.once('SIGINT', cancel);
  try {
    const out = await runCommand(r.name, r.args, {
      dir: opts.dir, agent: r.client.agent || process.env.OFFVIEW_AGENT, offview: new Offview({ ...opts, client: 'cli' }), parts,
      signal: stopping.signal, timeoutMs: opts.timeoutMs, overwrite: r.client.overwrite, ready: print, notify: message => process.stderr.write('offview: ' + message + '\n'),
    });
    if (out.person) {
      const { cmd, args, add, wait } = out.person;
      return await run({ cmd, args, add: add || {}, client: { ...r.client, ...(wait && { wait }) } }, opts);
    }
    if (out.result) print(out.result);
    return ['failed', 'cancelled'].includes(out.result?.state) && !r.args.cancel ? 1 : 0;
  } catch (e) {
    return refuse(e, stopping.signal.aborted ? 130 : undefined);
  } finally { process.removeListener('SIGINT', cancel); }
}

function clientOpts(client) {
  const opts = { agent: client.agent || process.env.OFFVIEW_AGENT || 'cli', sessionKey: client.sessionKey ?? process.env.OFFVIEW_SESSION_KEY };
  if (client.dir) opts.dir = client.dir;
  if (client.timeout || (client.wait && client.timeout !== undefined)) opts.timeoutMs = Number(client.timeout) * 1000;
  return opts;
}

export async function main(argv, parts) {
  if (argv.length === 1 && ['--version', '-v'].includes(argv[0])) {
    process.stdout.write(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version + '\n');
    return 0;
  }
  if (argv[0] === 'signin' || (['start', 'status', 'stop', 'export', 'studio'].includes(argv[0]) && argv.includes('--agent-browser'))) {
    try {
      const { parseArgs } = await import('node:util');
      const { values, positionals } = parseArgs({
        args: argv.slice(1), allowPositionals: true,
        options: {
          'agent-browser': { type: 'boolean' }, dir: { type: 'string' }, profile: { type: 'string' },
          browser: { type: 'string' }, show: { type: 'boolean' }, foreground: { type: 'boolean' }, video: { type: 'string' },
          'idle-timeout': { type: 'string' }, 'keep-open': { type: 'boolean' }, chat: { type: 'string' }, as: { type: 'string' }, out: { type: 'string' },
        },
      });
      // Any of these can open a browser: status and stop do it to recover a recording that was cut short, so only they
      // go on when nothing settles who is calling.
      const { asideCaller, ASIDE_START } = await import('./aside-caller.mjs');
      const aside = asideCaller({ agent: process.env.OFFVIEW_AGENT });
      if (aside) throw new Error(ASIDE_START.message + ' ' + ASIDE_START.hint);
      if (aside === null && !['status', 'stop'].includes(argv[0])) {
        throw new Error('Offview cannot tell whether this command runs inside Aside, so it did not open a browser. In Aside, use the Offview Record This skill. Anywhere else, set OFFVIEW_AGENT to your agent’s name.');
      }
      if (argv[0] === 'signin' && noScreen()) {
        throw Object.assign(new Error('Signing in needs a screen once, and this session has none.'), { hint: 'The person runs it in a desktop session on this computer, or in the desktop view of this cloud machine.' });
      }
      const { browserCommand } = await import('./keeper.mjs');
      if (argv[0] !== 'signin' && !values['agent-browser']) throw new Error('Use --agent-browser before --.');
      const flags = Object.fromEntries(Object.entries(values).map(([key, value]) => [camel(key), value]));
      await browserCommand(argv[0], positionals, flags, print);
      return 0;
    } catch (e) {
      const { hint } = argv[0] === 'signin' ? explain(e) : {};
      print({ ok: false, error: { code: 'browser', message: e.message, ...(hint && { hint }) } });
      return 1;
    }
  }
  if (argv[0] === 'cloud') {
    try {
      const { cloudCli } = await import('./cloud-commands.mjs');
      print(await cloudCli(argv.slice(1)));
      return 0;
    } catch (e) {
      print({ ok: false, error: { code: e.code || 'usage', message: e.message } });
      return 1;
    }
  }
  if (['install', 'uninstall'].includes(argv[0])) {
    try {
      const { setup } = await import('./setup.mjs');
      await setup(argv);
      return 0;
    } catch (e) {
      process.stderr.write('offview: ' + e.message + '\n');
      return 1;
    }
  }
  const { flags, pos } = parse(argv);
  if (!pos.length || pos[0] === 'help' || flags.help !== undefined) {
    const topic = pos[0] === 'help' ? pos[1] : pos[0];
    if (flags.advanced !== undefined) process.stdout.write(USAGE + '\n');
    else process.stdout.write((EIGHT_BY_NAME.has(topic) ? commandHelp(topic) : topic ? USAGE : HELP) + '\n');
    return 0;
  }
  if (EIGHT_BY_NAME.has(pos[0])) return eight(argv, parts);
  let r;
  try { r = toRequest(argv); } catch (e) {
    process.stderr.write('offview: ' + e.message + '\n');
    print({ ok: false, error: { code: 'usage', message: e.message } });
    return 2;
  }
  const opts = clientOpts(r.client);
  if (r.doctor) { const d = await doctor(opts); print(d); return d.ok ? 0 : 1; }
  if (r.cmd === 'help') { print({ protocol: PROTOCOL, commands: describeCommands() }); return 0; }
  if (r.telemetry) return telemetry(r.telemetry, opts);
  if (r.asideImport) return asideImport(r.asideImport, opts);
  return run(r, opts);
}

async function run(r, opts) {
  const offview = new Offview({ ...opts, client: 'cli' });
  const observer = r.client.wait ? new AbortController() : null;
  const stopWaiting = () => observer.abort();
  if (observer) process.once('SIGINT', stopWaiting);
  try {
    const out = r.client.out;
    if (r.ownerIds && r.clean) {
      if (opts.sessionKey) throw new OffviewError('bad_request', 'Unset OFFVIEW_SESSION_KEY before requesting a personal export.');
      process.stderr.write(CLEAN_PROMPT);
      const results = await cleanExport(offview, r.ownerIds, { fps: r.fps });
      print(results.length === 1 ? results[0] : { results });
      return results.every(x => x.status === 'done') ? 0 : 1;
    }
    if (r.ownerIds) {
      if (opts.sessionKey) throw new OffviewError('bad_request', 'Unset OFFVIEW_SESSION_KEY before requesting a personal export.');
      process.stderr.write('offview: Review the requested IDs in the Offview export tab within 90 seconds. Canvas pixels may contain unblurred text.\n');
      const { batch } = await offview.call('owner.render', { ids: r.ownerIds });
      for (;;) {
        const { results, finished } = await offview.call('owner.status', { batch });
        if (finished) {
          for (const item of results) {
            if (item.status === 'done' && [item.video, item.sidecar].some(file => statSync(file.path, { throwIfNoEntry: false })?.size !== file.bytes)) {
              item.status = 'failed';
              item.error = { code: 'unavailable', message: 'A file is missing or changed. Check the media folder size limit and try a smaller batch.' };
            }
          }
          print(results.length === 1 ? results[0] : { results });
          return results.every(x => x.status === 'done') ? 0 : 1;
        }
        await delay(1000);
      }
    }
    if (r.client.task && !opts.sessionKey) throw new OffviewError('bad_request', r.client.task + ' requires a unique --session-key or OFFVIEW_SESSION_KEY.');
    if (r.cmd === 'recording.skill' && out) throw new OffviewError('bad_request', 'Skills are saved in Offview exports. Use OFFVIEW_EXPORT_DIR to change the folder.');
    if ((r.cmd === 'video.export' || r.cmd === 'video.status') && out && out !== '-') throw new OffviewError('bad_request', 'Video downloads are handled by the browser; --out does not apply.');
    if (observer) {
      const error = checkValue(BY_NAME.get(r.cmd).args, r.args);
      if (error) throw new OffviewError('bad_request', error);
    }
    const fileOptions = { dir: offview.dir, overwrite: r.client.overwrite };
    if (out && out !== '-') preparePrivateFile(out, fileOptions);
    let transcript;
    if (r.cmd === 'chat.import' && r.client.file) {
      try { transcript = readFileSync(r.client.file === '-' ? 0 : r.client.file, 'utf8'); } catch (e) { throw new OffviewError('bad_request', 'chat-import: cannot read ' + r.client.file + ' (' + (e.code || e.message) + ')'); }
    }
    const res = transcript !== undefined ? await offview.importChat(transcript, r.args)
      : r.cmd === 'stop' && r.args.export?.walkthrough === true ? await offview.stop(r.args, opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {})
      : !observer ? await offview.call(r.cmd, r.args)
      : r.cmd === 'media.render' ? await offview.render(r.args.id, { ...r.args, wait: true, signal: observer.signal, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) })
      : r.cmd === 'media.direct' ? await offview.direct(r.args.id, { ...r.args, wait: true, signal: observer.signal, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) })
      : r.cmd === 'media.job' ? await offview.waitForMedia(r.args.jobId, { signal: observer.signal, sessionKey: r.args.sessionKey, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) })
      : await offview.waitForVideo(r.args.id, r.args.jobId, { signal: observer.signal, timeoutMs: opts.timeoutMs });
    if (r.cmd === 'recording.skill') print({ id: res.id, ...saveSkill(res, offview.dir) });
    else if (r.cmd === 'recording.sop') {
      if (out && out !== '-') { writePrivateFile(out, res.markdown, fileOptions); print({ id: res.id, file: out, bytes: Buffer.byteLength(res.markdown), redacted: res.redacted }); }
      else process.stdout.write(res.markdown.endsWith('\n') ? res.markdown : res.markdown + '\n');
    } else if (r.cmd === 'recording.export') {
      const text = JSON.stringify(res.dump);
      if (out === '-') process.stdout.write(text + '\n');
      else { writePrivateFile(out, text, fileOptions); print({ id: res.id, file: out, bytes: Buffer.byteLength(text), redacted: res.redacted }); }
    } else if (r.cmd === 'recording.handoff') {
      writePrivateFile(out, res.html, fileOptions);
      print({ id: res.id, file: out, bytes: Buffer.byteLength(res.html), redacted: res.redacted });
    } else if (out && out !== '-') {
      const text = JSON.stringify(res, null, 2);
      writePrivateFile(out, text, fileOptions);
      print({ file: out, bytes: Buffer.byteLength(text) });
    } else print(r.add ? { ...res, ...r.add } : res);
    return r.client.task === 'save' && res.saved !== true ? 1 : 0;
  } catch (e) {
    const err = r.add ? explain(e) : e instanceof OffviewError ? e.toJSON() : { code: 'internal', message: e.message };
    if (['media.render', 'video.export'].includes(r.cmd) && (err.code === 'not_found' || err.code === 'forbidden' && /canvas/i.test(err.message))) {
      err.hint = 'Use the original task key. For a personal page export, run offview render ID --owner and approve it in Offview.';
    }
    process.stderr.write('offview: ' + err.message + (err.hint ? '\n  ' + err.hint : '') + '\n');
    print({ ok: false, error: err });
    return observer?.signal.aborted ? 130 : err.code === 'unavailable' ? 3 : 1;
  } finally { if (observer) process.removeListener('SIGINT', stopWaiting); }
}

if (isMain(import.meta.url)) main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
export { COMMANDS };
