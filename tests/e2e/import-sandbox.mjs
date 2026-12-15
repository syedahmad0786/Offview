// regression: a .offview.json is data from anywhere. Imported through the Library, a file that asks for canvas replay
// and carries a caller key, other settings and pages built to run script gets: no authority (the key grants nothing
// on the agent surface), only allow-listed settings, and a Studio replay frame with no scripts (allow-same-origin
// only), in which its canvas is still drawn.
// Usage: node tests/e2e/import-sandbox.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const KEY = 'stolen-task-key-4b1d';
const t = Date.now() - 60000;
// script the file tries to run in Studio: a handler, a script element, a nested frame with a script, a script URL
const node = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const snapshot = { type: 2, timestamp: t, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: 1, childNodes: [
  node(2, 'html', {}, [node(3, 'head'), node(4, 'body', {}, [
    node(5, 'canvas', { id: 'c', width: '100', height: '100' }),
    node(6, 'img', { src: 'data:,x', onerror: 'top.__pwned = (top.__pwned || 0) + 1' }),
    node(7, 'script', {}, [{ type: 3, id: 8, textContent: 'top.__pwned = (top.__pwned || 0) + 10' }]),
    node(9, 'iframe', { srcdoc: '<script>top.__pwned = (top.__pwned || 0) + 100<\/script>' }),
    node(10, 'a', { id: 'go', href: 'javascript:top.__pwned=1000' }, [{ type: 3, id: 11, textContent: 'go' }]),
  ])]),
] } } };
const events = [
  { type: 4, timestamp: t, data: { href: 'https://imported.test/', width: 800, height: 600 } },
  snapshot,
  { type: 3, timestamp: t + 50, data: { source: 9, id: 5, type: 0, commands: [{ property: 'fillStyle', args: ['#ff0000'], setter: true }, { property: 'fillRect', args: [0, 0, 100, 100] }] } },
  { type: 3, timestamp: t + 2999, data: { source: 0, removes: [], texts: [], attributes: [],
    adds: [{ parentId: 5, nextId: null, node: { type: 3, id: 12, textContent: 'Chart updated' } }],
  } },
  { type: 3, timestamp: t + 3000, data: { source: 9, id: 5, type: 0, commands: [{ property: 'fillStyle', args: ['#00ff00'], setter: true }, { property: 'fillRect', args: [0, 0, 100, 100] }] } },
  { type: 3, timestamp: t + 4000, data: { source: 2, type: 1, id: 4, x: 1, y: 1 } },
];
const dump = {
  format: 'afr-session', version: 2,
  session: {
    id: 'imported-canvas', name: 'Imported canvas', startedAt: t, endedAt: t + 5000, version: 2,
    settings: { recordCanvas: true, sandbox: 'allow-scripts', UNSAFE_replayCanvas: true, maskAllInputs: false, replayOffline: false, saveImages: true },
    startedBy: { agent: 'aside', via: 'page', callerKey: KEY }, token: 'ovx-feedfacefeedfacefeedfacefeedface',
  },
  tabs: [{ tabId: 1, url: 'https://imported.test/', title: 'Imported', status: 'closed', firstSeen: t, by: { callerKey: KEY } }],
  chunks: [{ tabId: 1, pageId: 'p1', seq: 0, t0: t, t1: t + 4000, events }],
  steps: [{ tabId: 1, ts: t + 100, kind: 'mark', verb: 'Marked', target: '', label: 'Checkpoint', by: { agent: 'aside', callerKey: KEY } }],
};

