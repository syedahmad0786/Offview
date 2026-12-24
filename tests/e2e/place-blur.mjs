// A city is not a person: a travel page that shows its city the way pages also show people (a photo's description, a
// marker's data-name, a cell under "Name") keeps the city readable in Studio, in Studio's text and in the video, while
// people who share the city's name stay hidden there. Green text must be readable in the video, red must not.
// Usage: node tests/e2e/place-blur.mjs   (SHOTS=dir keeps the picture of Studio and the video)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { finishExport } from './export-lib.mjs';
import { blurOn } from './blur-on.mjs';

const rig = await createRig();
const out = await fs.mkdtemp(path.join(os.tmpdir(), 'place-blur-'));
const url = 'https://travel.example/porto';
const pixel = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const html = `<!doctype html><meta charset="utf-8"><title>Porto travel guide</title>
  <style>body{font:bold 28px/1.4 system-ui;background:white} body>b,body>h1{display:block;margin:0;font-size:28px} .g{color:#009f16} .r{color:#ff0000}</style>
  <h1 id="heading" class="g">Porto</h1>
  <img class="photo" alt="Porto" src="${pixel}">
  <b id="marker" class="g" data-name="Porto">Porto</b>
  <b id="weather" class="g">Porto in winter is mild</b>
  <span>Hotels in <a id="link" class="g" href="#x">Porto</a></span>
  <table><thead><tr><th>Name</th><th>Nights</th></tr></thead><tbody><tr><td id="cell" class="g">Porto</td><td>3</td></tr></tbody></table>
  <b id="host" class="r" data-name="Maria Porto">Maria Porto</b>
  <b>Mr. <span id="mister" class="r">Porto</span></b>
  <b data-name="Paris Jackson" class="r">Paris Jackson</b><b>Trains to Paris</b>
  <b class="r"><span id="split">Paris</span> Jackson</b>
  <b><span>Mr.</span> <span id="spaced" class="r">Porto</span></b>
  <div>Customer</div><div id="customer" class="r">Porto</div>
  <b id="address" class="r">221 Baker Street, London</b>
  <button id="go">Next</button>`;

try {
  await rig.control.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false } }));
  await blurOn(rig.control);
  const page = await rig.browser.newPage();
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(url);
  const id = await rig.control.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    return (await chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tab', tabIds: [tab.id] } })).sessionId;
  }, url);
  await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'first snapshot');
  await sleep(1000);
  await page.click('#go');
  await sleep(2000);
  await rig.send({ cmd: 'stop', openViewer: false });
  await waitFor(async () => (await rig.catalog(id))?.file, 'sealed recording', 60000);
  await rig.restart();
  const viewer = await rig.browser.newPage();
  await viewer.goto(new URL('/viewer.html?session=' + id, rig.worker.url()).href);
  await viewer.waitForFunction(() => window.__abx?.blurs.size && !document.body.classList.contains('loading-tabs'));
  await sleep(1500);
  const found = await viewer.evaluate(() => {
    const b = [...window.__abx.blurs.values()][0];
    b.flush(300);
    return Object.fromEntries([...b.doc.querySelectorAll('[id]')].map(el => [el.id, el.closest('[data-abx-blur]') ? el.innerText :
      (b.ranges(el.firstChild) || []).map(([from, to]) => el.innerText.slice(from, to)).join('')]));
  });
  if (process.env.SHOTS) await viewer.screenshot({ path: path.join(process.env.SHOTS, 'place-blur-studio.png') });
  console.log(JSON.stringify(found));
  const text = await viewer.evaluate(() => ABX.detect.redactText('Compare Porto', { names: true, knownNames: window.__abx.knownNames }) === 'Compare Porto');

  await viewer.click('#export');
  await viewer.click('#insExport [data-kind=video]');
  await viewer.click('#insExport [data-presentation=plain]');
  await viewer.evaluate(() => { window.__abxExportInStudio = true; window.__abxLastExport = null; });
  viewer.once('download', d => { viewer.__abxDownload = d; });
  await viewer.click('#insExport [data-go]');
  const { file, info } = await finishExport(viewer, out, Date.now(), { timeoutMs: 90000 });
  assert.equal(info?.status, 'done', info?.message);
  if (process.env.SHOTS) await fs.copyFile(file, path.join(process.env.SHOTS, 'place-blur.mp4'));
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=640:360', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 128 << 20 });
  let green = 0, red = 0;
  for (let i = 0; i < raw.length; i += 3) {
    if (raw[i] < 70 && raw[i + 1] > 105 && raw[i + 2] < 70) green++;
    if (raw[i] > 170 && raw[i + 1] < 70 && raw[i + 2] < 70) red++;
  }
  console.log({ text, frames: info.frames, green, red });
  assert.deepEqual(found, { heading: '', marker: '', weather: '', link: '', cell: '', host: 'Maria Porto', mister: 'Porto', split: 'Paris', spaced: 'Porto', customer: 'Porto', address: '221 Baker Street, London', go: '' });
  assert.ok(text, 'the city is readable in the text Studio writes itself');
  assert.equal(red, 0, 'a person or an address is readable in the video');
  assert.ok(green / info.frames > 100, 'the city is not readable in the video');
  console.log('PASS: the city stays readable and the people who share its name stay hidden, in Studio and in the video');
} finally {
  await rig.close();
  await fs.rm(out, { recursive: true, force: true });
}
