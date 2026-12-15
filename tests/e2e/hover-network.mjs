import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { root } from './export-lib.mjs';

test('offline Studio does not contact the recorded site when previewing a timeline lane', async t => {
  let connections = 0;
  const proxy = http.createServer((req, res) => res.writeHead(404).end());
  proxy.on('connect', (req, socket) => {
    if (req.url === 'pictures.test:443') connections++;
    socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => proxy.close());
  const profile = await mkdtemp(path.join(os.tmpdir(), 'ov-hover-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const ext = path.join(root, 'extension');
  const browser = await chromium.launchPersistentContext(profile, { channel: 'chromium', args: [
    `--proxy-server=127.0.0.1:${proxy.address().port}`, '--disable-quic',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `--disable-extensions-except=${ext}`, `--load-extension=${ext}`,
  ] });
  try {
    const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
    const settings = await browser.newPage();
    await settings.goto(new URL('settings.html', worker.url()).href);
    const sample = JSON.parse(await readFile(path.join(root, 'samples/sample-session.json'), 'utf8'),
      (key, value) => key === 'src' && value.startsWith('data:image/') ? 'https://pictures.test/ridge.svg' : value);
    await settings.evaluate(async dump => {
      const db = await import('./db.js');
      await db.importDump(await db.openDB(), dump);
    }, sample);
    async function preview(offline) {
      await settings.evaluate(replayOffline => chrome.storage.local.set({ abxSettings: { replayOffline } }), offline);
      connections = 0;
      const studio = await browser.newPage();
      await studio.goto(new URL('viewer.html?session=' + sample.session.id, worker.url()).href);
      await studio.waitForFunction(() => !!window.__abx?.stage);
      await studio.evaluate(() => {
        const s = window.__abx;
        s.tl.cb.onHover({ t: s.model.start + 1200, tabId: 101, clientX: 400, laneRect: { top: 700 } });
      });
      await studio.frameLocator('#tlPreview iframe').locator('img').first().waitFor({ state: 'attached' });
      await studio.waitForTimeout(900);
      await studio.close();
      return connections;
    }
    const offline = await preview(true);
    assert.ok(await preview(false) > 0, 'the proxy sees the same host in online mode');
    assert.equal(offline, 0);
  } finally { await browser.close(); }
});
