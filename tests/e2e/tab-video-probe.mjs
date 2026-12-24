// Measures how a browser hands over the pictures of a background tab, with and without extra Chrome switches, and prints
// one line of JSON for each. No limits: it is for computers where tab-video.mjs fails or video is sparse.
//   node tests/e2e/tab-video-probe.mjs [--stock|--testing] [--seconds 8] [--set "name: --switch-a --switch-b"]... [--only name]
//   node tests/e2e/tab-video-probe.mjs --dir FOLDER --recording ID   what each tab of a saved recording has
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const { values: o } = parseArgs({ options: { stock: { type: 'boolean' }, testing: { type: 'boolean' }, seconds: { type: 'string', default: '8' }, only: { type: 'string' },
  set: { type: 'string', multiple: true, default: [] }, dir: { type: 'string' }, recording: { type: 'string' } } });

let extra = [];
const spawn = childProcess.spawn;
childProcess.spawn = (exe, args, options) => spawn(exe, Array.isArray(args) && args.includes('--remote-debugging-pipe') ? [...extra, ...args] : args, options);
syncBuiltinESMExports();
const { browsers, processorSeconds, recording, site } = await import('./tab-video-lib.mjs');

const SETS = {
  'as shipped': [],
  'no trial settings': ['--disable-field-trial-config'],
  'no Graphite': ['--disable-skia-graphite'],
  'no direct composition': ['--disable-direct-composition'],
  'software compositing': ['--disable-gpu-compositing'],
  'ANGLE on OpenGL': ['--use-angle=gl'],
  'software WebGL': ['--disable-gpu', '--enable-unsafe-swiftshader'],
};
for (const text of o.set) { const at = text.indexOf(':'); SETS[text.slice(0, at).trim()] = text.slice(at + 1).trim().split(/\s+/); }

const moving = `<!doctype html><title>Moving</title><style>body{margin:0;font:18px system-ui}</style><canvas id=c width=600 height=300></canvas><p id=t></p><script>
  const gl=c.getContext('webgl');let n=0;window.frames_=0;const info=gl&&gl.getExtension('WEBGL_debug_renderer_info');window.webgl=gl?String(gl.getParameter(info?info.UNMASKED_RENDERER_WEBGL:gl.RENDERER)):null;
  (function d(){frames_++;requestAnimationFrame(d)})();setInterval(()=>{t.textContent='n '+n++;if(gl){gl.clearColor(0,n%2?.8:.4,0,1);gl.clear(gl.COLOR_BUFFER_BIT)}},50)</script>`;
const spread = list => { const v = [...list].sort((a, b) => a - b); return v.length ? [v[Math.floor(v.length / 2)], v[Math.floor(v.length * 0.9)], v.at(-1)].map(Math.round) : null; };

