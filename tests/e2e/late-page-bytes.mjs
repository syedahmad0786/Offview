// A font is written down when its bytes have come, a moment after the page that uses it. A long recording is read in
// windows: when a page opened just before the end of one, its font came in the next, and icons were drawn as words.
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromium } from 'playwright';

const ext = path.resolve('extension');
const ctx = await chromium.launchPersistentContext('', { channel: 'chromium', headless: true, args: ['--disable-extensions-except=' + ext, '--load-extension=' + ext] });
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const page = await ctx.newPage();
  await page.goto(new URL('/settings.html', sw.url()).href);
  const seen = await page.evaluate(async () => {
    const { openDB, importDump, get, loadReplayIndex, loadReplayWindow } = await import('/db.js');
    const { buildSession, buildReplayStage } = await import('/core/session.js');
    const start = 1_780_000_000_000, end = start + 180_000, url = 'https://icons.example/', data = 'data:font/woff2;base64,' + btoa('wOF2' + 'x'.repeat(9000));
    const el = (id, tagName, childNodes = [], attributes = {}) => ({ type: 2, id, tagName, attributes, childNodes });
    const text = (id, textContent, isStyle) => ({ type: 3, id, textContent, ...(isStyle && { isStyle }) });
    const shot = { type: 0, id: 1, childNodes: [el(2, 'html', [
      el(3, 'head', [el(4, 'style', [text(5, `@font-face{font-family:Icons;src:url("${url}icons.woff2")}i{font-family:Icons}`, true)])]),
      el(6, 'body', [el(7, 'i', [text(8, 'arrow_drop_down')])])])] };
    const asset = (ts, name, more) => ({ type: 5, timestamp: ts, data: { tag: 'abx-asset', payload: { url: url + name, _data: data, ...more } } });
    const change = (ts, value) => ({ type: 3, timestamp: ts, data: { source: 0, texts: [{ id: 8, value }], attributes: [], removes: [], adds: [] } });
    const opened = [{ type: 4, timestamp: start + 118_000, data: { href: url, width: 800, height: 600 } }, { type: 2, timestamp: start + 118_010, data: { node: shot, initialOffset: { left: 0, top: 0 } } }, change(start + 119_000, 'menu')];
    const chunk = (seq, events) => ({ tabId: 1, pageId: 'p', seq, t0: events[0].timestamp, t1: events.at(-1).timestamp, n: events.length, events });
    const out = {};
    // the font comes in a chunk of its own, in the chunk that crosses the end of the window, and far too late
    for (const [name, chunks] of Object.entries({
      next: [chunk(0, opened), chunk(1, [asset(start + 121_500, 'icons.woff2'), change(start + 122_000, 'after')])],
      crossing: [chunk(0, [...opened, asset(start + 121_500, 'icons.woff2'), change(start + 122_000, 'after')])],
      late: [chunk(0, opened), chunk(1, [asset(start + 170_000, 'icons.woff2'), change(start + 171_000, 'after')])],
    })) {
      const dump = { format: 'afr-session', version: 1, session: { id: name, name, startedAt: start, endedAt: end }, tabs: [{ sessionId: name, tabId: 1, url, title: 'Icons' }], steps: [], chunks };
      const db = await openDB(), id = await importDump(db, dump), index = await loadReplayIndex(db, await get(db, 'sessions', id));
      const read = async (from, to) => {
        const loaded = await loadReplayWindow(db, index, { from: start + from, to: start + to });
        const { tabs } = buildReplayStage(buildSession(dump), loaded.chunks, { from: start + from, to: start + to });
        const all = JSON.stringify(tabs[0]?.events || []);
        return { font: all.includes('data:font/woff2'), after: all.includes('"after"'), last: Math.max(...loaded.chunks.flatMap(c => c.events.map(e => e.timestamp))) - start };
      };
      out[name] = [await read(0, 120_000), await read(120_000, 180_000)];
      db.close();
    }
    return out;
  });
  for (const name of ['next', 'crossing']) {
    assert.equal(seen[name][0].font, true, name + ': the page has its font before the end of its window: ' + JSON.stringify(seen));
    assert.deepEqual([seen[name][0].after, seen[name][0].last <= 120_000], [false, true], name + ': nothing else of the next window is told');
    assert.deepEqual([seen[name][1].font, seen[name][1].after], [true, true], name + ': and the next window is whole');
  }
  assert.equal(seen.late[0].font, false, 'only what came a moment later is looked for');
  console.log('PASS: a page that opened just before the end of a window has its font there');
} finally { await ctx.close(); }
