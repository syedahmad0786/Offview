import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { sleep, waitFor } from './crash-safe-lib.mjs';

if (process.platform === 'win32') process.exit(0);
const home = mkdtempSync(path.join(os.tmpdir(), 'offview-finish-'));
const dir = path.join(home, 'bridge'), profile = path.join(home, 'profile'), ext = path.join(dir, 'runtime/extension');
const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), OFFVIEW_AGENT_DIR: dir };
const site = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<!doctype html><title>Products</title><button onclick="this.textContent=++window.visits===1?'Checked':'Checked'+' again'">${req.url.slice(1)}</button><script>window.visits=0</script>`);
});
await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + site.address().port + '/';
mkdirSync(profile);
execFileSync(process.execPath, ['agent/offview.mjs', 'install', '--profile-dir', profile, '--agents', 'aside'], { env });
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, env,
  args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const agent = new URL('/agent.html', worker.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(new URL('/settings.html', worker.url()).href);
  const enable = enabled => settings.evaluate(enabled => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled } }), enabled);
  await enable(true);
  const tab = async () => {
    const created = ctx.waitForEvent('page');
    await settings.evaluate(() => chrome.tabs.create({ active: false, url: 'about:blank' }));
    return created;
  };
  const control = await tab();
  const command = async (p, address) => {
    await p.goto(address);
    await p.waitForFunction(() => window.offviewResult);
    assert.doesNotMatch(await p.locator('#result').textContent(), /ovj-|finishUrl|openPrefix/);
    return p.evaluate(() => window.offviewResult);
  };
  const sessionKey = randomUUID();
  const address = cmd => `${agent}?cmd=${cmd}&agent=aside&key=${sessionKey}`;
  const own = async (cmd, args = {}) => {
    const r = await control.evaluate(([cmd, args]) => window.offview.call(cmd, args, 'aside'), [cmd, { ...args, sessionKey }]);
    assert.ok(r.ok, r.error?.message);
    return r.result;
  };
  const claim = async label => {
    const { openPrefix, finishUrl } = (await command(control, address('delegate'))).result;
    const p = await tab();
    await p.goto(openPrefix + encodeURIComponent(url + label));
    await p.waitForURL(url + label);
    await p.waitForSelector('button');
    return { p, openPrefix, finishUrl };
  };
  const release = async helper => command(await tab(), helper.finishUrl);
  const stop = () => own('stop', { export: { video: false, sop: false } });
  const read = id => own('recording.get', { id, steps: false });
  const progress = async () => (await command(control, address('delegations'))).result;
  const root = await tab();
  await root.goto(address('open') + '&start=true&url=' + encodeURIComponent(url + 'Root'));
  await root.waitForSelector('button');
  const first = await claim('North'), second = await claim('South');
  await waitFor(async () => (await own('delegations')).captured === 2, 'both helper snapshots');
  for (const p of [root, first.p, second.p]) await p.click('button');
  assert.equal((await release(first)).result.finished, true);
  const counts = await progress();
  assert.equal(counts.captured, 2);
  assert.equal(counts.pendingPages, 0);
  assert.equal(counts.unfinished, 1);
  assert.equal(counts.finished, 1);
  assert.equal((await command(await tab(), first.openPrefix + encodeURIComponent(url + 'Unexpected'))).ok, false);
  let returned = false;
  const wait = command(await tab(), address('helper-status')).then(r => { returned = true; return r; });
  await sleep(5734);
  assert.equal(returned, false);
  await second.p.click('button');
  assert.equal(await second.p.textContent('button'), 'Checked again');
  assert.ok((await release(second)).result.finished);
  const status = await wait;
  assert.equal(status.result.allFinished, true);
  assert.equal(status.result.finished, 2);
  const saved = await stop();
  assert.equal(saved.recordingSummary.helperCompletion.partial, false);
  const id = saved.sessionId;
  assert.equal((await read(id)).recording.helperCompletion.finished, 2);
  const clicks = id => settings.evaluate(async id => {
    const { openDB, loadSession } = await import('/db.js');
    const d = await loadSession(await openDB(), id);
    return { count: d.steps.filter(s => s.kind === 'click').length, final: JSON.stringify(d.chunks).includes('"textContent":"Checked again"') };
  }, id);
  assert.deepEqual(await clicks(id), { count: 4, final: true });
  assert.equal((await release(second)).ok, false);
  const viewer = await tab();
  await viewer.goto(new URL('/viewer.html?session=' + id, agent).href);
  await viewer.waitForFunction(() => !!window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  const last = await settings.evaluate(async id => {
    const { openDB, getAllBySession } = await import('/db.js');
    return (await getAllBySession(await openDB(), 'steps', id)).filter(s => s.kind === 'click').sort((a, b) => b.ts - a.ts)[0].tabId;
  }, id);
  await viewer.evaluate(id => window.__abx.stage.setPinned(id), last);
  await viewer.waitForFunction(id => window.__abx.stage.mainId === id && !!window.__abx.stage.tiles.get(id)?.r, last);
  await viewer.evaluate(() => {
    const s = window.__abx;
    s.T = s.model.end;
    s.stage.seek(s.T, { exact: true });
  });
  await viewer.waitForFunction(id =>
    window.__abx.stage.tiles.get(id)?.r?.iframe.contentDocument?.querySelector('button')?.textContent === 'Checked again', last);
  if (process.argv[2]) await viewer.screenshot({ path: path.join(process.argv[2], 'helper-result.png') });
  console.log('PASS two full helper snapshots with one still working; the 5.734s-later click and result saved before Stop (4/4 clicks).');

  await own('start');
  const unfinished = await claim('Unfinished');
  await unfinished.p.click('button');
  await waitFor(async () => (await own('delegations')).captured === 1, 'unfinished helper snapshot');
  const blocked = command(await tab(), address('helper-status'));
  await sleep(300);
  const before = Date.now();
  const partial = await stop();
  assert.ok(Date.now() - before < 6000);
  assert.equal((await blocked).ok, false);
  assert.equal(partial.recordingSummary.helperCompletion.partial, true);
  assert.match(partial.recordingAlert, /Partial recording/);
  await unfinished.p.click('button');
  assert.equal((await release(unfinished)).ok, false);
  assert.match((await read(partial.sessionId)).recordingAlert, /Partial recording/);
  assert.deepEqual(await clicks(partial.sessionId), { count: 1, final: false });
  console.log('PASS Stop interrupts the completion check, warns on save and read-back, and excludes later work.');

  await own('start');
  const unused = (await command(control, address('delegate'))).result;
  assert.equal((await release(unused)).ok, false);
  const timed = await own('helper-status');
  assert.equal(timed.allFinished, false);
  assert.match(timed.recordingAlert, /completion is unverified/);
  const revoked = command(await tab(), address('helper-status'));
  await sleep(300);
  await enable(false);
  assert.equal((await revoked).ok, false);
  console.log('PASS unused grant cannot acknowledge completion, finite timeout and immediate revocation.');
} finally {
  await ctx.close();
  site.close();
  rmSync(home, { recursive: true, force: true });
}
