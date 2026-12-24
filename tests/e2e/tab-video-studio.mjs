// Tab video after the recording: Studio says which picture is which and shows none with blur on; a clean export has the
// raw pictures in each tab's file, with the rebuilt page where there are none, labelled in its index; the other exports hold none.
// SHOTS=dir keeps screenshots.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { poll } from './agent-video-browser.mjs';
import { ffprobe } from './export-lib.mjs';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'tv-out-'));
process.env.OFFVIEW_EXPORT_DIR = path.join(out, 'exports');
const { extensionPage } = await import('../../agent/keeper.mjs');
const { browsers, recording, site } = await import('./tab-video-lib.mjs');
const shots = process.env.SHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

// The canvas is blue in the pictures and nowhere in the rebuilt page.
const pages = await site({
  '/chart': `<!doctype html><title>Chart</title><style>body{margin:20px;font:18px system-ui;background:#fff}</style><h1>Chart</h1><button id=b>Refresh</button>
    <input id=p style="display:block;margin:8px 0" type=password value=hunter22>
    <canvas id=c width=560 height=260 style="display:block"></canvas><iframe id=f style="width:560px;height:120px;border:0"></iframe><div style="height:2000px"></div>
    <script>const x=c.getContext('2d');let n=0;setInterval(()=>{n++;x.fillStyle='#0000ff';x.fillRect(0,0,560,260);x.fillStyle='#fff';x.fillRect(n%540,120,20,20)},80);f.src='http://localhost:'+location.port+'/inner'</script>`,
  '/inner': '<body style="background:#cde9e4">Widget</body>',
  // long in loading: the last picture of the page before it is held for all that time
  '/later': { first: '<!doctype html><title>Later</title><canvas id=c width=900 height=500></canvas><script>const x=c.getContext("2d");let n=0;setInterval(()=>{n++;x.fillStyle="#ff00ff";x.fillRect(0,0,900,500);x.fillStyle="#fff";x.fillRect(n%880,120,20,20)},80)</script>' + ' '.repeat(3000), wait: 1200, rest: '<p>End</p>' },
  '/notes': '<!doctype html><title>Notes</title><h1>Notes</h1><button id=b onclick="this.after(\' ok\')">Add</button>',
});
const blue = p => p[0] < 70 && p[1] < 70 && p[2] > 180, pink = p => p[0] > 180 && p[1] < 70 && p[2] > 180;
function blueShare(file, at, is = blue) {
  const w = 480, h = 270;
  const px = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
  let n = 0;
  for (let i = 0; i < px.length; i += 3) if (is([px[i], px[i + 1], px[i + 2]])) n++;
  return n / (w * h);
}

