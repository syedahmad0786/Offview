// A long recording is played in two-minute pieces. Every scrolling panel, and the page itself, must sit where it sat
// in the live page at any time: at the first moment of a piece, after a jump either way, in playback and at the end.
// The recording is made here with the real capture library on a page whose clock runs ahead, so 41 minutes take under
// a minute, and the live positions are read off that page as it is recorded.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { finishBackgroundExport, startExport } from './export-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// ABX_PARTS picks parts by name; "exports,walkthrough" adds the whole Walkthrough video, which takes many minutes.
const only = process.env.ABX_PARTS?.split(',');
const PIECE = 120000, TOLERANCE = 2;
const IDS = ['page', 'chat', 'outer', 'inner', 'list', 'swap', 'moved', 'glide', 'late', 'shadow', 'grown', 'field', 'check'];
// The offline HTML renames ids, so the replay is read by tabindex: 100 plus the place in IDS.
const TAB = (id) => 100 + IDS.indexOf(id);

const HTML = `<!doctype html><html><head><style>
  * { box-sizing: border-box } body { margin: 0; height: 2600px; font: 14px/20px monospace; background: #f7f4ee }
  .panel { position: absolute; width: 280px; height: 300px; overflow: auto; background: #fff; border: 1px solid #ccc }
  .msg { padding: 10px; border-bottom: 1px solid #ddd } #inner { height: 200px; overflow: auto; margin: 260px 0 500px; background: #def }
  #glide, #glide * { scroll-behavior: smooth } .row { position: absolute; left: 0; height: 24px; width: 100% }
</style></head><body>
  <div id="chat" tabindex="${TAB('chat')}" class="panel" style="left:10px;top:20px"></div>
  <div id="outer" tabindex="${TAB('outer')}" class="panel" style="left:300px;top:20px"><div id="holder"><div id="inner" tabindex="${TAB('inner')}"></div></div></div>
  <div id="list" tabindex="${TAB('list')}" class="panel" style="left:590px;top:20px"><div id="space" style="position:relative;height:48000px"></div></div>
  <div id="swapHost"></div><div id="homeA"></div><div id="homeB"></div>
  <div id="ticker"></div><div id="formA"><input id="field" tabindex="${TAB('field')}"><input id="check" tabindex="${TAB('check')}" type="checkbox"></div><div id="formB"></div>
  <div id="glide" tabindex="${TAB('glide')}" class="panel" style="left:300px;top:340px"></div>
  <div id="late" tabindex="${TAB('late')}" class="panel" style="left:590px;top:340px"></div>
  <div id="host" style="position:absolute;left:880px;top:340px"></div>
</body></html>`;

