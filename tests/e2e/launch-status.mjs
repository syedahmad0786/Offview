import assert from 'node:assert/strict';
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

const ext = fileURLToPath(new URL('../../extension/', import.meta.url));
const types = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', woff2: 'font/woff2' };
const server = createServer((req, res) => {
  const path = join(ext, new URL(req.url, 'http://localhost').pathname);
  try {
    if (!path.startsWith(ext) || !statSync(path).isFile()) throw new Error();
    res.writeHead(200, { 'Content-Type': types[path.split('.').pop()] || 'application/octet-stream' });
    createReadStream(path).pipe(res);
  } catch { res.writeHead(404).end(); }
});

let browser;
let base;
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port + '/';
  browser = await chromium.launch({
    ...(process.env.CHROMIUM_BIN ? { executablePath: process.env.CHROMIUM_BIN } : { channel: 'chromium' }),
  });
});
after(async () => {
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
});

async function agentPage(t, { recording = false, enabled = true } = {}) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.addInitScript(({ recording, enabled }) => {
    window.calls = [];
    window.chrome = {
      storage: { onChanged: { addListener() {} } },
      runtime: {
        async sendMessage(msg) {
          if (msg.cmd === 'agent.consent') return { enabled };
          const { cmd, args, agent } = msg.req;
          window.calls.push({ cmd, args, agent });
          if (!enabled) return { v: 1, ok: false, error: { code: 'disabled', message: 'Agent control is off' } };
          const active = cmd === 'start' || (cmd === 'status' && recording);
          return { v: 1, ok: true, result: { recording: active, scope: active ? { mode: 'tabs', tabIds: [42] } : null } };
        },
      },
    };
  }, { recording, enabled });
  return page;
}

test('agent: keyboard status reports state without changing the command editor', async (t) => {
  const page = await agentPage(t, { recording: true });
  await page.goto(base + 'agent.html');
  await page.locator('#cmd').selectOption('start');
  await page.locator('#args').fill('{"scope":"tabs","tabIds":[42]}');
  await page.getByRole('button', { name: 'Check recording status' }).press('Enter', { timeout: 1200 });
  await page.waitForFunction(() => window.offviewResult?.ok);
  assert.equal(await page.locator('#args').inputValue(), '{"scope":"tabs","tabIds":[42]}');
  assert.match(await page.getByRole('status').allInnerTexts().then((s) => s.join(' ')), /Recording · Chosen tabs \(1 tab\)/);
  // the page sends no agent name of its own: the worker names an unnamed caller, from its key's recording or "browser"
  assert.deepEqual(await page.evaluate(() => window.calls), [{ cmd: 'status', args: {}, agent: undefined }]);
});

test('agent: start explains that no scope claims nothing, old tabs enter only by id, and fixed URL matching; submits exact arguments', async (t) => {
  const page = await agentPage(t);
  await page.goto(base + 'agent.html');
  const cmd = page.locator('#cmd');
  await cmd.selectOption('start');
  await page.getByText('Recording scope options', { exact: true }).click({ timeout: 1200 });
  // the default changed again after the live privacy incident (regression, 11 Dec): an agent's start with no scope takes
  // no tab by itself, and a tab that was open before the start enters only by its id
  assert.equal(await page.getByText(/records nothing by itself/).first().isVisible(), true);
  assert.equal(await page.getByText(/never taken unless you name its id/).first().isVisible(), true);
  assert.equal(await page.getByText(/this page's tab group|all eligible tabs/).count(), 0);
  assert.equal(await page.getByText(/stays in the recording if it navigates away/).isVisible(), true);
  const args = { scope: 'urls', urls: ['mail.google.com'] };
  await page.locator('#args').fill(JSON.stringify(args));
  await page.getByRole('button', { name: 'Start recording' }).click();
  await page.waitForFunction(() => window.offviewResult?.ok);
  assert.deepEqual(await page.evaluate(() => window.calls), [{ cmd: 'start', args, agent: undefined }]);
  assert.equal(await page.locator('#result').getAttribute('data-cmd'), 'start');
});

test('agent: URL commands keep their one-shot arguments, result and reload behavior', async (t) => {
  const page = await agentPage(t);
  await page.goto(base + 'agent.html?cmd=start&scope=tabs&tabIds=42&agent=aside');
  await page.waitForFunction(() => window.offviewResult?.ok);
  assert.equal(new URL(page.url()).search, '?ran=start');
  assert.deepEqual(await page.evaluate(() => window.calls), [{ cmd: 'start', args: { scope: 'tabs', tabIds: [42] }, agent: 'aside' }]);
  assert.equal(JSON.parse(await page.locator('#result').innerText()).result.recording, true);
  await page.reload();
  assert.deepEqual(await page.evaluate(() => window.calls), []);
});

test('agent: control-off status retains the disabled response and Settings link', async (t) => {
  const page = await agentPage(t, { enabled: false });
  await page.goto(base + 'agent.html');
  await page.getByRole('button', { name: 'Check recording status' }).click();
  await page.waitForFunction(() => window.offviewResult?.error.code === 'disabled');
  assert.match(await page.locator('#result-status').innerText(), /Agent control is off/);
  assert.equal(await page.locator('#result').getAttribute('data-state'), 'error');
  assert.equal(await page.getByRole('link', { name: 'Settings > Agent control' }).getAttribute('href'), 'settings.html#agent');
});

const popupFixture = readFileSync(new URL('pages-mock.js', import.meta.url), 'utf8');

async function popup(t, { unavailable = false } = {}) {
  const page = await browser.newPage({ viewport: { width: 360, height: 600 } });
  t.after(() => page.close());
  await page.addInitScript({ content: popupFixture + (unavailable ? `
    window.statsUnavailable = true;
    const originalSendMessage = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = (msg) => window.statsUnavailable && msg.cmd === 'stats'
      ? Promise.reject(new Error('Disconnected')) : originalSendMessage(msg);
  ` : '') });
  await page.goto(base + 'popup.html?mock=idle');
  await page.locator('body.is-ready').waitFor();
  return page;
}

test('popup: Open Studio visibly explains its destination and never starts a recording', async (t) => {
  const page = await popup(t);
  const studio = page.getByRole('button', { name: 'Open Studio', exact: true });
  assert.equal(await studio.getByText('Recordings & settings').isVisible(), true);
  await studio.click();
  assert.deepEqual(await page.evaluate(() => window.__abxCalls
    .filter((x) => ['studio.open', 'start'].includes(x.cmd)).map((x) => x.cmd)), ['studio.open']);
});

test('popup: unavailable status is not presented as idle; Studio stays available', async (t) => {
  const page = await popup(t, { unavailable: true });
  assert.match(await page.locator('#state').innerText(), /Status unavailable/);
  assert.equal(await page.locator('#toggle').isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'Open Studio', exact: true }).isEnabled(), true);
  await page.evaluate(() => { window.statsUnavailable = false; });
  await page.waitForFunction(() => document.querySelector('#state').textContent === 'Not recording');
  assert.equal(await page.locator('#toggle').isEnabled(), true);
});
