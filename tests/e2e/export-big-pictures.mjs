// A film with a tab's real video on a page that is full of images, and with a real picture that is too large for the
// background renderer: the film is whole. A picture that cannot be had at any size shows the rebuilt page instead.
//   node tests/e2e/export-big-pictures.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ffprobe, finishBackgroundExport, installExportWindowHook, root } from './export-lib.mjs';
import { ownRecording, site } from './tab-video-lib.mjs';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'big-pictures-')), extension = path.join(out, 'extension');
fs.cpSync(path.join(root, 'extension'), extension, { recursive: true });
installExportWindowHook(extension, () => {
  // For four seconds the film's first picture finds no page, as on a computer that is busy with other things.
  const own = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument');
  let since = null;
  if (localStorage.lateStart === 'yes') Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', { ...own, get() {
    if (new Error().stack.includes('stageReady') && performance.now() - (since ??= performance.now()) < 4000) return null;
    return own.get.call(this);
  } });
  const { toDataURL } = HTMLCanvasElement.prototype;
  // Bytes after the end of a JPEG change nothing in the picture.
  HTMLCanvasElement.prototype.toDataURL = function (type, quality) {
    const src = toDataURL.call(this, type, quality), { bigPictures } = localStorage;
    if (type !== 'image/jpeg' || !bigPictures || bigPictures === 'first' && !this.classList.contains('tab-picture')) return src;
    localStorage.madeBig = Number(localStorage.madeBig || 0) + 1;
    return src.replace(/=+$/, '') + 'A'.repeat(bigPictures === 'first' ? 3_000_000 : 5_000_000);
  };
});
// The canvas is blue in the real pictures and nowhere in the rebuilt page. Its images are 14 MB as addresses.
const pages = await site({ '/images': `<!doctype html><title>Images</title><style>body{margin:20px;background:#fff}img{width:90px;height:60px}</style><h1>Images</h1><button id=b>Next</button><div id=d></div>
  <canvas id=c width=900 height=420 style="display:block"></canvas><script>
  const n=document.createElement('canvas');n.width=700;n.height=690;const g=n.getContext('2d');let all=0;
  for(let i=0;i<8;i++){const p=g.createImageData(700,690),v=new Uint32Array(p.data.buffer);for(let j=0;j<v.length;j++)v[j]=Math.random()*0xffffff|0xff000000;g.putImageData(p,0,0);const m=new Image();m.src=n.toDataURL();all+=m.src.length;d.append(m)}
  document.title='Images '+all;const x=c.getContext('2d');let k=0;setInterval(()=>{k++;x.fillStyle='#0000ff';x.fillRect(0,0,900,420);x.fillStyle='#fff';x.fillRect(k*7%880,200,20,20)},100)</script>` });
function blueShare(file, at) {
  const px = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'scale=480:270', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
  let n = 0;
  for (let i = 0; i < px.length; i += 3) if (px[i] < 70 && px[i + 1] < 70 && px[i + 2] > 180) n++;
  return n / (480 * 270);
}

const r = await ownRecording({ extension });
try {
  const page = (await r.connect()).pages()[0], ctx = page.context();
  await page.goto(pages.url + '/images');
  await page.waitForFunction(() => /\d/.test(document.title));
  const size = Number((await page.title()).split(' ')[1]);
  assert.ok(size > 14_000_000, size + ' characters of images');
  await delay(2500);
  await page.click('#b');
  await delay(4000);
  const end = await r.stop();
  assert.ok(end.lanes[0]?.parts.some(p => p.kind === 'video'), 'the tab was filmed');
  const studio = await ctx.newPage(), { id } = r.task;
  const worker = ctx.serviceWorkers()[0];
  async function film(presentation, big, late = false) {
    await studio.goto(`chrome-extension://${new URL(worker.url()).host}/viewer.html?session=${id}`);
    await studio.waitForFunction(() => window.__abx?.stage && !document.body.classList.contains('loading-tabs'));
    const kept = await studio.evaluate(() => Math.max(0, ...window.__abx.model.tabs.map(t => JSON.stringify(t.events || []).length)));
    assert.ok(kept > 14_000_000, 'the images are in the recording: ' + kept);
    await studio.evaluate(([b, late]) => { localStorage.madeBig = 0; localStorage.bigPictures = b; localStorage.lateStart = late ? 'yes' : ''; }, [big, late]);
    await studio.click('#export');
    await studio.waitForSelector('#insExport[data-open]');
    await studio.click(`[data-presentation="${presentation}"]`);
    if (presentation === 'guided') await studio.click('[data-length="full"]');
    const front = await ctx.newPage();
    await front.bringToFront(); // Studio is hidden, so the film is made in the background
    await studio.evaluate(() => document.querySelector('#insExport [data-go]').click());
    const { file, info } = await finishBackgroundExport(studio, worker, out, { timeoutMs: 300000 });
    assert.equal(info?.status, 'done', `${presentation}, ${big || 'as they are'}: ${JSON.stringify(info)}`);
    const { duration, nb_frames: frames } = ffprobe(file), shares = [.4, .55, .7].map(k => blueShare(file, duration * k));
    console.log(presentation, big || 'as they are', { frames, duration, shares: shares.map(s => +s.toFixed(3)), madeBig: await studio.evaluate(() => Number(localStorage.madeBig)) });
    await front.close();
    return { frames, shares };
  }
  for (const presentation of ['guided', 'task']) {
    const plain = await film(presentation, ''), first = await film(presentation, 'first'), never = await film(presentation, 'all');
    assert.ok(plain.shares.every(s => s > .05), 'a page full of images leaves the real pictures their room');
    assert.ok(first.shares.every((s, i) => Math.abs(s - plain.shares[i]) < .02), 'a real picture of 3 MB is there');
    assert.ok(never.shares.every(s => s < .005), 'where none fits the rebuilt page is shown');
    assert.deepEqual([first.frames, never.frames], [plain.frames, plain.frames], 'every film is whole');
  }
  const late = await film('task', '', true), plain = await film('task', '');
  assert.equal(late.frames, plain.frames, 'a film whose first picture came too late is whole');
  assert.ok(late.shares.every((s, i) => Math.abs(s - plain.shares[i]) < .02), 'and shows the pictures from then on');
  console.log('ok');
} finally { await r.close(); pages.close(); fs.rmSync(out, { recursive: true, force: true }); }