async function measure(browser, name) {
  const pages = await site({ '/a': moving, '/b': moving });
  const seconds = Number(o.seconds), out = { set: name, switches: extra.join(' ') };
  let r;
  try {
    r = await recording({ browser });
    const { pipe } = r.b, began = Date.now(), pictures = [], calls = [];
    Object.assign(out, { browser: (r.b.browser.testing ? 'Chrome for Testing ' : 'Chrome ') + r.b.browser.version });
    pipe.on('event', m => {
      if (m.method === 'Page.screencastFrame') pictures.push({ at: Date.now(), session: m.sessionId, late: Date.now() - m.params.metadata.timestamp * 1000 });
    });
    const send = pipe.send.bind(pipe);
    pipe.send = async (method, params, ...rest) => {
      const at = Date.now();
      const result = send(method, params, ...rest);
      if (method !== 'Runtime.callFunctionOn' || !params.functionDeclaration.includes('this.picture')) return result;
      const call = { at: at - began, tab: params.arguments[0].value.tabId };
      calls.push(call);
      return result.finally(() => { call.ms = Date.now() - at; });
    };
    const ctx = await r.connect();
    const tabs = [];
    for (const [i, route] of ['/a', '/b'].entries()) { // the second tab only after the first has worked for a while
      const page = i ? await ctx.newPage() : ctx.pages()[0];
      await page.goto(pages.url + route);
      const used = await processorSeconds(r.dir), since = Date.now();
      const from = Date.now(), drawn = await page.evaluate(() => frames_);
      await delay(seconds * 1000);
      const cores = +((await processorSeconds(r.dir) - used) / ((Date.now() - since) / 1000)).toFixed(2);
      const { webgl, frames } = await page.evaluate(() => ({ webgl, frames: frames_ }));
      const session = r.server.pages.session(await r.targetOf(page));
      const mine = pictures.filter(x => x.session === session && x.at >= from);
      const state = await r.server.pages.check(await r.targetOf(page));
      const { tabId } = await r.identity(page);
      tabs.push({ page, from, tabId, webgl, cores, drawnPerSecond: Math.round((frames - drawn) / seconds), arrivedPerSecond: +(mine.length / seconds).toFixed(1), lateMs: spread(mine.map(x => x.late)), check: state.reason || 'clear' });
    }
    const end = await r.stop();
    out.encoderStartMs = end.saved?.encoderMs;
    out.levels = r.logs.filter(l => l.late !== undefined).map(l => [l.fps ?? (l.still ? 'stills' : 'none'), l.late, l.busy]);
    out.tabs = tabs.map(({ page, from, tabId, ...rest }) => {
      const lane = end.video(tabId), ts = (lane?.groups.flatMap(g => g.ts) || []).sort((a, b) => a - b).filter(t => t >= from);
      const mine = calls.filter(c => c.tab === tabId);
      return { tabId, ...rest, stored: ts.length, firstStoredMs: ts.length ? Math.round(ts[0] - from) : null, longestHoleMs: spread(ts.slice(1).map((t, i) => t - ts[i]))?.[2] ?? null,
        encoderCallMs: spread(mine.map(c => c.ms)), slowCalls: mine.map((c, i) => [i + 1, c.ms]).filter(c => c[1] > 200).slice(0, 5),
        parts: lane?.parts.map(p => [p.kind + (p.reason ? ':' + p.reason : ''), Math.round(p.to - p.from)]) };
    });
  } catch (e) { out.error = String(e.message).slice(0, 300); } finally { await r?.close().catch(() => {}); pages.close(); }
  console.log(JSON.stringify(out));
}

async function saved() {
  const { openBrowser } = await import('../../agent/browser.mjs');
  const { extensionPage } = await import('../../agent/keeper.mjs');
  const { taskRoot } = await import('../../agent/tasks.mjs');
  const { libraryProfile, quitLibrary } = await import('./library-lib.mjs');
  const dir = path.resolve(o.dir), id = JSON.stringify(o.recording);
  await quitLibrary(dir);
  const b = await openBrowser({ root: taskRoot(dir), folder: libraryProfile(dir) });
  try {
    const page = await extensionPage(b, 'library.html');
    const rows = await page.evaluate(`Promise.all([import('./db.js'), import('./screen/store.js')]).then(async ([db, s]) => {
      const d = await db.loadSession(await db.openDB(), ${id}), sdb = await s.openScreenDB(), lanes = await s.getLanes(sdb, ${id}), start = d.session.startedAt;
      return d.tabs.map(t => { const l = lanes.find(x => x.tabId === t.tabId); return { tabId: t.tabId, title: t.title, clicks: d.steps.filter(x => x.tabId === t.tabId && x.kind === 'click').length,
        kind: l?.kind ?? null, frames: l?.frames ?? 0, parts: l?.parts.map(p => [p.kind + (p.reason ? ':' + p.reason : ''), Math.round((p.from - start) / 100) / 10, Math.round((p.to - start) / 100) / 10]) }; });
    })`);
    for (const row of rows) console.log(JSON.stringify(row));
  } finally { await b.close(); }
}

if (o.recording) await saved();
else {
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, release: os.release(), cpus: os.cpus().length, model: os.cpus()[0]?.model, node: process.version }));
  for (const browser of browsers) for (const [name, switches] of Object.entries(SETS)) {
    if (o.only && o.only !== name) continue;
    extra = switches;
    await measure(browser, name);
  }
}
process.exit();
