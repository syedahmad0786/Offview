import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mediaBrowser, pageUrl } from './agent-media-lib.mjs';
import { poll } from './agent-video-browser.mjs';

if (process.platform === 'win32') {
  console.log('Skipped: this suite uses a disposable native host profile without Windows registry changes.');
  process.exit(0);
}

const out = process.env.SHOTS;
const id = 'survey-tables', tabId = 31, start = Date.now() - 60000;
const url = 'https://observatory.example/reports';
const css = `
  body { margin:0; font:22px system-ui; background:#0b141e; color:#f4f4ff; }
  header { position:fixed; inset:0 0 auto; height:64px; z-index:5; display:flex; align-items:center; gap:24px; padding:0 84px; }
  .loading header { visibility:hidden; }
  .shade { position:fixed; inset:64px 0 0; background:#aaa5; backdrop-filter:blur(16px); }
  .shade div { background:#175e33; text-align:center; font:32px/118px system-ui; }
  header,header a,header button,.shade { transition:opacity .3s ease,color .3s ease,background-color .3s ease; }
  @scope (.journal) {
    header { background:#152533; }
    header a { color:inherit; text-decoration:none; }
    header button { border:0; background:transparent; font:inherit; color:inherit; }
    .skip { position:absolute; top:68px; left:84px; background:#a74000; padding:8px; }
    .skip:not(:focus-visible):not([data-focus-visible]),header:not(.open) .shade { opacity:0; pointer-events:none; }
  }
  main { width:900px; margin:0 auto; padding:96px 0 480px; }
  h1 { margin:0 0 24px; font-size:38px; }
  table { width:100%; border-collapse:collapse; }
  td { padding:13px 20px; border-bottom:1px solid #ddd6; }
  td:nth-child(2) { background:#235aa0; }
  .private { color:#ff00aa; }
  .gone { display:none; }`;

function recording() {
  let next = 10;
  const el = (tagName, attributes, ...children) => ({ type: 2, id: next++, tagName, attributes,
    childNodes: children.map(n => typeof n === 'string' ? { type: 3, textContent: n, id: next++ } : n) });
  const skip = el('a', { class: 'skip', href: '#results' }, 'Skip to main content');
  const header = el('header', {}, el('a', { href: '#log' }, 'Field log'), el('button', {}, 'Browse'),
    el('a', { href: '#notes' }, 'Methods'),
    el('div', { class: 'shade' }, el('div', {}, 'Browse collections'), el('span', { class: 'private' }, 'dana@example.invalid')), skip);
  const manual = el('span', { class: 'private' }, 'field notebook entry');
  const labels = ['Dawn sample', 'Evening survey', 'Deep sky', 'Lunar study', 'Radio sky', 'Clear horizon', 'Comet watch'];
  const rows = Array.from({ length: 26 }, (_, i) => el('tr', {},
    el('td', {}, labels[i % labels.length] + ' ' + (i + 1)), el('td', {}, ['Fair', 'Stable', 'Bright'][i % 3]),
    el('td', {}, (i + 8) + ' sites'), el('td', {}, i === 10 ? manual : i === 13
      ? el('span', { class: 'private' }, 'pat@example.invalid') : 'Reviewed')));
  const body = el('body', { class: 'loading' }, header, el('main', {},
    el('h1', {}, 'Survey results'), el('table', { id: 'results' }, el('tbody', {}, ...rows)),
    el('div', { class: 'gone' }, 'hidden drawer label', el('input', { value: 'private input' })),
    el('img', { src: 'https://assets.example.invalid/chart.png' })));
  const head = el('head', {}, el('style', {}, { type: 3, id: next++, isStyle: true, textContent: css }));
  const node = { type: 0, id: 1, childNodes: [
    { type: 1, id: 2, name: 'html', publicId: '', systemId: '' }, el('html', {}, head, body),
  ] };
  const events = [
    { type: 4, timestamp: start, data: { href: url, width: 1309, height: 818 } },
    { type: 2, timestamp: start, data: { node, initialOffset: { left: 0, top: 0 } } },
  ];
  const steps = [{ sessionId: id, tabId, ts: start, kind: 'nav', target: 'Survey results', verb: 'Opened', url }];
  const change = (at, n, attributes) => events.push({ type: 3, timestamp: start + at,
    data: { source: 0, attributes: [{ id: n.id, attributes }], adds: [], removes: [], texts: [] } });
  const scroll = (at, y) => {
    events.push({ type: 3, timestamp: start + at, data: { source: 3, id: node.id, x: 0, y } });
    steps.push({ sessionId: id, tabId, ts: start + at, kind: 'scroll', verb: 'Scrolled', target: 'the page', url });
  };
  change(600, body, { class: 'journal' });
  scroll(700, 170); scroll(850, 230); scroll(1000, 270); scroll(1250, 300);
  change(1750, skip, { 'data-focus-visible': '' });
  change(2350, skip, { 'data-focus-visible': null });
  scroll(2800, 380); scroll(3000, 400); scroll(3300, 470); scroll(3500, 500);
  change(4300, header, { class: 'open' });
  change(5050, header, { class: '' });
  scroll(5100, 560); scroll(6500, 560);
  return { format: 'afr-session', version: 1,
    session: { id, name: 'Field log · Survey results', startedAt: start, endedAt: start + 6500,
      startedBy: { agent: 'media-e2e', via: 'native', callerKey: 'read' }, blurNodes: [{ tabId, nodeId: manual.id, text: '' }] },
    tabs: [{ sessionId: id, tabId, url, title: 'Survey results' }], chunks: [{ sessionId: id, tabId, pageId: 'survey', events }], steps };
}

