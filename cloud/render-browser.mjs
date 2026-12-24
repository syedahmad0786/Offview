// Studio and CLI cloud render against a local Worker (container start disabled): pairing, the CLI review, Studio's
// review dialog and explicit acknowledgement, the bundle upload, status and cancel. Synthetic data only.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { walkFixture } from '../tests/e2e/agent-media-lib.mjs';
import { root } from '../tests/e2e/export-lib.mjs';
import { localWorker } from './local.mjs';

const w = await localWorker();
const env = { ...process.env, OFFVIEW_AGENT_DIR: path.join(w.dir, 'agent'), OFFVIEW_MEDIA_DIR: path.join(w.dir, 'media') };
const ext = path.join(root, 'extension'), profile = path.join(w.dir, 'profile');
const cli = (...args) => JSON.parse(execFileSync(process.execPath, [path.join(root, 'agent/offview.mjs'), 'cloud', ...args], { env, encoding: 'utf8' }));
const shot = async (page, name) => {
  if (process.env.ABX_SHOTS) await page.screenshot({ path: path.join(process.env.ABX_SHOTS, name + '.png') });
};
let ctx;
try {
  mkdirSync(profile);
  execFileSync(process.execPath, [path.join(root, 'agent/install.mjs'), '--profile-dir', profile], { env });
  ctx = await chromium.launchPersistentContext(profile, {
    channel: 'chromium', headless: true, env, viewport: { width: 1366, height: 810 },
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const base = new URL('/', sw.url()).href;
  const settings = await ctx.newPage();
  await settings.goto(base + 'settings.html');
  await settings.evaluate(() => chrome.runtime.sendMessage({ cmd: 'agent.consent', set: { enabled: true } }));
  await settings.waitForFunction(async () => (await chrome.storage.session.get('abxAgentBridge')).abxAgentBridge?.state === 'connected');
  await settings.click('#cloud-settings');
  await settings.fill('#cloud-endpoint', w.endpoint);
  await settings.fill('#cloud-code', w.code);
  await settings.click('#cloud-pair button');
  await settings.waitForSelector('#cloud-open');
  const { token } = JSON.parse(readFileSync(path.join(env.OFFVIEW_AGENT_DIR, 'cloud.json')));
  const api = async route => (await fetch(w.endpoint + route, { headers: { authorization: 'Bearer ' + token } })).json();
  const id = await settings.evaluate(async dump => {
    const store = await import('./db.js'), db = await store.openDB();
    try { return await store.importDump(db, dump); } finally { db.close(); }
  }, walkFixture({ id: 's1765000000001' }));
  assert.equal(id, 's1765000000001');

  // CLI: the review hash alone never approves a transfer.
  const review = cli('render', id, '--mode', 'full');
  assert.match(review.review, /original recording, unblurred/);
  assert.match(review.review, /everything typed/);
  assert.equal(review.origin, w.endpoint);
  assert.ok(review.bytes > 0 && /^[a-f0-9]{64}$/.test(review.confirm));
  assert.throws(() => cli('render', id, '--mode', 'walkthrough', '--confirm', review.confirm));
  const request = async approve => {
    const open = ctx.waitForEvent('page');
    const result = promisify(execFile)(process.execPath, [path.join(root, 'agent/offview.mjs'), 'cloud', 'render', id, '--mode', 'full', '--confirm', review.confirm], { env })
      .then(({ stdout }) => JSON.parse(stdout), e => ({ error: e.stderr || e.stdout }));
    const prompt = await open;
    await prompt.bringToFront();
    await prompt.locator('#allow').waitFor();
    assert.match(await prompt.locator('#what').textContent(), new RegExp(review.confirm.slice(0, 12)));
    assert.ok((await prompt.locator('#what').textContent()).includes(w.endpoint));
    await shot(prompt, 'owner-review');
    await prompt.click(approve ? '#allow' : 'button[autofocus]');
    return result;
  };
  assert.match((await request(false)).error, /did not approve/);
  const sent = await request(true);
  assert.equal(sent.bytes, review.bytes);
  const queued = cli('render-status', sent.render);
  assert.ok(['queued', 'running', 'failed'].includes(queued.state), queued.state);
  assert.deepEqual(cli('render-cancel', sent.render, '--confirm').videos, []);
  for (const s of [JSON.stringify(await settings.evaluate(async () => [await chrome.storage.local.get(null), await chrome.storage.session.get(null)])),
    readFileSync(path.join(env.OFFVIEW_AGENT_DIR, 'host.log'), 'utf8')]) {
    assert.ok(!s.includes(token) && !s.includes('Step one: opened walk1.example'));
  }

  // Studio: Render in cloud from the Export tab, refused until the person acknowledges the unblurred original.
  const page = await ctx.newPage();
  await page.goto(base + 'viewer.html?session=' + id);
  await page.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
  await page.click('#export');
  await page.waitForSelector('#insExport[data-open]');
  await page.click('[data-kind="video"]');
  await page.click('[data-length="walkthrough"]');
  await page.click('[data-fps="30"]');
  await page.click('[data-cloud-render]');
  await page.locator('.cloud-render-warn').getByText(/original recording, unblurred/).waitFor();
  assert.match(await page.locator('.cloud-render-what').textContent(), /Walkthrough at 30 fps · Landscape 1× · 20 s recorded · 2 tabs/);
  const upload = page.locator('.cloud-render [data-upload]');
  assert.equal(await upload.isDisabled(), true);
  await shot(page, 'render-review');
  const before = (await api('/videos?page=0')).videos.length;
  await page.check('.cloud-render-ack input');
  await upload.click();
  await page.getByText(/Starting the renderer|Rendering|Render failed/).waitFor({ timeout: 60000 });
  await shot(page, 'render-status');
  const cancel = page.locator('.cloud-render [data-close]');
  if (await cancel.textContent() === 'Cancel render') {
    await cancel.click();
    await page.getByText(/Render cancelled|Render failed/).waitFor({ timeout: 30000 });
  }
  assert.equal((await api('/videos?page=0')).videos.length, before);
  console.log('PASS cloud render review (CLI, Studio), explicit confirmation, upload, status, cancel');
} finally {
  await ctx?.close();
  await w.close();
}
