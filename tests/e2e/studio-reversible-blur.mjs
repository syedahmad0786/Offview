import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRig, sleep, waitFor } from './crash-safe-lib.mjs';
import { finishBackgroundExport, finishExport } from './export-lib.mjs';

const rig = await createRig();
const out = await fs.mkdtemp(path.join(os.tmpdir(), 'blur-preview-'));
const url = 'https://orders.example.test/inbox';
const html = `<!doctype html><meta charset="utf-8"><title>Orders</title>
<style>body{margin:5%;font:24px/1.55 system-ui} h1{font-size:34px} input,textarea{font:inherit;width:22em}
header{display:flex;gap:16px;align-items:center}header svg{width:40px;height:40px}
#email{color:#f00;font-weight:800} #draft{color:#008820;font-weight:800} .secret{display:none}
.brandbg{width:40px;height:40px;background-image:url(/assets/logo.svg)}
.cover{width:80px;height:30px;background-image:url("data:image/gif;base64,R0lGODlhAQABAAAAACw=")}</style>
<header><svg id="brand" viewBox="0 0 20 20"><circle cx="10" cy="10" r="10" fill="#ec7324"/></svg>Orchard Lane LLC</header>
<h1>Delivery details</h1>
<div data-name="Maria Byrne" id="name">Maria Byrne</div>
<div id="email">maria@orders.example</div><div id="second">support@orders.example</div>
<div>+1 (415) 555-1234 · $320.50 · 123 Maple Street</div>
<input id="draft" value="First draft"><div id="editor" contenteditable="true">Initial note</div>
<img alt="Sample product" id="photo" width="60" height="40" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='60' height='40'%3E%3Crect width='60' height='40' fill='blue'/%3E%3C/svg%3E"><div class="cover"></div>
<footer><div class="brandbg"></div></footer><div class="secret"><input type="password" value="synthetic-pass"><input autocomplete="cc-number" value="4242424242424242">
<input autocomplete="section-test billing cc-csc" value="974"><textarea>Planning notes</textarea></div>`;

// route: 'studio' (Studio's renderer, as Save as uses) or 'background' (the offscreen renderer, the default)
async function video(viewer, reveal, route) {
  await viewer.click('#export');
  await viewer.click('#insExport [data-kind=video]');
  await viewer.click('#insExport [data-presentation=plain]');
  const summary = await viewer.locator('#insExport .xd-protection').innerText();
  assert.match(summary, /Page blur: names, emails, companies, amounts, phones, addresses, ids & accounts/);
  assert.equal(summary.includes('images, logos. 1 individual exception.'), reveal);
  if (reveal && process.env.SHOTS) await viewer.screenshot({ path: path.join(process.env.SHOTS, 'export.png') });
  await viewer.evaluate(r => { window.__abxExportInStudio = r === 'studio'; window.__abxLastExport = null; }, route);
  viewer.__abxDownload = null;
  viewer.once('download', d => { viewer.__abxDownload = d; });
  await viewer.click('#insExport [data-go]');
  const { file, info } = route === 'studio' ? await finishExport(viewer, out, Date.now(), { timeoutMs: 90000 })
    : await finishBackgroundExport(viewer, rig.worker, out, { timeoutMs: 180000 });
  assert.equal(info?.status, 'done', info?.message);
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-vf', 'scale=640:360', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 128 << 20 });
  let red = 0, green = 0, blue = 0;
  for (let i = 0; i < raw.length; i += 3) {
    const [r, g, b] = [raw[i], raw[i + 1], raw[i + 2]];
    if (r > 185 && g < 60 && b < 60) red++;
    if (r < 60 && g > 90 && b < 70) green++;
    if (r < 40 && g < 40 && b > 200) blue++;
  }
  console.log({ route, reveal, red, green, blue, frames: info.frames });
  assert.equal(red > 100, reveal);
  assert.ok(green > 100);
  assert.equal(blue > 100, !reveal);
}