function drive() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // the scroll events of a frame are out, and the capture library's shared scroll throttle has passed
  const gap = async () => { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); await wait(130); };
  const $ = (id) => id === 'shadow' ? document.querySelector('#host').shadowRoot.querySelector('div') : document.getElementById(id);
  const msg = (text, lines = 2) => { const d = document.createElement('div'); d.className = 'msg'; d.innerHTML = `<b>${text}</b>` + '<br>line'.repeat(lines); return d; };
  const fill = (el, n, tag, lines) => { const f = document.createDocumentFragment(); for (let i = 0; i < n; i++) f.append(msg(tag + ' ' + i, lines)); el.append(f); };
  const end = (el) => { el.scrollTop = el.scrollHeight; };
  const panel = (id, css) => { const p = document.createElement('div'); p.id = id; p.tabIndex = { swap: 105, moved: 106, grown: 110 }[id]; p.className = 'panel'; p.style.cssText = css; return p; };
  const rows = () => {
    const list = $('list'), first = Math.floor(list.scrollTop / 24), out = document.createDocumentFragment();
    for (let i = Math.max(0, first - 3); i < first + 17; i++) {
      const r = document.createElement('div'); r.className = 'row'; r.style.top = i * 24 + 'px'; r.textContent = 'row ' + i; out.append(r);
    }
    $('space').replaceChildren(out);
  };
  const picture = (h) => { const c = document.createElement('canvas'); c.width = 200; c.height = h; c.getContext('2d').fillRect(0, 0, 200, h); const i = new Image(); i.src = c.toDataURL(); return i; };
  const swap = (n, tag) => { const p = panel('swap', 'left:880px;top:20px'); fill(p, n, tag); $('swapHost').replaceChildren(p); return p; };
  $('list').addEventListener('scroll', rows);
  $('host').attachShadow({ mode: 'open' }).innerHTML = '<div tabindex="109" style="width:280px;height:300px;overflow:auto;background:#fed"></div>';
  const ticks = async (n) => { for (let i = 0; i < n; i++) { $('ticker').setAttribute('data-n', i); await Promise.resolve(); await new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0); }); } };
  const type = (value, on) => { const f = $('field'), c = $('check'); f.value = value; f.dispatchEvent(new Event('input', { bubbles: true })); if (c.checked !== on) c.click(); };
  // minute -> what the page does then
  const plan = {
    0.1: () => { rows(); fill($('late'), 4, 'late'); },
    0.3: () => { fill($('chat'), 60, 'old message'); fill($('inner'), 40, 'inner'); fill($('glide'), 40, 'glide'); fill($('shadow'), 40, 'shadow'); swap(40, 'first'); },
    0.5: async () => { end($('chat')); await gap(); $('outer').scrollTop = 180; await gap(); $('inner').scrollTop = 700; await gap(); $('shadow').scrollTop = 640; },
    0.7: async () => { $('swap').scrollTop = 900; await gap(); $('list').scrollTop = 12000; await gap(); $('glide').scrollTo({ top: 500, behavior: 'instant' }); },
    0.9: () => { const p = panel('moved', 'left:10px;top:340px'); fill(p, 40, 'moved'); $('homeA').append(p); p.scrollTop = 420; },
    1.1: () => { $('late').append(picture(500), picture(700)); },
    1.3: () => { end($('late')); },
    1.5: () => scrollTo(0, 640),
    1.7: () => { type('12', true); },
    2.3: () => ticks(220),
    3.2: () => { const c = $('chat'), h = c.scrollHeight, y = c.scrollTop, f = document.createDocumentFragment(); for (let i = 0; i < 40; i++) f.append(msg('history ' + i)); c.prepend(f); c.scrollTop = y + c.scrollHeight - h; },
    3.7: () => { type('34', false); $('formB').append(...$('formA').childNodes); type('56', true); },
    // a panel that is already scrolled when the page puts it in
    4.2: async () => { const p = panel('grown', 'left:10px;top:660px'); fill(p, 40, 'grown'); document.body.append(p); p.scrollTop = 510; },
    4.6: () => { const y = $('moved').scrollTop; $('homeB').append($('moved')); $('moved').scrollTop = y; },
    5.2: async () => { const o = $('outer'), y = o.scrollTop, i = $('inner').scrollTop, h = $('holder'); h.remove(); o.append(h); o.scrollTop = y; await gap(); $('inner').scrollTop = i; },
    6.4: () => { fill($('chat'), 1, 'new reply', 6); end($('chat')); },
    7.3: () => { $('list').scrollTop = 30000; },
    7.8: () => window.__size(1100, 640),
    8.5: () => { swap(30, 'second').scrollTop = 333; },
    9.4: () => { fill($('late'), 3, 'after pictures'); end($('late')); },
    12.5: () => { fill($('chat'), 2, 'new reply', 8); end($('chat')); },
    13.2: () => ticks(400),
    14.5: () => { while ($('inner').children.length > 14) $('inner').lastChild.remove(); },
    16.5: async () => { $('glide').scrollTo({ top: 1100, behavior: 'instant' }); await gap(); $('shadow').scrollTop = 200; },
    17.1: () => { while ($('chat').children.length > 40) $('chat').firstChild.remove(); },
    18.5: () => { $('list').scrollTop = 0; },
    21.7: () => { $('moved').remove(); },
    23.1: () => { const p = panel('moved', 'left:10px;top:340px'); fill(p, 50, 'again'); $('homeA').append(p); p.scrollTop = 777; },
    24.5: () => scrollTo(0, 210),
    25.2: () => ticks(400),
    26.5: async () => { $('outer').scrollTop = 60; await gap(); $('inner').scrollTop = 120; },
    28.3: () => { const s = $('swap'); s.style.display = 'none'; },
    29.1: () => { const s = $('swap'); s.style.display = ''; s.scrollTop = 256; },
    32.7: () => { $('list').scrollTop = 40000; },
    33.5: () => { $('chat').scrollTop -= 500; },
    35.2: () => { fill($('chat'), 3, 'last reply', 10); end($('chat')); },
    34.3: () => ticks(300),
    36.5: () => { $('late').firstChild.remove(); $('late').scrollTop -= 90; },
    39.5: () => { fill($('swap'), 5, 'tail'); end($('swap')); },
    40.6: () => { fill($('chat'), 1, 'very last reply', 12); end($('chat')); },
  };
  window.__read = () => Object.fromEntries(['page', 'chat', 'outer', 'inner', 'list', 'swap', 'moved', 'glide', 'late', 'shadow', 'grown', 'field', 'check'].map((id) => {
    if (id === 'page') return [id, Math.round(scrollY)];
    const el = $(id);
    if (id === 'field') return [id, Number(el.value)];
    if (id === 'check') return [id, Number(el.checked)];
    return [id, el && el.clientHeight ? Math.round(el.scrollTop) : null];
  }));
  window.__run = async (minutes, seed) => {
    const events = [], samples = [], start = Date.now();
    const stop = window.__capture({ emit: (e) => events.push(JSON.parse(JSON.stringify(e))), sampling: { scroll: 100, mousemove: 50 }, checkoutEveryNms: 600000, inlineStylesheet: true });
    const sample = () => samples.push({ t: Date.now() - start, at: window.__read() });
    for (const [minute, act] of Object.entries(plan).sort((a, b) => a[0] - b[0])) {
      if (Number(minute) > minutes) break;
      window.__skew += start + minute * 60000 - Date.now();
      samples.push({ t: Date.now() - start - 1, at: window.__read(), changing: true });
      await act();
      await gap();
      sample();
    }
    window.__skew += start + minutes * 60000 - Date.now();
    document.querySelector('#chat').setAttribute('data-end', '1');
    await wait(100);
    sample();
    stop();
    return { start, end: Date.now(), events, samples };
  };
}

