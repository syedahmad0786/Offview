// The eight commands, shared by the command line (offview.mjs) and the MCP server (mcp.mjs): what each accepts, and
// which browser it uses. Work in the agent's own browser and in the library is done here. A command for the person's
// browser comes back as { person: { cmd, args } } and the caller runs it the way it always has.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { BY_NAME, checkValue } from '../extension/agent/protocol.js';
import { validJobId } from '../extension/agent/media-protocol.js';
import { OffviewError } from './client.mjs';
import { ASIDE_START, asideCaller } from './aside-caller.mjs';
import { cleanExport } from './clean-export.mjs';
import { codingClient } from './coding-client.mjs';
import { preparePrivateFile, writePrivateFile } from './files.mjs';
import { chromeAsk } from './own-chrome.mjs';
import { agentDir, tokenFile } from './paths.mjs';
import { saveSkill } from './skill-file.mjs';
import { givenToken, identity, secret } from './tasks.mjs';

const RECORDING = /^s\d{1,16}$/;
const EXTENSION = fileURLToPath(new URL('../extension', import.meta.url));
const OWN_CHROME = new URL('./own-chrome.mjs', import.meta.url).href;
const LATE_CHAT_MS = 180000;
const AGENT_JOB = /^[a-f0-9]{32}$/;
export const FORMATS = ['tabs', 'walkthrough', 'html', 'guide', 'skill', 'file'];

const text = (description, extra) => ({ type: 'string', minLength: 1, maxLength: 2000, description, ...extra });
const flag = description => ({ type: 'boolean', description });
const id = text('Recording ID. Default: your own latest recording.', { maxLength: 64 });
const token = text('Only after reconnecting: the token that start returned.', { maxLength: 200 });

// own: arguments this command adds. person: arguments it shares with today's command for the person's browser.
// tool: the ones the tool definition shows; the rest are accepted and listed by "offview help --advanced".
const define = (name, person, positional, summary, own, tool) => {
  const properties = { ...BY_NAME.get(person).args.properties, ...own, token };
  return { name, tool: 'offview_' + name, person, positional, summary, own: Object.keys(own), properties, listed: [...tool, 'token'],
    schema: { type: 'object', properties, required: name === 'job' ? ['jobId'] : [], additionalProperties: false } };
};

export const EIGHT = [
  define('start', 'start', 'name',
    'Start recording this task, before the work begins. Offview opens its own browser with no window, records every tab in it and returns a private CDP address: connect your browser tool to it and work there. The result says which browser is recorded, agent or person.',
    {
      name: text('The recording’s title: a few words for the task. No names, amounts or other private details.', { maxLength: 200 }),
      chat: text('Address of the web conversation to record beside the work.'),
      profile: text('Keep and reuse sign-ins under this name. A person signs in once with "offview signin".', { maxLength: 120 }),
      video: { type: 'string', enum: ['auto', 'all', 'off'], description: 'Real tab video. auto (default): every tab on 4 or more processors, otherwise one tab at a time.' },
      show: flag('Open the browser in a visible window.'),
      browser: text('Path of the Chrome or Chromium to use.'),
      idleTimeout: { type: 'number', minimum: 0.01, maximum: 1440, description: 'Minutes without a client or page activity before it stops and saves. Default 30.' },
      foreground: flag('Command line only: stay running until the recording ends.'),
      private: text('Command line only: a new file for the whole answer, readable by this account only. The address and token are then not printed.'),
      attach: flag('Record tabs in the person’s own browser, when you already control it. Start first, then open your own new tab and add it. Never a tab that was already open.'),
      connect: flag('Work in the person’s own signed-in Chrome when you do not control it, or a site refuses the hidden browser. The answer says what they must click and how to connect. Recording starts after that.'),
    }, ['name', 'chat', 'profile', 'video', 'show', 'browser', 'idleTimeout', 'attach', 'connect', 'sessionKey']),
  define('status', 'status', undefined,
    'What is being recorded now, for how long, and what is missing from it. Also finishes a recording whose browser was closed or killed.',
    {}, []),
  define('say', 'say', 'text',
    'Add one message of the conversation to the recording, word for word: the person’s request, or your own reply. Never include a password or a code. Or give page instead of text, to mark an open tab as the chat page.',
    { page: { type: 'integer', description: 'Mark this open tab as the page the conversation is on, by its tabId from show.' } }, ['text', 'role', 'kind', 'at', 'page', 'id']),
  define('stop', 'stop', 'id',
    'Stop and save. "saved" means the library has confirmed its copy. Report any gap it names. It does not export.',
    { keepOpen: flag('Leave the agent’s browser open. It is no longer recorded.') }, ['id', 'keepOpen']),
  define('show', 'recording.get', 'id',
    'Read a recording: summary, tabs and steps. With list, your recordings, and how many are hidden because they belong to another task.',
    { list: flag('List recordings instead.') }, ['id', 'list', 'steps', 'limit']),
  define('export', 'recording.export', 'id',
    'Make files from a stopped recording. Returns a job ID at once; follow it with job. tabs: a folder with one video per tab, the whole task as one film and an index; watch names the film to look at first; state incomplete: some are missing. From the person’s browser: one ZIP, after they approve it. walkthrough: one video with a guide. html: one offline page. guide: written steps. skill: a reusable SKILL.md. file: the complete original, for opening on another computer. Names and emails are visible unless blur is on; pass on tellPerson.',
    {
      as: { type: 'string', enum: FORMATS, description: 'What to make.' },
      out: text('Where to save it: a new file, or for tabs a new folder. Default: the Offview exports folder. Person’s browser: only html, guide, file.'),
      withVideo: flag('Real tab video is in tabs, file and, without blur, walkthrough. Other formats cannot hold it yet.'),
      blurred: flag('Cover names, emails and amounts. Not for file.'),
      unblurred: flag('Only when the person asks: without blur although it is on for this recording. What they hid by hand stays hidden.'),
      wait: flag('Wait until the job ends.'),
      ...Object.fromEntries(['fps', 'cut', 'zoom', 'presentation'].map(k => [k, BY_NAME.get('media.direct').args.properties[k]])),
    }, ['id', 'as', 'out', 'blurred', 'wait']),
  define('job', 'media.job', 'jobId',
    'Progress and files of an export. Works after a reconnect or restart.',
    {
      jobId: text('The job ID that export returned.', { maxLength: 64 }),
      wait: flag('Wait until the job ends. Stopping the wait does not cancel it.'),
      cancel: flag('Cancel the job.'),
      retry: flag('Make only the files an incomplete job lacks.'),
    }, ['jobId', 'wait', 'cancel', 'retry']),
  define('studio', 'studio.open', 'id',
    'Open a recording, or the library, in a window. Only when the person asks to watch. Needs a screen.',
    { file: text('A recording file (export as file) to add to this library and open.') }, ['id', 'file']),
];
export const EIGHT_BY_NAME = new Map(EIGHT.map(c => [c.name, c]));
export const EIGHT_BY_TOOL = new Map(EIGHT.map(c => [c.tool, c]));