async function run(browser) {
  const r = await recording({ browser });
  try {
    const ctx = await r.connect();
    const chart = ctx.pages()[0];
    await chart.goto(pages.url + '/chart');
    await chart.click('#b');
    const { tabId } = await r.identity(chart);
    await delay(2500);
    const shown = Date.now();
    await chart.evaluate(() => { p.type = 'text'; });
    await delay(1200);
    await chart.evaluate(() => { p.type = 'password'; });
    await delay(1500);
    const notes = await ctx.newPage();
    await notes.goto(pages.url + '/notes');
    await notes.click('#b');
    await delay(1500);
    const end = await r.stop();
    const { id } = r.task;
    const start = end.data.session.startedAt;
    assert.equal(end.data.session.tabVideo, true);
    assert.deepEqual(end.data.session.screenLanes, []);

    // On a failure: the tab's parts, in ms from the moment the password was shown, and what the keeper logged.
    const about = () => JSON.stringify({ parts: end.video(tabId)?.parts.map(x => [Math.round(x.from - shown), Math.round(x.to - shown), x.kind, x.reason]), encoderMs: end.saved?.encoderMs, logs: r.logs });
    const open = async query => {
      const page = await extensionPage(r.b, 'viewer.html?session=' + id + query);
      const { sessionId } = await r.b.pipe.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
      await r.b.pipe.send('Target.activateTarget', { targetId: page.targetId }); // a page behind another one is not drawn
      await r.b.pipe.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
      const shot = async name => { if (shots) fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from((await r.b.pipe.send('Page.captureScreenshot', { format: 'png' }, sessionId)).data, 'base64')); };
      await poll(() => page.evaluate(`!!window.__abx?.stage && !document.body.classList.contains('loading-tabs') && !!document.querySelector('.tile-source')`), 'stage');
      return { ...page, shot, close: () => r.b.pipe.send('Target.closeTarget', { targetId: page.targetId }) };
    };
    const main = `(() => { const s = [...document.querySelectorAll('.tile')].find(t => !t.classList.contains('is-thumb') && t.dataset.tab === '${tabId}'); const p = s?.querySelector('.tab-picture');
      return { label: s?.querySelector('.tile-source')?.textContent, picture: !!p && p.style.visibility !== 'hidden', pixel: p && p.style.visibility !== 'hidden' ? [...p.getContext('2d').getImageData(200, 250, 1, 1).data].slice(0, 3) : null }; })()`;

    const first = await open('');
    const origin = await first.evaluate('window.__abx.model.start'); // a moment in the address counts from here
    await first.close();
    const studio = await open('&t=' + (shown - 1000 - origin));
    await delay(1500);
    let view = await studio.evaluate(main);
    assert.deepEqual([view.label, view.picture], ['Tab video', true], 'without blur is where Studio starts ' + about());
    await studio.evaluate(`document.querySelector('#blur').click()`);
    view = await poll(async () => { const v = await studio.evaluate(main); return !v.picture && v; }, 'the rebuilt page with blur');
    assert.equal(view.label, 'Rebuilt page (with blur)');
    await studio.shot('studio-blur-on');
    await studio.evaluate(`document.querySelector('#blur').click()`);
    view = await poll(async () => { const v = await studio.evaluate(main); return v.picture && v; }, 'picture').catch(async e => {
      // what the player says when no picture comes: drawing stopped, the decoder failed, or it never answered
      const state = await studio.evaluate(`(async () => { let frames = 0; const count = () => { frames++; requestAnimationFrame(count); }; requestAnimationFrame(count); await new Promise(r => setTimeout(r, 1000));
        const { stage, T, blurOn, model } = window.__abx, tile = [...stage.tiles.values()].find(t => String(t.tab.tabId) === '${tabId}'), p = tile?.picture, video = tile?.tab.video;
        const support = video?.codec && await VideoDecoder.isConfigSupported({ codec: video.codec, codedWidth: video.w, codedHeight: video.h, optimizeForLatency: true }).then(s => s.supported, x => x.message);
        return JSON.stringify({ frames, visible: document.visibilityState, blurOn, T: T - model.start, stageT: stage.T - model.start, tile: tile && [tile.role, tile.visible, tile.state], lane: video && [video.codec, video.w, video.h, video.frames], support,
          player: p ? { want: p.want - model.start, drawnT: p.drawnT && p.drawnT - model.start, drawnFor: p.drawnFor && p.drawnFor - model.start, busy: p.busy, lastError: p.lastError, errors: p.errors, decErr: String(p.decErr || ''), decoder: p.dec?.state, queue: p.dec?.decodeQueueSize, stats: p.stats, groups: p.t0s?.length } : null }); })()`);
      throw new Error(e.message + ' ' + state + ' ' + about());
    });
    assert.equal(view.label, 'Tab video');
    assert.ok(blue(view.pixel), 'canvas in the picture ' + view.pixel);
    await studio.shot('studio-tab-video');
    // a rebuilt page keeps room for the scrollbar the page had, so its text wraps as in the video
    const room = `(() => { const d = document.querySelector('.tile[data-tab="${tabId}"] iframe')?.contentDocument; return d && d.defaultView.innerWidth - d.documentElement.clientWidth; })()`;
    assert.ok(await poll(() => studio.evaluate(room), 'room for the scrollbar') > 5);
    // the Task view shows the same picture in its large tab, and says so
    await studio.evaluate(`document.querySelector('#mTask').click()`);
    const task = `(() => { const p = document.querySelector('.tile.is-slot[data-tab="${tabId}"] .tab-picture'); return { label: document.querySelector('.tv-card .tv-tag')?.textContent,
      pixel: p && p.style.visibility !== 'hidden' ? [...p.getContext('2d').getImageData(200, 250, 1, 1).data].slice(0, 3) : null }; })()`;
    const large = await poll(async () => { const v = await studio.evaluate(task); return v.pixel && v.label === 'Tab video' && v; }, 'picture in the Task view');
    assert.ok(blue(large.pixel), 'canvas in the large tab ' + large.pixel);
    await studio.shot('studio-task-tab-video');
    await studio.evaluate(`document.querySelector('#mDirector').click()`);
    await poll(async () => { const v = await studio.evaluate(main); return v.picture && v; }, 'picture in Director');
    await studio.evaluate(`document.querySelector('#blur').click()`);
    view = await poll(async () => { const v = await studio.evaluate(main); return !v.picture && v; }, 'picture gone');
    assert.equal(await studio.evaluate(`document.querySelectorAll('.tab-picture').length`), 0);
    const sources = await studio.evaluate(`document.querySelector('#accounting').click(), document.querySelector('#sourcesBody').innerText`);
    assert.match(sources, /Tab video/);
    assert.match(sources, /Video gap: a password was readable/);
    await studio.shot('studio-sources');
    await studio.evaluate(`document.querySelector('#blur').click()`);
    await delay(300);
    await studio.close();

    const gap = await open('&t=' + (shown + 700 - origin));
    await delay(1500);
    view = await gap.evaluate(main);
    assert.deepEqual([view.label, view.picture], ['Video gap: a password was readable', false], about());
    await gap.shot('studio-gap');
    await gap.close();

    await poll(() => end.library.evaluate(`chrome.storage.local.get('abxSafeCatalog').then(s => !!s.abxSafeCatalog?.['${id}']?.file)`), 'sealed file', 60000);
    let exporter = await open('');
    const press = async selector => {
      await poll(() => exporter.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), selector);
      await exporter.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    };
    const render = async presentation => {
      await press('#export');
      await press('[data-kind="video"]');
      await press(`[data-presentation="${presentation}"]`);
      await exporter.evaluate(`window.__abxLastExport = null`);
      await press('#insExport [data-go]');
      const job = await poll(() => exporter.evaluate(`window.__abxLastExport?.status === 'background' && window.__abxLastExport.job`), 'export start', 30000);
      const done = await poll(async () => {
        const jobs = await exporter.evaluate(`chrome.storage.local.get('abxExportJobs').then(s => s.abxExportJobs)`);
        const j = jobs.find(x => x.id === job);
        return j && !['queued', 'running', 'delivering'].includes(j.status) && j;
      }, 'export', 240000);
      assert.equal(done.status, 'done', JSON.stringify(done));
      return done;
    };
    const shares = async presentation => {
      const { where } = await render(presentation), seconds = ffprobe(where).duration;
      if (shots) for (let i = 0; i < 6; i++) execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(seconds * (i + 0.5) / 6), '-i', where, '-frames:v', '1', path.join(shots, presentation + '-' + i + '.png')]);
      return Array.from({ length: 6 }, (_, i) => blueShare(where, seconds * (i + 0.5) / 6));
    };
    const guided = async () => Math.max(...await shares('guided'));
    assert.ok(await guided() > 0.02, 'without blur the guided video shows the real picture');
    const film = await shares('task');
    console.log('  task film, share of the canvas:', film.map(x => x.toFixed(3)).join(' '));
    assert.ok(film.filter(x => x > 0.02).length >= 3, 'the Task film shows the real picture too: ' + film);
    const cleanFiles = async () => {
      const clean = await render('clean');
      const unzip = path.join(out, 'zip-' + Date.now());
      execFileSync('unzip', ['-q', clean.where, '-d', unzip]);
      return { unzip, index: JSON.parse(fs.readFileSync(path.join(unzip, 'index.json'), 'utf8')) };
    };
    // blur is off for this recording: the real videos are part of the export, and every file name says unblurred
    const { unzip, index } = await cleanFiles();
    assert.deepEqual([index.rawPixels, index.pageBlur], [true, 'off']);
    assert.deepEqual(index.lanes.map(l => [l.file, l.kind, l.unblurred]), [['lane-01-127-0-0-1-unblurred.mp4', 'page', true], ['lane-02-127-0-0-1-unblurred.mp4', 'page', true]]);
    const [video] = index.lanes;
    assert.ok(video.shows.some(s => s.kind === 'video') && video.shows.some(s => s.kind === 'rebuilt' && s.reason === 'password'));
    assert.ok(video.shows.every((s, i) => s.startMs === (i ? video.shows[i - 1].endMs : video.startMs)));
    const at = s => (shown - start - s.startMs) / 1000;
    const file = path.join(unzip, video.file);
    assert.ok(Math.abs(ffprobe(file).duration * 1000 - video.durationMs) < 100);
    assert.ok(blueShare(file, at(video) - 1) > 0.05, 'the real video shows the canvas');
    assert.ok(blueShare(file, at(video) + 0.7) < 0.001, 'while the password could be read, the file shows the rebuilt page');
    assert.ok(blueShare(file, at(video) + 2.2) > 0.05, 'and then the real video again');
    if (shots) for (const [name, t] of [['clean-video', at(video) - 1], ['clean-gap', at(video) + 0.7]]) execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(t), '-i', file, '-frames:v', '1', path.join(shots, name + '.png')]);

    // blur on again: only what is drawn with the blur is exported, and the dialog and the index say what is left out
    await exporter.evaluate(`document.querySelector('#blur').click()`);
    await delay(500);
    await exporter.close();
    exporter = await open('');
    const blurred = await cleanFiles();
    assert.ok(await guided() < 0.001, 'with blur the guided video holds no raw pixels');
    assert.deepEqual([blurred.index.rawPixels, blurred.index.pageBlur], [false, 'on']);
    assert.equal(blurred.index.lanes.length, 2, JSON.stringify(blurred.index.lanes));
    assert.ok(blurred.index.lanes.every(l => l.kind === 'page' && l.unblurred === false && !/video|unblurred/.test(l.file)));
    assert.deepEqual(blurred.index.notIncluded, blurred.index.lanes.map(l => ({ tabId: l.tabId, kind: 'tab-video', reason: 'not-blurred' })));
    await press('#export');
    await press('[data-kind="video"]');
    await press('[data-presentation="clean"]');
    assert.match(await exporter.evaluate(`document.querySelector('#insExport').innerText`), /2 tabs also have real videos\. They are not blurred, so they are left out while blur is on\./);
    await exporter.shot('clean-dialog-blur-on');

    const html = await end.library.evaluate(`Promise.all([import('./handoff/export.js'), import('./db.js'), import('./shared/privacy.js')]).then(async ([h, d]) => { const r = await h.buildHandoff({ db: await d.openDB(), id: '${id}', settings: ABX.privacy.withDefaults(null) }); return typeof r === 'string' ? r : r.html ?? JSON.stringify(r); })`).catch(e => 'error ' + e.message);
    console.log(`  Studio, clean export (${index.lanes.length} files) and video export checked; HTML: ${html.startsWith('error') ? html : /which are not included/.test(html) ? 'says what is left out' : 'no notice'}`);
  } finally { await r.close(); }
}
// The Task films, Studio's own and the one in a clean export: real video of a tab, but nothing of a page the person
// excluded after the recording, and no real video of a tab in which something was hidden by hand.
async function films(browser) {
  const r = await recording({ browser });
  try {
    const p = (await r.connect()).pages()[0];
    await p.goto(pages.url + '/chart');
    await p.click('#b');
    const { tabId } = await r.identity(p);
    await delay(3000);
    await p.goto(pages.url + '/later');
    await delay(3000);
    await p.goto(pages.url + '/chart');
    await delay(3000);
    const { startedAt } = (await r.stop()).data.session, { id } = r.task;
    const film = async (clean, real = true) => {
      const page = await extensionPage(r.b, 'viewer.html?session=' + id);
      const press = async selector => {
        await poll(() => page.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), selector);
        await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
      };
      await poll(() => page.evaluate(`!!window.__abx?.stage && !document.body.classList.contains('loading-tabs')`), 'stage');
      await press('#export');
      await press('[data-kind="video"]');
      await press(`[data-presentation="${clean ? 'clean' : 'task'}"]`);
      if (clean) await poll(() => page.evaluate(`(() => { const box = document.querySelector('#xdCleanTasks'); if (box && !box.checked) box.click(); return !!document.querySelector('#xdCleanTasks')?.checked; })()`), 'the Task view in a clean export');
      await press('#insExport [data-go]');
      const job = await poll(() => page.evaluate(`window.__abxLastExport?.status === 'background' && window.__abxLastExport.job`), 'export start', 30000);
      const done = await poll(async () => (await page.evaluate(`chrome.storage.local.get('abxExportJobs').then(s => s.abxExportJobs)`)).find(x => x.id === job && !['queued', 'running', 'delivering'].includes(x.status)), 'export', 240000);
      await r.b.pipe.send('Target.closeTarget', { targetId: page.targetId });
      assert.equal(done.status, 'done', JSON.stringify(done));
      let file = done.where, own = null;
      if (clean) {
        const folder = path.join(out, 'task-' + Date.now());
        execFileSync('unzip', ['-q', file, '-d', folder]);
        const index = JSON.parse(fs.readFileSync(path.join(folder, 'index.json'), 'utf8'));
        const task = index.lanes.find(l => l.kind === 'task');
        assert.deepEqual([task.picture, index.rawPixels], real ? ['video', true] : ['drawn', false], 'the index says whether the Task film holds real video');
        file = path.join(folder, task.file);
        own = path.join(folder, index.lanes.find(l => l.kind === 'page').file); // the tab's own video
      }
      // the largest share of each colour in any picture of the film
      const w = 240, h = 135, share = (file, is) => {
        const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `scale=${w}:${h}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 28 });
        let top = 0;
        for (let at = 0; at < raw.length; at += w * h * 3) {
          let n = 0;
          for (let i = at; i < at + w * h * 3; i += 3) if (is([raw[i], raw[i + 1], raw[i + 2]])) n++;
          top = Math.max(top, n / (w * h));
        }
        return top;
      };
      if (shots) execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', file, '-vf', 'fps=1,scale=480:-1,tile=4x3', '-frames:v', '1', path.join(shots, `film-${clean ? 'clean' : 'studio'}-${Date.now()}.png`)]);
      return [blue, pink].map(is => own ? [Math.min(share(file, is), share(own, is)), Math.max(share(file, is), share(own, is))] : [share(file, is), share(file, is)]);
    };
    const within = async code => { const page = await extensionPage(r.b, 'library.html'); try { return await page.evaluate(code); } finally { await r.b.pipe.send('Target.closeTarget', { targetId: page.targetId }); } };
    // a clean export has a Task film only of a task with a conversation
    await within(`import('./db.js').then(async ({ openDB }) => { const steps = (await openDB()).transaction('steps', 'readwrite').objectStore('steps');
      for (const [s, role, text] of [[0.2, 'person', 'Look at the chart'], [2, 'agent', 'I am looking at it']]) steps.add({ sessionId: '${id}', tabId: 0, kind: 'chat', ts: ${startedAt} + s * 1000, role, intent: '', text, src: 'post' });
      await new Promise((done, no) => { steps.transaction.oncomplete = done; steps.transaction.onerror = no; }); })`);
    const exclude = sites => within(`chrome.storage.local.get('abxSettings').then(({ abxSettings: s = {} }) => chrome.storage.local.set({ abxSettings: { ...s, exclusions: ${JSON.stringify(sites)} } }))`);
    for (const clean of [false, true]) {
      const name = clean ? 'clean export: ' : 'Studio: ';
      const all = await film(clean);
      assert.ok(all[0][0] > 0.02 && all[1][0] > 0.02, name + 'the film shows the real video of both pages: ' + all);
      await exclude(['127.0.0.1/later']);
      const without = await film(clean);
      assert.ok(without[0][0] > 0.02 && without[1][1] === 0, name + 'nothing of the page that was excluded: ' + without);
      // just after a page change the newest picture is still of the page before; the tab leaves both pages
      await exclude(['127.0.0.1/chart']);
      const later = await film(clean);
      assert.ok(later[0][1] === 0 && later[1][0] > 0.02, name + 'nor of an excluded page the tab has just left: ' + later);
      await exclude([]);
    }
    const marked = await within(`import('./db.js').then(async db => {
      const { chunks } = await db.loadSession(await db.openDB(), '${id}');
      const find = node => node.tagName === 'button' ? node : (node.childNodes || []).map(find).find(Boolean);
      const nodeId = chunks.flatMap(c => (c.events || JSON.parse(c.json)).filter(e => e.type === 2).map(e => find(e.data.node)?.id)).find(Boolean);
      return chrome.runtime.sendMessage({ cmd: 'session.blurNodes', id: '${id}', blurNodes: [{ tabId: ${tabId}, nodeId, text: 'Refresh' }] });
    })`);
    assert.ok(marked && !marked.error, JSON.stringify(marked));
    for (const clean of [false, true]) assert.deepEqual(await film(clean, false), [[0, 0], [0, 0]], 'a tab with something hidden by hand has no real video');
    console.log('  Task films, from Studio and in a clean export: real video, nothing excluded, nothing hidden by hand');
  } finally { await r.close(); }
}
try {
  for (const browser of browsers) {
    console.log(browser ? 'Chrome for Testing' : 'installed Chrome');
    await films(browser);
    await run(browser);
  }
  console.log('ok');
} finally {
  pages.close();
  fs.rmSync(out, { recursive: true, force: true });
}