export async function record(browser, minutes = 41) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await page.addInitScript(() => { const now = Date.now.bind(Date); window.__skew = 0; Date.now = () => now() + window.__skew; });
  await page.exposeFunction('__size', (width, height) => page.setViewportSize({ width, height }));
  await page.route('https://panels.example.invalid/**', (r) => r.fulfill({ contentType: 'text/html', body: HTML }));
  await page.bringToFront();
  await page.goto('https://panels.example.invalid/');
  const library = fs.readFileSync(path.join(root, 'extension/lib/afr-capture.js'), 'utf8');
  await page.addScriptTag({ content: library + '\n;window.__capture = ' + library.match(/^var (\w+)=/)[1] });
  await page.evaluate(drive);
  const r = await page.evaluate((m) => window.__run(m), minutes);
  await page.close();
  const chunks = [];
  for (let i = 0; i < r.events.length; i++) {
    const e = r.events[i], last = chunks.at(-1);
    if (last && last.events.length < 40 && e.type !== 4) { last.events.push(e); last.t1 = e.timestamp; } else chunks.push({ tabId: 1, pageId: 'panels', seq: chunks.length, t0: e.timestamp, t1: e.timestamp, events: [e] });
  }
  const url = 'https://panels.example.invalid/';
  return {
    samples: r.samples,
    dump: { format: 'afr-session', version: 2, session: { id: 'long-scroll-' + minutes, name: 'Panels', startedAt: r.events[0].timestamp, endedAt: r.end },
      tabs: [1, 2].map((tabId) => ({ tabId, url, title: 'Panels ' + tabId, status: 'live' })),
      chunks: chunks.concat(chunks.map((c) => ({ ...c, tabId: 2, pageId: 'panels-2' }))),
      steps: [1, 2].map((tabId) => ({ tabId, ts: r.events[0].timestamp + 5, kind: 'nav', label: 'Opened', url }))
        .concat([6.1, 20.05, 38.05].map((m, i) => ({ tabId: 1 + i % 2, ts: r.events[0].timestamp + m * 60000, kind: 'click', verb: 'Clicked', target: 'Next', label: 'Clicked Next', url, title: 'Panels' }))) },
  };
}

