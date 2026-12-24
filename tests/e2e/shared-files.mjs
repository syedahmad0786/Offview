// What the files meant for sharing hold as text (a value drawn in a picture or video is not looked for here), whether words of a web page stay words in them, and what is left running or on
// disk after Stop, a crash and uninstall. Made-up words only, in a home folder made for this test. Every check runs;
// the script fails at the end when one did not hold.
//   node tests/e2e/shared-files.mjs [files|terminal|left|uninstall]
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { chromium } from 'playwright';

for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'GROK_SESSION_ID', 'OFFVIEW_TASK_TOKEN', 'OFFVIEW_AGENT_DIR', 'OFFVIEW_EXPORT_DIR', 'OFFVIEW_MEDIA_DIR']) delete process.env[key];
const testing = process.env.OFFVIEW_CHROME_FOR_TESTING ||= chromium.executablePath();
const stock = process.env.OFFVIEW_STOCK_CHROME || '/usr/bin/google-chrome-stable';
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sf-')));
const PERSON = 'jordan-examplesson';
const home = path.join(base, 'home', PERSON), temp = path.join(base, 'tmp'), work = path.join(home, 'project');
for (const folder of [work, temp]) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: home, TMPDIR: temp, SHELL: '/bin/bash', CLAUDE_CONFIG_DIR: path.join(home, '.claude') });
for (const key of ['XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME']) delete process.env[key];

const { fixtureLog, thread, writeLog } = await import('../coding-fixture.mjs');
const { claudeStandIn } = await import('../terminal-fixture.mjs');
const { agentDir } = await import('../../agent/paths.mjs');
const { endLibrary, libraryRoot, savedRecord } = await import('../../agent/library.mjs');
const { callTask, extensionPage } = await import('../../agent/keeper.mjs');
const { activeTasks, identity, taskRoot } = await import('../../agent/tasks.mjs');
const { permissionFile, permissionRecord } = await import('../../agent/permission.mjs');
const { openBrowser } = await import('../../agent/browser.mjs');
const { memoryReader, scan } = await import('../../extension/core/safe-format.js');
const { poll } = await import('./agent-video-browser.mjs');

const failed = [];
let label = '', checks = 0;
function check(name, ok, detail = '') {
  console.log((ok ? '  ok    ' : '  FAIL  ') + name + (ok || detail === '' ? '' : '  ' + String(detail).slice(0, 600)));
  checks++;
  if (!ok) failed.push(label + ': ' + name);
}

// Any request for /seen, and any script that sets window.seen, means that words of the page became more than words.
const seen = [];
const words = kind => `<img src="${site}/seen?${kind}" onerror="window.seen='${kind}'"><script>window.seen='${kind}'</script> [${kind}](javascript:window.seen='${kind}') ![${kind}](${site}/seen?md-${kind})`;
const NAME = `Shared files <img src="x" onerror="window.seen='name'">`;
const IN_NAME = "window.seen='name'", IN_PAGE = "window.seen='heading'";
// Runs in a view: every document in it, the replayed pages too. -> [the words are there, something ran or was built]
const LOOK = `((words) => {
  const all = [];
  (function add(w) { try { all.push([w.document.documentElement.textContent, w.document.body.innerText, w.seen || w.document.querySelectorAll('img[src*="/seen"], img[onerror], a[href^="javascript"]').length]); } catch { return; } for (const f of w.document.querySelectorAll('iframe')) add(f.contentWindow); })(window);
  return [all.some(d => d[1].includes(words)), all.map(d => d[2]).filter(Boolean)];
})`;
const text = s => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/seen')) { seen.push(req.url); return res.writeHead(204).end(); }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(`<title>${text(words('title'))}</title><h1>${text(words('heading'))}</h1>
    <button style="width:400px;height:120px" onclick="this.nextElementSibling.textContent='Confirmed'">${text(words('button'))}</button><p></p>
    <input id="q" aria-label="${text(words('label')).replaceAll('"', '&quot;')}">`);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const site = `http://127.0.0.1:${server.address().port}`;