function observeDecoder() {
  window.pictures = [];
  const post = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (message, ...args) {
    if (message?.parts) {
      const doc = document.querySelector('.replayer-wrapper iframe')?.contentDocument;
      const shade = doc?.querySelector('.shade');
      if (shade) {
        const svg = message.parts.join(''), w = doc.defaultView;
        pictures.push({ y: w.scrollY, scope: doc.body.className, menu: shade.closest('header').className,
          focus: doc.querySelector('.skip').hasAttribute('data-focus-visible'),
          opacity: w.getComputedStyle(shade).opacity, skip: w.getComputedStyle(doc.querySelector('.skip')).opacity,
          color: w.getComputedStyle(doc.querySelector('header a')).color,
          backdrop: w.getComputedStyle(shade).backdropFilter, siteMasked: shade.hasAttribute('data-abx-blur'),
          transition: shade.getAnimations().map(a => [a.transitionProperty, a.currentTime]),
          blocked: /field notebook entry|hidden drawer label|private input|@example\.invalid|assets\.example/.test(svg),
          mask: svg.includes('#D8D1C4'), marks: doc.querySelectorAll('[data-abx-blur]').length });
      }
    }
    return post.call(this, message, ...args);
  };
}

function measure(file, at) {
  const args = ['-v', 'error', '-ss', String(at / 1000), '-i', file, '-frames:v', '1'];
  if (out) execFileSync('ffmpeg', [...args, '-y', path.join(out, `${at}.png`)]);
  // a video is 1920x1080; the places below are in the painter's 1280x720 layout, so the frame is read at that size
  const rgb = execFileSync('ffmpeg', [...args, '-vf', 'scale=1280:720', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 4 << 20 });
  assert.equal(rgb.length, 1280 * 720 * 3);
  let letters = 0, mask = 0, focus = 0, menu = 0, exposed = 0;
  for (let y = 110; y < 670; y++) for (let x = 200; x < 1080; x++) {
    const i = (1280 * y + x) * 3, r = rgb[i], g = rgb[i + 1], b = rgb[i + 2];
    if (x > 310 && x < 505 && y >= 260 && r > 190 && g > 190 && b > 190) letters++;
    if (x > 700 && x < 950 && y > 210 && r > 203 && r < 229 && g > 195 && g < 222 && b > 182 && b < 210 && r - b > 10) mask++;
    if (r > 140 && g < 86 && b < 34) focus++;
    if (r < 45 && g > 75 && b < 72) menu++;
    if (r > 180 && g < 75 && b > 95) exposed++;
  }
  return { at, letters, mask, focus, menu, exposed };
}