// Where each panel was in the live page at t, or null while a change was under way.
export function liveAt(samples, t) {
  for (let i = 0; i < samples.length; i++) {
    const next = samples[i + 1];
    if (samples[i].t <= t && (!next || t <= next.t)) return samples[i].changing || (next && JSON.stringify(next.at) !== JSON.stringify(samples[i].at)) ? null : samples[i].at;
  }
  return null;
}

const wrong = (want, got) => IDS.filter((id) => want[id] == null ? got[id] != null : got[id] == null || Math.abs(want[id] - got[id]) > TOLERANCE)
  .map((id) => `${id} ${got[id]} not ${want[id]}`);

const READ = `(doc) => Object.fromEntries(${JSON.stringify(IDS)}.map((id) => {
  if (id === 'page') return [id, Math.round(doc.defaultView.scrollY)];
  let el = doc.querySelector('[tabindex="' + (100 + ${JSON.stringify(IDS)}.indexOf(id)) + '"]');
  if (id === 'shadow') for (const host of doc.querySelectorAll('body > div')) el ||= host.shadowRoot?.querySelector('div');
  if (id === 'field') return [id, Number(el?.value)];
  if (id === 'check') return [id, Number(el?.checked)];
  return [id, el && el.clientHeight ? Math.round(el.scrollTop) : null];
}))`;

