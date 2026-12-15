// Headless replay of samples/sample-session.json in the real viewer: plays the whole session at 8x,
// checks that every tab mounts a replayer, the Director cuts between tabs, the playhead reaches the
// end, and nothing throws. Usage: node tests/e2e/sample-replay.mjs [outDir]
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { blockedReplayAsset } from './export-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const out = path.resolve(process.argv[2] || path.join(os.tmpdir(), 'abx-sample'));
fs.mkdirSync(out, { recursive: true });
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const f = path.join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/extension/viewer.html?demo=/samples/sample-session.json`;
const b = await chromium.launch({ channel: 'chromium' });
const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
p.on('pageerror', (e) => errors.push(e.message));
p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|ERR_|net::/.test(m.text()) && !blockedReplayAsset(m.text())) errors.push(m.text()); });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ' · ' + detail : ''}`); };
await p.goto(url);
// the viewer opens the first action's tab first and loads the others behind it: wait for all of them
await p.waitForFunction(() => window.__abx && window.__abx.model && window.__abx.stage && !window.__abx.rest && !document.body.classList.contains('loading-tabs'), null, { timeout: 20000 });
const m = await p.evaluate(() => ({ tabs: window.__abx.model.tabs.length, steps: window.__abx.model.steps.length, dur: window.__abx.model.end - window.__abx.model.start }));
check('sample loads: 3 tabs, steps, 1:14+', m.tabs === 3 && m.steps >= 20 && m.dur > 70000, JSON.stringify(m));
// F11: the Director frame takes most of the stage at every size, and lanes show activity density
const fill = [];
for (const [w, h] of [[1280, 800], [1920, 1080], [3840, 2160], [1440, 900]]) {
  await p.setViewportSize({ width: w, height: h }); await p.waitForTimeout(500);
  fill.push(await p.evaluate(([w, h]) => { const st = document.getElementById('stage').getBoundingClientRect(); const fr = document.querySelector('.tile.is-main .tile-frame').getBoundingClientRect(); return { size: w + 'x' + h, frame: Math.round(fr.width) + 'x' + Math.round(fr.height), share: +(fr.width * fr.height / (st.width * st.height)).toFixed(2) }; }, [w, h]));
}
check('stage: Director frame fills at least 40% of the stage from 1280 px to 4K (F11)', fill.every((f) => f.share >= 0.4), JSON.stringify(fill));
// the timeline opens collapsed to one lane (round 3); the per-tab lanes are one click away
await p.evaluate(() => { if (window.__abx.tl.collapsed) document.getElementById('tlToggle').click(); });
await p.waitForTimeout(300);
const dn = await p.evaluate(() => [...document.querySelectorAll('.tl-lane[data-tab]')].map((l) => l.querySelectorAll('.dn').length));
check('timeline: every lane shows activity density marks (F11)', dn.length === 3 && dn.every((n) => n > 0), dn.join(','));
await p.evaluate(() => { const s = window.__abx; s.mainSeen = new Set(); const st = s.stage; const f = st.frame.bind(st); st.frame = (...a) => { const r = f(...a); if (st.mainId != null) s.mainSeen.add(st.mainId); return r; }; });
await p.click('[data-s="8"]');
await p.locator('[data-s="8"]').blur();
await p.keyboard.press('Space');
const t0 = Date.now();
await p.waitForFunction(() => { const s = window.__abx; return !s.playing && s.T >= s.model.end - 50; }, null, { timeout: 60000, polling: 250 }).catch(() => {});
const r = await p.evaluate(() => { const s = window.__abx; return { T: s.T - s.model.start, end: s.model.end - s.model.start, mains: [...s.mainSeen], replayers: [...s.stage.tiles.values()].filter((t) => t.r).length }; });
check('plays to the end at 8x', r.T >= r.end - 50, `${(Date.now() - t0) / 1000}s wall, T=${r.T}/${r.end}`);
check('Director cut to every tab that has activity', r.mains.length >= 3, `main tabs seen: ${r.mains.join(',')}`);
check('every tab mounted a replayer', r.replayers >= 3, `replayers=${r.replayers}`);
await p.screenshot({ path: path.join(out, 'sample-end.png') });
await p.keyboard.press('g'); await p.waitForTimeout(800);
await p.screenshot({ path: path.join(out, 'sample-grid.png') });
check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
await b.close(); server.close();
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
