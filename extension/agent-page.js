// In-browser command page for agents that drive the browser (Aside's agents, Playwright).
// agent.html?cmd=open&key=KEY&start=true&url=https://...   agent.html?cmd=note&key=KEY&text=...   agent.html?req={"cmd":"status"}
// The command runs once; the address is then rewritten to agent.html?ran=<cmd> so a reload or a restored tab
// never repeats it. window.offview.call(cmd, args, agent) returns the response envelope for scripts.
import { COMMANDS, BY_NAME, coerceArgs, BRIDGE_KEY, AGENT_DEFAULTS } from './agent/protocol.js';
import { BRAND_MARK } from './ui/brand.js';
import { esc } from './core/format.js';
import { scopeLabel } from './core/scope.js';
import { recordingResult } from './agent/recording-alert.js';

const $ = (id) => document.getElementById(id);
const SHOW_MAX = 200000;
let lastUrl = null;
let running = false;
let pageAgent = null; // unnamed: Offview uses the key's recording's agent name, else "browser"

function chooseTask(req) {
  return new Promise(resolve => {
    const port = chrome.runtime.connect({ name: 'aside-choice' });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      resolve({ v: 1, ok: false, error: { code: 'unavailable', message: 'Task choice disconnected. Check status before continuing.' } });
    });
    port.onMessage.addListener(response => {
      if (response.waiting) return;
      if (response.result?.waiting) {
        show('choose-task', response);
        $('result').dataset.state = document.body.dataset.state = 'waiting';
        document.title = 'Offview · Waiting for task ' + response.result.number;
        return;
      }
      resolve(response);
      port.disconnect();
    });
    port.postMessage(req);
  });
}

async function call(cmd, args = {}, agent = null) {
  const req = { v: 1, id: String(Date.now()), cmd, args };
  if (agent) req.agent = String(agent).slice(0, 60);
  try {
    const r = cmd === 'choose-task' ? await chooseTask(req) : await chrome.runtime.sendMessage({ cmd: 'agent', via: 'page', req });
    if (r?.ok && cmd !== 'delegations') {
      const claimed = ['start', 'tabs.add'].includes(cmd) && r.result?.tabs?.length;
      const live = cmd === 'status' && r.result?.recording && r.result.screen !== 'app';
      const checkFirst = live || (cmd === 'start' && claimed && r.result.workspaceCoverage);
      if (!checkFirst) r.result = recordingResult(cmd, args, r.result);
      if (agent === 'aside' && args.sessionKey && (claimed || live) && !r.result.recordingAlert) {
        const check = await call('health', { sessionKey: args.sessionKey, id: r.result.sessionId, check: 'pages',
          ...(claimed && { tabIds: r.result.tabs.map(t => t.tabId) }) }, agent);
        if (live && r.result.last && check.ok && check.result?.sessionId === r.result.last.id && check.result.tabCounts) {
          Object.assign(r.result.last, check.result.tabCounts);
        }
        if (!check.ok || !check.result || check.result.recordingAlert) r.result.recordingAlert = check.result?.recordingAlert || 'Page coverage is unverified. Check the task’s recording before continuing.';
      }
      if (checkFirst) r.result = recordingResult(cmd, args, r.result);
    }
    return r || { v: 1, ok: false, error: { code: 'unavailable', message: 'No answer from Offview' } };
  } catch (e) {
    return { v: 1, ok: false, error: { code: 'unavailable', message: String(e && e.message || e) } };
  }
}