// A copy of the extension whose export reports where the panels sit in each frame as it is captured, wherever it runs.
function reportingExtension(dir) {
  const copy = path.join(dir, 'extension');
  fs.cpSync(process.env.ABX_EXT || path.join(root, 'extension'), copy, { recursive: true });
  const file = path.join(copy, 'viewer-export.js'), code = fs.readFileSync(file, 'utf8');
  const drawn = 'async function captureFrame(c, T) {';
  assert.ok(code.includes(drawn));
  fs.writeFileSync(file, code.replace(drawn, drawn + `
  const look = ${READ}, out = globalThis.longScroll ||= new BroadcastChannel('long-scroll');
  for (const t of c.exportStage.tiles.values()) {
    const doc = t.visible && t.r?.iframe?.contentDocument;
    if (doc?.querySelector('[tabindex="101"]')) out.postMessage({ T, tab: t.tab.tabId, at: look(doc) });
  }`));
  return copy;
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'long-scroll-')), ext = reportingExtension(dir);
  const ctx = await chromium.launchPersistentContext('', {
    channel: 'chromium', viewport: null, args: ['--window-size=1540,988', '--disable-extensions-except=' + ext, '--load-extension=' + ext],
  });
  const problems = [];
  const report = (part, t, list) => { if (list.length) problems.push(`${part} at ${(t / 60000).toFixed(2)} min: ${list.join(', ')}`); };
  try {
    const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
    // ABX_RECORDING keeps the recording in a file, to compare two builds on the same one
    const kept = process.env.ABX_RECORDING;
    const { dump, samples } = kept && fs.existsSync(kept) ? JSON.parse(fs.readFileSync(kept, 'utf8')) : await record(ctx);
    if (kept) fs.writeFileSync(kept, JSON.stringify({ dump, samples }));
    const origin = new URL('/', worker.url()).href;
    const setup = await ctx.newPage();
    await setup.goto(origin + 'settings.html');
    const id = await setup.evaluate(async (d) => { const m = await import('/db.js'); const db = await m.openDB(); try { return await m.importDump(db, d); } finally { db.close(); } }, dump);
    await setup.evaluate(() => { window.__frames = []; new BroadcastChannel('long-scroll').onmessage = (e) => window.__frames.push(e.data); });
    const studio = await ctx.newPage();
    const end = samples.at(-1).t, start = dump.session.startedAt;
    await studio.goto(`${origin}viewer.html?session=${id}&tab=1&t=1000`);
    const ready = () => studio.waitForFunction(() => {
      const s = window.__abx, t = s?.stage?.tileFor(1);
      return t?.r?.iframe?.contentDocument?.querySelector('#chat') && !t.catchUp && !document.querySelector('#stage').hasAttribute('aria-busy') && !s.replay?.pending;
    }, null, { timeout: 20000 });
    await ready();
    await studio.evaluate(() => { const s = document.querySelector('#skip'); if (s.checked) s.click(); });
    const read = () => studio.evaluate(`(${READ})(window.__abx.stage.tileFor(1).r.iframe.contentDocument)`);
    const jump = async (t) => {
      await studio.evaluate((t) => { const s = window.__abx; s.T = Math.min(s.model.end, s.model.start + t); s.stage.seek(s.T); }, t);
      await studio.waitForFunction((t) => { const s = window.__abx, r = s.replay; return !r || (r.range.from <= s.T && (s.T < r.range.to || r.range.to === s.model.end)); }, t);
      await ready();
      await studio.waitForTimeout(60);
      return read();
    };
    const starts = Array.from({ length: Math.ceil(end / PIECE) }, (_, i) => i * PIECE).filter((t) => t > 0);
    const times = [...starts, ...samples.map((s) => s.t + 5).filter((t) => t > 60000 && t < end)].sort((a, b) => a - b);
    const parts = {
      async forward() { for (const t of times) { const want = liveAt(samples, t); if (want) report('jump forward', t, wrong(want, await jump(t))); } },
      async back() { for (const t of times.toReversed()) { const want = liveAt(samples, t); if (want) report('jump back', t, wrong(want, await jump(t))); } },
      async end() { report('end', end, wrong(samples.at(-1).at, await jump(end + 5000))); },
      async play() {
        for (const from of starts) {
          await jump(from - 1500);
          const seen = await studio.evaluate(async ({ from, read }) => {
            const s = window.__abx, look = eval(read), out = [];
            document.querySelector('#play').click();
            const until = performance.now() + 6000;
            while (performance.now() < until && s.T - s.model.start < from + 1500) {
              await new Promise((r) => setTimeout(r, 0)); await new Promise(requestAnimationFrame);
              const tile = s.stage.tileFor(1), doc = tile?.r?.iframe?.contentDocument;
              if (s.replay && s.T >= s.replay.range.to && s.T < s.model.end) continue;
              if (doc?.querySelector('#chat') && !tile.el.classList.contains('is-card')) out.push([s.T - s.model.start, look(doc)]);
            }
            if (s.playing) document.querySelector('#play').click();
            return out;
          }, { from, read: READ });
          assert.ok(seen.some(([t]) => t > from), 'played into the piece at ' + from);
          const bad = new Set();
          for (const [t, got] of seen) { const want = liveAt(samples, t); if (want) for (const w of wrong(want, got)) bad.add((t < from ? 'before ' : 'after ') + w); }
          report('playing', from, [...bad]);
        }
      },
      async grid() {
        await studio.click('#mGrid');
        for (const t of [...starts, ...starts.toReversed(), end]) {
          await jump(t);
          await studio.waitForFunction(() => [...window.__abx.stage.tiles.values()].every((x) => x.r && !x.catchUp && x.state === 'paused'));
          const both = await studio.evaluate(`[1, 2].map((id) => (${READ})(window.__abx.stage.tileFor(id).r.iframe.contentDocument))`);
          const want = liveAt(samples, t) || samples.at(-1).at;
          for (const [i, got] of both.entries()) report('grid tab ' + (i + 1), t, wrong(want, got));
        }
        await studio.click('#mDirector');
      },
      async exports() {
        for (const [name, options, range] of [...(only?.includes('walkthrough') ? [['walkthrough', { cut: 'walkthrough' }]] : []), ['grid video', { layout: 'grid' }, [5.98, 6.03]], ['grid video', { layout: 'grid' }, [37.98, 38.03]],
          ['selection', { layout: 'director' }, [17.98, 18.03]]]) {
          await setup.evaluate(() => { window.__frames.length = 0; });
          await studio.evaluate(() => { document.querySelector('#insExport [data-close]')?.click(); });
          const m = await studio.evaluate(() => [window.__abx.model.playStart, window.__abx.model.end]);
          const part = (min) => (start + min * 60000 - m[0]) / (m[1] - m[0]);
          const began = Date.now();
          await startExport(studio, { kind: 'video', format: '16x9', fps: 15, separate: false, ...options, ...(range && { range: { from: part(range[0]), to: part(range[1]) } }) });
          const { file, info } = await finishBackgroundExport(studio, worker, dir, { timeoutMs: range ? 300000 : 2400000 });
          assert.ok(file, name + ' was exported: ' + JSON.stringify(info));
          if (process.env.ABX_KEEP) fs.copyFileSync(file, path.join(process.env.ABX_KEEP, name.replace(' ', '-') + (range ? range[0] : '') + path.extname(file)));
          const frames = await setup.evaluate(() => window.__frames);
          const bad = new Map();
          let checked = 0;
          for (const f of frames) {
            const want = liveAt(samples, f.T - start);
            if (!want) continue;
            checked++;
            for (const w of wrong(want, f.at)) if (!bad.has(w)) bad.set(w, f.T - start);
          }
          assert.ok(checked > 10, name + ' drew frames');
          console.log(name, frames.length, 'frames,', checked, 'compared,', Date.now() - began, 'ms');
          for (const [w, t] of bad) report(name, t, [w]);
        }
      },
      async html() {
        await studio.evaluate(() => window.__abx.tl.setSelection(null));
        if (!await studio.$('#insExport[data-open]')) await studio.click('#export');
        await studio.click('#insExport [data-kind=handoff]');
        const pending = studio.waitForEvent('download', { timeout: 60000 });
        await studio.click('#insExport [data-go]');
        const file = path.join(dir, 'offline.html');
        await (await pending).saveAs(file);
        const page = await ctx.newPage();
        await page.goto('file://' + file);
        await page.selectOption('#lane', { index: 1 });
        for (const t of [...times.filter((t) => t % 1 === 0), end - 1]) {
          const want = liveAt(samples, t);
          if (!want) continue;
          await page.evaluate((t) => { const s = document.querySelector('#seek'); s.value = t; s.dispatchEvent(new Event('input')); }, t);
          await page.waitForFunction(() => document.querySelector('#page iframe')?.contentDocument?.body?.childElementCount && document.querySelector('#status').hidden);
          await page.waitForTimeout(60);
          const got = await page.evaluate(`(${READ})(document.querySelector('#page iframe').contentDocument)`);
          // What was typed is masked in the file, and pictures inside the page are left out of it, so the panel whose
          // height comes from its pictures is shorter there: both are left out of the comparison.
          report('offline HTML', t, wrong({ ...want, field: 0, late: 0 }, { ...got, field: 0, late: 0 }));
        }
        await page.close();
      },
    };
    for (const [name, run] of Object.entries(parts)) if (!only || only.includes(name)) { const n = problems.length; await run(); console.log(name, problems.length - n ? `${problems.length - n} wrong` : 'ok'); }
  } finally { await ctx.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(problems, []);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