export const EIGHT_TOOLS = EIGHT.map(c => ({
  name: c.tool, title: c.name, description: c.summary,
  inputSchema: { type: 'object', properties: Object.fromEntries(c.listed.map(k => [k, c.properties[k]])), required: c.schema.required },
  annotations: { readOnlyHint: ['status', 'show', 'job'].includes(c.name), destructiveHint: false, idempotentHint: ['status', 'show'].includes(c.name), openWorldHint: false },
}));

const NEXT = {
  bad_request: 'Run "offview help" and the command name for its options.',
  unknown_command: 'Run "offview help" for the commands.',
  not_found: 'Run "offview show --list" for the recordings of this task. Use the shell or token that started the recording.',
  conflict: 'Run "offview status" to see what is recording.',
  disabled: 'Ask the person to turn on Offview Settings > Agent control.',
  forbidden: 'Ask the person. Only they can allow this in Offview Settings > Agent control.',
  needs_person: 'Ask the person to do this step, then try again.',
  unavailable: 'Run "offview doctor" to find what is not running.',
  timeout: 'Run "offview status" before repeating the command. It may have finished.',
  cancelled: 'Run "offview status" to see what was done.',
  export_failed: 'The recording is safe. Try the export again, or choose another format.',
  internal: 'Run "offview doctor", then try once more.',
};
// Every error of the eight commands ends with a next step.
export function explain(error) {
  if (error.code === 'EEXIST') return { code: 'bad_request', message: error.message, hint: 'That file already exists. Choose another out name, or add --force on the command line.' };
  if (error.code === 'ENOSPC' || error.code === 'EDQUOT' || /^(ENOSPC|EDQUOT)\b/.test(error.message)) {
    return { code: 'unavailable', message: 'The disk is full: Offview could not write its files.', hint: 'Make room on the disk, then run the command again. What was recorded so far is kept.' };
  }
  if (/^Profile in use/.test(error.message)) {
    return { code: 'conflict', message: error.message, hint: 'Stop that recording or close its sign-in window first, or use another --profile name.' };
  }
  const out = error instanceof OffviewError ? error.toJSON()
    : { code: NEXT[error.code] ? error.code : 'internal', message: error.message, ...(error.hint && { hint: error.hint }) };
  return { ...out, hint: out.hint || NEXT[out.code] || NEXT.internal };
}
const fail = (code, message, hint) => { throw new OffviewError(code, message, hint); };

// The real parts. Tests pass their own.
export const PARTS = {
  chromeAsk,
  asideCaller,
  permission: async dir => (await import('./permission.mjs')).agentPermission(dir),
  startTask: async (...a) => (await import('./keeper.mjs')).startTask(...a),
  taskStatus: async (...a) => (await import('./keeper.mjs')).taskStatus(...a),
  stopTask: async (...a) => (await import('./keeper.mjs')).stopTask(...a),
  callTask: async (...a) => (await import('./keeper.mjs')).callTask(...a),
  callLibrary: async (...a) => (await import('./library.mjs')).callLibrary(...a),
  savedRecord: async (...a) => (await import('./library.mjs')).savedRecord(...a),
  wholeLog: async (...a) => (await import('./chat-source.mjs')).wholeLog(...a),
  appendChat: async (...a) => (await import('./library.mjs')).appendChat(...a),
  listRecordings: async (...a) => (await import('./library.mjs')).listRecordings(...a),
  openStudio: async (...a) => (await import('./library.mjs')).openStudio(...a),
  createJob: async (...a) => (await import('./jobs.mjs')).createJob(...a),
  readJob: async (...a) => (await import('./jobs.mjs')).readJob(...a),
  cancelJob: async (...a) => (await import('./jobs.mjs')).cancelJob(...a),
  retryJob: async (...a) => (await import('./jobs.mjs')).retryJob(...a),
  waitForJob: async (...a) => (await import('./jobs.mjs')).waitForJob(...a),
};