try {
  const page = await rig.browser.newPage();
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: html }));
  await page.route('https://orders.example.test/assets/logo.svg', route => route.fulfill({ contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#ec7324"/></svg>' }));
  await page.goto(url);
  const id = await rig.control.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    return (await chrome.runtime.sendMessage({ cmd: 'start', scope: { mode: 'tab', tabIds: [tab.id] } })).sessionId;
  }, url);
  await waitFor(async () => (await rig.data(id)).rows.chunks2.length, 'first snapshot');
  await sleep(1000);
  await page.fill('#draft', 'Send the parcel');
  await page.fill('#editor', 'Leave by the door');
  await page.click('h1');
  await sleep(1600);
  await rig.send({ cmd: 'stop', openViewer: false });
  await waitFor(async () => (await rig.data(id)).session?.sourceRevision, 'sealed recording', 60000);
  const { text } = await rig.data(id);
  const viewer = await rig.browser.newPage();
  await viewer.goto(new URL('/viewer.html?session=' + id, rig.worker.url()).href);
  const ready = () => viewer.waitForFunction(() => window.__abx?.blurs.size && !document.body.classList.contains('loading-tabs'));
  const shot = async name => {
    if (process.env.SHOTS) await viewer.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) });
  };
  await ready();
  assert.equal((await rig.data(id)).session.pageBlur?.categories?.emails, true, 'blur defaults are saved with the recording');
  assert.equal(await viewer.getAttribute('#blur', 'aria-pressed'), 'false', 'Studio starts with blur off');
  await viewer.click('#blur');
  await viewer.click('#blurMenu');
  await sleep(350);
  await shot('panel');
  for (const value of ['First draft', 'Send the parcel', 'Initial note', 'Leave by the door', 'Planning notes']) assert.ok(text.includes(value), value);
  assert.doesNotMatch(text, /synthetic-pass|4242424242424242|"974"/);
  assert.deepEqual(await viewer.evaluate(() => {
    const doc = [...window.__abx.blurs.values()][0].doc;
    return ['#draft', '#editor'].map(id => {
      const el = doc.querySelector(id);
      return [el.value || el.innerText, doc.defaultView.getComputedStyle(el).webkitTextSecurity];
    });
  }), [['First draft', 'none'], ['Initial note', 'none']]);
  const marked = () => viewer.evaluate(() => {
    const b = [...window.__abx.blurs.values()][0];
    b.flush(500);
    return ['#email', '#second', '#brand', '#photo', '.cover'].map(s => b.doc.querySelector(s).hasAttribute('data-abx-blur'));
  });
  assert.deepEqual(await marked(), [true, true, false, false, false]);
  const measures = await viewer.evaluate(() => {
    const pop = document.querySelector('#blurPop');
    const targets = [...pop.querySelectorAll('.bp-grid label')];
    const cs = getComputedStyle(pop);
    const luminance = rgb => rgb.match(/\d+/g).slice(0, 3).reduce((sum, n, i) => {
      const c = n / 255;
      return sum + [0.2126, 0.7152, 0.0722][i] * (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
    }, 0);
    return { height: Math.min(...targets.map(el => el.getBoundingClientRect().height)),
      contrast: (Math.max(luminance(cs.backgroundColor), luminance(cs.color)) + .05) / (Math.min(luminance(cs.backgroundColor), luminance(cs.color)) + .05),
      overflow: pop.scrollWidth - pop.clientWidth };
  });
  console.log(measures);
  assert.ok(measures.height >= 44 && measures.contrast >= 4.5 && measures.overflow === 0);
  await viewer.click('[data-category="emails"]');
  assert.deepEqual(await marked(), [false, false, false, false, false]);
  await viewer.locator('[data-category="emails"]').focus();
  await viewer.keyboard.press('Space');
  assert.deepEqual(await marked(), [true, true, false, false, false]);
  await viewer.keyboard.press('Escape');
  for (const route of ['studio', 'background']) await video(viewer, false, route);
  await viewer.click('#blurMenu');
  await viewer.click('[data-category="logos"]');
  assert.deepEqual(await marked(), [true, true, true, false, false]);
  assert.ok(await viewer.evaluate(() => {
    const b = [...window.__abx.blurs.values()][0];
    b.flush(500);
    const el = b.doc.querySelector('.brandbg');
    return el.hasAttribute('data-abx-blur') && b.doc.defaultView.getComputedStyle(el).backgroundImage.includes('#abx-logo');
  }), 'saved background logo keeps its logo identity');
  await viewer.click('[data-category="images"]');
  await viewer.click('#blurItems summary');
  await viewer.locator('#blurItems label').filter({ hasText: 'Sample product' }).click();
  assert.deepEqual(await marked(), [true, true, true, false, true]);
  await viewer.locator('#blurItems label').filter({ hasText: 'Sample product' }).click();
  await viewer.locator('#blurItems label').filter({ hasText: 'maria@orders.example' }).click();
  await sleep(350);
  await shot('items');
  await viewer.keyboard.press('Escape');
  assert.deepEqual(await marked(), [false, true, true, true, true]);
  await waitFor(async () => (await rig.data(id)).session?.pageBlur?.overrides?.length, 'saved exception');
  await viewer.reload();
  await ready();
  assert.deepEqual(await marked(), [false, true, true, true, true]);
  assert.ok((await rig.data(id)).session.pageDetections.some(([key]) => key === 'emails:maria@orders.example'));
  for (const route of ['studio', 'background']) await video(viewer, true, route);
  await viewer.evaluate(() => {
    const s = window.__abx;
    s.T = s.model.end;
    s.stage.seek(s.T);
  });
  await viewer.waitForFunction(() => {
    const doc = [...window.__abx.blurs.values()][0].doc;
    return doc.querySelector('#draft')?.value === 'Send the parcel' && doc.querySelector('#editor')?.innerText === 'Leave by the door';
  });
  await viewer.click('#blur');
  await waitFor(async () => (await rig.data(id)).session.pageBlur?.enabled === false, 'saved reveal');
  await viewer.reload();
  await ready();
  assert.equal(await viewer.locator('#blur').getAttribute('aria-pressed'), 'false');
  await viewer.click('#export');
  await viewer.click('#insExport [data-presentation=plain]');
  assert.match(await viewer.locator('#insExport .xd-blur').innerText(), /are visible/);
  assert.match(await viewer.locator('#insExport .xd-protection').innerText(), /what you hid by hand stays hidden/);
  const events = raw => JSON.parse(raw).flatMap(({ tabId, pageId, events }) => events.map(event => ({ tabId, pageId, event })));
  assert.deepEqual(events((await rig.data(id)).text), events(text));
  console.log('PASS: stored originals, reversible categories, per-item exceptions, picture and logo masks, reopen and decoded exports');
} finally {
  await rig.close();
  await fs.rm(out, { recursive: true, force: true });
}
