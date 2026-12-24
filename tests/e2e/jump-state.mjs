// After a jump, and at the start of a piece of a long recording, the page has the window size it had then, and
// recorded audio stands where it stood. Fields are read too. Both a short and a busy stretch before the moment are
// tried, because the player builds a busy page in two steps.
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = process.env.ABX_EXT || path.resolve('extension');
const T0 = 1700000000000, M = 60000;
const wav = (() => {
  const rate = 8000, bytes = rate * 60, b = Buffer.alloc(44 + bytes, 128);
  b.write('RIFF', 0); b.writeUInt32LE(36 + bytes, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(bytes, 40);
  return 'data:audio/wav;base64,' + b.toString('base64');
})();
const el = (id, tagName, attributes = {}, childNodes = []) => ({ type: 2, id, tagName, attributes, childNodes });
const at = (t, data) => ({ type: 3, timestamp: T0 + t, data });
const touch = (t, value) => at(t, { source: 0, adds: [], removes: [], texts: [], attributes: [{ id: 4, attributes: { 'data-n': String(value) } }] });
const media = (t, type, currentTime) => at(t, { source: 7, id: 6, type, currentTime, volume: 1, muted: true });

function recording(busy) {
  const events = [{ type: 4, timestamp: T0, data: { href: 'https://jump.example.invalid/', width: 1200, height: 800 } },
    { type: 2, timestamp: T0 + 1, data: { initialOffset: { left: 0, top: 0 }, node: { type: 0, id: 1, childNodes: [el(2, 'html', {}, [el(3, 'head'),
      el(4, 'body', {}, [el(5, 'input', { value: '' }), el(6, 'audio', { src: wav, controls: '', rr_mediaState: 'paused', rr_mediaCurrentTime: 0 })])])] } } },
    at(5 * M, { source: 4, width: 900, height: 600 }), at(5 * M + 100, { source: 5, id: 5, text: 'typed', isChecked: false }), media(5 * M + 200, 2, 12),
    ...Array.from({ length: busy }, (_, i) => touch(5 * M + 1000 + i, i)),
    media(9 * M, 0, 12), media(9 * M + 20000, 1, 32),
    at(12 * M, { source: 0, adds: [], removes: [], texts: [], attributes: [{ id: 6, attributes: { src: wav + '#next' } }] }), touch(8 * M + 30000, 'a'), touch(40 * M, 'b')];
  return { format: 'afr-session', version: 2, session: { id: 'jump-' + busy, name: 'Jump', startedAt: T0, endedAt: T0 + 40 * M }, steps: [],
    tabs: [{ tabId: 1, url: 'https://jump.example.invalid/', title: 'Jump', status: 'live' }],
    chunks: [{ tabId: 1, pageId: 'p', seq: 0, t0: T0, t1: T0 + 40 * M, events: events.sort((a, b) => a.timestamp - b.timestamp) }] };
}

const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', viewport: null,
  args: ['--window-size=1540,988', '--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const origin = new URL('/', worker.url()).href, setup = await ctx.newPage();
  await setup.goto(origin + 'settings.html');
  const problems = [];
  for (const busy of [3, 400]) {
    const id = await setup.evaluate(async (d) => { const m = await import('/db.js'); const db = await m.openDB(); try { return await m.importDump(db, d); } finally { db.close(); } }, recording(busy));
    const page = await ctx.newPage();
    await page.goto(`${origin}viewer.html?session=${id}&t=${8 * M}`);
    const look = async (t) => {
      await page.evaluate((t) => { const s = window.__abx; s.T = s.model.start + t; s.stage.seek(s.T); }, t);
      await page.waitForFunction(() => { const s = window.__abx, x = s.stage.tileFor(1); return s.replay.range.from <= s.T && s.T < s.replay.range.to && !s.replay.pending && x.r?.iframe.contentDocument?.querySelector('audio') && !x.catchUp; });
      await page.waitForTimeout(400);
      return page.evaluate(() => { const f = window.__abx.stage.tileFor(1).r.iframe, a = f.contentDocument.querySelector('audio');
        return { size: f.width + 'x' + f.height, field: f.contentDocument.querySelector('input').value, audio: Math.round(a.currentTime), paused: a.paused }; });
    };
    await page.waitForFunction(() => window.__abx?.stage?.tileFor(1)?.r);
    for (const [t, want] of [[4 * M, { size: '1200x800', field: '', audio: 0 }], [8 * M, { size: '900x600', field: 'typed', audio: 12 }], [9 * M + 10000, { size: '900x600', field: 'typed', audio: 22 }],
      [10 * M, { size: '900x600', field: 'typed', audio: 32 }], [13 * M, { size: '900x600', field: 'typed', audio: 0 }], [8 * M, { size: '900x600', field: 'typed', audio: 12 }], [2 * M, { size: '1200x800', field: '', audio: 0 }]]) {
      const got = await look(t);
      try { assert.deepEqual(got, { ...want, paused: true }); } catch { problems.push(`${busy} changes, ${t / M} min: ${JSON.stringify(got)} not ${JSON.stringify(want)}`); }
    }
    await look(9 * M + 5000);
    await page.evaluate(() => document.querySelector('#play').click());
    await page.waitForTimeout(1500);
    // the replay's clock moves with drawn frames, and an idle test window can go most of a second without one
    const run = await page.evaluate(async () => { const s = window.__abx, r = s.stage.tileFor(1).r, a = r.iframe.contentDocument.querySelector('audio');
      const stale = r.getCurrentTime(); await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); return { waited: Math.round(r.getCurrentTime() - stale), paused: a.paused, off: a.currentTime - 12 - (r.getCurrentTime() - 540000) / 1000 }; });
    if (run.paused || Math.abs(run.off) > 0.6) problems.push(`${busy} changes, playing: ${JSON.stringify(run)}`);
    await page.evaluate(() => document.querySelector('#play').click());
    await page.waitForTimeout(200);
    if (!await page.evaluate(() => window.__abx.stage.tileFor(1).r.iframe.contentDocument.querySelector('audio').paused)) problems.push(`${busy} changes: runs on after pause`);
    await page.close();
  }
  assert.deepEqual(problems, []);
  console.log('jump state: ok');
} finally { await ctx.close(); }