// The person's browser is set up when the bridge was registered for one. An install made only for agent browsers has
// a token too, but no browser in its record.
const targets = dir => JSON.parse(fs.readFileSync(path.join(dir, 'install.json'), 'utf8')).targets;
export function personSetUp(dir = agentDir()) {
  if (!fs.existsSync(tokenFile(dir))) return false;
  try { return targets(dir)?.length > 0; }
  catch (e) { return e.code === 'ENOENT'; }
}
// On Windows several browsers share one registration, so the record does not say which one is connected.
function onlyAside(dir) {
  if (process.platform === 'win32') return false;
  try { return targets(dir).every(t => t.browser === 'aside'); } catch { return false; }
}

const PERSON_ONLY = ['attach', 'connect', 'tabIds', 'windowId', 'groupId', 'urls', 'follow', 'workspace'];
const AGENT_ONLY = ['profile', 'chat', 'browser', 'show', 'foreground', 'private', 'idleTimeout', 'video'];
const STOP_PERSON_ONLY = ['open', 'export', 'presentation', 'cut', 'zoom'];
const CUTTING = ['fps', 'cut', 'zoom', 'presentation'];
const option = key => '--' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
const given = (args, keys) => keys.filter(k => args[k] !== undefined && args[k] !== false);

const without = (args, keys) => Object.fromEntries(Object.entries(args).filter(([k]) => !keys.includes(k)));

/* ctx: { dir, env, meta, agent, offview (the person's browser), parts, signal, mcp, notify, ready } */
class Command {
  constructor(name, args, ctx) {
    this.name = name;
    this.args = args;
    this.ctx = ctx;
    this.dir = ctx.dir || agentDir();
    this.parts = ctx.parts || PARTS;
    this.notify = ctx.notify || (() => {});
    const env = ctx.env || process.env;
    const { owner, token: fresh } = identity(args.token ? { OFFVIEW_TASK_TOKEN: args.token } : env, ctx.meta, ctx.agent);
    this.coding = codingClient(ctx.agent, env, ctx.meta);
    this.owner = owner;
    // Every start names the token later shells need, also when this shell brought it along.
    this.token = fresh ?? args.token ?? givenToken(env);
    this.who = { dir: this.dir, owner };
  }

  person(cmd = EIGHT_BY_NAME.get(this.name).person, args = this.args, extra) {
    return { person: { cmd, args: without(args, ['token', ...EIGHT_BY_NAME.get(this.name).own.filter(k => k !== 'name' && k !== 'jobId')]), ...extra } };
  }

  async granted() {
    return (this.grant ??= await this.parts.permission(this.dir)).granted;
  }

  async aside() {
    this.isAside ??= await this.parts.asideCaller({ agent: this.ctx.agent }) ?? 'unknown';
    // An agent Offview cannot place can still see, end and recover its own recording.
    if (this.isAside === 'unknown' && !['status', 'say', 'stop'].includes(this.name)) {
      fail('conflict', 'Offview cannot tell whether this command runs inside Aside, so it did not open a browser.',
        'In Aside, use the Offview Record This skill. Anywhere else, add --agent NAME with your own name, or set OFFVIEW_AGENT.');
    }
    return this.isAside === true;
  }

  // Reading an agent's recordings can open its hidden browser or the library's, so an Aside task never gets that far:
  // its own recordings are in Aside.
  async used(folder) { return fs.existsSync(path.join(this.dir, folder)) && !await this.aside(); }

  async refuseAside() {
    if (await this.aside()) fail('conflict', 'Aside keeps its own recordings. Offview does not open another browser for an Aside task.', 'Open Offview in Aside to see them.');
  }

  async tasks() {
    if (!await this.used('browsers')) return [];
    const status = await this.parts.taskStatus(this.who, { notify: this.notify });
    this.found = status;
    return status.tasks.filter(t => t.yours);
  }

  async inLibrary(id) {
    return RECORDING.test(id) && fs.existsSync(path.join(this.dir, 'library', 'tasks', id + '.json')) && !await this.aside();
  }

  // This caller's live recording in the person's browser, or null.
  async personLive() {
    if (!personSetUp(this.dir)) return null;
    const { sessionKey } = this.args;
    const st = await this.ctx.offview.call('status', sessionKey === undefined ? {} : { sessionKey }, { timeoutMs: 5000 }).catch(() => null);
    return st?.recording ? st : null;
  }

  // Which live recording the caller means: { id } in an agent browser, or null for the person's browser.
  async live(states) {
    const { id } = this.args;
    const tasks = await this.tasks();
    if (id && id !== 'latest') {
      const task = tasks.find(t => t.id === id);
      if (task || await this.inLibrary(id)) return { id, live: !!task };
      return null;
    }
    const mine = tasks.filter(t => states.includes(t.state));
    if (!mine.length) return null;
    const person = await this.personLive();
    if (mine.length + (person ? 1 : 0) > 1) {
      const ids = [...mine.map(t => t.id), ...(person ? [person.sessionId] : [])];
      fail('conflict', 'This task has more than one recording: ' + ids.join(', ') + '.', 'Repeat the command with the recording ID you mean.');
    }
    return { id: mine[0].id, live: true };
  }

  needPerson(message) {
    if (!personSetUp(this.dir)) fail(this.name === 'show' || this.name === 'export' ? 'not_found' : 'conflict', message,
      'Run offview start "Task name" before the work. If another shell started it, set OFFVIEW_TASK_TOKEN to the token that start returned.');
  }

