import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { chromium, firefox } from 'playwright';
import { fixtureLog, key, thread, writeLog, reason, terminalOut } from '../coding-fixture.mjs';
import { traceFixture } from '../trace-fixture.mjs';
import { makeLongFixture, TARGET } from '../../perf/long-fixture.mjs';
import { blurOn } from './blur-on.mjs';

if (process.platform === 'win32') process.exit(0);
const tmp = await mkdtemp(path.join(os.tmpdir(), 'offview-handoff-'));
const out = process.argv[2] ? path.resolve(process.argv[2]) : tmp;
const profile = path.join(tmp, 'profile'), ext = path.resolve('extension');
const viewport = { width: 1440, height: 900 };
const sky = path.join(out, 'Sky-Atlas.html'), coding = path.join(out, 'Claude-Code.html'), long = path.join(tmp, 'long.html');
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(tmp, 'agent'), OFFVIEW_EXPORT_DIR: tmp,
  OFFVIEW_MEDIA_DIR: path.join(tmp, 'media'), CLAUDE_CONFIG_DIR: path.join(tmp, '.claude'), OFFVIEW_AGENT: '' };
const errors = [], requests = [];
const snap = async (page, name) => {
  if (out !== tmp) await page.screenshot({ path: path.join(out, name + '.png') });
};
const run = (args, input) => new Promise((resolve, reject) => {
  const child = execFile(process.execPath, args, { env: { ...env, CLAUDE_CODE_SESSION_ID: thread }, timeout: 135000 },
    (err, data) => err ? reject(err) : resolve(data));
  child.stdin.end(input);
});
const cli = async (...args) => JSON.parse(await run(['agent/offview.mjs', '--session-key', key, ...args]));
async function mcp(id, file) {
  const result = await run(['agent/mcp.mjs'], JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'offview_handoff', arguments: { out: file, id, sessionKey: key } } }) + '\n');
  const { result: answer } = JSON.parse(result);
  assert.equal(answer.isError, undefined, result.slice(0, 350));
  return JSON.parse(answer.content[0].text);
}

