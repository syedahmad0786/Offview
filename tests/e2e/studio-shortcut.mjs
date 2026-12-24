// Linux: node tests/e2e/studio-shortcut.mjs (requires Xvfb, Python 3 and XTest).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { poll } from './agent-video-browser.mjs';

if (process.argv[2] !== '--xvfb-child') {
  const run = spawnSync('xvfb-run', ['-a', process.execPath, fileURLToPath(import.meta.url), '--xvfb-child'], { stdio: 'inherit' });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}

const pressShortcut = () => execFileSync('python3', ['-c', `
import ctypes as c
x = c.CDLL('libX11.so.6')
xt = c.CDLL('libXtst.so.6')
x.XOpenDisplay.restype = c.c_void_p
x.XStringToKeysym.argtypes = [c.c_char_p]
x.XStringToKeysym.restype = c.c_ulong
x.XKeysymToKeycode.argtypes = [c.c_void_p, c.c_ulong]
x.XKeysymToKeycode.restype = c.c_ubyte
x.XSync.argtypes = [c.c_void_p, c.c_int]
xt.XTestFakeKeyEvent.argtypes = [c.c_void_p, c.c_uint, c.c_int, c.c_ulong]
display = x.XOpenDisplay(None)
assert display, 'Could not connect to isolated X11 display'
keys = [x.XKeysymToKeycode(display, x.XStringToKeysym(k)) for k in [b'Alt_L', b'Shift_L', b'r']]
assert all(keys), 'Shortcut keys are not mapped on the isolated display'
for key in keys:
    assert xt.XTestFakeKeyEvent(display, key, 1, 0)
for key in reversed(keys):
    assert xt.XTestFakeKeyEvent(display, key, 0, 0)
x.XSync(display, 0)
`]);

const site = http.createServer((_, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><title>Shortcut test</title><h1>Shortcut test page</h1>');
});
const ext = fileURLToPath(new URL('../../extension/', import.meta.url));
let browser;
try {
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  browser = await chromium.launchPersistentContext('', {
    channel: 'chromium', headless: false,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  const sw = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;
  const shortcut = 'Alt+Shift+R', command = 'toggle-recording';
  const declared = await sw.evaluate((name) => chrome.runtime.getManifest().commands[name]?.suggested_key?.default, command);
  assert.equal(declared, shortcut);
  const settings = await browser.newPage();
  await settings.goto(`chrome-extension://${extId}/settings.html`);
  await settings.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false } }));
  const page = await browser.newPage();
  await page.goto('chrome://extensions/shortcuts');
  await page.evaluate(({ extensionId, commandName, keybinding }) => chrome.developerPrivate.updateExtensionCommand({ extensionId, commandName, keybinding }), {
    extensionId: extId, commandName: command, keybinding: shortcut,
  });
  const commands = await sw.evaluate(() => chrome.commands.getAll());
  assert.equal(commands.find((c) => c.name === command)?.shortcut, shortcut);

  await page.goto('http://127.0.0.1:' + site.address().port);
  await page.bringToFront();
  await page.waitForFunction(() => document.hasFocus());
  pressShortcut();
  const started = await poll(() => sw.evaluate(async () => {
    const { afrState } = await chrome.storage.local.get('afrState');
    return afrState?.recording && afrState;
  }), 'shortcut start', 8000);
  assert.equal(started.via, 'shortcut');
  assert.ok(started.sessionId);
  assert.equal(await settings.evaluate(() => chrome.action.getPopup({})), `chrome-extension://${extId}/popup.html`);
  console.log('PASS native Alt+Shift+R starts recording without changing the toolbar popup');

  pressShortcut();
  await poll(() => sw.evaluate(async (id) => {
    const { afrState } = await chrome.storage.local.get('afrState');
    return afrState?.sessionId === id && afrState.recording === false;
  }, started.sessionId), 'shortcut stop', 8000);
  await poll(() => settings.evaluate(async () => {
    const { entries } = await chrome.runtime.sendMessage({ cmd: 'diag.export' });
    return entries?.some((e) => e.type === 'recording.stop' && e.via === 'shortcut');
  }), 'shortcut stop diagnostic', 8000);
  console.log('PASS native Alt+Shift+R stops the same session via the shortcut');
} finally {
  await browser?.close();
  site.close();
}
