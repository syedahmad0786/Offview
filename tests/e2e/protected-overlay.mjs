import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { root } from './export-lib.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offview-overlay-'));
const extension = path.join(root, 'extension');
const ctx = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
  headless: true, channel: 'chromium', args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--host-resolver-rules=MAP * ~NOTFOUND'],
});
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  await page.goto(new URL('/settings.html', worker.url()).href);
  const states = ['gone', 'closed', 'open', 'aria', 'fading', 'sliver', 'nested', 'contents', 'stacked', 'updated'];
  const { samples, video, bytes } = await page.evaluate(async states => {
    const { openDB, put } = await import('/db.js');
    const { buildSession } = await import('/core/session.js');
    const { projectVideoChunks } = await import('/handoff/model.js');
    const { createProtectedLayout } = await import('/core/protected-agent-layout.js');
    const { createProtectedSceneWindow } = await import('/core/protected-agent-scene.js');
    const { renderProtectedAgentVideo } = await import('/core/protected-agent-video.js');
    let seq = 2;
    const el = (tagName, attributes, ...children) => ({ type: 2, id: seq++, tagName, attributes,
      childNodes: children.map(n => typeof n === 'string' ? { type: 3, id: seq++, textContent: n } : n) });
    const style = el('style', {}, `
      body { margin:20px; font:26px/64px sans-serif; color:#0d2139; background:white }
      p { margin:0; padding:0 12px }
      .veil, .veil span { position:fixed; inset:84px 0 0; background:#e47b0d; pointer-events:none }
      .veil { transition:opacity .28s }
      .aria { pointer-events:none!important }
      .gone, .veil span { display:none }
      .closed, .nested, .contents, .stacked, .updated { opacity:0 }
      .nested span, .contents span { display:block }
      .contents { display:contents }
      .fading { opacity:.45 }
      .sliver { opacity:.001 }
      .under { height:256px; margin-top:-256px; transform:translateZ(0); box-shadow:inset 0 0 0 500px black; pointer-events:none }`);
    style.childNodes[0].isStyle = true;
    const veil = el('div', { class: 'veil gone' }, el('span', {}));
    const under = el('div', { class: 'gone' });
    const year = el('p', { style: 'background:#0a8352;color:white' }, 'Last completed year: 2024 ');
    const manual = el('p', { style: 'color:red' }, 'Marked row');
    const body = el('body', {}, el('header', {}, 'Field inventory'), el('p', {}, 'Weekly item count 613'), year,
      el('p', { style: 'color:red' }, 'synthetic@unit.invalid'), manual, under, veil,
      el('p', { style: 'width:160px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:red' }, 'Source-clipped text stays out'));
    const node = { type: 0, id: 1, childNodes: [el('html', {}, el('head', {}, style), body)] };
    const id = 'overlay', url = 'https://field.example/', start = 1000, end = start + states.length * 400;
    const chunks = [{ sessionId: id, tabId: 1, pageId: 'a', t0: start, t1: end, events: [
      { type: 4, timestamp: start, data: { href: url, width: 1180, height: 560 } },
      { type: 2, timestamp: start, data: { node, initialOffset: { left: 0, top: 0 } } },
      ...states.slice(1).map((state, i) => ({ type: 3, timestamp: start + (i + 1) * 400, data: {
        source: 0, adds: [], removes: [], attributes: [
          { id: veil.id, attributes: { class: `veil ${state}`, 'aria-hidden': state === 'aria' ? 'true' : null } },
          { id: under.id, attributes: { class: state === 'stacked' ? 'under' : 'gone' } },
        ], texts: state === 'updated' ? [{ id: year.childNodes[0].id, value: 'Last completed year: 2025 ' }] : [],
      } })),
    ] }];
    const session = { id, startedAt: start, endedAt: end, sourceRevision: 'one', startedBy: { agent: 'test' },
      settings: { saveImages: true, recordCanvas: true }, blurNodes: [{ tabId: 1, nodeId: manual.id }] };
    const model = buildSession({ session, tabs: [{ tabId: 1, url }], steps: [{ ts: start, kind: 'nav', tabId: 1, url }], chunks });
    const db = await openDB();
    await put(db, 'sessions', session);
    db.close();
    const layout = await createProtectedLayout();
    const read = createProtectedSceneWindow(projectVideoChunks(chunks), model.tabs[0], {}, {}, null, session.blurNodes, layout.measure);
    const samples = states.map((_, i) => read(start + i * 400 + 200).raster);
    layout.close();
    let bytes;
    const video = await renderProtectedAgentVideo({ model, settings: {}, blur: {},
      job: { pageOnly: true, kind: 'video', layout: 'director', tabIds: [1], speed: 1, fps: 15, range: { from: start, to: end }, skip: false },
      loadWindow: async () => ({ chunks }),
      save: async blob => { bytes = Array.from(new Uint8Array(await blob.arrayBuffer())); return 'test'; },
    });
    return { samples, video, bytes };
  }, states);
  assert.equal(video.status, 'done', JSON.stringify(video));
  const file = path.join(dir, 'overlay.mp4');
  fs.writeFileSync(file, Uint8Array.from(bytes));
  if (process.argv[2]) fs.copyFileSync(file, process.argv[2]);
  const pixels = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'crop=600:256:70:200,select=eq(mod(n\\,6)\\,3)',
    '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 8 << 20 });
  const stride = 600 * 256 * 3;
  assert.equal(pixels.length, states.length * stride);
  for (const [i, state] of states.entries()) {
    const visible = ['gone', 'closed', 'nested', 'updated'].includes(state);
    let letters = 0, year = 0, masks = 0;
    for (let p = i * stride; p < (i + 1) * stride; p += 3) {
      const r = pixels[p], g = pixels[p + 1], b = pixels[p + 2];
      const y = Math.floor((p - i * stride) / (600 * 3));
      if (y < 60 && r < 60 && g < 80 && b < 115) letters++;
      if (y > 72 && y < 120 && r > pixels[i * stride + (y * 600 + 6) * 3] + 100) year++;
      if (Math.abs(r - 211) < 8 && Math.abs(g - 204) < 8 && Math.abs(b - 193) < 8) masks++;
      if (r > 165 && g < 60 && b < 60) assert.fail(`${state}: unmasked text`);
    }
    assert.ok(visible ? letters > 300 && year > 300 && masks > 5000 : letters + year + masks === 0,
      `${state}: ${letters} count, ${year} year, ${masks} mask pixels`);
    const sample = samples[i];
    const expected = ['Field inventory'];
    if (visible) expected.push('Weekly item count 613', `Last completed year: ${state === 'updated' ? 2025 : 2024}`);
    assert.deepEqual(sample.rows.map(r => r.text), expected, state);
    assert.deepEqual(sample.shapes, visible ? samples[0].shapes : [], state);
    if (visible) assert.deepEqual(sample.backgrounds, samples[0].backgrounds, state);
  }
  assert.equal(samples[0].shapes.length, 2);
  let changes = 0;
  for (let p = 600 * 64 * 3; p < 600 * 128 * 3; p += 3) {
    if (Math.abs(pixels[p] - pixels[pixels.length - stride + p]) > 100) changes++;
  }
  assert.ok(changes > 15, '2024 must visibly change to 2025');
  console.log('PASS protected overlay:', states.join(', '), `(${changes} changing year pixels)`);
} finally {
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