function resultStatus(cmd, res) {
  if (!res.ok) {
    if (res.error?.code === 'disabled') return 'Agent control is off.';
    return 'Command failed. See the output for details.';
  }
  if (res.result?.recordingAlert && ['health', 'delegations', 'helper-status', 'tabs.add'].includes(cmd)) return 'Tell the person before continuing.';
  if (cmd === 'choose-task') return res.result.waiting
    ? `Not recording. Ask the owner to choose Task ${res.result.number} in Offview’s toolbar in this window.`
    : 'Recording. Claim the first task page before starting work.';
  if (cmd === 'delegate') return res.result.offer ? 'Send only the offer to the assigned helper. Approve its request before any work.' :
    'Pass the private open prefix and finish URL to this helper. Only the helper should release its handoff, after its last browser action and check.';
  if (cmd === 'helper-request') return 'Return the request code to the parent and keep this tab open. Wait for approval before opening work pages.';
  if (cmd === 'helper-page') return 'This tab is waiting. Use helper-open in the approved controller before doing work here.';
  if (cmd === 'delegations' && res.result.unfinished) return 'Still working: ' + res.result.unfinished + '. Check helper-status before Result. A saved snapshot is not a release.';
  if (cmd === 'health') return 'Check each expected work page and browser helper. One healthy tab does not prove full coverage.';
  if (cmd === 'stop' && res.result?.walkthrough) {
    const w = res.result.walkthrough;
    if (w.skipped) return 'Stopped. No walkthrough: ' + w.skipped;
    if (w.status === 'done') return 'Stopped. ' + (w.video?.path ? 'The walkthrough is at ' + w.video.path : w.video?.name ? 'Browser download requested: ' + w.video.name : 'Video delivery not confirmed.');
    return 'Stopped. The walkthrough ' + (w.status || 'did not start') + (w.error?.message ? ': ' + w.error.message : '.');
  }
  if (cmd === 'status' || cmd === 'start' || cmd === 'stop') {
    const { recording, scope, error } = res.result;
    const state = recording ? (error ? 'Capture paused' : 'Recording') : (error ? 'Stopped' : 'Not recording');
    const counts = res.result.last;
    if (recording && counts?.readyTabs != null) return `${state} · ${counts.readyTabs} ready now, ${counts.unreadyTabs} not ready · ${counts.closedTabs} closed`;
    return recording && scope ? state + ' · ' + scopeLabel(scope, scope.tabIds?.length) : state;
  }
  if ((cmd === 'video.export' || cmd === 'video.status') && res.result?.jobId) {
    const status = res.result.status;
    return status === 'done' ? 'Video download requested.' : status === 'rendering'
      ? 'The video is rendering in the background. Check video.status with the job id.' : 'The video export is waiting for Studio.';
  }
  if (JOB_COMMANDS.includes(cmd) && res.result?.jobId) {
    const { status, video, error } = res.result;
    if (status === 'done') return video?.path ? 'The video is at ' + video.path : 'The browser downloaded the video as ' + video?.name + ' (its download folder).';
    if (status === 'failed' || status === 'cancelled') return 'The render ' + status + (error?.message ? ': ' + error.message : '.');
    return 'The video is ' + status + '. Check media.job with the job id.';
  }
  return 'Command completed.';
}

// Commands that start a render job. This page waits for the job, so one address ends with the finished video.
const JOB_COMMANDS = ['media.direct', 'media.render'];
const JOB_ENDED = ['done', 'failed', 'cancelled'];
const JOB_WAIT_MS = 40 * 60 * 1000;
async function waitForJob(cmd, args, agent, res) {
  const started = Date.now();
  while (res.ok && res.result?.jobId && !JOB_ENDED.includes(res.result.status) && Date.now() - started < JOB_WAIT_MS) {
    $('result-status').textContent = 'The video is ' + res.result.status + (res.result.progress != null ? ' (' + Math.round(res.result.progress * 100) + '%)' : '') + '…';
    await new Promise((r) => setTimeout(r, 1500));
    const job = await call('media.job', { jobId: res.result.jobId, ...(args?.sessionKey === undefined ? {} : { sessionKey: args.sessionKey }) }, agent);
    if (!job.ok) return { ...res, result: { ...res.result, status: 'failed', error: job.error } };
    const { position, progress, ...kept } = res.result;
    res = { ...res, result: { ...kept, ...job.result } };
  }
  return res;
}

