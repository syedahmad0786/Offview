// Real tab video from start to the library, with no display: the start command opens the browser, two tabs are worked in,
// Stop hands the recording over, and each tab's video plays in the library browser and in Studio there.
//   node tests/e2e/tab-video-library.mjs [--stock|--testing]
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { openBrowser } from '../../agent/browser.mjs';
import { extensionPage } from '../../agent/keeper.mjs';
import { videoNote } from '../../agent/tab-video.mjs';
import { permissionFile, permissionRecord } from '../../agent/permission.mjs';
import { profileFolder, taskRoot } from '../../agent/tasks.mjs';
import { restrictToUser } from '../../agent/winacl.mjs';
import { poll } from './agent-video-browser.mjs';
import { libraryProfile, quitLibrary } from './library-lib.mjs';
import { browsers, colours, site } from './tab-video-lib.mjs';

const chart = colour => `<!doctype html><title>Chart</title><style>body{margin:0}</style><canvas id=c width=1200 height=500 style="display:block"></canvas><button id=b onclick="this.textContent='done'">Go</button>
  <script>const x=c.getContext('2d');let n=0;setInterval(()=>{n++;x.fillStyle='${colour}';x.fillRect(0,0,1200,500);x.fillStyle='#fff';x.fillRect(n%1100,480,20,20)},80)</script>`;
const TABS = [['/blue', '#0000ff', [0, 0, 255]], ['/orange', '#ff8000', [255, 128, 0]]];
const pages = await site(Object.fromEntries(TABS.map(([route, colour]) => [route, chart(colour)])));
const near = (a, b) => !!a && a.every((v, i) => Math.abs(v - b[i]) <= 45);

async function run(browser) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tvl-'));
  if (process.platform === 'win32') restrictToUser(dir, { folder: true }); // Offview refuses a folder others can read
  const root = taskRoot(dir);
  let view;
  const cli = (args, token) => {
    const r = spawnSync(process.execPath, ['agent/offview.mjs', ...args, '--agent-browser', '--dir', dir], { env: { ...process.env, ...(token && { OFFVIEW_TASK_TOKEN: token }) }, encoding: 'utf8', timeout: 120000 });
    const out = JSON.parse(r.stdout);
    assert.equal(r.status, 0, JSON.stringify(out));
    return out;
  };
  try {
    fs.writeFileSync(permissionFile(dir), permissionRecord(), { mode: 0o600 });
    for (const folder of [profileFolder(root, 'work'), libraryProfile(dir)]) await (await openBrowser({ root, folder, browser })).close();
    const start = cli(['start', 'Two charts', '--profile', 'work']);
    assert.equal(start.tabVideo, videoNote(), 'start says which tabs are filmed');
    assert.equal(cli(['status'], start.token).tasks[0].tabVideo, start.tabVideo, 'and so does status');
    const client = await chromium.connectOverCDP(start.address, { timeout: 10000 });
    const ctx = client.contexts()[0];
    const seen = [];
    for (const [i, [route, , rgb]] of TABS.entries()) {
      const p = i ? await ctx.newPage() : ctx.pages()[0];
      await p.goto(pages.url + route);
      await p.click('#b');
      seen.push({ route, rgb, at: Date.now() + 1500 }); // soon after the click, while Studio still shows the tab it was in
      await delay(4000);
    }
    await client.close();
    const stopped = cli(['stop', start.id], start.token);
    assert.equal(stopped.saved, true, JSON.stringify(stopped));

    await quitLibrary(dir);
    view = await openBrowser({ root, folder: libraryProfile(dir) });
    const library = await extensionPage(view, 'library.html');
    const saved = await library.evaluate(`Promise.all([import('./db.js'), import('./screen/store.js')]).then(async ([db, s]) => {
      const d = await db.loadSession(await db.openDB(), '${start.id}'), sdb = await s.openScreenDB();
      const lanes = await Promise.all((await s.getLanes(sdb, '${start.id}')).map(async l => ({ laneId: l.laneId, tabId: l.tabId, kind: l.kind, source: l.source, state: l.state, parts: l.parts, counted: l.act instanceof Uint8Array && l.act.some(n => n > 0), groups: (await s.gopTimes(sdb, '${start.id}', l.laneId)).length })));
      return { tabs: d.tabs.map(t => ({ tabId: t.tabId, url: t.url })), lanes };
    })`);
    for (const s of seen) {
      s.tab = saved.tabs.find(t => t.url?.endsWith(s.route));
      const lanes = saved.lanes.filter(l => l.tabId === s.tab?.tabId);
      assert.equal(lanes.length, 1, 'one video of ' + s.route + ': ' + JSON.stringify(saved));
      s.lane = lanes[0];
      assert.equal(s.lane.source, 'tab-video');
      assert.equal(s.lane.state, 'ended');
      assert.ok(s.lane.groups > 0);
      assert.ok(s.lane.counted, 'how many pictures each second has came along');
      const [pixel] = await colours(library, start.id, s.lane.laneId, s.at, [[0.3, 0.3]]);
      assert.ok(near(pixel, s.rgb), s.route + ' plays from the library: ' + pixel);
    }
    let origin; // a moment in the address counts from the start of the replay
    for (const s of [null, ...seen]) {
      const page = await extensionPage(view, `viewer.html?session=${start.id}${s ? '&t=' + (s.at - origin) : ''}`);
      await poll(() => page.evaluate(`!!window.__abx?.stage && !document.body.classList.contains('loading-tabs') && !!document.querySelector('.tile-source')`), 'stage');
      if (!s) { origin = await page.evaluate('window.__abx.model.start'); continue; }
      if (await page.evaluate(`document.body.classList.contains('blur-on') || document.querySelector('.tile-source')?.textContent.includes('blur is on')`)) await page.evaluate(`document.querySelector('#blur').click()`);
      const pixel = await poll(() => page.evaluate(`(() => { const p = document.querySelector('.tile[data-tab="${s.tab.tabId}"] .tab-picture');
        return p && p.style.visibility !== 'hidden' && [...p.getContext('2d').getImageData(Math.floor(p.width * 0.3), Math.floor(p.height * 0.3), 1, 1).data].slice(0, 3); })()`), 'video of ' + s.route + ' in Studio');
      assert.ok(near(pixel, s.rgb), s.route + ' in Studio: ' + pixel);
    }
    console.log(`  ${saved.lanes.length} tab videos came through Stop into the library, and play there and in Studio`);
  } finally {
    await view?.close();
    await quitLibrary(dir).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
try {
  for (const browser of browsers) {
    console.log(browser ? 'Chrome for Testing' : 'installed Chrome');
    await run(browser);
  }
  console.log('ok');
} finally { pages.close(); }
