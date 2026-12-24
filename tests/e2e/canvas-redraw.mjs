import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';

const rig = await createRig();
const chart = `<!doctype html><title>Local chart</title>
  <canvas width="100" height="50"></canvas>
  <button id="refresh">Refresh</button><button id="clear">Clear</button><button id="burst">Animate</button>
  <script>
    const c = document.querySelector('canvas'), g = c.getContext('2d');
    const paint = color => { g.fillStyle = color; g.fillRect(0, 0, c.width, c.height); };
    paint('cyan');
    refresh.onclick = () => { paint('orange'); refresh.textContent = 'Updated'; };
    document.getElementById('clear').onclick = () => g.clearRect(0, 0, c.width, c.height);
    burst.onclick = () => {
      window.n = 0;
      const timer = setInterval(() => {
        paint('rgb(' + ++n + ',0,255)');
        if (n === 60) clearInterval(timer);
      }, 50);
    };
    window.hits = [];
    document.addEventListener('click', e => hits.push({ ts: Date.now(), trusted: e.isTrusted,
      rgba: [...g.getImageData(45, 45, 1, 1).data] }));
  </script>`;

const ledger = id => rig.control.evaluate(async sid => {
  const { openDB, loadSession } = await import('/db.js');
  const { projectDump } = await import('/agent/export.js');
  const { projectVideoChunks } = await import('/handoff/model.js');
  await import('/shared/styles.js');
  await import('/shared/detect.js');
  const db = await openDB();
  try {
    const d = await loadSession(db, sid);
    const events = d.chunks.flatMap(c => c.events);
    const frames = [];
    async function decode(id, png, ts, kind) {
      const image = new Image();
      image.src = png;
      await image.decode();
      const copy = document.createElement('canvas');
      copy.width = image.width; copy.height = image.height;
      const g = copy.getContext('2d');
      g.drawImage(image, 0, 0);
      frames.push({ id, kind, ts, bytes: png.length, size: [copy.width, copy.height], rgba: [...g.getImageData(45, 45, 1, 1).data] });
    }
    async function visit(n, ts) {
      if (n.tagName === 'canvas' && n.attributes.rr_dataURL) await decode(n.id, n.attributes.rr_dataURL, ts, 'initial');
      for (const child of n.childNodes || []) await visit(child, ts);
    }
    for (const { type, data, timestamp } of events) {
      if (type === 2) await visit(data.node, timestamp);
      if (type !== 3 || data.source !== 0) continue;
      for (const a of data.attributes) if (a.attributes.rr_dataURL) {
        if (![data.adds, data.removes, data.texts].every(list => Array.isArray(list) && !list.length)) throw Error('Invalid standalone paint');
        await decode(a.id, a.attributes.rr_dataURL, timestamp, 'update');
      }
    }
    const safe = output => !/rr_dataURL|data:image\/png|iVBORw0KGgo/.test(JSON.stringify(output));
    return { on: d.session.settings.recordCanvas, frames, snapshots: events.filter(e => e.type === 2).length,
      commands: events.filter(e => e.type === 3 && e.data.source === 9).length,
      steps: d.steps.filter(s => s.kind === 'click').map(s => s.ts), bytes: d.session.bytesStored,
      agentSafe: safe(projectDump(d)), protectedVideoSafe: safe(projectVideoChunks(d.chunks)) };
  } finally { db.close(); }
}, id);