function show(cmd, res) {
  const pre = $('result');
  const dl = $('download');
  dl.classList.add('hidden');
  if (lastUrl) { URL.revokeObjectURL(lastUrl); lastUrl = null; }
  let body = res;
  if (cmd === 'delegate' && res.ok) {
    const { openPrefix, finishUrl, ...receipt } = res.result;
    body = { ...res, result: receipt };
  }
  if (res.ok && cmd === 'recording.export') {
    const text = JSON.stringify(res.result.dump);
    lastUrl = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    dl.innerHTML = '<a class="btn" id="download-link" download="offview-' + esc(res.result.id) + (res.result.redacted ? '-redacted' : '') + '.json" href="' + lastUrl + '">Download the session file</a>';
    dl.classList.remove('hidden');
    body = Object.assign({}, res, { result: { id: res.result.id, redacted: res.result.redacted, bytes: text.length, dump: '(use the download link, or window.offview.call from a script)' } });
  }
  // pictures (media.frame, media.sheet): shown as images so an agent that reads this page by sight can look at them
  const pictures = res.ok && (cmd === 'media.frame' || cmd === 'media.sheet' || cmd === 'media.storyboard') ? (res.result.frames || res.result.sheets || [res.result.sheet]).filter((p) => p && typeof p.data === 'string') : [];
  if (pictures.length) {
    dl.replaceChildren(...pictures.map((p, i) => {
      const img = new Image();
      img.className = 'ag-picture';
      img.alt = cmd === 'media.storyboard' ? 'Storyboard sheet ' + (i + 1) + ': one picture per beat, in the order of the cut' : cmd === 'media.sheet' ? 'Contact sheet of the recording' : 'Picture ' + (i + 1) + ' of the recording at ' + Math.round((p.t || 0) / 1000) + ' seconds, lane ' + p.lane;
      img.src = 'data:' + (p.mime === 'image/png' ? 'image/png' : 'image/jpeg') + ';base64,' + p.data;
      return img;
    }));
    dl.classList.remove('hidden');
    const brief = (p) => (p && typeof p.data === 'string' ? { ...p, data: '(shown below; ' + p.data.length + ' base64 characters, in window.offviewResult)' } : p);
    body = { ...res, result: res.result.frames ? { ...res.result, frames: res.result.frames.map(brief) } : res.result.sheets ? { ...res.result, sheets: res.result.sheets.map(brief) } : { ...res.result, sheet: brief(res.result.sheet) } };
  }
  let text = cmd === 'recording.sop' && res.ok ? res.result.markdown : JSON.stringify(body, null, 2);
  if (text.length > SHOW_MAX) text = text.slice(0, SHOW_MAX) + '\n… (' + text.length + ' characters; call window.offview.call from a script for all of it)';
  pre.textContent = text;
  // A command that waited for a render ends ok only with the video: a render that failed, was cancelled or is still
  // going after the wait is an error in the tab title and the page state, with its reason in result.error.
  // stop is different on purpose: its title says whether the recording stopped, which it did even when the
  // walkthrough after it was skipped, failed or was cancelled; that is under result.walkthrough and in the status line.
  const job = res.ok && JOB_COMMANDS.includes(cmd) && res.result?.jobId && res.result.status !== 'done' ? res.result : null;
  const state = res.ok && !job ? 'ok' : 'error';
  pre.dataset.state = state;
  pre.dataset.cmd = cmd;
  const capture = res.result?.windowCapture;
  const alert = res.result?.recordingAlert;
  const note = [alert && 'Recording warning: ' + alert, capture && `${capture.message} ${capture.action}`, res.result?.walkthrough?.captureNote || res.result?.captureNote].filter(Boolean).join('\n');
  $('result-status').textContent = [note, resultStatus(cmd, res)].filter(Boolean).join('\n');
  document.body.dataset.state = state;
  document.title = 'Offview agent: ' + (state === 'ok' ? 'ok' : 'error ' + (job ? job.error?.code || job.status : res.error && res.error.code)) + ' · ' + cmd + (alert ? ' · Recording warning' : '');
  window.offviewResult = res;
}

async function run(cmd, args, agent) {
  if (running) return;
  running = true;
  for (const id of ['run-command', 'check-status']) $(id).setAttribute('aria-disabled', 'true');
  try {
    $('result-status').textContent = 'Running ' + cmd + '…';
    $('result').textContent = 'Waiting for command output…';
    $('result').dataset.state = 'running';
    document.body.dataset.state = 'running';
    let res = await call(cmd, cmd === 'delegations' ? { ...args, completion: true } : args, agent);
    if (res.ok && cmd === 'delegations') {
      res.result = recordingResult(cmd, args, res.result);
      if (!res.result.recordingAlert) {
        const health = await call('health', { sessionKey: args.sessionKey, check: 'pages' }, agent);
        if (!health.ok || health.result?.recordingAlert) res.result.recordingAlert = health.result?.recordingAlert || 'Delegated page coverage is unverified. Check the current task pages.';
      }
    }
    if (JOB_COMMANDS.includes(cmd)) res = await waitForJob(cmd, args, agent, res);
    // stop with export=walkthrough: the same wait, on the job under result.walkthrough
    if (cmd === 'stop' && res.ok && res.result?.walkthrough?.jobId) {
      const job = await waitForJob('media.direct', args, agent, { ok: true, result: res.result.walkthrough });
      res = { ...res, result: recordingResult(cmd, args, { ...res.result, walkthrough: job.result }) };
    }
    show(cmd, res);
    return res;
  } finally {
    running = false;
    for (const id of ['run-command', 'check-status']) $(id).removeAttribute('aria-disabled');
  }
}

function fromUrl() {
  const q = new URLSearchParams(location.search);
  if (q.has('req')) {
    try {
      const r = JSON.parse(q.get('req'));
      const args = r.args ?? {};
      const key = q.get('sessionKey') ?? q.get('key');
      if (key != null && args && typeof args === 'object' && !Array.isArray(args) && !Object.hasOwn(args, 'sessionKey')) args.sessionKey = key;
      return { cmd: String(r.cmd || ''), args, agent: r.agent || q.get('agent') || null };
    }
    catch (e) { return { error: 'req is not valid JSON' }; }
  }
  if (!q.has('cmd')) return null;
  const flat = {};
  for (const [k, v] of q) if (k !== 'cmd' && k !== 'agent' && !(k === 'groupId' && v === '')) flat[k === 'key' && !q.has('sessionKey') ? 'sessionKey' : k] = v;
  // the short command-line word works too: cmd=direct is media.direct
  const cmd = BY_NAME.has(q.get('cmd')) ? q.get('cmd') : COMMANDS.find((c) => c.cli === q.get('cmd'))?.name || q.get('cmd');
  return { cmd, args: coerceArgs(cmd, flat), agent: q.get('agent') || null };
}