const rig = await createRig();
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'abx-import-'));
const file = path.join(dir, 'evil.blackbox.json');
await fs.writeFile(file, JSON.stringify(dump));
const E = (p) => new URL('/' + p, rig.worker.url()).href;
try {
  // the file is imported through the Library's own Import button
  const lib = await rig.browser.newPage();
  await lib.goto(E('library.html'));
  await lib.setInputFiles('#import-file', file);
  const id = await waitFor(() => lib.evaluate(async () => {
    const { openDB, listSessions } = await import('/db.js');
    const db = await openDB();
    try { return (await listSessions(db)).find((s) => s.name === 'Imported canvas')?.id || null; } finally { db.close(); }
  }), 'the import');
  const stored = await lib.evaluate(async (sid) => {
    const { openDB, get, getAllBySession } = await import('/db.js');
    const db = await openDB();
    try { return { session: await get(db, 'sessions', sid), tabs: await getAllBySession(db, 'tabs', sid), steps: await getAllBySession(db, 'steps', sid) }; } finally { db.close(); }
  }, id);
  const rows = JSON.stringify(stored);
  assert.ok(!rows.includes(KEY) && !rows.includes('ovx-') && !rows.includes('callerKey') && !rows.includes('"token"'), 'no authority field from the file was stored: ' + rows.slice(0, 600));
  assert.deepEqual(stored.session.settings, { recordCanvas: true }, 'only allow-listed settings are taken from a file');
  assert.deepEqual(stored.session.startedBy, { agent: 'aside', via: 'page', keyed: true });
  console.log('PASS the import kept no authority field and only allow-listed settings');

  // the key from the file reaches nothing on the agent surface
  await rig.control.goto(E('settings.html#agent'));
  await rig.control.waitForSelector('#agent-on');
  await rig.control.click('label[for="agent-on"]');
  await waitFor(async () => (await rig.send({ cmd: 'agent.consent' })).enabled, 'Agent control to be on');
  const agent = await rig.browser.newPage();
  await agent.goto(E('agent.html'));
  await agent.waitForFunction(() => !!window.offview);
  const got = await agent.evaluate(([sid, key]) => window.offview.call('recording.get', { id: sid, sessionKey: key }, 'aside'), [id, KEY]);
  assert.equal(got.ok, false, 'the key in the file opened the imported recording: ' + JSON.stringify(got).slice(0, 300));
  const listed = await agent.evaluate((key) => window.offview.call('recordings.list', { sessionKey: key }, 'aside'), KEY);
  assert.ok(!JSON.stringify(listed).includes(id), 'the imported recording is listed for the key in the file');
  console.log('PASS the caller key in the file reaches nothing (' + got.error?.code + ')');
  await agent.close();

  // Studio replays it with its canvas, in a frame that runs no script
  const studio = await rig.browser.newPage();
  await studio.goto(E('viewer.html?session=' + encodeURIComponent(id)));
  const frame = await waitFor(() => studio.evaluate(() => {
    const f = [...document.querySelectorAll('iframe')].find((x) => x.contentDocument?.getElementById('c'));
    return f ? { sandbox: f.getAttribute('sandbox') } : null;
  }), 'the replay frame', 20000);
  assert.equal(frame.sandbox, 'allow-same-origin', 'the replay frame is sandboxed without scripts');
  await studio.click('#play');
  const drawn = await waitFor(() => studio.evaluate(() => {
    const f = [...document.querySelectorAll('iframe')].find((x) => x.contentDocument?.getElementById('c'));
    const px = f?.contentDocument.getElementById('c').getContext('2d').getImageData(50, 50, 1, 1).data;
    return px && px[0] === 255 && px[1] === 0 && px[3] === 255 ? Array.from(px) : null;
  }), 'the canvas to be drawn', 15000).catch(async (e) => {
    console.log('canvas', await studio.evaluate(() => { const f = [...document.querySelectorAll('iframe')].find((x) => x.contentDocument?.getElementById('c')); const c = f?.contentDocument.getElementById('c'); return { n: document.querySelectorAll('iframe').length, w: c?.width, px: c ? Array.from(c.getContext('2d').getImageData(50, 50, 1, 1).data) : null }; }));
    throw e;
  });
  console.log('PASS the imported canvas is drawn ' + JSON.stringify(drawn) + ' in a frame sandboxed ' + frame.sandbox);
  const canvasPixel = async () => {
    const screenshot = await studio.frameLocator('.tile-cam iframe').locator('#c').screenshot({ timeout: 5000 });
    return studio.evaluate(async bytes => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: 'image/png' }));
      const g = new OffscreenCanvas(1, 1).getContext('2d');
      g.drawImage(image, -Math.floor(image.width / 2), -Math.floor(image.height / 2));
      return [...g.getImageData(0, 0, 1, 1).data];
    }, [...screenshot]);
  };
  const pixel = await canvasPixel();
  assert.deepEqual(pixel, [255, 0, 0, 255], 'the imported draw command is visible in a Studio screenshot');
  console.log('PASS the imported canvas is visible ' + JSON.stringify(pixel));
  for (const at of [3500, 500, 3500]) {
    await studio.evaluate(ts => window.__abx.tl.cb.onSeek(ts, false), t + at);
    assert.deepEqual(await canvasPixel(), at === 500 ? pixel : [0, 255, 0, 255], `draw after a canvas child mutation at ${at} ms`);
  }
  console.log('PASS imported canvas draws across child mutations and backward seeks');
  // give every handler, script and nested frame time to run, and follow the script link
  await studio.evaluate(() => { const f = [...document.querySelectorAll('iframe')].find((x) => x.contentDocument?.getElementById('c')); f.contentDocument.getElementById('go').click(); });
  await sleep(2500);
  const pwned = await studio.evaluate(() => window.__pwned ?? 0);
  assert.equal(pwned, 0, 'script from the imported file ran in Studio');
  console.log('PASS no script from the imported file ran (handler, script element, nested frame, script URL)');
  await studio.close();
  await lib.close();
  console.log('import sandbox: all passed');
} finally {
  await rig.close();
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}