  async start() {
    const { args } = this;
    if (args.chat && !/^https?:\/\//i.test(args.chat)) fail('bad_request', 'chat must be an http or https address.', 'Copy the address of this conversation from the browser.');
    const aside = await this.aside();
    if (aside) fail('conflict', ASIDE_START.message,
      ASIDE_START.hint + ' If its page does not open, the person loads Offview once on Aside’s Extensions page: Developer mode, Load unpacked, ' + EXTENSION);
    const personal = given(args, PERSON_ONLY);
    if (args.scope && args.scope !== 'all') personal.push('scope');
    if (args.screen && args.screen !== 'off') personal.push('screen');
    const agentOnly = given(args, AGENT_ONLY);
    if (personal.length && agentOnly.length) {
      fail('bad_request', option(personal[0]) + ' is for the person’s browser and ' + option(agentOnly[0]) + ' is for the agent’s own browser.', 'Leave one of them out.');
    }
    if (args.foreground && this.ctx.mcp) fail('bad_request', 'foreground works only on the command line.', 'Leave it out. The recording keeps running after this call.');
    if (args.private && this.ctx.mcp) fail('bad_request', 'private works only on the command line.', 'Leave it out.');
    const granted = !personal.length && await this.granted();
    if (!granted) {
      const setUp = personSetUp(this.dir);
      if ((args.attach || args.connect) && !setUp) {
        fail('needs_person', 'Offview is not set up in the person’s own Chrome yet.', 'Run: offview install --browsers chrome. Then the person loads the folder it names on Chrome’s Extensions page (Developer mode, Load unpacked) and turns on Offview Settings > Agent control.');
      }
      if (agentOnly.length || !(setUp || personal.length)) {
        await this.granted();
        fail('needs_person', 'Offview needs one answer from the person before agents can record in their own browser.', 'Ask the person. When they agree, run: ' + this.grant.command);
      }
      const notice = !personal.length && this.grant ? 'Recording in the person’s own browser, as before. Offview can also record in a separate browser with no window: the person allows it once with: ' + this.grant.command : undefined;
      // Two tasks can use one agent name, so a named start that brings no key of its own gets one.
      const key = (args.sessionKey ?? this.ctx.offview.sessionKey) === undefined && (args.attach || args.connect || args.name !== undefined) ? 'task-' + secret().slice(0, 32) : undefined;
      const add = { browser: 'person', ...(key && { sessionKey: key, sessionKeyEnv: 'OFFVIEW_SESSION_KEY' }), ...(notice && { notice }) };
      if (args.connect) {
        const extra = [...personal.filter(k => k !== 'connect'), ...given(args, ['autopilot'])];
        if (extra.length) fail('bad_request', option(extra[0]) + ' does not go with --connect.', 'Leave it out.');
        const start = without(this.person('start').person.args, ['sessionKey', 'connect']);
        return { result: { recording: false, ...add, connect: {
          ask: await this.parts.chromeAsk(this.dir), module: OWN_CHROME, start,
          use: 'const tabs = await ownTabs(chromium, connect.start); const page = await tabs.newPage();' } } };
      }
      return this.person('start', { ...args, ...(key && { sessionKey: key }) }, { add });
    }
    if (args.autopilot) fail('bad_request', '--autopilot works only in the person’s browser.', 'Use --idle-timeout, and "offview export" after Stop.');
    const capture = Object.fromEntries(['quality', 'strict', 'label'].filter(k => args[k] !== undefined).map(k => [k, args[k]]));
    const minutes = args.idleTimeout ?? 30;
    const signIn = args.profile ? 'If a site still asks for a sign-in: stop, ask the person to run offview signin URL --profile ' + JSON.stringify(args.profile) + ' again, then start again.'
      : 'If a site needs the person’s account: stop, ask the person to run offview signin URL --profile NAME once, then start again with --profile NAME.';
    const running = (await this.tasks()).filter(t => t.state === 'recording').map(t => t.id);
    // Made before the start: a recording whose token could not be written down could not be stopped by its agent.
    const file = args.private && this.reserve(args.private);
    const finish = result => this.keep(file, { ...result, browser: 'agent', signIn, ...(this.token && { token: this.token, tokenEnv: 'OFFVIEW_TASK_TOKEN' }),
      ...(running.length && { alsoRecording: running, note: 'This task was already recording. If you meant to go on with ' + running.join(', ') + ', stop this new one and connect to the earlier address again. Otherwise stop the earlier one: offview stop ' + running[0] }) });
    const options = {
      ...this.who, coding: this.coding, name: args.name?.trim() || 'Task', profile: args.profile, browser: args.browser && path.resolve(args.browser),
      show: !!args.show, foreground: !!args.foreground, idleMs: minutes * 60000, chat: args.chat, video: args.video || 'auto', capture,
    };
    if (!this.ctx.mcp && process.stderr.isTTY) this.notify('Opening a browser with no window. This takes a few seconds.');
    const ready = result => { if (args.foreground) this.ctx.ready?.(finish(result)); };
    let result;
    try { result = await this.parts.startTask(options, { ready, notify: this.notify }); }
    catch (error) { if (file && !fs.statSync(file).size) fs.rmSync(file); throw error; }
    return { result: args.foreground ? undefined : finish(result) };
  }

  reserve(name) {
    const out = name.replace(/^~(?=[\\/])/, os.homedir());   // PowerShell leaves ~ to the program
    try { return writePrivateFile(out, '', { dir: this.dir }); }
    catch (error) {
      if (error.code === 'EEXIST') fail('bad_request', out + ' already exists.', 'Give --private a new file name for each recording.');
      if (error.code === 'ENOENT') fail('bad_request', 'The folder of ' + out + ' does not exist.', 'Give --private a file in a folder that exists, outside the project.');
      throw error;
    }
  }

  keep(file, result) {
    if (!file) return result;
    // The recording runs by now. Without its token nobody could stop it, so an answer that cannot be kept is printed.
    try { writePrivateFile(file, JSON.stringify(result, null, 2) + '\n', { dir: this.dir, overwrite: true }); }
    catch (error) { return { ...result, note: `This answer could not be written to ${file} (${error.code || error.message}). Keep the address and token yourself, and never print them again.` }; }
    const { address, token, ...rest } = result;
    // a coding agent's session is recognised by itself
    return { ...rest, private: file, next: token ? 'The address and token are in this file. Read them from there, and never print them.'
      : 'The address is in this file. Read it from there, and never print it. This session needs no token.' };
  }

  async status() {
    if (!await this.used('browsers') && (!await this.granted() || await this.aside())) return this.person();
    const yours = await this.tasks();
    const { tasks = [], recovered } = this.found || {};
    const person = await this.personLive();
    return { result: { recording: !!person || yours.some(t => t.state === 'recording'), tasks: tasks.map(t => ({ ...t, browser: 'agent' })),
      ...(recovered?.length && { recovered }), ...(person && { person: { ...person, browser: 'person' } }),
      ...(!yours.length && !person && { note: 'No recording of this task is running. To see one that has ended: offview show' }) } };
  }

  async say() {
    const { page, text: words } = this.args;
    if ((page === undefined) === (words === undefined)) {
      fail('bad_request', 'Give the words that were said, or --page with the tab the conversation is on.', 'For example: offview say "Please order the parts" --role person');
    }
    if (page !== undefined) return this.markPage(page);
    // saving: Stop is waiting for the closing reply of a chat page
    const found = await this.live(['recording']) || await this.live(['saving']) || (!this.args.id && await this.used('library') && !await this.personLive() && await this.latest());
    if (!found) { this.needPerson('This task is not recording.'); return this.person(); }
    if (!found.live) return this.sayAfterStop(found.id);
    const args = without(this.args, ['token', 'sessionKey', 'id']);
    try {
      return { result: { ...await this.parts.callTask({ ...this.who, id: found.id }, 'say', args, { signal: this.ctx.signal }), browser: 'agent' } };
    } catch (error) {
      // The wait ended while these words were on their way: they join the saved copy instead.
      if (!['conflict', 'not_found'].includes(error.code) || (await this.tasks()).some(t => t.id === found.id && t.state === 'recording')) throw error;
      for (const end = Date.now() + 30000; Date.now() < end; await delay(500)) {
        if (await this.inLibrary(found.id)) return this.sayAfterStop(found.id, true);
      }
      throw error;
    }
  }

  async markPage(tabId) {
    const extra = given(this.args, ['role', 'kind', 'at']);
    if (extra.length) fail('bad_request', option(extra[0]) + ' goes with words, not with --page.', 'Leave it out.');
    const found = await this.live(['recording']);
    if (!found) {
      this.needPerson('This task is not recording.');
      const { id, sessionKey } = this.args;
      return this.person('chat.page', { tabId, ...(id !== undefined && { id }), ...(sessionKey !== undefined && { sessionKey }) });
    }
    if (!found.live) fail('conflict', 'This recording has stopped, so its chat page can no longer be set.', 'Use offview start "Task name" --chat URL next time.');
    return { result: { ...await this.parts.callTask({ ...this.who, id: found.id }, 'chat.page', { tabId }, { signal: this.ctx.signal }), browser: 'agent' } };
  }

  // The closing reply usually comes after Stop: it still joins the saved recording for a short while.
  async sayAfterStop(id, sentInTime) {
    const { recording } = await this.parts.callLibrary({ ...this.who, id }, 'recording.get', { steps: false });
    const ts = recording.endedAt;
    if (!sentInTime && !(Date.now() - ts <= LATE_CHAT_MS)) fail('conflict', 'This recording stopped more than three minutes ago.', 'Start a new recording with offview start "Task name".');
    const { text, role = 'agent', kind } = this.args;
    await this.parts.appendChat({ ...this.who, id }, { rows: [{ ts, role, text, ...(kind && { intent: kind }) }], src: 'post' });
    return { result: { id, added: 1, afterStop: true, browser: 'agent' } };
  }

  async stop() {
    // A recording that ended by itself is what a late Stop means, unless one can run in the person's browser.
    const found = await this.live(['recording', 'saving', 'open', 'interrupted']) || (!this.args.id && !personSetUp(this.dir) && await this.latest());
    if (!found) {
      this.needPerson('This task is not recording.');
      if (this.args.keepOpen) fail('bad_request', '--keep-open is for the agent’s own browser.', 'Leave it out. Stop never closes the person’s browser.');
      return this.person();
    }
    const extra = given(this.args, STOP_PERSON_ONLY);
    const wanted = this.args.export;
    if (extra.length && !(extra.length === 1 && wanted && !wanted.video && !wanted.sop && !wanted.walkthrough)) {
      fail('bad_request', option(extra[0]) + ' does not apply to a recording in the agent’s own browser.', 'Stop first, then run: offview export ' + found.id + ' --as walkthrough');
    }
    const { takeAway, ...result } = found.live ? await this.parts.stopTask({ ...this.who, id: found.id, keepOpen: !!this.args.keepOpen }, { notify: this.notify })
      : { ...await this.parts.callLibrary({ ...this.who, id: found.id }, 'recording.get', { steps: false }), id: found.id, state: 'saved', saved: true, already: true, note: 'This recording had already stopped. It is saved.' };
    return { result: { ...result, browser: 'agent', ...(result.state === 'saved' && {
      kept: 'Only on this machine. To give the person the complete original, run: offview export ' + found.id + ' --as file' }) } };
  }

  async latest() {
    const mine = (await this.tasks()).filter(t => t.state !== 'open').sort((a, b) => a.ageMs - b.ageMs)[0];
    if (mine) return { id: mine.id, live: true };
    const saved = await this.used('library') && (await this.parts.listRecordings({ ...this.who, limit: 1 })).recordings[0];
    if (!saved) return null;
    if (!personSetUp(this.dir)) return { id: saved.id };
    const { sessionKey } = this.args;
    const person = await this.ctx.offview.call('recording.get', { id: 'latest', steps: false, ...(sessionKey !== undefined && { sessionKey }) }, { timeoutMs: 5000 }).catch(() => null);
    return person && person.recording.startedAt > saved.startedAt ? null : { id: saved.id };
  }

  async find() {
    const { id } = this.args;
    const named = id && id !== 'latest';
    if (named && await this.inLibrary(id)) return { id };
    const found = named ? await this.live([]) : await this.latest();
    const task = found?.live && this.found.tasks.find(t => t.id === found.id);
    if (task && task.state !== 'recording') {
      fail('conflict', task.state === 'saving' ? 'This recording is still being saved' + (task.chat?.pending ? ' and waits for the closing reply of the chat.' : '.')
        : 'This recording is not in the library yet: ' + task.state + '.',
      task.state === 'saving' ? 'Run offview status until it is saved, then repeat the command.' : 'Run: offview stop ' + task.id + ' to save it.');
    }
    return found;
  }

  async show() {
    if (this.args.list) return this.list();
    const found = await this.find();
    if (!found) { this.needPerson('No recording of this task was found.'); return this.person(); }
    if (this.args.raw) fail('forbidden', 'Unblurred text is not returned to agents from the library.', 'To give the person the complete original, run: offview export ' + found.id + ' --as file');
    const args = without(this.args, ['token', 'sessionKey', 'id', 'list', 'raw']);
    const run = found.live ? this.parts.callTask : this.parts.callLibrary, get = () => run({ ...this.who, id: found.id }, 'recording.get', args, { signal: this.ctx.signal });
    let shown = await get();
    const { chat, added } = !found.live && await this.logChat(found.id) || {};
    if (added) shown = await get();
    // whether it is saved is said with every answer: a recording that says overflow has little else to confirm it by
    const state = found.live ? this.found?.tasks?.find(t => t.id === found.id)?.state : 'saved';
    return { result: { ...shown, ...(chat && { chat }), ...(state && { state, saved: state === 'saved' }), browser: 'agent' } };
  }

  // What a saved recording has of its agent's log. A chat that no reader could get in time is read again here.
  async logChat(id) {
    const record = await this.parts.savedRecord(this.dir, id), coding = record?.chat?.source === 'log' && record.chat.log;
    if (!coding || record.owner !== this.owner) return;
    const who = { ...this.who, id }, { signal } = this.ctx;
    const { chat, endedAt } = await this.parts.appendChat(who, { rows: [], src: coding.kind, agent: coding.kind }, { signal });
    if (!chat || chat.saved === 'log' || chat.pending || !endedAt) return { chat };
    this.notify('The chat is not in this recording. Reading the log again.');
    const read = await this.parts.wholeLog({ coding, id, key: record.key, from: record.startedAt, to: endedAt,
      whole: (kind, reply) => this.parts.appendChat(who, { whole: { kind, reply } }, { signal }) });
    return { chat: read.linked && read.chat || chat, added: read.linked };
  }

  async list() {
    const { limit = 20, sessionKey, raw } = this.args;
    const library = await this.used('library') ? await this.parts.listRecordings({ ...this.who, limit }) : { recordings: [], hidden: 0 };
    let person = { recordings: [] }, unread;
    if (personSetUp(this.dir)) {
      try { person = await this.ctx.offview.call('recordings.list', { limit, ...(sessionKey !== undefined && { sessionKey }), ...(raw && { raw }) }); }
      catch (error) {
        if (!await this.used('library')) throw error;
        unread = 'Recordings in the person’s browser could not be read: ' + error.message;
      }
    }
    const recordings = [...library.recordings.map(r => ({ ...r, browser: 'agent' })), ...person.recordings.map(r => ({ ...r, browser: 'person' }))]
      .sort((a, b) => b.startedAt - a.startedAt).slice(0, limit);
    const hidden = library.hidden + (person.hidden || 0);
    return { result: { recordings, hidden, ...(hidden && { note: hidden + (hidden === 1 ? ' recording belongs to another task and is not shown.' : ' recordings belong to other tasks and are not shown.') + ' The person sees every recording in Studio.' }), ...(unread && { unread }) } };
  }

  async export() {
    const { args } = this;
    if (args.as === undefined) {
      if (args.out === undefined) fail('bad_request', 'Choose what to make.', 'Add --as ' + FORMATS.join(', --as ') + '. Without --as, --out FILE writes the masked session file.');
      const extra = given(args, ['withVideo', 'blurred', 'unblurred', 'wait', ...CUTTING]);
      if (extra.length) fail('bad_request', option(extra[0]) + ' needs a format.', 'Add --as walkthrough, for example.');
    } else if (args.raw) fail('bad_request', '--raw does not go with --as.', 'Use --as file for the complete original.');
    if (args.blurred && args.unblurred) fail('bad_request', 'Choose --blurred or --unblurred, not both.');
    if (args.blurred && args.as === 'file') fail('bad_request', 'A file is always the complete original.', 'For a covered version use another format, such as --as html --blurred.');
    const found = await this.find();
    if (!found) { this.needPerson('No recording of this task was found.'); return args.as === undefined ? this.person() : this.personExport(); }
    if (found.live) fail('conflict', 'This recording is still running.', 'Run: offview stop ' + found.id);
    if (args.as !== undefined && args.out === '-') fail('bad_request', '--as writes files.', 'Give --out a file or folder name.');
    const { signal } = this.ctx;
    if (args.as === undefined) {
      if (args.out === '-' && this.ctx.mcp) fail('bad_request', 'out needs a file name.');
      const { dump, redacted } = await this.parts.callLibrary({ ...this.who, id: found.id }, 'recording.export', {}, { signal });
      if (args.out === '-') return { result: dump };
      return { result: { id: found.id, ...this.write(args.out, JSON.stringify(dump)), redacted, browser: 'agent' } };
    }
    const out = args.out === undefined ? null : preparePrivateFile(args.out, this.files()).file;
    const options = { ...(args.withVideo && !['tabs', 'file'].includes(args.as) && { withVideo: true }), ...(args.blurred && { blurred: true }), ...(args.unblurred && { unblurred: true }),
      ...Object.fromEntries(CUTTING.filter(k => args[k] !== undefined).map(k => [k, args[k]])) };
    const job = await this.parts.createJob({ ...this.who, recording: found.id, as: args.as, out, options });
    return { result: { ...args.wait ? await this.parts.waitForJob({ ...this.who, jobId: job.jobId }, { signal }) : job, browser: 'agent' } };
  }

  files() { return { dir: this.dir, mcp: !!this.ctx.mcp, overwrite: !!this.ctx.overwrite }; }

  write(out, data) {
    return { file: writePrivateFile(out, data, this.files()), bytes: Buffer.byteLength(data) };
  }

  // An export under a name Offview chooses: an earlier one of the same recording stays, the new one gets a number.
  writeNew(name, data) {
    const { name: base, ext } = path.parse(name);
    for (let n = 1; ; n++) {
      try { return writePrivateFile(n > 1 ? `${base}-${n}${ext}` : name, data, { dir: this.dir, mcp: true }); }
      catch (e) { if (e.code !== 'EEXIST' || n >= 1000) throw e; }
    }
  }

  // The same six formats for a recording in the person's browser, made by its own commands with its own permissions.
  async personExport() {
    const { as, out, withVideo, blurred, unblurred, wait, sessionKey, id = 'latest' } = this.args;
    if (withVideo) fail('forbidden', 'Real video from the person’s browser is exported only with their approval.', 'Use --as tabs. Offview asks the person.');
    // tabs, which the person approves, follow the blur of the recording; file is the original; all others are blurred for an agent
    if (blurred) {
      if (as === 'tabs') fail('bad_request', 'A recording in the person’s browser is exported with the blur that is set there.', 'Leave --blurred out. The person can switch blur on in Studio.');
      fail('bad_request', '--as ' + as + ' from the person’s browser is always blurred for an agent.', 'Leave --blurred out.');
    }
    if (unblurred && as !== 'file') {
      fail('forbidden', 'Agents cannot switch off the blur of a recording in the person’s browser.', as === 'tabs' ? 'The person can switch it off in Studio. Then export again without --unblurred.'
        : 'Leave --unblurred out to get it blurred. The person can export it without blur in Studio.');
    }
    const { offview, signal } = this.ctx;
    const target = { id, ...(sessionKey !== undefined && { sessionKey }) };
    const call = (cmd, args) => offview.call(cmd, { ...target, ...args }, { signal });
    const done = (recording, files, more) => ({ result: { recording, as, state: 'done', result: { files, ...more }, browser: 'person' } });
    const save = (recording, name, data, more) => {
      const written = out === undefined ? this.writeNew(name, data) : this.write(out, data).file;
      return done(recording, [{ path: written, bytes: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex') }], more);
    };
    if (out !== undefined) {
      if (['tabs', 'walkthrough', 'skill'].includes(as)) fail('bad_request', '--out does not apply to ' + as + ' from the person’s browser.', 'Leave it out. The result gives the path.');
      preparePrivateFile(out, this.files());
    }
    const cutting = Object.fromEntries(CUTTING.filter(k => this.args[k] !== undefined).map(k => [k, this.args[k]]));
    if (as !== 'walkthrough' && Object.keys(cutting).length) fail('bad_request', option(Object.keys(cutting)[0]) + ' applies only to a walkthrough here.', 'Leave it out.');
    if (as === 'walkthrough') {
      const job = await offview.direct(id, { ...target, presentation: 'plain', ...cutting, wait: !!wait, signal });
      return { result: { ...job, as, state: job.status, browser: 'person' } };
    }
    if (as === 'tabs') {
      if (!RECORDING.test(id)) fail('bad_request', 'The person approves this export by recording ID.', 'Run "offview show --list" and repeat with the ID.');
      this.notify('Offview asks the person to approve this export within 90 seconds.');
      const [item] = await cleanExport(offview, [id], { signal });
      if (item.status !== 'done') fail(item.error?.code || 'export_failed', item.error?.message || 'The export did not finish.');
      return done(id, [item.zip], { rawPixels: true });
    }
    if (as === 'skill') {
      const res = await call('recording.skill');
      return done(res.id, [{ path: saveSkill(res, this.dir).file }]);
    }
    if (as === 'html') {
      const res = await call('recording.handoff');
      return save(res.id, 'offview-' + res.id + '.html', res.html);
    }
    if (as === 'guide') {
      const res = await call('recording.sop');
      return save(res.id, 'offview-' + res.id + '.md', res.markdown);
    }
    const res = await call('recording.export', { raw: true });
    return save(res.id, 'offview-' + res.id + '.json', JSON.stringify(res.dump), { omitted: ['Window and screen video'] });
  }

  async job() {
    const { jobId, wait, cancel, retry } = this.args;
    if (cancel && (wait || retry)) fail('bad_request', 'Choose cancel alone.');
    if (AGENT_JOB.test(jobId)) {
      await this.refuseAside();
      const target = { ...this.who, jobId };
      if (retry) { const job = await this.parts.retryJob(target); if (!wait) return { result: job }; }
      const run = cancel ? this.parts.cancelJob(target) : wait ? this.parts.waitForJob(target, { signal: this.ctx.signal, timeoutMs: this.ctx.timeoutMs }) : this.parts.readJob(target);
      return { result: await run };
    }
    if (retry) fail('bad_request', 'Only an export of an agent’s own recording can be continued.');
    if (!validJobId(jobId)) fail('bad_request', 'That is not a job ID.', 'Use the jobId that "offview export" returned.');
    return this.person(cancel ? 'media.cancel' : 'media.job', undefined, { wait: !!wait });
  }

  async studio() {
    const { id, file, t } = this.args;
    if (id && file) fail('bad_request', 'Give a recording ID or a file, not both.');
    if (file) {
      await this.refuseAside();
      const full = path.resolve(file);
      if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) fail('not_found', 'No file at ' + full + '.', 'Check the path. A recording file is made with "offview export ID --as file".');
      return { result: await this.parts.openStudio({ ...this.who, file: full }, { notify: this.notify }) };
    }
    if (id && (await this.tasks()).some(task => task.id === id)) fail('conflict', 'This recording is still running.', 'Run: offview stop ' + id);
    const here = id ? await this.inLibrary(id) : await this.used('library') || await this.granted() && !await this.aside();
    if (here || !personSetUp(this.dir)) await this.refuseAside();
    if (here || !personSetUp(this.dir)) return { result: await this.parts.openStudio({ ...this.who, ...(id && { id }), ...(t !== undefined && { t }) }, { notify: this.notify }) };
    // The connected browser would come to the front with Studio. An Aside task gets that only in Aside itself.
    if (!onlyAside(this.dir)) await this.refuseAside();
    return this.person();
  }
}

export async function runCommand(name, args, ctx) {
  const command = EIGHT_BY_NAME.get(name);
  const error = checkValue(command.schema, args);
  if (error) fail('bad_request', error);
  return new Command(name, args, ctx)[name]();
}

const line = (left, right) => '  ' + left.padEnd(34) + right;
export const HELP = [
  'Usage: offview <command>',
  '',
  'Records an agent’s browser work and chat in the background, with no open screen.',
  '',
  line('start "TASK"', 'Open a browser with no window, record it, and return its address.'),
  line('status', 'What is recording, and what is missing.'),
  line('say "TEXT" [--role person]', 'Add one message of the chat.'),
  line('stop [ID]', 'Stop and save.'),
  line('show [ID] | show --list', 'Read a recording, or list them.'),
  line('export [ID] --as FORMAT', FORMATS.join(', ') + '. Returns a job ID.'),
  line('job JOB_ID [--wait | --cancel]', 'Follow or cancel an export.'),
  line('studio [ID | FILE]', 'Open a recording or the library for the person.'),
  '',
  'For the person',
  line('install, uninstall', 'Set up Offview, or remove it.'),
  line('doctor', 'Check the setup.'),
  line('signin [URL] --profile NAME', 'Sign in once for later recordings. Needs a screen.'),
  '',
  'offview help COMMAND shows its options. offview help --advanced lists everything else.',
  'If start returns a token, set OFFVIEW_TASK_TOKEN to it in every later shell of this task.',
].join('\n');

export function commandHelp(name) {
  const c = EIGHT_BY_NAME.get(name);
  const own = c.positional ? ' [' + (name === 'start' ? 'NAME' : c.positional === 'id' ? 'ID' : c.positional === 'jobId' ? 'JOB_ID' : 'TEXT') + ']' : '';
  const shown = [...c.listed.filter(k => k !== c.positional && k !== 'token'), ...(name === 'start' ? ['private', 'foreground'] : [])];
  return ['Usage: offview ' + name + own + (shown.length ? ' [options]' : ''), '', c.summary, ...(shown.length ? ['',
    ...shown.map(k => line(name === 'studio' && k === 'file' ? 'FILE' : name === 'show' && k === 'steps' ? '--no-steps' : k === 'tabIds' ? '--tabs ID,ID' : option(k) + (c.properties[k].type === 'boolean' ? '' : c.properties[k].enum ? ' ' + c.properties[k].enum.join('|') : ' ' + k.toUpperCase()),
      name === 'show' && k === 'steps' ? 'Leave the steps out.' : c.properties[k].description))] : [])].join('\n');
}