async function gate() {
  const c = await chrome.runtime.sendMessage({ cmd: 'agent.consent' }).catch(() => null);
  const g = $('gate');
  if (!c || c.error) {
    g.removeAttribute('data-on');
    g.textContent = 'Could not check Agent control. Check Settings or try a command again.';
    return;
  }
  const a = Object.assign({}, AGENT_DEFAULTS, c);
  g.dataset.on = String(!!a.enabled);
  g.innerHTML = a.enabled
    ? '<b>Agent control is on.</b> Output here is always redacted. Agents ' + (a.allowExport !== false ? 'can export guides, masked session files and protected videos' : 'cannot export (the person turned exports off)') + ', and ' + (a.allowLoosen ? 'may also loosen privacy settings.' : 'can only tighten privacy settings.')
    : '<b>Agent control is off.</b> Only help and a temporary Studio edit prompt work. The person can turn Agent control on in <a href="settings.html#agent">Settings &gt; Agent control</a>.';
}

function reference() {
  $('cmd').innerHTML = COMMANDS.map((c) => '<option value="' + esc(c.name) + '">' + esc(c.name) + '</option>').join('');
  $('ref').innerHTML = '<table class="ag-ref"><thead><tr><th scope="col">Command</th><th scope="col">What it does</th><th scope="col">Arguments</th></tr></thead><tbody>' +
    COMMANDS.map((c) => '<tr><td class="mono">' + esc(c.name) + '</td><td>' + esc(c.summary) + '</td><td class="mono">' + esc(Object.entries(c.args.properties || {}).map(([k, s]) => k + ((c.args.required || []).includes(k) ? '*' : '') + ': ' + (s.enum ? s.enum.join('|') : s.type)).join(', ') || '-') + '</td></tr>').join('') +
    '</tbody></table>';
}

function describeCommand() {
  const cmd = $('cmd').value;
  $('command-help').textContent = cmd === 'start'
    ? 'Start a recording. Pass your own sessionKey and open pages with open; a start with no scope records only the tabs you then open or claim by id.'
    : BY_NAME.get(cmd)?.summary || '';
  $('scope-help').hidden = cmd !== 'start';
  $('run-command').textContent = cmd === 'start' ? 'Start recording' : 'Run command';
}

window.offview = { call, commands: COMMANDS.map((c) => c.name) };

(function boot() {
  $('brand').innerHTML = BRAND_MARK + '<span>Offview</span>';
  reference();
  describeCommand();
  gate();
  chrome.storage.onChanged.addListener((ch, area) => { if (area === 'session' && ch[BRIDGE_KEY]) gate(); });
  $('cmd').addEventListener('change', describeCommand);
  $('check-status').addEventListener('click', () => {
    let args;
    try { args = JSON.parse($('args').value || '{}'); }
    catch (e) { show('status', { v: 1, ok: false, error: { code: 'bad_request', message: 'Arguments are not valid JSON' } }); return; }
    run('status', args?.sessionKey === undefined ? {} : { sessionKey: args.sessionKey }, pageAgent);
  });
  $('run').addEventListener('submit', (e) => {
    e.preventDefault();
    if (running) return;
    let args;
    try { args = JSON.parse($('args').value || '{}'); } catch (x) { show($('cmd').value, { v: 1, ok: false, error: { code: 'bad_request', message: 'Arguments are not valid JSON' } }); return; }
    run($('cmd').value, args, pageAgent);
  });
  const r = fromUrl();
  if (!r) return;
  history.replaceState(null, '', location.pathname + '?ran=' + encodeURIComponent(r.cmd || 'invalid'));
  if (r.args?.editHandle != null) r.error = 'Never put an edit prompt in a URL. Revoke it in Studio and use window.offview.call with a fresh prompt.';
  if (r.error) { show('invalid', { v: 1, ok: false, error: { code: 'bad_request', message: r.error } }); return; }
  pageAgent = r.agent;
  if (BY_NAME.has(r.cmd) && !r.args?.join) { $('cmd').value = r.cmd; $('args').value = JSON.stringify(r.args); }
  describeCommand();
  run(r.cmd, r.args, r.agent);
})();