async function inspect(file, absent) {
  const html = await readFile(file, 'utf8');
  const blocks = [...html.matchAll(/<script type="application\/octet-stream" id="[^"]+">([^<]+)<\/script>/g)].map(m => m[1]);
  const fields = blocks.map(b => gunzipSync(Buffer.from(b, 'base64')).toString());
  for (const part of [html, ...fields]) for (const value of absent) assert.ok(!part.includes(value), `Unexpected ${value}`);
  assert.match(html, /Made with <strong>Offview/);
  assert.ok(!/<script[^>]+\bsrc=|<link\b/i.test(html));
  for (const [, css] of html.matchAll(/<style>([\s\S]*?)<\/style>/gi)) assert.ok(!/@font-face|@import\s|url\(/i.test(css));
  const data = JSON.parse(fields[0]);
  const pages = blocks.slice(1).reduce((n, b) => n + b.length, 0);
  const bytes = Buffer.byteLength(html);
  console.log(path.basename(file), { bytes, player: bytes - pages - blocks[0].length, index: blocks[0].length, pages,
    tabs: data.tabs.length, steps: data.steps.length, chat: data.chat.length });
  return { bytes, data, pages: fields.slice(1).map(s => JSON.parse(s)) };
}

async function record() {
  await mkdir(out, { recursive: true });
  await mkdir(profile);
  execFileSync(process.execPath, ['agent/install.mjs', '--profile-dir', profile], { env });
  const ctx = await chromium.launchPersistentContext(profile, { executablePath: chromium.executablePath(), headless: true, env,
    viewport, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
  try {
    ctx.on('page', p => p.on('pageerror', e => errors.push(e.message)));
    const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    const url = p => new URL('/' + p, sw.url()).href;
    const settings = await ctx.newPage();
    await settings.goto(url('settings.html#agent'));
    await settings.click('label[for="agent-on"]');
    await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected');
    const load = dump => settings.evaluate(async data => {
      const m = await import('/db.js'), db = await m.openDB();
      try { return await m.importDump(db, data); } finally { db.close(); }
    }, dump);
    const fixture = traceFixture();
    const email = 'visitor@example.org';
    const node = fixture.chunks[0].events[1].data.node.childNodes[1].childNodes[1];
    node.childNodes.push({ id: 71, type: 2, tagName: 'div', attributes: { style: 'position:absolute;left:102px;top:560px;font-size:18px' },
      childNodes: [{ id: 72, type: 3, textContent: 'Reviewer: ' + email }] },
    { id: 73, type: 2, tagName: 'img', attributes: { src: 'https://assets.example.invalid/logo.svg', width: '1' }, childNodes: [] });
    fixture.chunks[0].events[3].data.texts.push({ id: 72, value: 'Reviewer: ' + email + ' · revised' });
    fixture.steps.find(s => s.trace?.tool === 'web_search').trace.sources[0].value += ' for ' + email;
    await blurOn(settings);
    const id = await load(fixture);
    const studio = await ctx.newPage();
    await studio.route(/^https?:/, route => route.abort());
    await studio.goto(url('viewer.html?session=' + id));
    await studio.click('#export');
    await studio.click('#insExport [data-kind=handoff]');
    await studio.waitForSelector('.ipx-body.handoff');
    await snap(studio, 'Studio-HTML');
    const pending = studio.waitForEvent('download', { timeout: 15000 });
    await studio.click('#insExport [data-go]');
    await (await pending).saveAs(sky);
    const absent = [email, 'assets.example.invalid', 'source conventions', 'abcdef1234567890', 'not-a-source'];
    const actual = await inspect(sky, absent);
    assert.match(JSON.stringify(actual.pages), /Reviewer: •+/);
    assert.equal(actual.data.trace.steps.length, 10);
    assert.equal(actual.data.trace.sources.length, 4);
    const masked = path.join(tmp, 'masked.html');
    await settings.evaluate(async id => {
      await chrome.runtime.sendMessage({ cmd: 'session.chatHidden', id, hidden: true });
      const { abxViewer } = await chrome.storage.local.get('abxViewer');
      await chrome.storage.local.set({ abxViewer: { ...abxViewer, ['exportHidden:' + id]: [42] } });
    }, id);
    const written = await mcp(id, masked);
    const hidden = await inspect(masked, [...absent, 'Mars', 'sky-atlas/SKILL.md', 'Check the moon', 'repl"']);
    assert.deepEqual(written, { id, file: masked, bytes: hidden.bytes, redacted: true });
    assert.equal(hidden.data.chat.length, 0);
    assert.equal(hidden.data.tabs.length, 1);
    await studio.close();

    const ask = await ctx.newPage();
    await ask.goto(url('aside-permission.html?agent=claude'));
    await ask.click('#allow');
    await settings.waitForFunction(async () => (await chrome.runtime.sendMessage({ cmd: 'agent.consent' })).claudeChat === true);
    const start = await cli('start', '--label', 'Orbit · Check the planet counts');
    const log = fixtureLog('claude', start);
    for (const row of log) row.timestamp = new Date(start.startedAt + 30 * (Date.parse(row.timestamp) - start.startedAt)).toISOString();
    await writeLog(env, 'claude', log);
    await settings.waitForFunction(t => Date.now() >= t, start.startedAt + 6200);
    const stop = await cli('stop');
    assert.equal(stop.sessionId, start.sessionId);
    const result = await cli('handoff', start.sessionId, '--out', coding);
    const code = await inspect(coding, ['OMIT-', key, thread, reason, 'call_test_start']);
    assert.equal(result.bytes, code.bytes);
    assert.equal(code.data.tabs.length, 0);
    assert.ok(JSON.stringify(code.data.chat).includes(terminalOut));
    const copy = path.join(tmp, 'copy.html');
    assert.equal((await mcp(start.sessionId, copy)).bytes, code.bytes);
    assert.ok((await readFile(coding)).equals(await readFile(copy)));
    if (process.env.OFFVIEW_LONG) {
      const fixture = makeLongFixture();
      const longId = await load(fixture);
      const start = performance.now();
      await cli('handoff', longId, '--out', long);
      console.log('Long CLI export ms', Math.round(performance.now() - start));
      const result = await inspect(long, ['assets.example.invalid']);
      assert.equal(result.data.steps.length, fixture.steps.length);
      assert.equal(result.data.tabs.length, 8);
    }
  } finally { await ctx.close(); }
}

async function verify(engine) {
  const browser = await engine.launch({ executablePath: engine.executablePath() });
  try {
    const ctx = await browser.newContext({ viewport, offline: true });
    ctx.on('request', req => { if (!req.url().startsWith('file:')) requests.push(req.url()); });
    await ctx.route(/^https?:/, route => { requests.push(route.request().url()); return route.abort(); });
    const p = await ctx.newPage();
    p.on('pageerror', e => errors.push(e.message));
    p.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)); });
    p.setDefaultTimeout(8000);
    const name = engine.name() === 'chromium' ? 'Chromium' : 'Firefox';
    const open = async file => {
      await p.goto(pathToFileURL(file).href);
      await p.waitForSelector('#clock:not(:empty)');
      assert.equal(await p.evaluate(() => navigator.onLine), false);
    };
    const view = id => p.click(`[data-view="${id}"]`);
    const at = async ms => assert.equal(Number(await p.inputValue('#seek')), ms);
    const onPage = async (h1, button) => p.waitForFunction(([title, text]) => {
      const doc = document.querySelector('iframe')?.contentDocument;
      return doc?.querySelector('h1')?.textContent === title && doc.querySelector('button')?.textContent === text;
    }, [h1, button]);
    await open(sky);
    assert.equal(await p.locator('.tr-step').count(), 10);
    await view('problems');
    assert.equal(await p.locator('[data-next-problem]').isDisabled(), true);
    await view('activity');
    await p.selectOption('#speed', '4');
    await p.click('#play');
    await onPage('Venus', 'Moons revealed');
    await onPage('Mars', 'Moons revealed');
    await p.click('#play');
    assert.match(await p.innerText('#caption'), /Clicked Show moons/);
    await view('sources');
    await p.locator('.tr-row').filter({ hasText: '/venus' }).click();
    await at(1600);
    await onPage('Venus', 'Show moons');
    await snap(p, name + '-Sources');
    await view('tools');
    await p.locator('[data-filter="skills"]').click();
    assert.equal(await p.locator('.tr-step').count(), 1);
    await p.click('.tr-step');
    await at(500);
    await view('map');
    await p.locator('.tr-turn [data-step]').last().click();
    await at(9600);
    await onPage('Mars', 'Show moons');
    await p.click('.tr-branch summary');
    await p.click('.tr-branch [data-step="8"]');
    await at(12700);
    await p.click('#play');
    await onPage('Mars', 'Moons revealed');
    await p.click('#play');
    await snap(p, name + '-Map');
    await p.click('[data-pane=steps]');
    await p.click('#steps [data-i="0"]');
    await at(1600);
    await p.click('[data-pane=chat]');
    await p.locator('#chat .entry').last().click();
    await at(17300);
    assert.match(await p.innerText('#line'), /two/);
    await p.setViewportSize({ width: 390, height: 844 });
    await p.click('[data-pane=trace]');
    await p.locator('[data-view=activity]').first().click();
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await snap(p, name + '-Narrow');
    await p.setViewportSize(viewport);
    await open(coding);
    await p.click('#play');
    await p.waitForFunction(() => Number(document.querySelector('#seek').value) > 400);
    await p.click('#play');
    await view('sources');
    await p.locator('.tr-row').filter({ hasText: '/mars' }).click();
    await at(3600);
    await view('tools');
    assert.match(await p.innerText('#trace'), /orbit/);
    await view('map');
    await p.locator('.tr-turn [data-at]').last().click();
    await at(5550);
    assert.match(await p.innerText('#conversation'), /comparison passed/);
    await snap(p, name + '-Claude');
    if (process.env.OFFVIEW_LONG) {
      await open(long);
      await p.locator('#seek').evaluate((el, to) => { el.value = to; el.dispatchEvent(new Event('input')); }, TARGET);
      await p.selectOption('#lane', '1');
      await at(TARGET);
      await p.waitForFunction(() => document.querySelector('iframe')?.contentDocument?.body?.innerText.includes('minute 422'));
      await snap(p, name + '-Long');
    }
    console.log(name, browser.version(), 'file replay, automatic tab switch, trace seeks, chat and captions passed');
  } finally { await browser.close(); }
}

try {
  await record();
  await verify(chromium);
  await verify(firefox);
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
  console.log('No external requests or page errors.');
} finally { await rm(tmp, { recursive: true, force: true }); }
