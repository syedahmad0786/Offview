import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { finishBackgroundExport, finishExport } from './export-lib.mjs';

const rig = await createRig();
const out = await fs.mkdtemp(path.join(os.tmpdir(), 'studio-page-blur-'));
const url = 'https://app.slack.com/studio-page-fixture';
const html = `<!doctype html><meta charset="utf-8"><title>Orders</title>
  <style>body{font:bold 30px/1.5 system-ui;background:white} body>b{display:block} #number{color:#ff00ff} .s{color:#ff0000} #label{color:#009f16}</style>
  <span email="maria@example.test" id="nested" class="s"><b>June Hayden</b></span>
  <b id="number">201912506314</b>
  <b id="person" data-name="Maria Byrne" class="s">Maria Byrne</b>
  <b id="email" class="s">maria@orders.example</b>
  <b id="company" class="s">Orchard Lane LLC</b>
  <b id="amount" class="s">PKR 42,760.50</b>
  <b id="manual" class="s">Dispatch Order</b>
  <b id="label">Order Status: support@orders.example</b>
  <b id="code">OTP: 483291</b>
  <div data-name="Maria Byrne"><span>Maria Byrne</span> <span id="badge">12 orders ready</span></div>
  <div><span itemprop="name" id="split"><b>Mirelle </b><i>Fernwold</i></span><br>mirelle@orders.example</div>
  <table><thead><tr><th>Name</th><th>Company</th><th>Orders</th></tr></thead>
  <tbody><tr><td id="contact">Lena Walsh</td><td id="org">Northwind</td><td id="count">18,250</td></tr></tbody></table>
  <input type="password" value="not-a-real-password">`;

// route: 'studio' (Studio's renderer, as Save as uses) or 'background' (the offscreen renderer, the default)
async function video(viewer, full, route) {
  await viewer.click('#export');
  await viewer.click('#insExport [data-kind=video]');
  await viewer.click('#insExport [data-presentation=plain]');
  await viewer.evaluate(r => { window.__abxExportInStudio = r === 'studio'; window.__abxLastExport = null; }, route);
  viewer.__abxDownload = null;
  viewer.once('download', d => { viewer.__abxDownload = d; });
  await viewer.click('#insExport [data-go]');
  const { file, info } = route === 'studio' ? await finishExport(viewer, out, Date.now(), { timeoutMs: 90000 })
    : await finishBackgroundExport(viewer, rig.worker, out, { timeoutMs: 180000 });
  assert.equal(info?.status, 'done', info?.message);
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-vf', 'scale=640:360', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
    { maxBuffer: 128 << 20 });
  let magenta = 0, green = 0, red = 0;
  for (let i = 0; i < raw.length; i += 3) {
    const r = raw[i], g = raw[i + 1], b = raw[i + 2];
    if (r > 170 && g < 70 && b > 170) magenta++;
    if (r < 70 && g > 105 && b < 70) green++;
    if (r > 170 && g < 70 && b < 70) red++;
  }
  console.log({ route, full, frames: info.frames, magenta, green, red });
  assert.equal(red, 0);
  assert.equal(magenta > 100, !full);
  assert.equal(green > 100, !full);
}

try {
  await rig.control.evaluate(() => chrome.storage.local.set({ abxSettings: { openViewerOnStop: false, blur: { enabled: true, chosen: true, terms: ['Dispatch Order'] } } }));
  const page = await rig.browser.newPage();
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(url);
  const id = await rig.control.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    return (await chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tab', tabIds: [tab.id] } })).sessionId;
  }, url);
  await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'first snapshot');
  await sleep(1000);
  await page.click('#number');
  await sleep(2000);
  await rig.send({ cmd: 'stop', openViewer: false });
  await waitFor(async () => (await rig.catalog(id))?.file, 'sealed recording', 60000);
  assert.ok(!(await rig.data(id)).text.includes('not-a-real-password'));
  await rig.restart();
  const viewer = await rig.browser.newPage();
  await viewer.goto(new URL('/viewer.html?session=' + id, rig.worker.url()).href);
  await viewer.waitForFunction(() => window.__abx?.blurs.size && !document.body.classList.contains('loading-tabs'));
  const newID = await viewer.evaluate(() => {
    const b = [...window.__abx.blurs.values()][0];
    b.flush(300);
    return b.doc.querySelector('#number').hasAttribute('data-abx-blur');
  });
  assert.equal(newID, true);
  await rig.control.evaluate(async id => {
    const { openDB, editSessionRecord } = await import('/db.js');
    const db = await openDB();
    await editSessionRecord(db, id, 'sessions', id, ({ originalFields, pageBlur, ...legacy }) => legacy);
    db.close();
  }, id);
  await viewer.reload();
  await viewer.waitForFunction(() => window.__abx?.blurs.size && !document.body.classList.contains('loading-tabs'));
  const found = await viewer.evaluate(() => {
    const b = [...window.__abx.blurs.values()][0];
    b.flush(300);
    return Object.fromEntries([...b.doc.querySelectorAll('[id]')].map(el => [el.id, el.closest('[data-abx-blur]') ? el.innerText :
      (b.ranges(el.firstChild) || []).map(([from, to]) => el.innerText.slice(from, to)).join('')]));
  });
  assert.deepEqual(found, { nested: 'June Hayden', number: '', person: 'Maria Byrne', email: 'maria@orders.example', company: 'Orchard Lane LLC',
    amount: 'PKR 42,760.50', manual: 'Dispatch Order', label: 'support@orders.example', code: '483291',
    badge: '', split: 'Mirelle Fernwold', contact: 'Lena Walsh', org: 'Northwind', count: '' });
  for (const route of ['studio', 'background']) await video(viewer, false, route);
  const updated = await viewer.evaluate(async () => {
    const b = [...window.__abx.blurs.values()][0];
    const cell = b.doc.querySelector('#org'), name = b.doc.querySelector('#person');
    cell.firstChild.data = '18250';
    name.append(' • 11 orders');
    await Promise.resolve();
    b.flush(300);
    return [cell.hasAttribute('data-abx-blur'), name.hasAttribute('data-abx-blur'), b.ranges(name.firstChild)];
  });
  assert.deepEqual(updated, [false, false, [[0, 11]]]);
  await viewer.click('#blurMenu');
  assert.match(await viewer.locator('#bpLegacy').innerText(), /can’t be restored/);
  await viewer.click('#privateView');
  await viewer.keyboard.press('Escape');
  await viewer.reload();
  await viewer.waitForFunction(() => [...window.__abx?.blurs?.values() || []].some(b => b.full));
  for (const route of ['studio', 'background']) await video(viewer, true, route);
  console.log('PASS: ordinary Studio pages and video keep nearby text, targeted masks and the manual full-site choice');
} finally {
  await rig.close();
  await fs.rm(out, { recursive: true, force: true });
}
