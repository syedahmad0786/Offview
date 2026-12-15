// Export bench (dev only): one export of a demo session in headless Chromium, with process memory
// sampled every 0.5 s, then ffprobe + a per-frame luma scan of the saved video.
// node perf/export-bench.mjs --session <file.json> --kind video|sop [--format 16x9|9x16] [--speed 1|2|4]
//   [--skip on|off] [--dpr 2] [--range 0,1] [--timeout 900] [--out dir] [--label name]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { serve, launch, openViewer, startExport, finishExport, ffprobe, lumaScan, memSampler, root } from '../tests/e2e/export-lib.mjs';

const a = Object.fromEntries(process.argv.slice(2).reduce((acc, x, i, arr) => (x.startsWith('--') ? acc.concat([[x.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'on']]) : acc), []));
const session = path.resolve(a.session || path.join(root, 'samples/sample-session.json'));
const out = path.resolve(a.out || path.join(os.tmpdir(), 'abx-export-bench'));
fs.mkdirSync(out, { recursive: true });
const o = { kind: a.kind || 'video', format: a.format || '16x9', speed: Number(a.speed || 1), skip: a.skip ? a.skip === 'on' : undefined, layout: a.layout };
if (a.range) { const [from, to] = a.range.split(',').map(Number); o.range = { from, to }; }
if (a.fps) o.fps = Number(a.fps);
const { server, base } = await serve(session);
async function launchUnpacked() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-export-prof-'));
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'abx-export-ext-'));
  fs.cpSync(a['extension-dir'] ? path.resolve(a['extension-dir']) : path.join(root, 'extension'), ext, { recursive: true });
  fs.copyFileSync(session, path.join(ext, 'bench-fixture.json'));
  const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: null,
    args: [`--load-extension=${ext}`, `--disable-extensions-except=${ext}`, ...(a['auto-share'] ? ['--auto-accept-this-tab-capture'] : []), '--window-size=1920,1080',
      '--screen-info={0,0 1920x1080}', `--force-device-scale-factor=${Number(a.dpr || 1)}`] });
  return { ctx, profile, ext };
}
const { ctx, profile, ext } = a.extension ? await launchUnpacked() : await launch({ dpr: Number(a.dpr || 1) });
const errors = [];
let p;
if (ext) {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  p = await ctx.newPage();
  p.on('pageerror', e => errors.push(e.message));
  await p.goto(new URL('viewer.html?demo=bench-fixture.json', sw.url()).href);
  await p.waitForFunction(() => window.__abx?.stage);
} else p = await openViewer(ctx, base, errors);
const model = await p.evaluate(() => { const m = window.__abx.model; return { tabs: m.tabs.length, steps: m.steps.length, rangeMs: m.end - m.playStart, events: m.tabs.reduce((n, t) => n + t.events.length, 0) }; });
const mem = memSampler(profile);
// renderer-side counters (JS heap, documents, frames, DOM nodes) from CDP, sampled with the process memory
const cdp = await ctx.newCDPSession(p);
await cdp.send('Performance.enable');
const metrics = [];
const take = mem.take;
mem.take = () => { const s = take(); cdp.send('Performance.getMetrics').then((r) => { const m = Object.fromEntries(r.metrics.map((x) => [x.name, x.value])); metrics.push({ t: s.t, jsMB: Math.round(m.JSHeapUsedSize / 1048576), docs: m.Documents, frames: m.Frames, nodes: m.Nodes }); }).catch(() => {}); return s; };
mem.sample = async () => { mem.take(); };
mem.take();
const t0 = await startExport(p, o);
const res = await finishExport(p, out, t0, { timeoutMs: Number(a.timeout || 900) * 1000, mem });
mem.take();
await p.waitForTimeout(3000);
const after = mem.take();
const result = { label: a.label || '', session: path.basename(session), model, opts: o, dpr: Number(a.dpr || 1), ms: res.ms, timedOut: res.timedOut, file: res.file && path.basename(res.file), bytes: res.file ? fs.statSync(res.file).size : 0, info: res.info, mem: mem.summary(), afterExportTotalMB: Math.round(after.total), errors };
if (res.file && o.kind === 'video') { result.probe = ffprobe(res.file); const l = lumaScan(res.file); result.luma = { frames: l.frames, min: +l.min.toFixed(1), mean: +l.mean.toFixed(1), black: l.blacks.length, firstBlack: l.blacks.slice(0, 5) }; }
const pk = (k) => Math.max(0, ...metrics.map((x) => x[k] || 0));
result.cdp = metrics.length ? { peakJsMB: pk('jsMB'), peakDocuments: pk('docs'), peakFrames: pk('frames'), peakNodes: pk('nodes'), last: metrics[metrics.length - 1] } : null;
console.log(JSON.stringify(result, null, 1));
if (a.json) fs.writeFileSync(a.json, JSON.stringify({ ...result, samples: mem.samples.map((s) => ({ t: s.t, total: Math.round(s.total), renderer: Math.round(s.renderer), gpu: Math.round(s.gpu) })), metrics }, null, 1));
await ctx.close();
fs.rmSync(profile, { recursive: true, force: true });
if (ext) fs.rmSync(ext, { recursive: true, force: true });
server.close();
process.exit(0);