try {
  await rig.browser.route(rig.base + '/chart', route => route.fulfill({ contentType: 'text/html', body: chart }));
  await rig.control.reload();
  await rig.control.click('#recording .st-advanced > summary');
  for (const enabled of [false, true]) {
    if (enabled) {
      await rig.control.click('label[for="opt-recordCanvas"]');
      await rig.control.waitForFunction(async () => (await chrome.storage.local.get('abxSettings')).abxSettings.recordCanvas);
    }
    const { page, id } = await rig.record('/chart');
    await sleep(1500);
    await page.click('#refresh');
    const first = await page.evaluate(() => hits.at(-1));
    assert.ok(first.trusted);
    assert.deepEqual(first.rgba, [255, 165, 0, 255]);
    await sleep(2000);
    if (enabled) {
      await page.click('#refresh');
      await sleep(1300);
      await page.click('#clear');
      await sleep(1400);
      await page.click('#burst');
      await page.waitForFunction(() => window.n === 60);
      await page.click('#refresh');
    }
    const hits = await page.evaluate(() => window.hits);
    await rig.send({ cmd: 'stop', openViewer: false });
    await page.close();
    const data = await waitFor(async () => {
      const d = await ledger(id);
      return d.steps.length === hits.length && d;
    }, 'final click persisted');
    console.log(JSON.stringify({ enabled, hits, data }));
    assert.equal(data.on, enabled);
    assert.equal(data.snapshots, 1);
    assert.equal(data.commands, 0);
    assert.ok(data.agentSafe && data.protectedVideoSafe);
    if (!enabled) {
      assert.equal(data.frames.length, 0);
      continue;
    }
    const [initial, fresh, clear] = data.frames;
    assert.deepEqual(initial.rgba, [0, 255, 255, 255]);
    assert.deepEqual(fresh?.rgba, first.rgba);
    assert.ok(fresh.ts >= first.ts && fresh.ts - first.ts <= 1500);
    assert.deepEqual(clear?.rgba, [0, 0, 0, 0]);
    assert.deepEqual(data.frames.at(-1).rgba, first.rgba);
    assert.ok(data.frames.every(f => f.id === initial.id && f.size.join() === '100,50'));
    assert.ok(data.frames.slice(1).every(f => f.kind === 'update' && f.bytes <= 256 * 1024));
    assert.ok(data.frames.length <= 8, '60 paints must not produce a command stream');
    assert.ok(data.frames.slice(2, -1).every((frame, i) => frame.ts - data.frames[i + 1].ts >= 1000));
    await waitFor(async () => (await rig.catalog(id))?.file, 'recording sealed', 60000);
    // a page that is busy when it is stopped, and paints before it hears of it: that picture is not in the recording
    for (const quality of ['balanced', 'full']) {
      await rig.control.evaluate(async q => { const { abxSettings } = await chrome.storage.local.get('abxSettings'); await chrome.storage.local.set({ abxSettings: { ...abxSettings, quality: q } }); }, quality);
      const late = await rig.record('/chart');
      await sleep(quality === 'full' ? 1500 : 7500); // in Balanced the page is idle by then
      late.page.evaluate(() => { setTimeout(() => { const end = performance.now() + 1500; while (performance.now() < end); paint('red'); }, 0); }).catch(() => {});
      await sleep(100);
      await rig.send({ cmd: 'stop', openViewer: false });
      await sleep(3000);
      const pictures = (await ledger(late.id)).frames;
      assert.ok(pictures.length && pictures.every(f => f.rgba.join() !== '255,0,0,255'), JSON.stringify(pictures));
      await late.page.close();
    }
    // a page changes and repaints between Stop and hearing of it, at once: the change is left out, the picture is judged alone
    const after = await rig.record('/chart');
    await sleep(1500);
    await after.page.evaluate(() => { let n = 0; window.t = setInterval(() => { refresh.textContent = 'change ' + (++n) + ' at ' + Date.now(); paint('rgb(' + (n % 200) + ',200,10)'); }, 1); });
    await sleep(1500);
    await rig.send({ cmd: 'stop', openViewer: false });
    await sleep(3000);
    const late2 = await rig.control.evaluate(async sid => {
      const { openDB, loadSession } = await import('/db.js');
      const db = await openDB();
      try { const d = await loadSession(db, sid); return { end: d.session.endedAt, texts: JSON.stringify(d.chunks).match(/change \d+ at \d+/g) }; } finally { db.close(); }
    }, after.id);
    assert.ok(late2.texts.length > 10 && late2.texts.every(t => Number(t.split(' ').at(-1)) <= late2.end), 'a change made after Stop is recorded: ' + late2.texts.at(-1) + ', Stop ' + late2.end);
    await after.page.close();
    const studio = await rig.browser.newPage();
    await studio.goto(new URL('/viewer.html?session=' + id, rig.worker.url()).href);
    await studio.waitForFunction(() => window.__abx?.model && window.__abx.stage && !document.body.classList.contains('loading-tabs'));
    await studio.click('#export');
    await studio.click('#insExport [data-kind=handoff]');
    const pending = studio.waitForEvent('download');
    await studio.click('#insExport [data-go]');
    const html = await readFile(await (await pending).path(), 'utf8');
    const packets = [...html.matchAll(/<script type="application\/octet-stream" id="[^"]+">([^<]+)<\/script>/g)];
    assert.ok(packets.length >= 2);
    for (const [, block] of packets) assert.doesNotMatch(gunzipSync(Buffer.from(block, 'base64')).toString(), /rr_dataURL|data:image\/png|iVBORw0KGgo/);
    console.log('PASS real click, PNG update, clear, burst, final action, canvas off and protected outputs');
  }
  {
    const { page, id } = await rig.record('/chart');
    const [refresh, clear] = await page.locator('#refresh, #clear').evaluateAll(buttons => buttons.map(b => {
      const box = b.getBoundingClientRect();
      return [box.left + box.width / 2, box.top + box.height / 2];
    }));
    await page.mouse.click(...refresh);
    await sleep(50);
    await page.mouse.click(...clear);
    await sleep(1700);
    await page.mouse.click(...refresh);
    const actions = await page.evaluate(() => window.hits);
    assert.ok(actions.length === 3 && actions.every(hit => hit.trusted));
    await rig.send({ cmd: 'stop', openViewer: false });
    const d = await ledger(id);
    console.log(JSON.stringify({ actions, frames: d.frames, snapshots: d.snapshots, commands: d.commands }));
    const cleared = d.frames.find(frame => frame.ts >= actions[1].ts && frame.ts < actions[2].ts && frame.rgba[3] === 0);
    assert.ok(cleared, 'the clear must persist before the next action, even across a throttled tick');
    assert.ok(cleared.ts - d.frames[1].ts >= 1000);
    assert.equal(d.snapshots, 1);
    assert.equal(d.commands, 0);
  }
  const foreign = rig.base.replace('localhost', '127.0.0.1') + '/dot.png';
  await rig.browser.route(foreign, route => route.fulfill({ contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') }));
  await rig.browser.route(rig.base + '/limits', route => route.fulfill({ contentType: 'text/html',
    body: `<!doctype html><img src="${foreign}"><canvas width="400" height="260"></canvas><canvas></canvas><canvas></canvas>` }));
  const { page, id } = await rig.record('/limits');
  const length = await page.evaluate(() => {
    const [large, tainted] = document.querySelectorAll('canvas');
    const g = large.getContext('2d'), noise = g.createImageData(400, 260);
    for (let i = 0; i < noise.data.length; i += 65536) crypto.getRandomValues(noise.data.subarray(i, i + 65536));
    g.putImageData(noise, 0, 0);
    tainted.getContext('2d').drawImage(document.querySelector('img'), 0, 0);
    try { tainted.toDataURL(); } catch (e) { if (e.name === 'SecurityError') return large.toDataURL().length; }
  });
  assert.ok(length > 256 * 1024);
  await sleep(1400);
  await rig.send({ cmd: 'stop', openViewer: false });
  assert.equal((await ledger(id)).frames.length, 0);
  console.log('PASS oversize, tainted and unchanged blank canvases are not clear events');
} finally {
  await rig.close();
}