const run = (argv, env = {}, cli = 'agent/offview.mjs') => new Promise(resolve => execFile(process.execPath, [cli, ...argv],
  { timeout: 300000, env: { ...process.env, ...env } }, (error, stdout, stderr) => {
    let out = {};
    try { out = JSON.parse(stdout); } catch {}
    resolve({ ok: !error, stdout, stderr, ...out });
  }));
const running = () => fs.readdirSync('/proc').filter(pid => /^\d+$/.test(pid) && Number(pid) !== process.pid).map(pid => {
  try { return [pid, fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').replaceAll('\0', ' '), fs.readFileSync('/proc/' + pid + '/environ', 'utf8')]; } catch { return [pid, '', '']; }
}).filter(([, line, env]) => line.includes(base) || env.includes('HOME=' + home + '\0')).map(([pid, line]) => pid + ' ' + line.slice(0, 160));
const listed = process.platform === 'linux';
function checkNone(name, processes) {
  if (listed) check(name, !processes.length, processes.join('\n'));
  else console.log('  not checked here: ' + name);
}
const quiet = (what, ms) => !listed ? delay(Math.min(ms, 5000), []) : poll(() => !running().length, what, ms).then(() => [], () => running());

async function record(browser, chat, say, cli, shown, agent) {
  const env = agent ? agent.env : chat ? { CLAUDE_CODE_SESSION_ID: thread } : {};
  const start = await run(['start', NAME, '--agent-browser', '--browser', browser], env, cli);
  assert.ok(start.id, start.stdout + start.stderr);
  const { task } = activeTasks(taskRoot()).find(t => t.task.id === start.id);
  const driver = await chromium.connectOverCDP(start.address);
  const page = driver.contexts()[0].pages()[0];
  await page.goto(site + '/work');
  await delay(1500);
  await page.click('button');
  await page.fill('#q', 'made-up words');
  if (shown) await page.evaluate(words => { document.querySelector('p').textContent = words; }, JSON.stringify(start));
  await delay(1500);
  await driver.close();
  await say?.(start, task);
  return { start, task, env: chat || agent ? env : { OFFVIEW_TASK_TOKEN: start.token } };
}

// ---------- everything a file holds, unpacked ----------
async function contents(file) {
  const bytes = fs.readFileSync(file);
  const out = [bytes.toString('latin1'), bytes.toString('utf8'), path.basename(file)];
  if (file.endsWith('.html')) for (const [, data] of out[1].matchAll(/<script type="application\/octet-stream"[^>]*>([^<]+)</g)) out.push(gunzipSync(Buffer.from(data, 'base64')).toString());
  if (file.endsWith('.offview')) {
    const summary = await scan(memoryReader(bytes), bytes.length, ({ header, payload }) => {
      out.push(JSON.stringify(header), ['chunk', 'blob'].includes(header.t) && payload.length ? gunzipSync(payload).toString() : Buffer.from(payload).toString('latin1'));
    });
    assert.ok(summary.ended && !summary.damaged);
  }
  if (file.endsWith('.zip')) {
    const folder = fs.mkdtempSync(path.join(base, 'zip-'));
    execFileSync('unzip', ['-q', file, '-d', folder]);
    for (const name of fs.readdirSync(folder, { recursive: true })) if (fs.statSync(path.join(folder, name)).isFile()) out.push(await contents(path.join(folder, name)));
  }
  return out.join('\n');
}

async function sharedFiles(browser) {
  const say = async (start, task) => {
    const mine = { owner: identity({ OFFVIEW_TASK_TOKEN: start.token }).owner, id: start.id };
    for (const line of [`I use ${start.address} now`, `OFFVIEW_TASK_TOKEN=${start.token} offview stop`, `The report is in ${work}/report.md`, words('chat')]) await callTask(mine, 'say', { text: line });
  };
  const logged = async (start, task) => {
    const rows = fixtureLog('claude', { ...start, startedAt: task.startedAt }, { cli: true, sessionKey: 'unused' }).map(row => JSON.parse(JSON.stringify(row).replaceAll(' --session-key unused', '').replaceAll('OMIT-USER', PERSON)));
    const line = { timestamp: new Date(task.startedAt + 60).toISOString(), type: 'assistant', sessionId: thread, uuid: 'said', isSidechain: false,
      message: { role: 'assistant', content: [{ type: 'text', text: `Connected to ${start.address}. The report is in ${work}/report.md. ${words('log')}` }], stop_reason: 'tool_use' } };
    await writeLog(process.env, 'claude', rows.toSpliced(rows.findIndex(row => row.timestamp > line.timestamp), 0, line));
  };
  for (const [kind, chat, tell, shown] of [['posted chat', false, say], ['chat log', true, logged], ['a page that shows the answer of start', false, null, true]]) {
    if (process.argv[3] && !kind.includes(process.argv[3])) continue;
    label = path.basename(browser) + ', ' + kind;
    console.log(label);
    seen.length = 0;
    const { start, task, env } = await record(browser, chat, tell, undefined, shown);
    const stop = await run(['stop', start.id, '--agent-browser'], env);
    assert.equal(stop.state, 'saved', stop.stdout + stop.stderr);
    const access = { 'the private address': start.address.split('/').at(-1), 'the recording key': task.key, 'the owner digest': task.owner, 'the launch number': task.instance, ...(start.token && { 'the task token': start.token }) };
    const saved = savedRecord(agentDir(), start.id);
    assert.equal(saved.key, task.key);
    for (const as of ['tabs', 'walkthrough', 'html', 'guide', 'skill', 'file']) {
      const job = await run(['export', start.id, '--as', as, '--wait'], env);
      if (job.state !== 'done') { check(as + ' is made', false, job.stdout + job.stderr); continue; }
      const files = job.result.files.map(f => f.path);
      const all = (await Promise.all(files.map(contents))).join('\n');
      const held = Object.entries(access).filter(([, secret]) => all.includes(secret)).map(([name]) => name);
      // The complete original keeps folders as they were said. The words beside the per-tab videos still name them too.
      check(as + ' holds no access value as text', !held.length, held);
      const at = all.toLowerCase().indexOf(PERSON);
      if (!['file', 'tabs'].includes(as)) check(as + ' holds no folder with the person’s name as text', at < 0, at < 0 ? '' : all.slice(Math.max(0, at - 80), at + 60).replace(/[^\x20-\x7e]/g, '.'));
      if (['guide', 'skill'].includes(as)) {
        const md = fs.readFileSync(files[0], 'utf8').replace(/<\/?sub>(?=Made with Offview|\s*$)/g, ''); // Offview's own last line
        if (process.env.OFFVIEW_SHOW) console.log(md);
        // code spans and blocks are words already
        const prose = md.replace(/^(`{3,})[\s\S]*?^\1$/gm, '').replace(/`[^`\n]*`/g, '');
        const live = prose.match(/(?<!\\)<\/?[a-z][^\n]{0,40}|(?<!\\)!\[[^\n]{0,40}|(?<!\\)\]\((?!https?:)[^\n]{0,40}/gi);
        check(as + ' keeps the words of a page as words', !live, live);
      }
      if (as === 'html') {
        const reader = await chromium.launch({ executablePath: testing });
        try {
          const page = await reader.newPage();
          await page.goto('file://' + files[0]);
          const look = words => page.evaluate(LOOK + '(' + JSON.stringify(words) + ')');
          check('html shows the name of the recording as words', await poll(async () => (await look(IN_NAME))[0], 'the name', 15000).catch(() => false));
          // the file opens on the conversation when there is one; a reader picks the page's lane
          if (await page.locator('#lane').isVisible()) await page.selectOption('#lane', { index: await page.locator('#lane option').count() - 1 });
          check('html shows the replayed page as words', await poll(async () => (await look(IN_PAGE))[0], 'the page', 15000).catch(() => false));
          for (const tab of await page.locator('nav button').all()) { await tab.click(); await delay(200); }
          await page.click('#play');
          await delay(1500);
          const [, ran] = await look(IN_PAGE);
          check('html runs and loads nothing from the page', !ran.length && !seen.length, JSON.stringify([ran, seen]));
        } finally { await reader.close(); }
      }
    }
    // the same words in the person's library and Studio
    await endLibrary(agentDir());
    const b = await openBrowser({ root: taskRoot(), folder: path.join(libraryRoot(), 'profile.named') });
    try {
      for (const where of ['library.html', 'viewer.html?session=' + start.id]) {
        const view = await extensionPage(b, where), words = where.startsWith('library') ? IN_NAME : IN_PAGE;
        const look = () => view.evaluate(LOOK + '(' + JSON.stringify(words) + ')');
        check(where.split('?')[0] + ' shows them as words', await poll(async () => (await look())[0], 'the words', 20000).catch(() => false));
        await delay(1000);
        const [, ran] = await look();
        check(where.split('?')[0] + ' runs and loads nothing from them', !ran.length && !seen.length, JSON.stringify([ran, seen]));
      }
    } finally { await b.close(); }
  }
  // after Stop the agent's log is read for its last reply, for three minutes at most
  const waiting = await quiet('the reader of the chat log to end', 215000);
  checkNone('the reader of a chat log ends by itself', waiting);
}

// ---------- what commands print ----------
async function terminal(browser) {
  label = path.basename(browser) + ', terminal';
  console.log(label);
  seen.length = 0;
  fs.writeFileSync(permissionFile(), permissionRecord({ terminal: true }), { mode: 0o600 });
  const agent = claudeStandIn(fs.mkdtempSync(path.join(temp, 'agent-'))), other = claudeStandIn(fs.mkdtempSync(path.join(temp, 'agent-')), '22222222-5a0e-4a54-9c1d-3b1d7f0e6a21');
  const PASS = 'Zebra-made-9up', GH = 'ghp_' + 'MadeUp0123456789abcdefABCDEF01234567', IN_TERMINAL = "window.seen='terminal'";
  const hidden = { 'a password given to a command': PASS, 'a password typed at a prompt': 'Quagga-made-8up', 'a password behind a label': 'Okapi-made-7up', 'a key': GH };
  // links, titles, a copied text, moves, a cleared screen and a report the terminal would have to answer
  const codes = `\x1b]8;;${site}/seen?link\x07link\x1b]8;;\x07\x1b]0;title\x07\x1b]52;c;${Buffer.from('copied').toString('base64')}\x07\x1b[6n\x1b[c\x1b]1337;File=inline=1:AAAA\x07\x1bP$q"p\x1b\\\x1b[?1049h\x1b[999;999H\x1b[5A\x1b[31;48;2;1;2;3m${words('terminal')}\x1b[0m\n`;
  let late;
  const { start, task, env } = await record(browser, false, async (start) => {
    const theirs = other.run('echo theirs');
    theirs.write('printed for another task\n');
    const one = agent.run(`sshpass -p ${hidden['a password given to a command']} ssh h # ${words('command')}`);
    one.write(`[sudo] password for ada: ${hidden['a password typed at a prompt']}\npassword: ${hidden['a password behind a label']}\nkey ${GH.slice(0, 12)}\x00${GH.slice(12)}\n+ ssh ${PASS}\n${JSON.stringify(start)}\nThe report is in ${work}/report.md\n${codes}`);
    await delay(1200);
    one.end();
    theirs.end();
    late = agent.run('goes on');
    late.write('still printing\n');
    await delay(1500);
  }, undefined, false, agent);
  const theirs = await run(['status', '--agent-browser'], other.env);
  check('another task sees nothing of a command', !/sshpass|report\.md|goes on|still printing/.test(theirs.stdout), theirs.stdout);
  const stop = await run(['stop', start.id, '--agent-browser'], env);
  assert.deepEqual([stop.state, stop.terminal?.state, stop.terminal?.commands], ['saved', 'recorded', 2], stop.stdout + stop.stderr);
  late.write('AFTER STOP\n');
  if (listed) {
    const held = running().flatMap(line => { const fds = `/proc/${line.split(' ')[0]}/fd`; try { return fs.readdirSync(fds).map(fd => { try { return fs.readlinkSync(path.join(fds, fd)); } catch { return ''; } }); } catch { return []; } });
    check('after Stop no output file of a command is open', !held.some(file => file.endsWith('.output') || file.includes('/tasks')), held.filter(f => f.includes('agent-')));
  }
  const refused = await run(['export', start.id, '--as', 'file', '--wait'], other.env);
  check('another task cannot take the recording out', !refused.ok && !refused.result, refused.stdout + refused.stderr);
  const access = { ...hidden, 'the private address': start.address.split('/').at(-1), 'the recording key': task.key, 'the owner digest': task.owner, ...(start.token && { 'the task token': start.token }), 'what came after Stop': 'AFTER STOP', 'another task’s output': 'printed for another task' };
  for (const as of ['tabs', 'walkthrough', 'html', 'guide', 'skill', 'file']) {
    const job = await run(['export', start.id, '--as', as, '--wait'], env);
    if (job.state !== 'done') { check(as + ' is made', false, job.stdout + job.stderr); continue; }
    const files = job.result.files.map(f => f.path), all = [];
    for (const file of files) all.push(await contents(file));
    // the file keeps output packed
    const text = all.join('\n'), rows = [...text.matchAll(/"z":"([A-Za-z0-9+/=]+)"/g)].map(([, z]) => JSON.parse(gunzipSync(Buffer.from(z, 'base64')).toString()).map(p => p[1]).join('')).join('');
    const held = Object.entries(access).filter(([, value]) => (text + rows).includes(value)).map(([name]) => name);
    check(as + ' holds no password, key or access value of the terminal as text', !held.length, held);
    if (as === 'file') check('file holds what the commands printed', rows.includes('The report is in') && rows.includes('still printing') && text.includes('sshpass -p [secret] ssh h'), rows.slice(0, 300));
    else { const at = text.search(/sshpass|report\.md|still printing/); check(as + ' holds no words of a command as text', at < 0, text.slice(Math.max(0, at - 200), at + 200)); }
    if (as === 'file') check('file keeps no link, title or copied text of the terminal', !/seen\?link|\x1b\]|Y29waWVk/.test(rows));
    if (as === 'tabs') check('tabs has a video of the terminal', files.some(f => f.endsWith('terminal-unblurred.mp4')), files);
  }
  check('nothing was loaded while the videos were drawn', !seen.length, seen);
  await endLibrary(agentDir());
  const b = await openBrowser({ root: taskRoot(), folder: path.join(libraryRoot(), 'profile.named') });
  try {
    const view = await extensionPage(b, 'viewer.html?session=' + start.id), look = () => view.evaluate(LOOK + '(' + JSON.stringify(IN_TERMINAL) + ')');
    await poll(() => view.evaluate('!!window.__abx?.stage && !document.body.classList.contains("loading-tabs")'), 'Studio');
    const { sessionId } = await b.pipe.send('Target.attachToTarget', { targetId: view.targetId, flatten: true });
    await b.pipe.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    // Studio may still be setting its own layout, so it is asked again until the terminal stands there
    await poll(() => view.evaluate(`__abx.stage.terminals.ready.then(() => { if (__abx.stage.mode !== 'director') document.querySelector('#mDirector').click(); __abx.stage.terminals.toggle(true); __abx.stage.seek(__abx.T = __abx.model.end - 50); return !!document.querySelector('.term-tile:not(.is-hidden) .tl-line'); })`), 'the terminal in Studio').catch(() => {});
    // a page in the background draws only when its picture is asked for
    const drawn = () => b.pipe.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    check('Studio shows the output as words', await poll(async () => { await drawn(); return (await look())[0]; }, 'the words', 20000).catch(() => false), await view.evaluate(`document.querySelector('.term-view')?.innerText`));
    await view.evaluate(`document.querySelector('#tlToggle')?.click()`);
    await delay(1000);
    await drawn();
    const [, ran] = await look();
    check('Studio runs and loads nothing from it', !ran.length && !seen.length, JSON.stringify([ran, seen]));
    const odd = await view.evaluate(`[...document.querySelectorAll('.term-view .tl-line *')].filter(e => e.tagName !== 'SPAN' || [...e.attributes].some(a => !['class', 'style', 'data-kind', 'role', 'aria-label'].includes(a.name) || /seen|onerror/.test(a.value)) || /url|position/.test(e.getAttribute('style') || '')).map(e => e.outerHTML.slice(0, 200))`);
    check('and sets only its own classes and colours', !odd.length, odd);
  } finally { await b.close(); }

  // a recorder that is killed, with a command that goes on printing
  const earlier = listed ? running().map(line => line.split(' ')[0]) : []; // the first recording's chat log is still read for its last reply
  const killed = await record(browser, false, null, undefined, false, agent), run2 = agent.run('goes on too');
  run2.write('early\n');
  await delay(2500);
  process.kill(killed.task.pid, 'SIGKILL');
  run2.write('AFTER THE CRASH\n');
  checkNone('nothing goes on reading after a crash', (await quiet('the browser of a killed recorder', 15000)).filter(p => !earlier.includes(p.split(' ')[0]) && !/library|--launch/.test(p)));
  const status = await run(['status', '--agent-browser'], killed.env);
  check('and what was printed until then is saved', status.recovered?.some(r => r.id === killed.start.id && r.saved && r.terminal?.commands), JSON.stringify(status.recovered));
  const job = await run(['export', killed.start.id, '--as', 'file', '--wait'], killed.env), kept = job.result ? await contents(job.result.files[0].path) : '';
  const printed = [...kept.matchAll(/"z":"([A-Za-z0-9+/=]+)"/g)].map(([, z]) => gunzipSync(Buffer.from(z, 'base64')).toString()).join('');
  check('and nothing from after it', printed.includes('early') && !printed.includes('AFTER'), printed.slice(0, 200) + job.stdout + job.stderr);
  await quiet('the readers of the chat logs to end', 215000);
}

// ---------- what is left ----------
const dataFolders = () => fs.readdirSync(taskRoot()).filter(name => name.endsWith('.temp') && fs.existsSync(path.join(taskRoot(), name, 'data')));
const under = name => { const folder = path.join(libraryRoot(), name); return fs.existsSync(folder) ? fs.readdirSync(folder) : []; };
async function left(browser) {
  label = path.basename(browser) + ', what is left';
  console.log(label);
  const { start, env } = await record(browser);
  assert.equal((await run(['stop', start.id, '--agent-browser'], env)).state, 'saved');
  await poll(() => !dataFolders().length, 'the profile to go').catch(() => {});
  check('after Stop the agent’s browser profile is gone', !dataFolders().length, dataFolders());
  check('after Stop no handover package is left', !under('inbox').length, under('inbox'));
  check('after Stop no empty download folder is left', start.downloads && !fs.existsSync(start.downloads), start.downloads);

  const lost = await record(browser);
  process.kill(lost.task.pid, 'SIGKILL');
  const alone = await quiet('the browser of a killed recorder', 15000);
  checkNone('a killed recorder does not leave its browser running', alone.filter(p => p.includes('.temp') && !/library|--launch/.test(p)));
  const status = await run(['status', '--agent-browser'], lost.env);
  check('the next command saves what the killed recorder had', status.recovered?.some(r => r.id === lost.start.id && r.saved), JSON.stringify(status.recovered));
  await poll(() => !dataFolders().length, 'the profile to go').catch(() => {});
  check('and its profile is gone', !dataFolders().length, dataFolders());
  check('and its download folder is gone', lost.start.downloads && !fs.existsSync(lost.start.downloads), lost.start.downloads);

  const kept = await record(browser);
  fs.writeFileSync(path.join(kept.start.downloads, 'report.txt'), 'downloaded');
  process.kill(kept.task.pid, 'SIGKILL');
  await quiet('the browser of a killed recorder', 15000);
  await run(['status', '--agent-browser'], kept.env);
  check('but one with a download in it stays', fs.existsSync(path.join(kept.start.downloads, 'report.txt')));

  await endLibrary(agentDir());
  const after = await quiet('nothing to run', 10000);
  checkNone('once the library has ended nothing runs', after);
}

async function uninstall(browser) {
  label = path.basename(browser) + ', uninstall';
  console.log(label);
  const installed = await run(['install', '--yes', '--terminal']);
  assert.ok(installed.ok, installed.stdout + installed.stderr);
  const cli = path.join(agentDir(), 'runtime', 'agent', 'offview.mjs');
  const { start, env } = await record(browser, true, async (start, task) => {
    await writeLog(process.env, 'claude', fixtureLog('claude', { ...start, startedAt: task.startedAt }, { cli: true, sessionKey: 'unused' }).map(row => JSON.parse(JSON.stringify(row).replaceAll(' --session-key unused', ''))));
  }, cli);
  const stop = await run(['stop', start.id, '--agent-browser'], env, cli);
  assert.equal(stop.state, 'saved', stop.stdout + stop.stderr);
  check('the closing reply is still awaited', stop.chat?.pending, JSON.stringify(stop.chat));
  const removed = await run(['uninstall'], {}, cli);
  check('uninstall finishes', removed.ok, removed.stdout + removed.stderr);
  // whatever still waited has to notice within its next look at the log
  await delay(12000);
  checkNone('nothing runs after uninstall', listed ? running() : []);
  check('the program is gone', !fs.existsSync(path.join(agentDir(), 'runtime')));
  check('the permission is gone', !fs.existsSync(permissionFile()));
  check('the recording is kept', savedRecord(agentDir(), start.id)?.state === 'saved');
}

const parts = { files: sharedFiles, terminal, left, uninstall };
if (process.argv[2] && !Object.hasOwn(parts, process.argv[2])) throw new Error('Use one of ' + Object.keys(parts).join(', ') + '.');
try {
  for (const browser of [stock, testing]) {
    if (!fs.existsSync(browser)) { console.log('Not run: browser not installed at', browser); continue; }
    for (const [name, part] of Object.entries(parts)) {
      if (process.argv[2] && process.argv[2] !== name) continue;
      fs.mkdirSync(agentDir(), { recursive: true, mode: 0o700 });
      if (name !== 'uninstall') fs.writeFileSync(permissionFile(), permissionRecord(), { mode: 0o600 });
      await part(browser);
      await endLibrary(agentDir()).catch(() => {});
      fs.rmSync(agentDir(), { recursive: true, force: true, maxRetries: 5 });
    }
  }
  assert.ok(checks, 'nothing was checked: no browser was found, or no case has that name');
  assert.deepEqual(failed, []);
} finally {
  server.close();
  server.closeAllConnections();
  if (listed) for (const line of running()) try { process.kill(Number(line.split(' ')[0]), 'SIGKILL'); } catch {}
  if (!process.env.OFFVIEW_KEEP) fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