const run = await mediaBrowser({ name: 'site-motion', dumps: [recording()] });
try {
  if (out) await mkdir(out, { recursive: true });
  const key = ['--session-key', 'read'];
  const early = await run.cli('frame', id, '--t', 200, ...key);
  assert.equal(early.renderer, 'page-layout');
  const media = await run.ctx.target(pageUrl('media.html'));
  await media.evaluate(observeDecoder);
  const job = await run.cli('render', id, '--sop', 'false', '--wait', ...key);
  assert.equal(job.status, 'done', JSON.stringify(job).slice(0, 500));
  assert.equal(job.omittedMs, 0);
  const pictures = await media.evaluate(() => window.pictures);
  const frames = [1600, 2200, 3900, 4800, 5700].map(at => measure(job.video.path, at));
  const studio = await run.ctx.page(pageUrl('viewer.html?session=' + id + '&t=3900'));
  const reference = await poll(() => studio.evaluate(() => {
    const doc = window.__abx?.stage?.tileFor(31)?.r?.iframe?.contentDocument;
    const shade = doc?.querySelector('.shade'), w = doc?.defaultView;
    if (!shade || w.scrollY !== 500 || doc.getAnimations().some(a => a.transitionProperty)) return false;
    return { opacity: w.getComputedStyle(shade).opacity, color: w.getComputedStyle(doc.querySelector('header a')).color,
      skip: w.getComputedStyle(doc.querySelector('.skip')).opacity, backdrop: w.getComputedStyle(shade).backdropFilter };
  }), 'visible Studio page');
  console.log(JSON.stringify({ reference, frames, pictures: pictures.length }));
  if (out) {
    await copyFile(job.video.path, path.join(out, 'Survey.mp4'));
    await writeFile(path.join(out, 'Checks.json'), JSON.stringify({ reference, frames, pictures }, null, 2) + '\n');
    const { data } = await studio.cdp.send('Page.captureScreenshot', { format: 'png' });
    await writeFile(path.join(out, 'Studio.png'), Buffer.from(data, 'base64'));
  }
  assert.equal(reference.opacity, '0');
  assert.equal(reference.skip, '0');
  assert.equal(reference.backdrop, 'blur(16px)');
  assert.ok(pictures.some(p => p.y === 300) && pictures.some(p => p.y === 500) && pictures.some(p => p.y === 560));
  assert.ok(pictures.some(p => p.menu === 'open') && pictures.some(p => p.focus));
  for (const p of pictures) {
    assert.ok(!p.blocked && p.marks >= 3 && p.mask && !p.siteMasked, JSON.stringify(p));
    assert.equal(p.backdrop, reference.backdrop);
    if (p.scope !== 'journal') continue;
    assert.equal(p.opacity, p.menu === 'open' ? '1' : reference.opacity, JSON.stringify(p));
    assert.equal(p.skip, p.focus ? '1' : reference.skip);
    assert.equal(p.color, reference.color);
  }
  for (const f of frames) {
    assert.equal(f.exposed, 0);
    assert.equal(f.focus > 1000, f.at === 2200);
    assert.equal(f.menu > 20000, f.at === 4800);
    if (f.at !== 4800) assert.ok(f.letters > 1000 && f.mask > 500, JSON.stringify(f));
  }
  console.log('PASS: scoped page states, two scrolls, focus, open and closed menu, protected markup and decoded video');
} finally {
  await run.close();
  await rm(run.dir, { recursive: true, force: true });
}
